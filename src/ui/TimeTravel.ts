import { buildReplay, ReplayPart, TypingRecording } from "../core/typing";
import type { TimelineVersion } from "../core/timeline";
import { ReplayPlayer } from "./replay";
import { icon as setIcon } from "./icons";

/** One card on the line: a single save, a named version, or an editing session. */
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

/** A passage you wrote and later deleted. */
export interface TravelRemoved {
	key: string;
	/** card at which it was removed */
	card: number;
	text: string;
	words: number;
	title: string;
}

/** How you travel between moments. Reading always happens top-down. */
export type TravelMotion = "1d" | "2d" | "3d";

export interface TravelHost {
	noteName: string;
	getContent(v: TimelineVersion): Promise<string>;
	getTyping(v: TimelineVersion): Promise<TypingRecording | null>;
	replayMode(): "loop" | "once" | "off";
	speed(): number;
	setSpeed(n: number): void;
	skipPauses(): boolean;
	setSkipPauses(b: boolean): void;
	motion(): TravelMotion;
	setMotion(m: TravelMotion): void;
	canRestore(card: TravelCard): boolean;
	onRestore(card: TravelCard): void;
	onPutBack(r: TravelRemoved): void;
	onCopy(text: string): void;
	onClose(card: TravelCard | null): void;
}

// ── the plane: cards lie flat along a diagonal line; branches run on parallel lines ──
const CW = 560;
const CH = 390;
const SPACING = 780;
const LANE = 640;
const BAND = 60;
const THETA = (26 * Math.PI) / 180;
const T = { x: Math.cos(THETA), y: Math.sin(THETA) };
const N = { x: Math.sin(THETA), y: -Math.cos(THETA) };
// ── the layer of deletions, beneath the plane ──
const DZ = 1100;
const DW = 440;
const DH = 300;
const DGX = 60;
const DGY = 70;
const SPEEDS = [1, 1.5, 2, 4, 8];

interface Cam {
	x: number;
	y: number;
	/** how far down the camera has gone (DZ = the deletions layer) */
	z: number;
	zoom: number;
	tilt: number;
	yaw: number;
}

interface Flight {
	from: Cam;
	to: Cam;
	diveFrom: number;
	diveTo: number;
	start: number;
	dur: number;
	/** how far the camera pulls back mid-flight (0–1) */
	lift: number;
	/** how far it tilts mid-flight (deg) */
	tiltLift: number;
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
	private motionBtns = new Map<TravelMotion, HTMLElement>();
	private delBtn: HTMLElement;
	private graph: HTMLElement;
	private graphSvg: SVGSVGElement;
	private graphRows: HTMLElement;

	private cards: TravelCard[] = [];
	private removed: TravelRemoved[] = [];
	private cardEls = new Map<number, CardEl>();
	private delEls = new Map<string, CardEl>();
	private content = new Map<string, string>();
	private loading = new Set<string>();

	private focus = 0;
	private cam: Cam = { x: 0, y: 0, z: 0, zoom: 1, tilt: 0, yaw: 0 };
	private dive = 0;
	private diveTarget = 0;
	private delOrigin = { x: 0, y: 0 };
	private delFocus: string | null = null;
	private flight: Flight | null = null;
	private tunnelOn = false;
	private drag: { x: number; y: number; cam: Cam; last: number; lastT: number; vel: number; moved: boolean; onCard: boolean } | null = null;
	private wheelTimer = 0;
	private wheeling = false;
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

		this.viewport = this.el.createDiv({ cls: "vh-tt-viewport" });
		this.scene = this.viewport.createDiv({ cls: "vh-tt-scene" });
		this.floor = this.scene.createDiv({ cls: "vh-tt-floor" });
		this.bands = this.scene.createDiv({ cls: "vh-tt-bands" });
		this.viewport.createDiv({ cls: "vh-tt-vignette" });

		const bar = this.el.createDiv({ cls: "vh-tt-bar" });
		const back = bar.createDiv({ cls: "vh-tt-back", attr: { role: "button", "aria-label": "Back to history  (Esc)" } });
		setIcon(back.createSpan({ cls: "vh-tt-back-icon" }), "arrow-left");
		back.createSpan({ text: "History" });
		back.addEventListener("click", () => this.close());
		bar.createDiv({ cls: "vh-tt-name", text: host.noteName });
		this.hint = bar.createDiv({ cls: "vh-tt-hint", text: "Scroll to move through time" });
		this.delBtn = bar.createDiv({ cls: "vh-tt-delbtn", attr: { role: "button", "aria-label": "Everything you wrote and later deleted" } });
		this.delBtn.addEventListener("click", () => this.toggleDeletions());
		const motions = bar.createDiv({ cls: "vh-tt-views", attr: { role: "tablist", "aria-label": "How to travel between moments" } });
		for (const [m, tip] of [
			["1d", "Travel through the moments in between"],
			["2d", "Slide across the plane"],
			["3d", "Rise over the plane to see where you're going"],
		] as [TravelMotion, string][]) {
			const b = motions.createDiv({ cls: "vh-tt-viewbtn", text: m.toUpperCase(), attr: { role: "tab", "aria-label": tip } });
			b.addEventListener("click", () => {
				this.host.setMotion(m);
				this.markMotion();
			});
			this.motionBtns.set(m, b);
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
			if (!this.flight && !this.drag && !this.tunnelOn) this.cam = this.restingCam();
			this.layout();
		});
		this.resize.observe(this.el);
	}

	// ─────────────────────────── lifecycle ───────────────────────────

	open(cards: TravelCard[], removed: TravelRemoved[], index: number): void {
		this.cards = cards;
		this.removed = removed;
		this.focus = clamp(index, 0, cards.length - 1);
		this.markMotion();
		this.markDelBtn();
		this.el.addClass("is-open");
		this.el.focus({ preventScroll: true });
		this.renderGraph();
		const to = this.readCam(this.focus);
		if (reduceMotion()) {
			this.cam = to;
			this.layout();
			this.arrived();
			return;
		}
		// come down onto the plane at an angle, and settle top-down on the moment
		this.cam = { ...to, zoom: to.zoom * 0.32, tilt: 46, yaw: -8 };
		this.fly(to, { dur: 1050, ease: easeInOut });
	}

	update(cards: TravelCard[], removed: TravelRemoved[]): void {
		const followLatest = this.focus === this.cards.length - 1;
		const key = this.cards[this.focus]?.key;
		this.cards = cards;
		this.removed = removed;
		for (const [i, c] of this.cardEls) {
			if (!cards[i] || c.key !== cardKey(cards[i])) {
				c.el.remove();
				c.shadow.remove();
				this.cardEls.delete(i);
			}
		}
		for (const [k, d] of this.delEls) {
			if (!removed.some((r) => r.key === k)) {
				d.el.remove();
				d.shadow.remove();
				this.delEls.delete(k);
			}
		}
		let idx = followLatest ? cards.length - 1 : cards.findIndex((c) => c.key === key);
		if (idx < 0) idx = Math.min(this.focus, cards.length - 1);
		if (idx !== this.focus) this.stopReplay();
		this.focus = idx;
		if (!removed.length && this.diveTarget) this.toggleDeletions();
		this.markDelBtn();
		this.bandsFor = "";
		this.renderGraph();
		if (!this.flight && !this.drag && !this.tunnelOn) this.cam = this.restingCam();
		this.layout();
	}

	close(): void {
		if (this.closing) return;
		this.closing = true;
		const card = this.cards[this.focus] ?? null;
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

	// ─────────────────────────── geometry ───────────────────────────

	private sideWidth(): number {
		return this.el.parentElement?.hasClass("is-narrow") ? 0 : 264;
	}

	private viewSize(): { W: number; H: number } {
		return { W: this.viewport.clientWidth - this.sideWidth(), H: this.viewport.clientHeight };
	}

	private cardPos(k: number): { x: number; y: number } {
		const lane = this.cards[k]?.lane ?? 0;
		return { x: k * SPACING * T.x + lane * LANE * N.x, y: k * SPACING * T.y + lane * LANE * N.y };
	}

	/** Reading zoom: the card at its natural size (never larger, so text stays sharp). */
	private readZoom(): number {
		const { W, H } = this.viewSize();
		if (!W || !H) return 1;
		return Math.min(1, (W * 0.6) / CW, (H * 0.7) / CH);
	}

	private readCam(k: number): Cam {
		const p = this.cardPos(k);
		return { x: p.x, y: p.y, z: 0, zoom: this.readZoom(), tilt: 0, yaw: 0 };
	}

	private delCols(): number {
		const { W } = this.viewSize();
		const fit = W > 1000 ? 3 : W > 640 ? 2 : 1;
		return Math.max(1, Math.min(fit, this.removed.length));
	}

	private delPos(i: number): { x: number; y: number } {
		const cols = this.delCols();
		const col = i % cols;
		const row = Math.floor(i / cols);
		return {
			x: this.delOrigin.x + (col - (cols - 1) / 2) * (DW + DGX),
			y: this.delOrigin.y + row * (DH + DGY),
		};
	}

	private delZoom(): number {
		const { W, H } = this.viewSize();
		const cols = this.delCols();
		return Math.min(1, (W * 0.92) / (cols * DW + (cols - 1) * DGX), (H * 0.82) / (DH * 1.6 + DGY));
	}

	private delCam(i: number): Cam {
		const p = this.delPos(i);
		const rows = Math.ceil(this.removed.length / this.delCols());
		const { H } = this.viewSize();
		const z = this.delZoom();
		// keep the first row near the top and the last row near the bottom
		const first = this.delPos(0).y - DH / 2 + H / (2 * z) - 70 / z;
		const last = this.delPos((rows - 1) * this.delCols()).y + DH / 2 - H / (2 * z) + 40 / z;
		return { x: this.delOrigin.x, y: clamp(p.y, first, Math.max(first, last)), z: DZ, zoom: z, tilt: 0, yaw: 0 };
	}

	private restingCam(): Cam {
		if (this.diveTarget) {
			const i = Math.max(0, this.removed.findIndex((r) => r.key === this.delFocus));
			return this.delCam(i);
		}
		return this.readCam(this.focus);
	}

	// ─────────────────────────── travel ───────────────────────────

	private fly(to: Cam, o: { dur: number; lift?: number; tiltLift?: number; ease?: (t: number) => number; diveTo?: number }): void {
		const diveTo = o.diveTo ?? this.diveTarget;
		if (reduceMotion()) {
			this.cam = to;
			this.dive = diveTo;
			this.flight = null;
			this.layout();
			this.arrived();
			return;
		}
		this.flight = {
			from: { ...this.cam },
			to,
			diveFrom: this.dive,
			diveTo,
			start: performance.now(),
			dur: o.dur,
			lift: o.lift ?? 0,
			tiltLift: o.tiltLift ?? 0,
			ease: o.ease ?? easeInOut,
		};
		this.kick();
	}

	/** Go to a moment, the way you've chosen to travel (1D, 2D or 3D). */
	go(k: number, how: TravelMotion | "glide" = this.host.motion()): void {
		k = clamp(k, 0, this.cards.length - 1);
		this.noteInteraction();
		if (this.diveTarget) this.leaveDeletions(false);
		const to = this.readCam(k);
		const changed = k !== this.focus;
		if (!changed && !this.flight && !this.drag && Math.hypot(this.cam.x - to.x, this.cam.y - to.y) < 1 && this.dive === 0) return;
		if (changed) this.stopReplay();
		const fromK = this.focus;
		this.focus = k;
		this.markFocus();
		this.markGraph();
		const dist = Math.hypot(to.x - this.cam.x, to.y - this.cam.y) / SPACING;
		if (how === "glide" || dist < 0.05) {
			this.fly(to, { dur: 320, ease: easeOut });
			return;
		}
		if (how === "1d" && changed && !reduceMotion()) {
			this.tunnel(fromK, k);
			return;
		}
		const long = dist > 1.4;
		if (how === "2d") {
			// stay top-down; pull back a little for longer trips so you see what you pass
			this.fly(to, { dur: long ? clamp(560 + dist * 70, 560, 1200) : 460, lift: long ? clamp(0.2 + dist * 0.05, 0, 0.6) : 0.06 });
		} else {
			// 3D: rise at an angle over the plane, travel, and come back down top-down
			this.fly(to, {
				dur: long ? clamp(680 + dist * 90, 680, 1450) : 600,
				lift: long ? clamp(0.3 + dist * 0.06, 0, 0.72) : 0.2,
				tiltLift: long ? clamp(26 + dist * 4, 26, 48) : 20,
			});
		}
	}

	/**
	 * 1D: you hold the frame you're reading in, and drive straight through the
	 * moments in between — each one comes at you and passes through — until the
	 * one you asked for settles into the frame.
	 */
	private tunnel(fromK: number, toK: number): void {
		this.tunnelOn = true;
		this.el.addClass("is-tunneling");
		const dir = Math.sign(toK - fromK);
		const between: number[] = [];
		for (let k = fromK + dir; k !== toK; k += dir) between.push(k);
		const keep = 9;
		const picks = between.length <= keep ? between : Array.from({ length: keep }, (_, i) => between[Math.round(((i + 0.5) * between.length) / keep - 0.5)]);
		const seq = [fromK, ...picks, toK];

		const z = this.readZoom();
		const w = CW * z;
		const h = CH * z;
		const { W, H } = this.viewSize();
		const ov = this.el.createDiv({ cls: "vh-tt-tunnel" });
		ov.style.right = `${this.sideWidth()}px`;
		ov.style.perspectiveOrigin = `${W / 2}px ${H / 2}px`;
		const planes = seq.map((k) => {
			const card = this.cards[k];
			const p = ov.createDiv({ cls: "vh-tt-tplane" });
			p.style.width = `${CW}px`;
			p.style.height = `${CH}px`;
			const head = p.createDiv({ cls: "vh-tt-chead" });
			head.createDiv({ cls: "vh-tt-ctime", text: card.isLatest ? "Now" : card.title });
			head.createDiv({ cls: "vh-tt-cmeta", text: card.meta.split("  ·  ")[0] });
			p.createDiv({ cls: "vh-tt-cbody", text: (this.versionText(card) ?? "").slice(0, 900) });
			return p;
		});
		// the frame you're holding on to while the moments pass through it
		const frame = ov.createDiv({ cls: "vh-tt-tframe" });
		frame.style.width = `${w}px`;
		frame.style.height = `${h}px`;
		for (const k of seq) this.ensureContent(this.cards[k]);

		const steps = seq.length - 1;
		const dur = clamp(420 + steps * 120, 520, 1500);
		const start = performance.now();
		const GAP = 620;
		const tick = (now: number) => {
			const t = clamp((now - start) / dur, 0, 1);
			const u = easeInOut(t) * steps;
			planes.forEach((p, i) => {
				const d = i - u; // >0 ahead of you, <0 already passed
				const zz = -d * GAP;
				const rot = d * 9 * (dir || 1);
				const op = d >= 0 ? clamp(1.15 - d * 0.28, 0, 1) : clamp(1 + d * 2.2, 0, 1);
				p.style.transform = `translate(-50%, -50%) translateZ(${zz.toFixed(1)}px) rotateZ(${rot.toFixed(2)}deg) scale(${z.toFixed(4)})`;
				p.style.opacity = op.toFixed(3);
				p.style.zIndex = String(1000 - Math.round(d * 10));
			});
			if (t < 1) {
				requestAnimationFrame(tick);
				return;
			}
			// you've arrived: the plane is back, already centred on the destination
			this.cam = this.readCam(toK);
			this.flight = null;
			this.layout();
			this.el.removeClass("is-tunneling");
			ov.addClass("is-done");
			window.setTimeout(() => ov.remove(), 220);
			this.tunnelOn = false;
			this.arrived();
		};
		requestAnimationFrame(tick);
	}

	// ─────────────────────────── deletions ───────────────────────────

	private markDelBtn(): void {
		const n = this.removed.length;
		this.delBtn.toggleClass("is-hidden", n === 0);
		this.delBtn.empty();
		setIcon(this.delBtn.createSpan({ cls: "vh-tt-delicon" }), "layers");
		this.delBtn.createSpan({ text: this.diveTarget ? "Back to the plane" : `Deleted · ${n}` });
		this.delBtn.toggleClass("is-active", !!this.diveTarget);
	}

	/** Tilt the plane away and go down to the layer of everything you deleted — or come back up. */
	toggleDeletions(): void {
		if (this.diveTarget) this.leaveDeletions(true);
		else this.enterDeletions();
	}

	private enterDeletions(): void {
		if (!this.removed.length) return;
		this.noteInteraction();
		this.stopReplay();
		this.diveTarget = 1;
		this.delOrigin = this.cardPos(this.focus);
		this.delFocus = this.removed[0]?.key ?? null;
		this.markDelBtn();
		this.el.addClass("is-deletions");
		this.fly(this.delCam(0), { dur: 1100, lift: 0.18, tiltLift: 48, diveTo: 1 });
	}

	private leaveDeletions(animate: boolean): void {
		this.diveTarget = 0;
		this.delFocus = null;
		this.markDelBtn();
		this.el.removeClass("is-deletions");
		if (animate) this.fly(this.readCam(this.focus), { dur: 1000, lift: 0.18, tiltLift: 48, diveTo: 0 });
	}

	private focusDeletion(key: string): void {
		this.delFocus = key;
		const i = this.removed.findIndex((r) => r.key === key);
		for (const [k, d] of this.delEls) d.el.toggleClass("is-focus", k === key);
		if (i >= 0) this.fly(this.delCam(i), { dur: 420, ease: easeOut, diveTo: 1 });
	}

	// ─────────────────────────── frame loop ───────────────────────────

	private noteInteraction(): void {
		if (this.interacted) return;
		this.interacted = true;
		this.hint.addClass("is-gone");
	}

	private markMotion(): void {
		for (const [m, b] of this.motionBtns) b.toggleClass("is-active", m === this.host.motion());
	}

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
				z: lerp(f.from.z, f.to.z, e),
				zoom: lerp(f.from.zoom, f.to.zoom, e) * (1 - f.lift * m),
				tilt: lerp(f.from.tilt, f.to.tilt, e) + f.tiltLift * m,
				yaw: lerp(f.from.yaw, f.to.yaw, e) - (f.tiltLift ? 6 * m : 0),
			};
			this.dive = lerp(f.diveFrom, f.diveTo, e);
			if (t >= 1) {
				this.cam = { ...f.to };
				this.dive = f.diveTo;
				this.flight = null;
			}
		}
		this.layout();
		if (f && !this.flight) this.arrived();
		if (this.flight) this.raf = requestAnimationFrame((t) => this.frame(t));
	}

	private layout(): void {
		const { W: Wv, H } = this.viewSize();
		if (!Wv || !H || !this.cards.length) return;
		const c = this.cam;
		const depth = clamp(c.tilt / 50, 0, 1);
		const cx = Wv / 2;
		const cy = H * (0.5 + depth * 0.05);
		this.viewport.style.perspectiveOrigin = `${cx}px ${cy}px`;
		this.viewport.style.setProperty("--vh-depth", Math.max(depth, this.dive).toFixed(3));
		this.scene.style.transform =
			`translate3d(${cx.toFixed(1)}px, ${cy.toFixed(1)}px, 0) scale(${c.zoom.toFixed(4)}) ` +
			`rotateX(${c.tilt.toFixed(3)}deg) rotateZ(${c.yaw.toFixed(3)}deg) translate3d(${(-c.x).toFixed(1)}px, ${(-c.y).toFixed(1)}px, ${c.z.toFixed(1)}px)`;
		this.floor.style.transform = `translate3d(${(c.x - 3000).toFixed(1)}px, ${(c.y - 3000).toFixed(1)}px, ${(-c.z - 2).toFixed(1)}px)`;
		this.floor.style.backgroundPosition = `${(-c.x).toFixed(1)}px ${(-c.y).toFixed(1)}px`;
		const plane = 1 - this.dive;
		this.bands.style.opacity = plane.toFixed(3);

		// the plane
		const centre = (c.x * T.x + c.y * T.y) / SPACING;
		const reach = plane < 0.02 ? -1 : clamp(Math.ceil(2.4 * (this.readZoom() / Math.max(0.05, c.zoom))), 2, 16);
		const lo = reach < 0 ? 1 : Math.max(0, Math.floor(centre - reach));
		const hi = reach < 0 ? 0 : Math.min(this.cards.length - 1, Math.ceil(centre + reach));
		if (reach >= 0) this.syncBands(lo, hi);
		for (const [i, ce] of this.cardEls) {
			if (i < lo || i > hi) {
				ce.el.remove();
				ce.shadow.remove();
				this.cardEls.delete(i);
			}
		}
		for (let k = lo; k <= hi; k++) {
			const ce = this.cardEls.get(k) ?? this.makeCard(k);
			this.place(ce, this.cardPos(k), 0, CW, CH, k === this.focus, Math.abs(k - centre), depth, plane);
		}

		// the deletions layer
		const showDel = this.dive > 0.001 || this.diveTarget > 0;
		if (!showDel) {
			for (const d of this.delEls.values()) {
				d.el.remove();
				d.shadow.remove();
			}
			this.delEls.clear();
			return;
		}
		this.removed.forEach((r, i) => {
			const de = this.delEls.get(r.key) ?? this.makeDeletion(r);
			const p = this.delPos(i);
			de.el.style.transform = `translate3d(${(p.x - DW / 2).toFixed(1)}px, ${(p.y - DH / 2).toFixed(1)}px, ${-DZ}px)`;
			de.el.style.opacity = this.dive.toFixed(3);
			de.shadow.style.transform = `translate3d(${(p.x - DW / 2 + 6).toFixed(1)}px, ${(p.y - DH / 2 + 10).toFixed(1)}px, ${-DZ - 1}px)`;
			de.shadow.style.opacity = (this.dive * 0.8).toFixed(3);
		});
	}

	/** Cards lie flat on the plane; the one you're reading is clear, the rest recede. */
	private place(ce: CardEl, p: { x: number; y: number }, z: number, w: number, h: number, focused: boolean, dist: number, depth: number, plane: number): void {
		ce.el.style.transform = `translate3d(${(p.x - w / 2).toFixed(1)}px, ${(p.y - h / 2).toFixed(1)}px, ${(z + (focused ? 3 : 1)).toFixed(1)}px)`;
		const far = clamp(1.15 - dist * 0.17, 0.15, 1);
		const op = (focused ? 1 : lerp(clamp(0.5 - (dist - 1) * 0.15, 0.12, 0.5), far, depth)) * plane;
		ce.el.style.opacity = op.toFixed(3);
		ce.el.style.visibility = op < 0.005 ? "hidden" : "";
		ce.shadow.style.transform = `translate3d(${(p.x - w / 2 + 6).toFixed(1)}px, ${(p.y - h / 2 + 10).toFixed(1)}px, ${z.toFixed(1)}px)`;
		ce.shadow.style.opacity = (op * (0.6 + 0.4 * depth)).toFixed(3);
	}

	private seg(cls: string, ax: number, ay: number, bx: number, by: number, thick: number): HTMLElement {
		const d = this.bands.createDiv({ cls });
		const len = Math.hypot(bx - ax, by - ay);
		const ang = Math.atan2(by - ay, bx - ax);
		d.style.width = `${len.toFixed(1)}px`;
		d.style.height = `${thick}px`;
		d.style.borderRadius = `${thick / 2}px`;
		d.style.transform = `translate3d(${ax.toFixed(1)}px, ${(ay - thick / 2).toFixed(1)}px, 0) rotate(${ang.toFixed(5)}rad)`;
		return d;
	}

	/** The coloured line each run of moments sits on, the bends where branches leave it, and the "now" crossing. */
	private syncBands(lo: number, hi: number): void {
		const sig = `${lo}:${hi}:${this.cards.length}`;
		if (sig === this.bandsFor) return;
		this.bandsFor = sig;
		this.bands.empty();
		const lanes = new Map<number, { a: number; z: number }>();
		this.cards.forEach((c, k) => {
			const l = lanes.get(c.lane);
			if (!l) lanes.set(c.lane, { a: k, z: k });
			else l.z = k;
		});
		const at = (k: number, lane: number, along = 0) => ({
			x: (k * SPACING + along) * T.x + lane * LANE * N.x,
			y: (k * SPACING + along) * T.y + lane * LANE * N.y,
		});
		for (const [lane, { a, z }] of lanes) {
			const from = Math.max(a, lo - 1);
			const to = Math.min(z, hi + 1);
			if (to < from) continue;
			const p0 = at(from, lane, from === a ? -CW * 0.35 : -SPACING);
			const p1 = at(to, lane, to === z ? (lane === 0 ? SPACING * 0.62 : CW * 0.35) : SPACING);
			this.seg(lane === 0 ? "vh-tt-band" : "vh-tt-band is-branch", p0.x, p0.y, p1.x, p1.y, BAND);
		}
		this.cards.forEach((c, k) => {
			const p = c.parentCard;
			if (p < 0 || this.cards[p].lane === c.lane || k < lo - 2 || p > hi + 2) return;
			const pl = this.cards[p].lane;
			const a0 = at(p, pl);
			const a1 = at(p, c.lane);
			const a2 = at(k, c.lane, -CW * 0.35);
			this.seg("vh-tt-band is-branch", a0.x, a0.y, a1.x, a1.y, BAND);
			this.seg("vh-tt-band is-branch", a1.x, a1.y, a2.x, a2.y, BAND);
		});
		const last = this.cards.length - 1;
		if (last >= lo - 2 && last <= hi + 2) {
			const maxLane = this.cards.reduce((m, c) => Math.max(m, c.lane), 0);
			const s0 = at(last, -0.9, SPACING * 0.5);
			const s1 = at(last, maxLane + 0.8, SPACING * 0.5);
			this.seg("vh-tt-now", s0.x, s0.y, s1.x, s1.y, 84);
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
		if (this.focus === k) this.decorateFocus(ce, card);
		return ce;
	}

	/** A deleted passage you can read, put back, copy — or drag straight into a note. */
	private makeDeletion(r: TravelRemoved): CardEl {
		const shadow = this.scene.createDiv({ cls: "vh-tt-shadow" });
		shadow.style.width = `${DW}px`;
		shadow.style.height = `${DH}px`;
		const el = this.scene.createDiv({ cls: "vh-tt-card is-deleted", attr: { "data-del": r.key, draggable: "true" } });
		el.style.width = `${DW}px`;
		el.style.height = `${DH}px`;
		el.toggleClass("is-focus", r.key === this.delFocus);
		const head = el.createDiv({ cls: "vh-tt-chead" });
		head.createDiv({ cls: "vh-tt-ctime", text: r.title });
		head.createDiv({ cls: "vh-tt-cmeta", text: `${r.words} words` });
		const ctl = head.createDiv({ cls: "vh-tt-cctl" });
		this.ctlButton(ctl, "copy", "Copy", () => this.host.onCopy(r.text));
		const put = ctl.createDiv({ cls: "vh-tt-crestore", text: "Put back", attr: { role: "button" } });
		put.addEventListener("click", (e) => {
			e.stopPropagation();
			this.host.onPutBack(r);
		});
		const body = el.createDiv({ cls: "vh-tt-cbody", text: r.text });
		el.addEventListener("dragstart", (e) => {
			e.dataTransfer?.setData("text/plain", r.text);
			if (e.dataTransfer) e.dataTransfer.effectAllowed = "copy";
		});
		const de: CardEl = { el, shadow, body, key: r.key };
		this.delEls.set(r.key, de);
		return de;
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
		if (!ce.body.hasClass("is-replaying")) ce.body.setText(this.focus === k ? text : text.slice(0, 3000));
	}

	private markFocus(): void {
		for (const [k, ce] of this.cardEls) {
			const on = this.focus === k;
			ce.el.toggleClass("is-focus", on);
			if (on) this.decorateFocus(ce, this.cards[k]);
			else this.undecorate(ce);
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
			this.stopReplay();
			void this.startReplay(this.focus);
		});
	}

	// ─────────────────────────── arriving & replay ───────────────────────────

	private arrived(): void {
		if (this.diveTarget) return;
		this.markFocus();
		const k = this.focus;
		const ce = this.cardEls.get(k);
		if (ce) {
			this.fill(k, ce);
			if (!this.player) {
				ce.el.removeClass("is-arriving");
				void ce.el.offsetWidth;
				ce.el.addClass("is-arriving");
			}
		}
		for (let i = k - 2; i <= k + 2; i++) if (this.cards[i]) this.ensureContent(this.cards[i]);
		window.setTimeout(() => {
			if (this.focus === k && !this.flight && !this.drag && !this.tunnelOn && !this.diveTarget) void this.startReplay(k);
		}, reduceMotion() ? 0 : 240);
	}

	private async startReplay(k: number): Promise<void> {
		const card = this.cards[k];
		if (!card || this.player || !card.versions.some((v) => v.typing)) return;
		const token = ++this.replayToken;
		try {
			const start = card.before ? await this.host.getContent(card.before) : "";
			const parts: ReplayPart[] = [];
			for (const v of card.versions) parts.push({ rec: v.typing ? await this.host.getTyping(v) : null, text: await this.host.getContent(v) });
			if (token !== this.replayToken || this.focus !== k || this.player) return;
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

	private along(x: number, y: number): number {
		return (x * T.x + y * T.y) / SPACING;
	}

	/** Slide the camera along the line of time by `ds` world px (resisting past the ends). */
	private slide(ds: number): void {
		const base = this.along(this.cam.x, this.cam.y) * SPACING;
		const max = (this.cards.length - 1) * SPACING;
		let a = base + ds;
		if (a < 0) a = base < 0 ? base + ds * 0.3 : a * 0.3;
		if (a > max) a = base > max ? base + ds * 0.3 : max + (a - max) * 0.3;
		this.cam.x += (a - base) * T.x;
		this.cam.y += (a - base) * T.y;
		// as you pass a moment, it becomes the one you'd land on
		const near = clamp(Math.round(a / SPACING), 0, this.cards.length - 1);
		if (near !== this.focus) {
			this.stopReplay();
			this.focus = near;
			this.markFocus();
			this.markGraph();
		}
	}

	private bindInput(): void {
		const vp = this.viewport;
		vp.addEventListener("pointerdown", (e) => {
			if (e.button !== 0 || this.tunnelOn) return;
			const t = e.target as HTMLElement;
			const keep = !!t.closest(".vh-tt-card.is-focus .vh-tt-cbody, .vh-tt-cctl, .vh-tt-copts, .vh-tt-card.is-deleted");
			this.drag = { x: e.clientX, y: e.clientY, cam: { ...this.cam }, last: 0, lastT: performance.now(), vel: 0, moved: false, onCard: keep };
			if (!keep) vp.setPointerCapture(e.pointerId);
		});
		vp.addEventListener("pointermove", (e) => {
			const d = this.drag;
			if (!d || d.onCard) return;
			const dx = e.clientX - d.x;
			const dy = e.clientY - d.y;
			if (!d.moved && Math.hypot(dx, dy) > 5) {
				d.moved = true;
				this.flight = null;
				this.el.addClass("is-dragging");
				this.noteInteraction();
			}
			if (!d.moved) return;
			const now = performance.now();
			const zoom = Math.max(0.15, this.cam.zoom);
			if (this.diveTarget) {
				this.cam.y = d.cam.y - dy / zoom;
				this.layout();
				return;
			}
			const s = (dx * T.x + dy * T.y) / zoom;
			this.cam = { ...d.cam };
			this.slide(-s);
			const a = this.along(this.cam.x, this.cam.y) * SPACING;
			const dt = Math.max(1, now - d.lastT);
			d.vel = 0.7 * d.vel + 0.3 * ((a - d.last) / dt) * 1000;
			d.last = a;
			d.lastT = now;
			this.layout();
		});
		const end = (e: PointerEvent) => {
			const d = this.drag;
			if (!d) return;
			this.drag = null;
			this.el.removeClass("is-dragging");
			if (d.onCard) {
				const del = (e.target as HTMLElement).closest<HTMLElement>(".vh-tt-card.is-deleted");
				if (del?.dataset.del && !(e.target as HTMLElement).closest(".vh-tt-cctl")) this.focusDeletion(del.dataset.del);
				return;
			}
			if (this.diveTarget) {
				this.settleDeletions();
				return;
			}
			if (!d.moved) {
				const card = (e.target as HTMLElement).closest<HTMLElement>(".vh-tt-card");
				if (card?.dataset.index) this.go(Number(card.dataset.index));
				return;
			}
			const a = this.along(this.cam.x, this.cam.y) * SPACING + clamp(d.vel, -5000, 5000) * 0.16;
			this.go(clamp(Math.round(a / SPACING), 0, this.cards.length - 1), "glide");
		};
		vp.addEventListener("pointerup", end);
		vp.addEventListener("pointercancel", end);

		// scrolling moves you across the plane and locks onto the nearest moment when you stop
		this.el.addEventListener(
			"wheel",
			(e) => {
				const t = e.target as HTMLElement;
				if (t.closest(".vh-tt-graph") || this.tunnelOn) return;
				const dyRaw = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
				// over the card you're reading, scroll its text first, then keep going to the next moment
				const body = this.wheeling ? null : t.closest<HTMLElement>(".vh-tt-card.is-focus .vh-tt-cbody, .vh-tt-card.is-deleted .vh-tt-cbody");
				if (body) {
					const canDown = body.scrollTop + body.clientHeight < body.scrollHeight - 1;
					const canUp = body.scrollTop > 0;
					if ((dyRaw > 0 && canDown) || (dyRaw < 0 && canUp)) return;
				}
				e.preventDefault();
				this.noteInteraction();
				this.flight = null;
				this.wheeling = true;
				const zoom = Math.max(0.15, this.cam.zoom);
				if (this.diveTarget) {
					this.cam.y += (dyRaw * 1.2) / zoom;
					this.layout();
					window.clearTimeout(this.wheelTimer);
					this.wheelTimer = window.setTimeout(() => {
						this.wheeling = false;
						this.settleDeletions();
					}, 160);
					return;
				}
				this.slide((dyRaw * 1.5) / zoom);
				this.layout();
				window.clearTimeout(this.wheelTimer);
				this.wheelTimer = window.setTimeout(() => {
					this.wheeling = false;
					this.go(this.focus, "glide");
				}, 140);
			},
			{ passive: false }
		);

		this.el.addEventListener("keydown", (e) => {
			if (e.key === "Escape") {
				if (this.diveTarget) this.toggleDeletions();
				else this.close();
			} else if (this.diveTarget) {
				const i = Math.max(0, this.removed.findIndex((r) => r.key === this.delFocus));
				const cols = this.delCols();
				const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : e.key === "ArrowDown" ? cols : e.key === "ArrowUp" ? -cols : 0;
				if (!step) return;
				const n = clamp(i + step, 0, this.removed.length - 1);
				this.focusDeletion(this.removed[n].key);
			} else if (e.key === "ArrowLeft" || e.key === "ArrowUp") this.go(this.focus - 1);
			else if (e.key === "ArrowRight" || e.key === "ArrowDown") this.go(this.focus + 1);
			else if (e.key === "Home") this.go(0);
			else if (e.key === "End") this.go(this.cards.length - 1);
			else if (e.key === " ") this.player?.toggle();
			else if (e.key === "d") this.toggleDeletions();
			else return;
			e.preventDefault();
		});

		let scrubbing = false;
		const nearestRow = (e: PointerEvent) => {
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
			return best;
		};
		this.graph.addEventListener("pointerdown", (e) => {
			scrubbing = true;
			this.graph.setPointerCapture(e.pointerId);
			const k = nearestRow(e);
			if (k >= 0) this.go(k);
		});
		this.graph.addEventListener("pointermove", (e) => {
			if (!scrubbing || this.tunnelOn) return;
			const k = nearestRow(e);
			if (k >= 0 && k !== this.focus) this.go(k, "glide");
		});
		this.graph.addEventListener("pointerup", () => (scrubbing = false));
	}

	/** In the deletions layer, settle on the nearest row. */
	private settleDeletions(): void {
		const cols = this.delCols();
		let best = 0;
		let bd = Infinity;
		this.removed.forEach((_, i) => {
			if (i % cols) return;
			const d = Math.abs(this.delPos(i).y - this.cam.y);
			if (d < bd) {
				bd = d;
				best = i;
			}
		});
		this.fly(this.delCam(best), { dur: 320, ease: easeOut, diveTo: 1 });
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
			r.createDiv({ cls: "vh-tt-gmeta", text: c.meta.split("  ·  ")[0] });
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
		const k = this.focus;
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
