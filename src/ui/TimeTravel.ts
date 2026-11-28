import { buildReplay, ReplayPart, TypingRecording } from "../core/typing";
import type { TimelineVersion } from "../core/timeline";
import { ReplayPlayer } from "./replay";
import { icon as setIcon } from "./icons";

/** One card on the band: a single save, a named version, or an editing session. */
export interface TravelCard {
	key: string;
	/** versions in this card, oldest → newest (the card shows the last one) */
	versions: TimelineVersion[];
	/** the version this card grew from, or null */
	before: TimelineVersion | null;
	/** index of the card that contains `before`, or -1 */
	parentCard: number;
	title: string;
	short: string;
	meta: string;
	dayLabel: string;
	lane: number;
	isFork: boolean;
	isLatest: boolean;
}

/** A passage you wrote and later deleted, hanging off the moment it was removed. */
export interface TravelRemoved {
	key: string;
	/** card at which it was removed */
	card: number;
	text: string;
	words: number;
	title: string;
}

export type TravelView = "flat" | "3d";

export interface TravelHost {
	noteName: string;
	getContent(v: TimelineVersion): Promise<string>;
	getTyping(v: TimelineVersion): Promise<TypingRecording | null>;
	replayMode(): "loop" | "once" | "off";
	speed(): number;
	setSpeed(n: number): void;
	skipPauses(): boolean;
	setSkipPauses(b: boolean): void;
	view(): TravelView;
	setView(v: TravelView): void;
	canRestore(card: TravelCard): boolean;
	onRestore(card: TravelCard): void;
	onPutBack(r: TravelRemoved): void;
	onCopy(text: string): void;
	onClose(card: TravelCard | null): void;
}

// world units (px on the field)
const CW = 460;
const CH = 320;
const SPACING = CW + 120;
const LANE = CH + 140;
const GW = 360;
const GH = 180;
const BAND = 60;
const SPEEDS = [1, 1.5, 2, 4, 8];

interface Cam {
	x: number;
	y: number;
	zoom: number;
	tilt: number;
	yaw: number;
	stand: number;
}

const VIEW: Record<TravelView, { tilt: number; yaw: number; stand: number }> = {
	flat: { tilt: 0, yaw: 0, stand: 0 },
	"3d": { tilt: 54, yaw: 34, stand: 1 },
};

type Focus = { kind: "card"; index: number } | { kind: "ghost"; key: string };

interface Flight {
	from: Cam;
	to: Cam;
	start: number;
	dur: number;
	bump: number;
	tiltBump: number;
	ease: (t: number) => number;
}

const reduceMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
const easeInOut = (t: number) => (t < 0.5 ? 8 * t * t * t * t : 1 - Math.pow(-2 * t + 2, 4) / 2);
const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const cardKey = (c: TravelCard) => c.versions[c.versions.length - 1].id;

interface CardEl {
	el: HTMLElement;
	shadow: HTMLElement;
	body: HTMLElement;
	key: string;
}

export class TimeTravel {
	readonly el: HTMLElement;
	private viewport: HTMLElement;
	private scene: HTMLElement;
	private floor: HTMLElement;
	private bands: HTMLElement;
	private hint: HTMLElement;
	private viewBtns = new Map<TravelView, HTMLElement>();
	private graph: HTMLElement;
	private graphSvg: SVGSVGElement;
	private graphRows: HTMLElement;

	private cards: TravelCard[] = [];
	private removed: TravelRemoved[] = [];
	private cardEls = new Map<number, CardEl>();
	private ghostEls = new Map<string, CardEl>();
	private content = new Map<string, string>();
	private loading = new Set<string>();

	private focus: Focus = { kind: "card", index: 0 };
	private cam: Cam = { x: 0, y: 0, zoom: 1, ...VIEW["3d"] };
	private flight: Flight | null = null;
	private drag: { x: number; camX: number; lastX: number; lastT: number; vel: number; moved: boolean; onCard: boolean } | null = null;
	private wheelTimer = 0;
	private raf = 0;
	private bandsFor = "";
	private player: ReplayPlayer | null = null;
	private replayToken = 0;
	private resize: ResizeObserver;
	private closing = false;
	private interacted = false;
	private rowY: number[] = [];

	constructor(parent: HTMLElement, private host: TravelHost) {
		const svgNS = "http://www.w3.org/2000/svg";
		this.el = parent.createDiv({ cls: "vh-tt", attr: { tabindex: "-1" } });
		this.el.toggleClass("is-3d", host.view() === "3d");

		this.viewport = this.el.createDiv({ cls: "vh-tt-viewport" });
		this.scene = this.viewport.createDiv({ cls: "vh-tt-scene" });
		this.floor = this.scene.createDiv({ cls: "vh-tt-floor" });
		this.bands = this.scene.createDiv({ cls: "vh-tt-bands" });

		const bar = this.el.createDiv({ cls: "vh-tt-bar" });
		const back = bar.createDiv({ cls: "vh-tt-back", attr: { role: "button", "aria-label": "Back to history  (Esc)" } });
		setIcon(back.createSpan({ cls: "vh-tt-back-icon" }), "arrow-left");
		back.createSpan({ text: "History" });
		back.addEventListener("click", () => this.close());
		bar.createDiv({ cls: "vh-tt-name", text: host.noteName });
		this.hint = bar.createDiv({ cls: "vh-tt-hint", text: "Drag, scroll or use the arrow keys" });
		const views = bar.createDiv({ cls: "vh-tt-views", attr: { role: "tablist" } });
		for (const [v, label] of [
			["flat", "Flat"],
			["3d", "3D"],
		] as [TravelView, string][]) {
			const b = views.createDiv({ cls: "vh-tt-viewbtn", text: label, attr: { role: "tab" } });
			b.addEventListener("click", () => this.setView(v));
			this.viewBtns.set(v, b);
		}

		const side = this.el.createDiv({ cls: "vh-tt-side" });
		side.createDiv({ cls: "vh-tt-side-title", text: "Timeline" });
		this.graph = side.createDiv({ cls: "vh-tt-graph" });
		this.graphSvg = document.createElementNS(svgNS, "svg");
		this.graphSvg.classList.add("vh-tt-graph-lines");
		this.graph.appendChild(this.graphSvg);
		this.graphRows = this.graph.createDiv({ cls: "vh-tt-graph-rows" });

		this.bindInput();
		this.resize = new ResizeObserver(() => {
			if (!this.flight && !this.drag) this.cam = { ...this.cam, ...this.frameFor(this.focus), zoom: this.fitZoom(this.host.view()) };
			this.layout();
		});
		this.resize.observe(this.el);
	}

	// ─────────────────────────── lifecycle ───────────────────────────

	open(cards: TravelCard[], removed: TravelRemoved[], index: number): void {
		this.cards = cards;
		this.removed = removed;
		this.focus = { kind: "card", index: clamp(index, 0, cards.length - 1) };
		this.markViews();
		this.el.addClass("is-open");
		this.el.focus({ preventScroll: true });
		this.renderGraph();
		const to = this.camFor(this.focus, this.host.view());
		if (reduceMotion()) {
			this.cam = to;
			this.layout();
			this.arrived();
			return;
		}
		// arrive from high above the field and settle onto the moment
		this.cam = { ...to, zoom: to.zoom * 0.32, tilt: this.host.view() === "flat" ? 0 : to.tilt + 18 };
		this.flight = { from: { ...this.cam }, to, start: performance.now(), dur: 900, bump: 0, tiltBump: 0, ease: easeOut };
		this.kick();
	}

	update(cards: TravelCard[], removed: TravelRemoved[]): void {
		const followLatest = this.focus.kind === "card" && this.focus.index === this.cards.length - 1;
		const key = this.focus.kind === "card" ? this.cards[this.focus.index]?.key : null;
		this.cards = cards;
		this.removed = removed;
		for (const [i, c] of this.cardEls) {
			if (!cards[i] || c.key !== cardKey(cards[i])) {
				c.el.remove();
				c.shadow.remove();
				this.cardEls.delete(i);
			}
		}
		for (const [k, g] of this.ghostEls) {
			if (!removed.some((r) => r.key === k)) {
				g.el.remove();
				g.shadow.remove();
				this.ghostEls.delete(k);
			}
		}
		if (this.focus.kind === "card") {
			let idx = followLatest ? cards.length - 1 : cards.findIndex((c) => c.key === key);
			if (idx < 0) idx = Math.min(this.focus.index, cards.length - 1);
			if (idx !== this.focus.index) this.stopReplay();
			this.focus = { kind: "card", index: idx };
		} else if (!removed.some((r) => this.focus.kind === "ghost" && r.key === this.focus.key)) {
			this.focus = { kind: "card", index: cards.length - 1 };
		}
		this.bandsFor = "";
		this.renderGraph();
		if (!this.flight && !this.drag) this.cam = this.camFor(this.focus, this.host.view());
		this.layout();
	}

	close(): void {
		if (this.closing) return;
		this.closing = true;
		const card = this.focus.kind === "card" ? this.cards[this.focus.index] ?? null : null;
		this.stopReplay();
		this.el.removeClass("is-open");
		this.el.addClass("is-closing");
		window.setTimeout(() => {
			this.destroy();
			this.host.onClose(card);
		}, reduceMotion() ? 0 : 240);
	}

	destroy(): void {
		cancelAnimationFrame(this.raf);
		this.raf = 0;
		window.clearTimeout(this.wheelTimer);
		this.stopReplay();
		this.resize.disconnect();
		this.el.remove();
	}

	// ─────────────────────────── camera ───────────────────────────

	private sideWidth(): number {
		return this.el.parentElement?.hasClass("is-narrow") ? 0 : 264;
	}

	private fitZoom(view: TravelView): number {
		const W = this.viewport.clientWidth - this.sideWidth();
		const H = this.viewport.clientHeight;
		if (!W || !H) return 1;
		// Flat is the overview: pull back far enough to see the rows above and below
		return view === "flat"
			? Math.min(0.9, (W * 0.46) / CW, (H * 0.9) / (2 * LANE + CH * 0.4))
			: Math.min(1, (W * 0.5) / CW, (H * 0.5) / CH);
	}

	private posOf(f: Focus): { x: number; y: number } {
		if (f.kind === "card") {
			const c = this.cards[f.index];
			return { x: f.index * SPACING, y: -(c?.lane ?? 0) * LANE };
		}
		const r = this.removed.find((x) => x.key === f.key);
		return r ? this.ghostPos(r) : { x: 0, y: 0 };
	}

	private ghostPos(r: TravelRemoved): { x: number; y: number } {
		const card = this.cards[r.card];
		const base = { x: r.card * SPACING, y: -(card?.lane ?? 0) * LANE };
		const stack = this.removed.filter((x) => x.card === r.card).indexOf(r);
		const dir = (card?.lane ?? 0) === 0 ? 1 : -1;
		return { x: base.x, y: base.y + dir * (CH / 2 + 220 + GH / 2 + stack * (GH + 60)) };
	}

	private frameFor(f: Focus) {
		return this.posOf(f);
	}

	private camFor(f: Focus, view: TravelView): Cam {
		const p = this.posOf(f);
		return { x: p.x, y: p.y, zoom: this.fitZoom(view), ...VIEW[view] };
	}

	go(f: Focus): void {
		this.noteInteraction();
		const same = f.kind === this.focus.kind && (f.kind === "card" ? f.index === (this.focus as { index: number }).index : f.key === (this.focus as { key: string }).key);
		if (same && !this.flight && !this.drag && this.atRest()) return;
		this.stopReplay();
		this.focus = f;
		const view = this.host.view();
		const to = this.camFor(f, view);
		const from = { ...this.cam };
		const dist = Math.abs(to.x - from.x) / SPACING + (Math.abs(to.y - from.y) / LANE) * 1.6;
		const long = dist > 1.3;
		this.flight = reduceMotion()
			? { from: to, to, start: performance.now(), dur: 1, bump: 0, tiltBump: 0, ease: easeOut }
			: {
					from,
					to,
					start: performance.now(),
					dur: long ? clamp(560 + dist * 85, 560, 1350) : 380,
					// a long jump lifts off the field, sweeps across it and dives back in
					bump: long ? clamp(0.14 + dist * 0.05, 0, 0.6) : 0,
					tiltBump: long ? (view === "flat" ? clamp(dist * 9, 14, 42) : 10) : 0,
					ease: long ? easeInOut : easeOut,
			  };
		this.markFocus();
		this.markGraph();
		this.kick();
	}

	private atRest(): boolean {
		const to = this.camFor(this.focus, this.host.view());
		return Math.abs(this.cam.x - to.x) < 0.5 && Math.abs(this.cam.y - to.y) < 0.5;
	}

	setView(v: TravelView): void {
		if (v === this.host.view()) return;
		this.host.setView(v);
		this.markViews();
		this.el.toggleClass("is-3d", v === "3d");
		const to = this.camFor(this.focus, v);
		this.flight = reduceMotion()
			? { from: to, to, start: performance.now(), dur: 1, bump: 0, tiltBump: 0, ease: easeOut }
			: { from: { ...this.cam }, to, start: performance.now(), dur: 820, bump: 0.12, tiltBump: 0, ease: easeInOut };
		this.kick();
	}

	private markViews(): void {
		for (const [v, b] of this.viewBtns) b.toggleClass("is-active", v === this.host.view());
	}

	private noteInteraction(): void {
		if (this.interacted) return;
		this.interacted = true;
		this.hint.addClass("is-gone");
	}

	// ─────────────────────────── frame loop ───────────────────────────

	private kick(): void {
		if (this.raf) return;
		this.raf = requestAnimationFrame((t) => this.frame(t));
	}

	private frame(now: number): void {
		this.raf = 0;
		const f = this.flight;
		if (f) {
			const t = clamp((now - f.start) / f.dur, 0, 1);
			const e = f.ease(t);
			const m = Math.sin(Math.PI * t);
			this.cam = {
				x: lerp(f.from.x, f.to.x, e),
				y: lerp(f.from.y, f.to.y, e),
				zoom: lerp(f.from.zoom, f.to.zoom, e) * (1 - f.bump * m),
				tilt: lerp(f.from.tilt, f.to.tilt, e) + f.tiltBump * m,
				yaw: lerp(f.from.yaw, f.to.yaw, e),
				stand: lerp(f.from.stand, f.to.stand, e),
			};
			if (t >= 1) {
				this.cam = { ...f.to };
				this.flight = null;
			}
		}
		this.layout();
		if (f && !this.flight) this.arrived();
		if (this.flight) this.raf = requestAnimationFrame((t) => this.frame(t));
	}

	private layout(): void {
		const W = this.viewport.clientWidth;
		const H = this.viewport.clientHeight;
		if (!W || !H || !this.cards.length) return;
		const c = this.cam;
		const cx = (W - this.sideWidth()) / 2;
		// in 3D the cards stand up off the band, so the band sits lower on screen
		const cy = H * (0.5 + c.stand * 0.17);
		this.viewport.style.perspectiveOrigin = `${cx}px ${cy}px`;
		this.scene.style.transform =
			`translate3d(${cx.toFixed(1)}px, ${cy.toFixed(1)}px, 0) scale(${c.zoom.toFixed(4)}) ` +
			`rotateX(${c.tilt.toFixed(3)}deg) rotateZ(${c.yaw.toFixed(3)}deg) translate3d(${(-c.x).toFixed(1)}px, ${(-c.y).toFixed(1)}px, 0)`;
		// the floor follows the camera; its pattern stays put in the world
		this.floor.style.transform = `translate3d(${(c.x - 3000).toFixed(1)}px, ${(c.y - 3000).toFixed(1)}px, -2px)`;
		this.floor.style.backgroundPosition = `${(-c.x).toFixed(1)}px ${(-c.y).toFixed(1)}px`;

		const fit = this.fitZoom(this.host.view());
		const reach = clamp(Math.ceil(3.2 * (fit / Math.max(0.05, c.zoom))), 3, 16);
		const centre = c.x / SPACING;
		const lo = Math.max(0, Math.floor(centre - reach));
		const hi = Math.min(this.cards.length - 1, Math.ceil(centre + reach));
		this.syncBands(lo, hi);

		for (const [i, ce] of this.cardEls) {
			if (i < lo || i > hi) {
				ce.el.remove();
				ce.shadow.remove();
				this.cardEls.delete(i);
			}
		}
		const fk = this.focus.kind === "card" ? this.focus.index : -1;
		for (let k = lo; k <= hi; k++) {
			const ce = this.cardEls.get(k) ?? this.makeCard(k);
			const p = { x: k * SPACING, y: -this.cards[k].lane * LANE };
			this.place(ce, p, CW, CH, k === fk, Math.abs(k - centre));
		}
		for (const r of this.removed) {
			const inRange = r.card >= lo && r.card <= hi;
			let ge = this.ghostEls.get(r.key);
			if (!inRange) {
				if (ge) {
					ge.el.remove();
					ge.shadow.remove();
					this.ghostEls.delete(r.key);
				}
				continue;
			}
			if (!ge) ge = this.makeGhost(r);
			const focused = this.focus.kind === "ghost" && this.focus.key === r.key;
			this.place(ge, this.ghostPos(r), GW, GH, focused, Math.abs(r.card - centre), 0.55);
		}
	}

	/** Cards lie on the band in Flat view and rise to face you in 3D. */
	private place(ce: CardEl, p: { x: number; y: number }, w: number, h: number, focused: boolean, dist: number, standFactor = 0.84): void {
		const c = this.cam;
		const s = c.stand * (focused ? 1 : standFactor);
		const lift = 3 + 34 * s;
		ce.el.style.transform =
			`translate3d(${(p.x - w / 2).toFixed(1)}px, ${(p.y - h / 2).toFixed(1)}px, ${lift.toFixed(1)}px) ` +
			`rotateZ(${(-c.yaw * s).toFixed(3)}deg) rotateX(${(-c.tilt * s).toFixed(3)}deg)`;
		// later moments sit nearer the camera in 3D, so let them step aside sooner
		const ahead = ce.el.dataset.index !== undefined && this.focus.kind === "card" ? Number(ce.el.dataset.index) - this.focus.index : 0;
		const fade = clamp(1.25 - dist * 0.16 - (ahead > 0 ? ahead * 0.22 * c.stand : 0), 0.12, 1);
		ce.el.style.opacity = (focused ? 1 : fade).toFixed(3);
		const off = 10 + 34 * c.stand;
		ce.shadow.style.transform = `translate3d(${(p.x - w / 2 + off * 0.5).toFixed(1)}px, ${(p.y - h / 2 + off).toFixed(1)}px, 0)`;
		ce.shadow.style.opacity = ((focused ? 1 : fade) * (0.55 + 0.45 * c.stand)).toFixed(3);
	}

	/** The coloured band each line of moments sits on, the bends where branches leave it, and the "now" crossing. */
	private syncBands(lo: number, hi: number): void {
		const sig = `${lo}:${hi}:${this.cards.length}:${this.removed.length}`;
		if (sig === this.bandsFor) return;
		this.bandsFor = sig;
		const b = this.bands;
		b.empty();
		const lanes = new Map<number, { a: number; z: number }>();
		this.cards.forEach((c, k) => {
			const l = lanes.get(c.lane);
			if (!l) lanes.set(c.lane, { a: k, z: k });
			else l.z = k;
		});
		const rect = (cls: string, x: number, y: number, w: number, h: number) => {
			const d = b.createDiv({ cls });
			d.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
			d.style.width = `${w.toFixed(1)}px`;
			d.style.height = `${h.toFixed(1)}px`;
			return d;
		};
		for (const [lane, { a, z }] of lanes) {
			// branches start at their first card; the current line runs to the edge of "now"
			const from = Math.max(a, lo - 1);
			const to = Math.min(z, hi + 1);
			if (to < from) continue;
			const x0 = from * SPACING - (from === a ? CW * 0.2 : SPACING);
			const x1 = to * SPACING + (to === z ? (lane === 0 ? SPACING * 0.75 : CW * 0.2) : SPACING);
			rect(lane === 0 ? "vh-tt-band" : "vh-tt-band is-branch", x0, -lane * LANE - BAND / 2, x1 - x0, BAND);
		}
		// bends: from the moment a branch grew from, up onto its own line
		this.cards.forEach((c, k) => {
			const p = c.parentCard;
			if (p < 0 || this.cards[p].lane === c.lane || k < lo - 2 || p > hi + 2) return;
			const yFrom = -this.cards[p].lane * LANE;
			const yTo = -c.lane * LANE;
			const top = Math.min(yFrom, yTo) - BAND / 2;
			const bend = rect("vh-tt-bend", p * SPACING - BAND / 2, top, k * SPACING - p * SPACING + BAND / 2 - CW * 0.2, Math.abs(yFrom - yTo) + BAND);
			if (yTo > yFrom) bend.addClass("is-down");
		});
		// removed passages hang off the moment they were removed
		for (const r of this.removed) {
			if (r.card < lo || r.card > hi) continue;
			const g = this.ghostPos(r);
			const base = -(this.cards[r.card]?.lane ?? 0) * LANE;
			const y0 = Math.min(base, g.y);
			rect("vh-tt-tether", r.card * SPACING - 1, y0, 2, Math.abs(g.y - base));
		}
		// the crossing at "now"
		const last = this.cards.length - 1;
		if (last >= lo - 2 && last <= hi + 2) {
			const maxLane = this.cards.reduce((m, c) => Math.max(m, c.lane), 0);
			const top = -maxLane * LANE - CH / 2 - 140;
			const bottom = CH / 2 + 140 + (this.removed.length ? GH + 290 : 0);
			rect("vh-tt-now", last * SPACING + SPACING * 0.5 - 46, top, 92, bottom - top);
			const lbl = b.createDiv({ cls: "vh-tt-now-label", text: "Now" });
			lbl.style.transform = `translate3d(${(last * SPACING + SPACING * 0.5 - 46).toFixed(1)}px, ${(bottom - 34).toFixed(1)}px, 1px)`;
		}
	}

	// ─────────────────────────── cards ───────────────────────────

	private makeCard(k: number): CardEl {
		const card = this.cards[k];
		const shadow = this.scene.createDiv({ cls: "vh-tt-shadow" });
		shadow.style.width = `${CW}px`;
		shadow.style.height = `${CH}px`;
		const el = this.scene.createDiv({ cls: "vh-tt-card", attr: { "data-index": String(k) } });
		el.toggleClass("is-branch", card.isFork);
		el.style.width = `${CW}px`;
		el.style.height = `${CH}px`;
		const head = el.createDiv({ cls: "vh-tt-chead" });
		head.createDiv({ cls: "vh-tt-ctime", text: card.isLatest ? "Now" : card.title });
		head.createDiv({ cls: "vh-tt-cmeta", text: card.meta.split("  ·  ")[0] });
		head.createDiv({ cls: "vh-tt-cctl" });
		el.createDiv({ cls: "vh-tt-copts" });
		const body = el.createDiv({ cls: "vh-tt-cbody" });
		el.createDiv({ cls: "vh-tt-cprog" }).createDiv({ cls: "vh-tt-cfill" });
		const ce: CardEl = { el, shadow, body, key: cardKey(card) };
		this.cardEls.set(k, ce);
		this.fill(k, ce);
		if (this.focus.kind === "card" && this.focus.index === k) this.decorateFocus(ce, card);
		return ce;
	}

	private makeGhost(r: TravelRemoved): CardEl {
		const shadow = this.scene.createDiv({ cls: "vh-tt-shadow is-ghost" });
		shadow.style.width = `${GW}px`;
		shadow.style.height = `${GH}px`;
		const el = this.scene.createDiv({ cls: "vh-tt-card is-ghost", attr: { "data-ghost": r.key } });
		el.style.width = `${GW}px`;
		el.style.height = `${GH}px`;
		const head = el.createDiv({ cls: "vh-tt-chead" });
		head.createDiv({ cls: "vh-tt-ctime", text: "Removed" });
		head.createDiv({ cls: "vh-tt-cmeta", text: `${r.words} words · ${r.title}` });
		head.createDiv({ cls: "vh-tt-cctl" });
		const body = el.createDiv({ cls: "vh-tt-cbody", text: r.text });
		const ge: CardEl = { el, shadow, body, key: r.key };
		this.ghostEls.set(r.key, ge);
		if (this.focus.kind === "ghost" && this.focus.key === r.key) this.decorateGhost(ge, r);
		return ge;
	}

	private versionText(card: TravelCard): string | undefined {
		return this.content.get(card.versions[card.versions.length - 1].id);
	}

	private ensureContent(card: TravelCard, then?: () => void): void {
		const v = card.versions[card.versions.length - 1];
		if (this.content.has(v.id)) {
			then?.();
			return;
		}
		if (this.loading.has(v.id)) return;
		this.loading.add(v.id);
		this.host
			.getContent(v)
			.then((t) => this.content.set(v.id, t))
			.catch(() => this.content.set(v.id, "This version is damaged and can't be shown."))
			.finally(() => {
				this.loading.delete(v.id);
				then?.();
			});
	}

	private fill(k: number, ce: CardEl): void {
		const card = this.cards[k];
		const text = this.versionText(card);
		if (text === undefined) {
			ce.body.addClass("is-loading");
			this.ensureContent(card, () => {
				const cur = this.cardEls.get(k);
				if (cur && cur.key === ce.key) this.fill(k, cur);
			});
			return;
		}
		ce.body.removeClass("is-loading");
		if (!ce.body.hasClass("is-replaying")) ce.body.setText(this.focus.kind === "card" && this.focus.index === k ? text : text.slice(0, 3000));
	}

	private markFocus(): void {
		for (const [k, ce] of this.cardEls) {
			const on = this.focus.kind === "card" && this.focus.index === k;
			ce.el.toggleClass("is-focus", on);
			if (on) this.decorateFocus(ce, this.cards[k]);
			else this.undecorate(ce);
		}
		for (const [key, ge] of this.ghostEls) {
			const on = this.focus.kind === "ghost" && this.focus.key === key;
			ge.el.toggleClass("is-focus", on);
			const r = this.removed.find((x) => x.key === key);
			if (on && r) this.decorateGhost(ge, r);
			else this.undecorate(ge);
		}
	}

	private undecorate(ce: CardEl): void {
		ce.el.removeClass("is-focus", "is-options", "is-playing");
		ce.el.querySelector(".vh-tt-cctl")?.empty();
		ce.el.querySelector(".vh-tt-copts")?.empty();
	}

	private ctlButton(parent: HTMLElement, icon: string, label: string, onClick: () => void): HTMLElement {
		const b = parent.createDiv({ cls: "vh-tt-cbtn", attr: { role: "button", "aria-label": label } });
		setIcon(b, icon);
		b.addEventListener("click", (e) => {
			e.stopPropagation();
			onClick();
		});
		return b;
	}

	private decorateFocus(ce: CardEl, card: TravelCard): void {
		ce.el.addClass("is-focus");
		const ctl = ce.el.querySelector<HTMLElement>(".vh-tt-cctl");
		if (!ctl || ctl.childElementCount) return;
		ctl.createDiv({ cls: "vh-tt-cwpm" });
		if (card.versions.some((v) => v.typing)) {
			const play = this.ctlButton(ctl, "play", "Play / pause  (Space)", () => this.player?.toggle());
			play.addClass("vh-tt-play");
			this.ctlButton(ctl, "settings-2", "Playback", () => this.toggleOptions(ce));
		}
		if (this.host.canRestore(card)) {
			const r = ctl.createDiv({ cls: "vh-tt-crestore", text: "Restore", attr: { role: "button" } });
			r.addEventListener("click", (e) => {
				e.stopPropagation();
				this.host.onRestore(card);
			});
		}
	}

	private decorateGhost(ge: CardEl, r: TravelRemoved): void {
		ge.el.addClass("is-focus");
		const ctl = ge.el.querySelector<HTMLElement>(".vh-tt-cctl");
		if (!ctl || ctl.childElementCount) return;
		this.ctlButton(ctl, "copy", "Copy", () => this.host.onCopy(r.text));
		const put = ctl.createDiv({ cls: "vh-tt-crestore", text: "Put back", attr: { role: "button" } });
		put.addEventListener("click", (e) => {
			e.stopPropagation();
			this.host.onPutBack(r);
		});
	}

	/** The gear opens playback options right inside the card. */
	private toggleOptions(ce: CardEl): void {
		const box = ce.el.querySelector<HTMLElement>(".vh-tt-copts");
		if (!box) return;
		const open = !ce.el.hasClass("is-options");
		ce.el.toggleClass("is-options", open);
		box.empty();
		if (!open) return;
		const speeds = box.createDiv({ cls: "vh-tt-chips" });
		for (const s of SPEEDS) {
			const chip = speeds.createDiv({ cls: "vh-tt-chip", text: `${s}×` });
			chip.toggleClass("is-active", this.host.speed() === s);
			chip.addEventListener("click", (e) => {
				e.stopPropagation();
				this.host.setSpeed(s);
				this.player?.setSpeed(s);
				speeds.querySelectorAll(".vh-tt-chip").forEach((x) => x.removeClass("is-active"));
				chip.addClass("is-active");
			});
		}
		const skip = box.createDiv({ cls: "vh-tt-chip is-toggle", text: "Skip long pauses" });
		skip.toggleClass("is-active", this.host.skipPauses());
		skip.addEventListener("click", (e) => {
			e.stopPropagation();
			const on = !this.host.skipPauses();
			this.host.setSkipPauses(on);
			skip.toggleClass("is-active", on);
			// pauses change the timing, so start this replay again
			if (this.focus.kind === "card") {
				const k = this.focus.index;
				this.stopReplay();
				void this.startReplay(k);
			}
		});
	}

	// ─────────────────────────── arriving & replay ───────────────────────────

	private arrived(): void {
		this.markFocus();
		if (this.focus.kind !== "card") return;
		const k = this.focus.index;
		const ce = this.cardEls.get(k);
		if (ce) {
			this.fill(k, ce);
			ce.el.removeClass("is-arriving");
			void ce.el.offsetWidth;
			ce.el.addClass("is-arriving");
		}
		for (let i = k - 2; i <= k + 2; i++) if (this.cards[i]) this.ensureContent(this.cards[i]);
		window.setTimeout(() => {
			if (this.focus.kind === "card" && this.focus.index === k && !this.flight && !this.drag) void this.startReplay(k);
		}, reduceMotion() ? 0 : 260);
	}

	private async startReplay(k: number): Promise<void> {
		const card = this.cards[k];
		if (!card || this.player || !card.versions.some((v) => v.typing)) return;
		const token = ++this.replayToken;
		try {
			const start = card.before ? await this.host.getContent(card.before) : "";
			const parts: ReplayPart[] = [];
			for (const v of card.versions) parts.push({ rec: v.typing ? await this.host.getTyping(v) : null, text: await this.host.getContent(v) });
			if (token !== this.replayToken || this.focus.kind !== "card" || this.focus.index !== k) return;
			const plan = buildReplay(start, parts, { maxPause: this.host.skipPauses() ? 1500 : 10 * 60_000 });
			const ce = this.cardEls.get(k);
			if (!plan.typedKeys || !ce) return;
			const mode = this.host.replayMode();
			const playBtn = ce.el.querySelector<HTMLElement>(".vh-tt-play");
			const wpm = ce.el.querySelector<HTMLElement>(".vh-tt-cwpm");
			const fill = ce.el.querySelector<HTMLElement>(".vh-tt-cfill");
			let lastIcon = "";
			this.player = new ReplayPlayer(ce.body, plan, {
				loop: mode === "loop",
				speed: this.host.speed(),
				onUpdate: (s) => {
					const ic = s.playing ? "pause" : s.done ? "rotate-ccw" : "play";
					if (playBtn && ic !== lastIcon) {
						lastIcon = ic;
						setIcon(playBtn, ic);
					}
					if (wpm) wpm.setText(s.wpm !== null ? `${s.wpm} wpm` : "");
					if (fill) fill.style.width = `${(s.progress * 100).toFixed(2)}%`;
					ce.el.toggleClass("is-playing", s.playing);
				},
			});
			if (mode !== "off") this.player.play();
		} catch {
			/* the text is already on the card */
		}
	}

	private stopReplay(): void {
		this.replayToken++;
		if (!this.player) return;
		this.player.destroy();
		this.player = null;
		for (const [k, ce] of this.cardEls) {
			if (ce.body.hasClass("is-replaying") || ce.el.hasClass("is-playing")) {
				ce.el.removeClass("is-playing");
				const t = this.versionText(this.cards[k]);
				if (t !== undefined) ce.body.setText(t);
				const fill = ce.el.querySelector<HTMLElement>(".vh-tt-cfill");
				if (fill) fill.style.width = "0";
			}
		}
	}

	// ─────────────────────────── input ───────────────────────────

	private bindInput(): void {
		const vp = this.viewport;
		vp.addEventListener("pointerdown", (e) => {
			if (e.button !== 0) return;
			const t = e.target as HTMLElement;
			const onFocusText = !!t.closest(".vh-tt-card.is-focus .vh-tt-cbody, .vh-tt-cctl, .vh-tt-copts");
			this.drag = { x: e.clientX, camX: this.cam.x, lastX: e.clientX, lastT: performance.now(), vel: 0, moved: false, onCard: onFocusText };
			if (!onFocusText) vp.setPointerCapture(e.pointerId);
		});
		vp.addEventListener("pointermove", (e) => {
			const d = this.drag;
			if (!d || d.onCard) return;
			const dx = e.clientX - d.x;
			if (!d.moved && Math.abs(dx) > 5) {
				d.moved = true;
				this.flight = null;
				this.stopReplay();
				this.el.addClass("is-dragging");
				this.noteInteraction();
			}
			if (!d.moved) return;
			const now = performance.now();
			const per = 1 / Math.max(0.2, this.cam.zoom);
			const max = (this.cards.length - 1) * SPACING;
			const raw = d.camX - dx * per * 1.15;
			this.cam.x = raw < 0 ? raw * 0.35 : raw > max ? max + (raw - max) * 0.35 : raw;
			const dt = Math.max(1, now - d.lastT);
			d.vel = 0.7 * d.vel + 0.3 * ((-(e.clientX - d.lastX) * per * 1.15) / dt) * 1000;
			d.lastX = e.clientX;
			d.lastT = now;
			this.layout();
		});
		const end = (e: PointerEvent) => {
			const d = this.drag;
			if (!d) return;
			this.drag = null;
			this.el.removeClass("is-dragging");
			if (d.onCard) return;
			if (!d.moved) {
				const t = e.target as HTMLElement;
				const card = t.closest<HTMLElement>(".vh-tt-card");
				if (card?.dataset.index) this.go({ kind: "card", index: Number(card.dataset.index) });
				else if (card?.dataset.ghost) this.go({ kind: "ghost", key: card.dataset.ghost });
				return;
			}
			const projected = this.cam.x + clamp(d.vel, -4000, 4000) * 0.18;
			this.go({ kind: "card", index: this.nearestCard(projected) });
		};
		vp.addEventListener("pointerup", end);
		vp.addEventListener("pointercancel", end);

		this.el.addEventListener(
			"wheel",
			(e) => {
				const t = e.target as HTMLElement;
				if (t.closest(".vh-tt-graph")) return;
				const body = t.closest<HTMLElement>(".vh-tt-card.is-focus .vh-tt-cbody");
				if (body && body.scrollHeight > body.clientHeight + 2 && Math.abs(e.deltaY) >= Math.abs(e.deltaX)) return;
				e.preventDefault();
				this.noteInteraction();
				this.flight = null;
				this.stopReplay();
				const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
				const max = (this.cards.length - 1) * SPACING;
				this.cam.x = clamp(this.cam.x + delta * 1.6, -SPACING * 0.3, max + SPACING * 0.3);
				this.layout();
				window.clearTimeout(this.wheelTimer);
				this.wheelTimer = window.setTimeout(() => this.go({ kind: "card", index: this.nearestCard(this.cam.x) }), 140);
			},
			{ passive: false }
		);

		this.el.addEventListener("keydown", (e) => {
			const k = this.focus.kind === "card" ? this.focus.index : this.removed.find((r) => this.focus.kind === "ghost" && r.key === this.focus.key)?.card ?? 0;
			if (e.key === "Escape") this.close();
			else if (e.key === "ArrowLeft" || e.key === "ArrowUp") this.go({ kind: "card", index: clamp(k - 1, 0, this.cards.length - 1) });
			else if (e.key === "ArrowRight" || e.key === "ArrowDown") this.go({ kind: "card", index: clamp(k + 1, 0, this.cards.length - 1) });
			else if (e.key === "Home") this.go({ kind: "card", index: 0 });
			else if (e.key === "End") this.go({ kind: "card", index: this.cards.length - 1 });
			else if (e.key === " ") this.player?.toggle();
			else return;
			e.preventDefault();
		});

		let scrubbing = false;
		const scrub = (e: PointerEvent) => {
			const r = this.graph.getBoundingClientRect();
			const y = e.clientY - r.top + this.graph.scrollTop;
			let best = -1;
			let bd = Infinity;
			this.rowY.forEach((ry, k) => {
				const d = Math.abs(ry - y);
				if (d < bd) {
					bd = d;
					best = k;
				}
			});
			if (best >= 0) this.go({ kind: "card", index: best });
		};
		this.graph.addEventListener("pointerdown", (e) => {
			scrubbing = true;
			this.graph.setPointerCapture(e.pointerId);
			scrub(e);
		});
		this.graph.addEventListener("pointermove", (e) => {
			if (scrubbing) scrub(e);
		});
		this.graph.addEventListener("pointerup", () => (scrubbing = false));
	}

	/** Nearest card along time, preferring the line the camera is on. */
	private nearestCard(x: number): number {
		const k = clamp(Math.round(x / SPACING), 0, this.cards.length - 1);
		return k;
	}

	// ─────────────────────────── side timeline ───────────────────────────

	private renderGraph(): void {
		const rows = this.graphRows;
		rows.empty();
		this.rowY = [];
		const ROW = 36;
		const DAY = 30;
		let y = 4;
		let day = "";
		const n = this.cards.length;
		const maxLane = this.cards.reduce((m, c) => Math.max(m, c.lane), 0);
		const laneX = (l: number) => 14 + l * 14;
		const textX = laneX(maxLane) + 16;
		for (let k = n - 1; k >= 0; k--) {
			const c = this.cards[k];
			if (c.dayLabel !== day) {
				day = c.dayLabel;
				const d = rows.createDiv({ cls: "vh-tt-gday", text: day });
				d.style.top = `${y}px`;
				d.style.paddingLeft = `${textX}px`;
				y += DAY;
			}
			const r = rows.createDiv({ cls: "vh-tt-grow", attr: { "data-index": String(k) } });
			r.style.top = `${y}px`;
			r.style.paddingLeft = `${textX}px`;
			r.createDiv({ cls: "vh-tt-gtime", text: c.isLatest ? "Now" : c.short });
			const removedHere = this.removed.filter((x) => x.card === k).length;
			r.createDiv({ cls: "vh-tt-gmeta", text: c.meta.split("  ·  ")[0] + (removedHere ? `  ·  ${removedHere} removed` : "") });
			this.rowY[k] = y + ROW / 2;
			y += ROW;
		}
		rows.style.height = `${y + 12}px`;

		const ns = "http://www.w3.org/2000/svg";
		const svg = this.graphSvg;
		while (svg.firstChild) svg.removeChild(svg.firstChild);
		svg.setAttribute("width", String(textX));
		svg.setAttribute("height", String(y + 12));
		for (let k = 0; k < n; k++) {
			const c = this.cards[k];
			const p = c.parentCard;
			if (p < 0) continue;
			const x1 = laneX(this.cards[p].lane);
			const y1 = this.rowY[p];
			const x2 = laneX(c.lane);
			const y2 = this.rowY[k];
			const path = document.createElementNS(ns, "path");
			path.setAttribute("d", x1 === x2 ? `M${x1},${y1} L${x2},${y2}` : `M${x1},${y1} C${x1},${y1 - 18} ${x2},${y2 + 22} ${x2},${y2}`);
			path.setAttribute("class", c.isFork ? "vh-gline is-fork" : "vh-gline");
			svg.appendChild(path);
		}
		for (let k = 0; k < n; k++) {
			const c = this.cards[k];
			const dot = document.createElementNS(ns, "circle");
			dot.setAttribute("cx", String(laneX(c.lane)));
			dot.setAttribute("cy", String(this.rowY[k]));
			dot.setAttribute("r", "3.5");
			dot.setAttribute("data-index", String(k));
			dot.setAttribute("class", c.isFork ? "vh-gdot is-fork" : "vh-gdot");
			svg.appendChild(dot);
		}
		this.markGraph();
	}

	private markGraph(): void {
		this.graphRows.querySelectorAll(".vh-tt-grow.is-active").forEach((r) => r.removeClass("is-active"));
		this.graphSvg.querySelectorAll(".vh-gdot.is-active").forEach((d) => d.classList.remove("is-active"));
		if (this.focus.kind !== "card") return;
		const k = this.focus.index;
		const row = this.graphRows.querySelector<HTMLElement>(`.vh-tt-grow[data-index="${k}"]`);
		row?.addClass("is-active");
		this.graphSvg.querySelector(`.vh-gdot[data-index="${k}"]`)?.classList.add("is-active");
		if (row) {
			const g = this.graph;
			const top = row.offsetTop;
			if (top < g.scrollTop + 24 || top > g.scrollTop + g.clientHeight - 56) g.scrollTo({ top: top - g.clientHeight / 2 });
		}
	}
}
