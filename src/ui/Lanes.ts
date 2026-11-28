import { moment } from "obsidian";
import { buildReplay, ReplayPart, TypingRecording } from "../core/typing";
import type { TimelineVersion } from "../core/timeline";
import { ReplayPlayer } from "./replay";
import { icon as setIcon } from "./icons";

/** One card on a lane: a single save, a named version, or an editing session. */
export interface LaneCard {
	key: string;
	/** versions in this card, oldest → newest (the card shows the last one) */
	versions: TimelineVersion[];
	/** the version this card grew from, or null */
	before: TimelineVersion | null;
	/** index of the card that contains `before`, or -1 */
	parentCard: number;
	title: string;
	meta: string;
	lane: number;
	isFork: boolean;
	isLatest: boolean;
}

export interface LaneMoment {
	card: LaneCard;
	text: string;
	time: number;
	/** an exact instant from the typing replay, rather than a saved version */
	exact: boolean;
}

export interface LanesHost {
	getContent(v: TimelineVersion): Promise<string>;
	getTyping(v: TimelineVersion): Promise<TypingRecording | null>;
	replayMode(): "loop" | "once" | "off";
	speed(): number;
	setSpeed(n: number): void;
	skipPauses(): boolean;
	canRestore(card: LaneCard): boolean;
	onRestore(card: LaneCard): void;
	onOpenMoment(m: LaneMoment): void;
}

// the canvas: time runs left → right, each branch is its own lane above the one it came from
const CW = 400;
const CH = 270;
const SPACING = 500;
const LANE = 360;
const BAND = 46;
const MIN_Z = 0.2;
const MAX_Z = 1;
const EXPAND_AT = 0.92;
const SPEEDS = [1, 1.5, 2, 4, 8];

interface Pt {
	x: number;
	y: number;
}

interface Move {
	pts: Pt[];
	lens: number[];
	total: number;
	z0: number;
	z1: number;
	start: number;
	dur: number;
	bump: number;
	then?: () => void;
}

interface CardEl {
	el: HTMLElement;
	body: HTMLElement;
	key: string;
}

const reduceMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const cardKey = (c: LaneCard) => c.versions[c.versions.length - 1].id;

/**
 * Lanes: the version history as a canvas. Pan it like any canvas (trackpad,
 * drag, scroll); it settles on the nearest moment. Pinch in (or double-click)
 * to open that moment and read it, with its typing on a slider; pinch out to
 * roam again.
 */
export class Lanes {
	readonly el: HTMLElement;
	private viewport: HTMLElement;
	private scene: HTMLElement;
	private bands: HTMLElement;
	private cards: LaneCard[] = [];
	private els = new Map<number, CardEl>();
	private content = new Map<string, string>();
	private loading = new Set<string>();
	private cam = { x: 0, y: 0, zoom: 0.6 };
	private roamZoom = 0.6;
	private focus = 0;
	private expanded = false;
	private move: Move | null = null;
	private raf = 0;
	private settleTimer = 0;
	private drag: { x: number; y: number; cx: number; cy: number; moved: boolean; t: number; vx: number; vy: number; card: number } | null = null;
	private bandsFor = "";
	private player: ReplayPlayer | null = null;
	private replayToken = 0;
	private scrubbing = false;
	private resize: ResizeObserver;

	constructor(parent: HTMLElement, private host: LanesHost) {
		this.el = parent.createDiv({ cls: "vh-lanes-view", attr: { tabindex: "-1" } });
		this.viewport = this.el.createDiv({ cls: "vh-lanes-viewport" });
		this.scene = this.viewport.createDiv({ cls: "vh-lanes-scene" });
		this.bands = this.scene.createDiv({ cls: "vh-lanes-bands" });
		const zoom = this.el.createDiv({ cls: "vh-lanes-zoom" });
		const out = zoom.createDiv({ cls: "clickable-icon", attr: { "aria-label": "Zoom out", role: "button" } });
		setIcon(out, "minus");
		out.addEventListener("click", () => this.zoomBy(1 / 1.35));
		const inn = zoom.createDiv({ cls: "clickable-icon", attr: { "aria-label": "Zoom in (open the moment)", role: "button" } });
		setIcon(inn, "plus");
		inn.addEventListener("click", () => this.zoomBy(1.35));
		this.bindInput();
		this.resize = new ResizeObserver(() => this.layout());
		this.resize.observe(this.el);
	}

	open(cards: LaneCard[], index: number): void {
		this.cards = cards;
		this.focus = clamp(index, 0, cards.length - 1);
		const p = this.pos(this.focus);
		this.cam = { x: p.x, y: p.y, zoom: this.roamZoom };
		this.el.focus({ preventScroll: true });
		this.layout();
	}

	update(cards: LaneCard[]): void {
		const key = this.cards[this.focus]?.key;
		const followLatest = this.focus === this.cards.length - 1;
		this.cards = cards;
		for (const [k, ce] of this.els) {
			if (!cards[k] || ce.key !== cardKey(cards[k])) {
				if (k === this.focus && this.expanded) continue;
				ce.el.remove();
				this.els.delete(k);
			}
		}
		let idx = followLatest ? cards.length - 1 : cards.findIndex((c) => c.key === key);
		if (idx < 0) idx = Math.min(this.focus, cards.length - 1);
		if (!this.expanded) this.focus = idx;
		this.bandsFor = "";
		this.layout();
	}

	destroy(): void {
		cancelAnimationFrame(this.raf);
		window.clearTimeout(this.settleTimer);
		this.stopReplay();
		this.resize.disconnect();
		this.el.remove();
	}

	// ─────────────────────────── geometry ───────────────────────────

	private pos(k: number): Pt {
		return { x: k * SPACING, y: -(this.cards[k]?.lane ?? 0) * LANE };
	}

	private nearest(p: Pt): number {
		let best = 0;
		let bd = Infinity;
		this.cards.forEach((_, k) => {
			const q = this.pos(k);
			const d = Math.hypot(q.x - p.x, (q.y - p.y) * 1.3);
			if (d < bd) {
				bd = d;
				best = k;
			}
		});
		return best;
	}

	/** A route from one card to another that follows the lanes (never cuts across). */
	private route(a: number, b: number): Pt[] {
		const chain = (k: number) => {
			const out: number[] = [];
			for (let c = k; c >= 0 && out.length < 10_000; c = this.cards[c].parentCard) out.push(c);
			return out;
		};
		const ca = chain(a);
		const cb = chain(b);
		const inB = new Set(cb);
		const lca = ca.find((k) => inB.has(k)) ?? 0;
		const up = (from: number[]) => {
			const pts: Pt[] = [];
			for (let i = 0; i < from.length; i++) {
				const k = from[i];
				pts.push(this.pos(k));
				if (k === lca) break;
				const p = this.cards[k].parentCard;
				if (p >= 0 && this.cards[p].lane !== this.cards[k].lane) pts.push({ x: this.pos(p).x, y: this.pos(k).y });
			}
			return pts;
		};
		const pa = up(ca);
		const pb = up(cb).reverse();
		const pts = [...pa, ...pb.slice(1)];
		return pts.filter((p, i) => i === 0 || Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y) > 0.5);
	}

	// ─────────────────────────── moving ───────────────────────────

	private startMove(pts: Pt[], z1: number, o: { dur?: number; bump?: number; then?: () => void } = {}): void {
		const from = { x: this.cam.x, y: this.cam.y };
		const path = [from, ...pts];
		const lens = [0];
		for (let i = 1; i < path.length; i++) lens.push(lens[i - 1] + Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y));
		const total = lens[lens.length - 1];
		if (reduceMotion() || (total < 0.5 && Math.abs(z1 - this.cam.zoom) < 0.001)) {
			const end = path[path.length - 1];
			this.cam = { x: end.x, y: end.y, zoom: z1 };
			this.move = null;
			this.layout();
			o.then?.();
			return;
		}
		const dist = total / SPACING;
		this.move = {
			pts: path,
			lens,
			total,
			z0: this.cam.zoom,
			z1,
			start: performance.now(),
			dur: o.dur ?? clamp(300 + dist * 110, 300, 1100),
			bump: o.bump ?? (dist > 2.5 ? Math.min(0.35, 0.06 * dist) : 0),
			then: o.then,
		};
		this.kick();
	}

	/** Go to a moment along the lanes. */
	go(k: number, then?: () => void): void {
		k = clamp(k, 0, this.cards.length - 1);
		if (this.expanded && k !== this.focus) this.collapse(false);
		const from = this.nearest({ x: this.cam.x, y: this.cam.y });
		this.focus = k;
		this.markFocus();
		this.startMove(this.route(from, k), this.expanded ? 1 : this.cam.zoom, { then });
	}

	/** After panning or zooming stops: settle on whichever moment is nearest. */
	private settle(): void {
		const k = this.nearest({ x: this.cam.x, y: this.cam.y });
		this.focus = k;
		this.markFocus();
		this.startMove([this.pos(k)], this.cam.zoom, { dur: 280 });
	}

	private kick(): void {
		if (!this.raf) this.raf = requestAnimationFrame((t) => this.frame(t));
	}

	private frame(now: number): void {
		this.raf = 0;
		const m = this.move;
		if (!m) return;
		const t = clamp((now - m.start) / m.dur, 0, 1);
		const e = easeInOut(t);
		const d = e * m.total;
		let i = 1;
		while (i < m.lens.length - 1 && m.lens[i] < d) i++;
		const seg = m.lens[i] - m.lens[i - 1] || 1;
		const f = clamp((d - m.lens[i - 1]) / seg, 0, 1);
		const a = m.pts[i - 1];
		const b = m.pts[i] ?? a;
		this.cam.x = a.x + (b.x - a.x) * f;
		this.cam.y = a.y + (b.y - a.y) * f;
		this.cam.zoom = (m.z0 + (m.z1 - m.z0) * e) * (1 - m.bump * Math.sin(Math.PI * t));
		this.layout();
		if (t < 1) {
			this.kick();
			return;
		}
		this.move = null;
		m.then?.();
	}

	private zoomBy(f: number, at?: Pt): void {
		if (this.expanded) {
			if (f < 1) this.collapse(true);
			return;
		}
		this.move = null; // zooming takes over from any trip in progress; settle() finishes it
		const z = clamp(this.cam.zoom * f, MIN_Z, MAX_Z);
		if (at) {
			const W = this.viewport.clientWidth;
			const H = this.viewport.clientHeight;
			const wx = this.cam.x + (at.x - W / 2) / this.cam.zoom;
			const wy = this.cam.y + (at.y - H / 2) / this.cam.zoom;
			this.cam.x = wx - (at.x - W / 2) / z;
			this.cam.y = wy - (at.y - H / 2) / z;
		}
		this.cam.zoom = z;
		this.roamZoom = Math.min(z, 0.85);
		this.layout();
		if (f > 1 && z >= EXPAND_AT) {
			this.expand(this.nearest({ x: this.cam.x, y: this.cam.y }));
			return;
		}
		window.clearTimeout(this.settleTimer);
		this.settleTimer = window.setTimeout(() => this.settle(), 180);
	}

	// ─────────────────────────── open / close a moment ───────────────────────────

	/** Open a moment: it grows to reading size, and its typing plays. */
	expand(k: number): void {
		window.clearTimeout(this.settleTimer);
		this.focus = k;
		this.expanded = true;
		this.el.addClass("is-expanded");
		this.markFocus();
		const ce = this.els.get(k) ?? this.makeCard(k);
		ce.el.addClass("is-open");
		this.sizeOpen(ce);
		this.fill(k, ce);
		this.buildBar(ce, this.cards[k]);
		const p = this.pos(k);
		this.startMove([p], 1, { dur: 320, then: () => void this.startReplay(k) });
	}

	/** Back to roaming. */
	collapse(animate: boolean): void {
		if (!this.expanded) return;
		this.expanded = false;
		this.stopReplay();
		this.el.removeClass("is-expanded");
		const ce = this.els.get(this.focus);
		if (ce) {
			ce.el.removeClass("is-open");
			ce.el.style.width = `${CW}px`;
			ce.el.style.height = `${CH}px`;
			ce.el.querySelector(".vh-lanes-bar")?.remove();
			ce.el.querySelector(".vh-lanes-cctl")?.empty();
			this.fill(this.focus, ce);
		}
		// keep the keyboard here (the slider that had it is gone)
		this.el.focus({ preventScroll: true });
		if (animate) this.startMove([this.pos(this.focus)], this.roamZoom, { dur: 300 });
	}

	private sizeOpen(ce: CardEl): void {
		const W = this.viewport.clientWidth;
		const H = this.viewport.clientHeight;
		ce.el.style.width = `${Math.min(780, W - 48)}px`;
		ce.el.style.height = `${Math.max(CH, H - 40)}px`;
	}

	// ─────────────────────────── drawing ───────────────────────────

	private layout(): void {
		const W = this.viewport.clientWidth;
		const H = this.viewport.clientHeight;
		if (!W || !H || !this.cards.length) return;
		const z = this.cam.zoom;
		this.scene.style.transform = `translate(${(W / 2).toFixed(1)}px, ${(H / 2).toFixed(1)}px) scale(${z.toFixed(4)}) translate(${(-this.cam.x).toFixed(1)}px, ${(-this.cam.y).toFixed(1)}px)`;
		this.viewport.style.backgroundPosition = `${((-this.cam.x * z) % (640 * z)).toFixed(1)}px ${((-this.cam.y * z) % (640 * z)).toFixed(1)}px`;
		this.viewport.style.backgroundSize = `${(640 * z).toFixed(1)}px ${(640 * z).toFixed(1)}px`;
		const half = W / 2 / z + CW;
		const lo = Math.max(0, Math.floor((this.cam.x - half) / SPACING));
		const hi = Math.min(this.cards.length - 1, Math.ceil((this.cam.x + half) / SPACING));
		this.syncBands(lo, hi);
		for (const [k, ce] of this.els) {
			if ((k < lo || k > hi) && !(this.expanded && k === this.focus)) {
				ce.el.remove();
				this.els.delete(k);
			}
		}
		for (let k = lo; k <= hi; k++) if (!this.els.has(k)) this.makeCard(k);
		if (this.expanded) {
			const ce = this.els.get(this.focus);
			if (ce) this.sizeOpen(ce);
		}
	}

	private bar(cls: string, x: number, y: number, w: number, h: number): void {
		const d = this.bands.createDiv({ cls });
		d.style.left = `${x}px`;
		d.style.top = `${y}px`;
		d.style.width = `${w}px`;
		d.style.height = `${h}px`;
	}

	/** The lanes: one band per line of moments, and a bend where each branch starts. */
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
		for (const [lane, { a, z }] of lanes) {
			// a branch's lane starts at the moment it grew from
			const first = this.cards[a];
			const start = lane > 0 && first.parentCard >= 0 ? first.parentCard : a;
			const from = Math.max(start, lo - 1);
			const to = Math.min(z, hi + 1);
			if (to < from) continue;
			const x0 = from * SPACING - (from === start ? BAND / 2 : SPACING);
			const x1 = to * SPACING + (to === z ? (lane === 0 ? SPACING * 0.6 : BAND / 2) : SPACING);
			this.bar(lane === 0 ? "vh-lanes-band" : "vh-lanes-band is-branch", x0, -lane * LANE - BAND / 2, x1 - x0, BAND);
		}
		this.cards.forEach((c, k) => {
			const p = c.parentCard;
			if (p < 0 || this.cards[p].lane === c.lane || p > hi + 1 || k < lo - 1) return;
			const y0 = -c.lane * LANE;
			const y1 = -this.cards[p].lane * LANE;
			this.bar("vh-lanes-band is-branch is-bend", p * SPACING - BAND / 2, Math.min(y0, y1) - BAND / 2, BAND, Math.abs(y1 - y0) + BAND);
		});
	}

	private makeCard(k: number): CardEl {
		const card = this.cards[k];
		const p = this.pos(k);
		const el = this.scene.createDiv({ cls: "vh-lanes-card", attr: { "data-index": String(k) } });
		el.toggleClass("is-branch", card.isFork);
		el.toggleClass("is-focus", k === this.focus);
		el.style.left = `${p.x}px`;
		el.style.top = `${p.y}px`;
		el.style.width = `${CW}px`;
		el.style.height = `${CH}px`;
		const head = el.createDiv({ cls: "vh-lanes-chead" });
		head.createDiv({ cls: "vh-lanes-ctime", text: card.isLatest ? "Now" : card.title });
		head.createDiv({ cls: "vh-lanes-cmeta", text: card.meta });
		head.createDiv({ cls: "vh-lanes-cctl" });
		const body = el.createDiv({ cls: "vh-lanes-cbody" });
		const ce: CardEl = { el, body, key: cardKey(card) };
		this.els.set(k, ce);
		this.fill(k, ce);
		return ce;
	}

	private versionText(card: LaneCard): string | undefined {
		return this.content.get(card.versions[card.versions.length - 1].id);
	}

	private fill(k: number, ce: CardEl): void {
		const card = this.cards[k];
		const v = card.versions[card.versions.length - 1];
		const text = this.content.get(v.id);
		if (text !== undefined) {
			ce.body.removeClass("is-loading");
			if (!ce.body.hasClass("is-replaying")) ce.body.setText(this.expanded && k === this.focus ? text : text.slice(0, 2400));
			return;
		}
		ce.body.addClass("is-loading");
		if (this.loading.has(v.id)) return;
		this.loading.add(v.id);
		this.host
			.getContent(v)
			.then((t) => this.content.set(v.id, t))
			.catch(() => this.content.set(v.id, "This version is damaged and can't be shown."))
			.finally(() => {
				this.loading.delete(v.id);
				const cur = this.els.get(k);
				if (cur && cur.key === ce.key) this.fill(k, cur);
			});
	}

	private markFocus(): void {
		for (const [k, ce] of this.els) ce.el.toggleClass("is-focus", k === this.focus);
	}

	// ─────────────────────────── the open moment: replay, slider, restore ───────────────────────────

	private buildBar(ce: CardEl, card: LaneCard): void {
		const ctl = ce.el.querySelector<HTMLElement>(".vh-lanes-cctl");
		ctl?.empty();
		if (ctl && this.host.canRestore(card)) {
			ctl.createEl("button", { cls: "vh-lanes-restore", text: "Restore" }).addEventListener("click", (e) => {
				e.stopPropagation();
				this.host.onRestore(card);
			});
		}
		ce.el.querySelector(".vh-lanes-bar")?.remove();
		const bar = ce.el.createDiv({ cls: "vh-lanes-bar" });
		const open = bar.createEl("button", { cls: "vh-lanes-openbtn", text: "Open this moment" });
		open.addEventListener("click", (e) => {
			e.stopPropagation();
			const v = card.versions[card.versions.length - 1];
			if (this.player) this.host.onOpenMoment({ card, text: this.player.currentText, time: this.player.currentReal, exact: true });
			else this.host.onOpenMoment({ card, text: this.versionText(card) ?? "", time: v.time, exact: false });
		});
	}

	private async startReplay(k: number): Promise<void> {
		const card = this.cards[k];
		if (!this.expanded || this.focus !== k || this.player || !card.versions.some((v) => v.typing)) return;
		const token = ++this.replayToken;
		try {
			const start = card.before ? await this.host.getContent(card.before) : "";
			const parts: ReplayPart[] = [];
			for (const v of card.versions) parts.push({ rec: v.typing ? await this.host.getTyping(v) : null, text: await this.host.getContent(v), time: v.time });
			if (token !== this.replayToken || !this.expanded || this.focus !== k || this.player) return;
			const plan = buildReplay(start, parts, { maxPause: this.host.skipPauses() ? 1500 : 10 * 60_000 });
			const ce = this.els.get(k);
			const bar = ce?.el.querySelector<HTMLElement>(".vh-lanes-bar");
			if (!plan.typedKeys || !ce || !bar) return;
			const mode = this.host.replayMode();
			// play · slider · the exact time on screen · speed — and "Open this moment" stays at the end
			const openBtn = bar.querySelector(".vh-lanes-openbtn");
			const play = createDiv({ cls: "clickable-icon vh-lanes-play", attr: { role: "button", "aria-label": "Play / pause  (Space)" } });
			const range = createEl("input", { cls: "vh-lanes-range", type: "range", attr: { min: "0", max: String(Math.max(1, Math.round(plan.duration))), step: "1", "aria-label": "Move through the typing" } });
			const when = createDiv({ cls: "vh-lanes-when" });
			const speed = createDiv({ cls: "vh-lanes-speed", attr: { role: "button", "aria-label": "Playback speed" } });
			bar.insertBefore(play, openBtn);
			bar.insertBefore(range, openBtn);
			bar.insertBefore(when, openBtn);
			bar.insertBefore(speed, openBtn);
			speed.setText(`${this.host.speed()}×`);
			speed.addEventListener("click", (e) => {
				e.stopPropagation();
				const i = SPEEDS.indexOf(this.host.speed());
				const next = SPEEDS[(i + 1) % SPEEDS.length];
				this.host.setSpeed(next);
				this.player?.setSpeed(next);
				speed.setText(`${next}×`);
			});
			play.addEventListener("click", (e) => {
				e.stopPropagation();
				this.player?.toggle();
			});
			range.addEventListener("pointerdown", () => (this.scrubbing = true));
			range.addEventListener("pointerup", () => (this.scrubbing = false));
			range.addEventListener("input", () => this.player?.seek(Number(range.value)));
			let lastIcon = "";
			this.player = new ReplayPlayer(ce.body, plan, {
				loop: mode === "loop",
				speed: this.host.speed(),
				onUpdate: (s) => {
					const ic = s.playing ? "pause" : s.done ? "rotate-ccw" : "play";
					if (ic !== lastIcon) {
						lastIcon = ic;
						setIcon(play, ic);
					}
					if (!this.scrubbing) range.value = String(Math.round(s.at));
					range.style.setProperty("--vh-fill", `${(s.progress * 100).toFixed(2)}%`);
					when.setText(moment(s.real).format("LTS"));
				},
			});
			if (mode !== "off") this.player.play();
			else this.player.seek(plan.duration);
		} catch {
			/* the text is already on the card */
		}
	}

	private stopReplay(): void {
		this.replayToken++;
		if (!this.player) return;
		this.player.destroy();
		this.player = null;
		const ce = this.els.get(this.focus);
		if (ce) {
			const t = this.versionText(this.cards[this.focus]);
			if (t !== undefined) ce.body.setText(t);
		}
	}

	// ─────────────────────────── input ───────────────────────────

	private bindInput(): void {
		const vp = this.viewport;

		vp.addEventListener(
			"wheel",
			(e) => {
				const t = e.target as HTMLElement;
				if (this.expanded) {
					// reading: scroll the text; pinch out (or ⌘/Ctrl + scroll out) to roam again
					if ((e.ctrlKey || e.metaKey) && e.deltaY > 0) {
						e.preventDefault();
						this.collapse(true);
						return;
					}
					if (t.closest(".vh-lanes-card.is-open .vh-lanes-cbody")) return;
					e.preventDefault();
					return;
				}
				e.preventDefault();
				this.move = null;
				const r = vp.getBoundingClientRect();
				if (e.ctrlKey || e.metaKey) {
					this.zoomBy(Math.exp(-e.deltaY * 0.01), { x: e.clientX - r.left, y: e.clientY - r.top });
					return;
				}
				// a trackpad pans in both directions; a mouse wheel moves along time
				const mouse = e.deltaMode === 1 || (Math.abs(e.deltaY) >= 100 && e.deltaX === 0 && Number.isInteger(e.deltaY));
				const z = this.cam.zoom;
				if (mouse) this.cam.x += (e.deltaY * (e.deltaMode === 1 ? 40 : 1)) / z;
				else {
					this.cam.x += e.deltaX / z;
					this.cam.y += e.deltaY / z;
				}
				this.clampCam();
				this.layout();
				window.clearTimeout(this.settleTimer);
				this.settleTimer = window.setTimeout(() => this.settle(), 160);
			},
			{ passive: false }
		);

		vp.addEventListener("pointerdown", (e) => {
			if (e.button !== 0) return;
			const t = e.target as HTMLElement;
			if (this.expanded || t.closest("button, input, .vh-lanes-play, .vh-lanes-speed")) return;
			this.move = null;
			const hit = t.closest<HTMLElement>(".vh-lanes-card")?.dataset.index;
			this.drag = { x: e.clientX, y: e.clientY, cx: this.cam.x, cy: this.cam.y, moved: false, t: performance.now(), vx: 0, vy: 0, card: hit === undefined ? -1 : Number(hit) };
			vp.setPointerCapture(e.pointerId);
		});
		vp.addEventListener("pointermove", (e) => {
			const d = this.drag;
			if (!d) return;
			const dx = e.clientX - d.x;
			const dy = e.clientY - d.y;
			if (!d.moved && Math.hypot(dx, dy) > 4) {
				d.moved = true;
				this.el.addClass("is-panning");
			}
			if (!d.moved) return;
			const now = performance.now();
			const nx = d.cx - dx / this.cam.zoom;
			const ny = d.cy - dy / this.cam.zoom;
			const dt = Math.max(1, now - d.t);
			d.vx = 0.7 * d.vx + 0.3 * ((nx - this.cam.x) / dt) * 1000;
			d.vy = 0.7 * d.vy + 0.3 * ((ny - this.cam.y) / dt) * 1000;
			d.t = now;
			this.cam.x = nx;
			this.cam.y = ny;
			this.clampCam();
			this.layout();
		});
		const end = () => {
			const d = this.drag;
			if (!d) return;
			this.drag = null;
			this.el.removeClass("is-panning");
			if (!d.moved) {
				// (the pointer is captured, so the card comes from where the press started)
				if (d.card >= 0) this.go(d.card);
				return;
			}
			// carry the throw a little, then settle on the nearest moment
			const k = this.nearest({ x: this.cam.x + clamp(d.vx, -4000, 4000) * 0.15, y: this.cam.y + clamp(d.vy, -4000, 4000) * 0.15 });
			this.focus = k;
			this.markFocus();
			this.startMove([this.pos(k)], this.cam.zoom, { dur: 340 });
		};
		vp.addEventListener("pointerup", end);
		vp.addEventListener("pointercancel", end);
		vp.addEventListener("dblclick", (e) => {
			const card = (e.target as HTMLElement).closest<HTMLElement>(".vh-lanes-card");
			if (!this.expanded && card?.dataset.index) {
				const k = Number(card.dataset.index);
				this.go(k, () => this.expand(k));
			}
		});

		this.el.addEventListener("keydown", (e) => {
			const input = (e.target as HTMLElement).closest("input");
			// the slider keeps its own arrow keys; everything else still works after you scrub
			if (input && (input.type !== "range" || e.key.startsWith("Arrow"))) return;
			if (e.key === "Escape" && this.expanded) this.collapse(true);
			else if (e.key === "Escape") return; // the history view takes you back to the list
			else if (e.key === "Enter" && !this.expanded) this.expand(this.focus);
			else if (e.key === " " && this.expanded) this.player?.toggle();
			else if (e.key === "ArrowLeft" && !this.expanded) this.go(this.focus - 1);
			else if (e.key === "ArrowRight" && !this.expanded) this.go(this.focus + 1);
			else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !this.expanded) {
				const lane = (this.cards[this.focus]?.lane ?? 0) + (e.key === "ArrowUp" ? 1 : -1);
				let best = -1;
				let bd = Infinity;
				this.cards.forEach((c, k) => {
					if (c.lane !== lane) return;
					const d = Math.abs(k - this.focus);
					if (d < bd) {
						bd = d;
						best = k;
					}
				});
				if (best >= 0) this.go(best);
			} else if ((e.key === "+" || e.key === "=") && !this.expanded) this.zoomBy(1.35);
			else if (e.key === "-") this.zoomBy(1 / 1.35);
			else return;
			e.preventDefault();
		});
	}

	private clampCam(): void {
		const maxLane = this.cards.reduce((m, c) => Math.max(m, c.lane), 0);
		this.cam.x = clamp(this.cam.x, -SPACING, (this.cards.length - 1) * SPACING + SPACING);
		this.cam.y = clamp(this.cam.y, -maxLane * LANE - LANE, LANE);
	}
}
