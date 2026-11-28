import { buildReplay, ReplayPart, TypingRecording } from "../core/typing";
import type { TimelineVersion } from "../core/timeline";
import { ReplayPlayer } from "./replay";
import { icon as setIcon } from "./icons";

/** One panel in the field: a single save, a named version, or an editing session. */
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

export interface TravelHost {
	noteName: string;
	getContent(v: TimelineVersion): Promise<string>;
	getTyping(v: TimelineVersion): Promise<TypingRecording | null>;
	replayMode(): "loop" | "once" | "off";
	canRestore(card: TravelCard): boolean;
	onRestore(card: TravelCard): void;
	onClose(card: TravelCard | null): void;
}

// world units
const SPACING = 250; // between neighbouring moments
const LANE_RISE = 34; // a branch sits a little higher…
const LANE_BACK = 380; // …and further back on the field, like a parallel timeline
const PW = 300;
const PH = 206;
const VIEW_YAW = -48; // the timeline runs back and to the left, into the past
const YAW = 30; // panels turn back toward you
const PX_PER_CARD = 230; // drag distance for one step

const reduceMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

class Spring {
	vel = 0;
	target: number;
	constructor(public value: number, private k = 170, private zeta = 1) {
		this.target = value;
	}
	step(dt: number): void {
		const c = 2 * Math.sqrt(this.k) * this.zeta;
		while (dt > 0) {
			const h = Math.min(dt, 1 / 240);
			this.vel += (this.k * (this.target - this.value) - c * this.vel) * h;
			this.value += this.vel * h;
			dt -= h;
		}
	}
	get settled(): boolean {
		return Math.abs(this.target - this.value) < 0.0015 && Math.abs(this.vel) < 0.003;
	}
	snap(): void {
		this.value = this.target;
		this.vel = 0;
	}
}

interface Plane {
	el: HTMLElement;
	face: HTMLElement;
	text: HTMLElement;
	shadow: HTMLElement;
	key: string;
}

export class TimeTravel {
	readonly el: HTMLElement;
	private world: HTMLElement;
	private scene: HTMLElement;
	private floor: HTMLElement;
	private svg: SVGSVGElement;
	private hint: HTMLElement;
	private reader: HTMLElement;
	private rWhen: HTMLElement;
	private rMeta: HTMLElement;
	private rTag: HTMLElement;
	private rBody: HTMLElement;
	private rFill: HTMLElement;
	private rPlay: HTMLElement;
	private rInfo: HTMLElement;
	private rRestore: HTMLButtonElement;
	private graph: HTMLElement;
	private graphSvg: SVGSVGElement;
	private graphRows: HTMLElement;

	private cards: TravelCard[] = [];
	private planes = new Map<number, Plane>();
	private content = new Map<string, string>();
	private loading = new Set<string>();
	private anchors: string[] = [];

	private pos = new Spring(0, 160);
	private lane = new Spring(0, 120);
	private tiltX = new Spring(0, 60);
	private tiltY = new Spring(0, 60);
	private target = 0;
	private raf = 0;
	private lastFrame = 0;
	private settledAt = -1;
	private shown = -1;
	private shownKey = "";
	private drag: { x: number; pos: number; lastX: number; lastT: number; vel: number; moved: boolean } | null = null;
	private wheelTimer = 0;
	private player: ReplayPlayer | null = null;
	private playerIndex = -1;
	private replayToken = 0;
	private resize: ResizeObserver;
	private closing = false;
	private interacted = false;
	private rowY: number[] = [];

	constructor(parent: HTMLElement, private host: TravelHost) {
		const svgNS = "http://www.w3.org/2000/svg";
		this.el = parent.createDiv({ cls: "vh-tt", attr: { tabindex: "-1" } });

		const top = this.el.createDiv({ cls: "vh-tt-top" });
		const back = top.createDiv({ cls: "vh-tt-back", attr: { role: "button", "aria-label": "Back to history  (Esc)" } });
		setIcon(back.createSpan({ cls: "vh-tt-back-icon" }), "arrow-left");
		back.createSpan({ text: "History" });
		back.addEventListener("click", () => this.close());
		top.createDiv({ cls: "vh-tt-name", text: host.noteName });
		this.hint = top.createDiv({ cls: "vh-tt-hint", text: "Drag or scroll to move through time" });

		const stage = this.el.createDiv({ cls: "vh-tt-stage" });
		this.world = stage.createDiv({ cls: "vh-tt-world" });
		this.scene = this.world.createDiv({ cls: "vh-tt-scene" });
		this.floor = this.scene.createDiv({ cls: "vh-tt-floor" });
		this.svg = document.createElementNS(svgNS, "svg");
		this.svg.classList.add("vh-tt-threads");
		this.world.appendChild(this.svg);

		this.reader = stage.createDiv({ cls: "vh-tt-reader" });
		const head = this.reader.createDiv({ cls: "vh-tt-rhead" });
		const titles = head.createDiv({ cls: "vh-tt-rtitles" });
		const whenRow = titles.createDiv({ cls: "vh-tt-rwhenrow" });
		this.rWhen = whenRow.createDiv({ cls: "vh-tt-rwhen" });
		this.rTag = whenRow.createDiv({ cls: "vh-tt-rtag is-hidden", text: "Branch" });
		this.rMeta = titles.createDiv({ cls: "vh-tt-rmeta" });
		const ctl = head.createDiv({ cls: "vh-tt-rctl" });
		this.rInfo = ctl.createDiv({ cls: "vh-tt-rinfo" });
		this.rPlay = ctl.createDiv({ cls: "clickable-icon vh-tt-rplay is-hidden", attr: { role: "button", "aria-label": "Play / pause typing  (Space)" } });
		this.rPlay.addEventListener("click", () => this.player?.toggle());
		this.rRestore = ctl.createEl("button", { cls: "mod-cta", text: "Restore" });
		this.rRestore.addEventListener("click", () => {
			const c = this.cards[this.target];
			if (c) this.host.onRestore(c);
		});
		this.rBody = this.reader.createDiv({ cls: "vh-tt-rbody" });
		this.rFill = this.reader.createDiv({ cls: "vh-tt-rbar" }).createDiv({ cls: "vh-tt-rfill" });

		const side = this.el.createDiv({ cls: "vh-tt-side" });
		side.createDiv({ cls: "vh-tt-side-title", text: "Timeline" });
		this.graph = side.createDiv({ cls: "vh-tt-graph" });
		this.graphSvg = document.createElementNS(svgNS, "svg");
		this.graphSvg.classList.add("vh-tt-graph-lines");
		this.graph.appendChild(this.graphSvg);
		this.graphRows = this.graph.createDiv({ cls: "vh-tt-graph-rows" });

		this.bindInput();
		this.resize = new ResizeObserver(() => this.kick());
		this.resize.observe(this.el);
	}

	// ─────────────────────────── lifecycle ───────────────────────────

	open(cards: TravelCard[], index: number): void {
		this.cards = cards;
		this.target = clamp(index, 0, cards.length - 1);
		this.pos.target = this.target;
		this.lane.target = this.lane.value = cards[this.target]?.lane ?? 0;
		// arrive from a little further along the line, so the field visibly glides into place
		this.pos.value = reduceMotion() ? this.target : this.target + 1.4;
		this.tiltX.value = reduceMotion() ? 0 : -6;
		this.el.addClass("is-open");
		this.el.focus({ preventScroll: true });
		this.renderGraph();
		void this.loadAnchors();
		this.kick();
	}

	update(cards: TravelCard[]): void {
		const followLatest = this.target === this.cards.length - 1;
		const key = this.cards[this.target]?.key;
		this.cards = cards;
		let idx = followLatest ? cards.length - 1 : cards.findIndex((c) => c.key === key);
		if (idx < 0) idx = Math.min(this.target, cards.length - 1);
		this.target = idx;
		this.pos.target = idx;
		for (const [i, p] of this.planes) {
			if (!cards[i] || p.key !== cardKey(cards[i])) {
				p.el.remove();
				p.shadow.remove();
				this.planes.delete(i);
			}
		}
		if (this.shown >= 0 && (!cards[this.shown] || this.shownKey !== cardKey(cards[this.shown]))) {
			this.stopReplay();
			this.shown = -1;
			this.settledAt = -1;
		}
		this.renderGraph();
		void this.loadAnchors();
		this.kick();
	}

	close(): void {
		if (this.closing) return;
		this.closing = true;
		const card = this.cards[this.target] ?? null;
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

	go(index: number): void {
		const i = clamp(index, 0, this.cards.length - 1);
		this.noteInteraction();
		if (i === this.target && this.pos.settled && this.pos.value === i) return;
		this.target = i;
		this.pos.target = i;
		// long jumps only fly through the last few moments
		if (Math.abs(this.pos.value - i) > 8) this.pos.value = i + Math.sign(this.pos.value - i) * 8;
		this.lane.target = this.cards[i].lane;
		if (reduceMotion()) {
			this.pos.snap();
			this.lane.snap();
		}
		this.markGraph();
		this.kick();
	}

	private noteInteraction(): void {
		if (this.interacted) return;
		this.interacted = true;
		this.hint.addClass("is-gone");
	}

	// ─────────────────────────── input ───────────────────────────

	private bindInput(): void {
		const w = this.world;
		w.addEventListener("pointerdown", (e) => {
			if (e.button !== 0) return;
			w.setPointerCapture(e.pointerId);
			this.drag = { x: e.clientX, pos: this.pos.value, lastX: e.clientX, lastT: performance.now(), vel: 0, moved: false };
		});
		w.addEventListener("pointermove", (e) => {
			const d = this.drag;
			if (!d) return;
			const dx = e.clientX - d.x;
			if (!d.moved && Math.abs(dx) > 4) {
				d.moved = true;
				this.el.addClass("is-dragging");
				this.stopReplay();
				this.noteInteraction();
			}
			if (!d.moved) return;
			const now = performance.now();
			const raw = d.pos - dx / PX_PER_CARD;
			const max = this.cards.length - 1;
			// soft resistance past either end
			const pos = raw < 0 ? raw * 0.3 : raw > max ? max + (raw - max) * 0.3 : raw;
			const dt = Math.max(1, now - d.lastT);
			d.vel = 0.7 * d.vel + 0.3 * ((-(e.clientX - d.lastX) / PX_PER_CARD / dt) * 1000);
			d.lastX = e.clientX;
			d.lastT = now;
			this.pos.value = pos;
			this.pos.target = pos;
			this.pos.vel = 0;
			this.follow(pos);
			this.kick();
		});
		const end = (e: PointerEvent) => {
			const d = this.drag;
			if (!d) return;
			this.drag = null;
			this.el.removeClass("is-dragging");
			if (!d.moved) {
				const plane = (e.target as HTMLElement).closest<HTMLElement>(".vh-tt-plane");
				const idx = plane ? Number(plane.dataset.index) : NaN;
				if (!isNaN(idx)) this.go(idx);
				return;
			}
			// carry the flick, then settle on the nearest moment
			const v = clamp(d.vel, -14, 14);
			const throwTo = clamp(Math.round(this.pos.value + v * 0.16), 0, this.cards.length - 1);
			this.pos.vel = v;
			this.go(throwTo);
		};
		w.addEventListener("pointerup", end);
		w.addEventListener("pointercancel", end);

		this.el.addEventListener("pointermove", (e) => this.parallax(e));
		this.el.addEventListener("pointerleave", () => {
			this.tiltX.target = 0;
			this.tiltY.target = 0;
			this.kick();
		});

		this.el.addEventListener(
			"wheel",
			(e) => {
				const t = e.target as HTMLElement;
				if (t.closest(".vh-tt-rbody") || t.closest(".vh-tt-graph")) return; // let text and the list scroll
				e.preventDefault();
				this.noteInteraction();
				const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
				const max = this.cards.length - 1;
				const v = clamp(this.pos.value + delta / (PX_PER_CARD * 1.2), -0.3, max + 0.3);
				this.pos.value = v;
				this.pos.target = v;
				this.pos.vel = 0;
				this.follow(v);
				this.stopReplay();
				window.clearTimeout(this.wheelTimer);
				this.wheelTimer = window.setTimeout(() => this.go(clamp(Math.round(this.pos.value), 0, max)), 120);
				this.kick();
			},
			{ passive: false }
		);

		this.el.addEventListener("keydown", (e) => {
			if (e.key === "Escape") this.close();
			else if (e.key === "ArrowLeft" || e.key === "ArrowUp") this.go(this.target - 1);
			else if (e.key === "ArrowRight" || e.key === "ArrowDown") this.go(this.target + 1);
			else if (e.key === "Home") this.go(0);
			else if (e.key === "End") this.go(this.cards.length - 1);
			else if (e.key === " ") this.player?.toggle();
			else return;
			e.preventDefault();
		});

		// the side timeline: click or drag along it to scrub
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
			if (best >= 0) this.go(best);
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

	/** While dragging or scrolling, the nearest moment becomes the target as you pass it. */
	private follow(pos: number): void {
		const near = clamp(Math.round(pos), 0, this.cards.length - 1);
		if (near !== this.target) {
			this.target = near;
			this.lane.target = this.cards[near].lane;
			this.markGraph();
		}
	}

	/** The field leans a touch toward the pointer, so it feels like it's following you. */
	private parallax(e: PointerEvent): void {
		if (reduceMotion()) return;
		const r = this.el.getBoundingClientRect();
		const mx = (e.clientX - r.left) / r.width - 0.5;
		const my = (e.clientY - r.top) / r.height - 0.5;
		this.tiltY.target = clamp(mx, -0.6, 0.6) * 6;
		this.tiltX.target = clamp(my, -0.6, 0.6) * -3.5;
		this.kick();
	}

	// ─────────────────────────── frame loop ───────────────────────────

	private kick(): void {
		if (this.raf) return;
		this.lastFrame = performance.now();
		this.raf = requestAnimationFrame((t) => this.frame(t));
	}

	private frame(now: number): void {
		this.raf = 0;
		const dt = Math.min(0.05, (now - this.lastFrame) / 1000);
		this.lastFrame = now;
		if (!this.drag) this.pos.step(dt);
		this.lane.step(dt);
		this.tiltX.step(dt);
		this.tiltY.step(dt);
		if (!this.drag && this.pos.settled) this.pos.snap();
		if (this.lane.settled) this.lane.snap();
		const moving = !!this.drag || !this.pos.settled || !this.lane.settled;
		this.layout();
		this.showReader(clamp(Math.round(this.pos.value), 0, this.cards.length - 1), moving);
		const resting = !moving && Math.round(this.pos.value) === this.target;
		if (resting && this.settledAt !== this.target) this.onSettled();
		const tiltDone = this.tiltX.settled && this.tiltY.settled;
		if (!resting || !tiltDone) this.raf = requestAnimationFrame((t) => this.frame(t));
	}

	private layout(): void {
		const W = this.world.clientWidth;
		const H = this.world.clientHeight;
		if (!W || !H) return;
		const p = this.pos.value;
		const ln = this.lane.value;
		// looking slightly down onto the field, which runs off to the left into the past
		this.scene.style.transform =
			`translate3d(${(W * 0.6).toFixed(1)}px, ${(H * 0.82).toFixed(1)}px, 0) ` +
			`rotateX(${(-16 + this.tiltX.value).toFixed(3)}deg) rotateY(${(VIEW_YAW + this.tiltY.value).toFixed(3)}deg) ` +
			`translate3d(0, ${(ln * LANE_RISE).toFixed(1)}px, ${(ln * LANE_BACK).toFixed(1)}px)`;
		this.floor.style.backgroundPosition = `${(-p * SPACING).toFixed(1)}px 0`;

		const lo = Math.max(0, Math.floor(p) - 9);
		const hi = Math.min(this.cards.length - 1, Math.ceil(p) + 3);
		for (const [i, pl] of this.planes) {
			if (i < lo || i > hi) {
				pl.el.remove();
				pl.shadow.remove();
				this.planes.delete(i);
			}
		}
		const focusLane = this.cards[this.target]?.lane ?? 0;
		for (let k = lo; k <= hi; k++) {
			const card = this.cards[k];
			const pl = this.planes.get(k) ?? this.makePlane(k);
			const dk = k - p;
			const L = card.lane;
			const near = L === focusLane ? Math.max(0, 1 - Math.abs(dk) * 1.5) : 0;
			// the past runs back to the left; the future folds back to the right,
			// so the moment you're on is always the one nearest to you
			const fut = Math.max(0, dk);
			const x = dk * SPACING - fut * SPACING * 0.35;
			const y = -L * LANE_RISE - near * 26;
			const z = -L * LANE_BACK + near * 40 - fut * SPACING * 1.05;
			const laneDist = Math.min(1, Math.abs(L - ln));
			// distance reads as haze (panels stay solid, so overlaps stay clean)…
			const fog = clamp(Math.abs(dk) * 0.11 + laneDist * 0.25 + fut * 0.12, 0, 0.82);
			// …and only the far ends actually fade away
			const op = clamp(dk < 0 ? 9.5 + dk : 2.6 - dk, 0, 1);
			pl.el.style.transform = `translate3d(${(x - PW / 2).toFixed(1)}px, ${(y - PH).toFixed(1)}px, ${z.toFixed(1)}px) rotateY(${YAW}deg)`;
			pl.el.style.opacity = op.toFixed(3);
			pl.el.style.setProperty("--fog", fog.toFixed(3));
			pl.el.toggleClass("is-focus", near > 0.66);
			pl.el.toggleClass("is-fork", card.isFork);
			// a soft contact shadow on the floor under each panel
			pl.shadow.style.transform = `translate3d(${(x - PW / 2).toFixed(1)}px, -30px, ${(z - 10).toFixed(1)}px) rotateY(${YAW}deg) rotateX(90deg)`;
			pl.shadow.style.opacity = (op * (1 - fog) * (0.45 + near * 0.55)).toFixed(3);
		}
		this.drawThreads();
	}

	private makePlane(k: number): Plane {
		const card = this.cards[k];
		const shadow = this.scene.createDiv({ cls: "vh-tt-pshadow" });
		const el = this.scene.createDiv({ cls: "vh-tt-plane", attr: { "data-index": String(k) } });
		const face = el.createDiv({ cls: "vh-tt-face" });
		face.createDiv({ cls: "vh-tt-plabel", text: card.isLatest ? "Now" : card.short });
		const text = face.createDiv({ cls: "vh-tt-ptext" });
		const pl: Plane = { el, face, text, shadow, key: cardKey(card) };
		this.planes.set(k, pl);
		this.fillPlane(k, pl);
		return pl;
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
				this.kick();
			});
	}

	private fillPlane(k: number, pl: Plane): void {
		const card = this.cards[k];
		const text = this.versionText(card);
		if (text === undefined) {
			pl.text.addClass("is-loading");
			this.ensureContent(card, () => {
				const cur = this.planes.get(k);
				if (cur && cur.key === pl.key) this.fillPlane(k, cur);
			});
			return;
		}
		pl.text.removeClass("is-loading");
		pl.text.empty();
		const clip = text.slice(0, 1600);
		// invisible markers where each thread passes through this panel
		const marks: { at: number; a: number }[] = [];
		this.anchors.forEach((a, i) => {
			const at = text.indexOf(a);
			if (at >= 0) marks.push({ at: Math.min(at, clip.length), a: i });
		});
		marks.sort((x, y) => x.at - y.at);
		let from = 0;
		for (const m of marks) {
			pl.text.appendText(clip.slice(from, m.at));
			pl.text.createSpan({ cls: "vh-tt-mark", attr: { "data-a": String(m.a) } });
			from = m.at;
		}
		pl.text.appendText(clip.slice(from));
	}

	// ─────────────────────────── threads ───────────────────────────

	/** A few paragraphs of the note as it is now; threads follow them back through time. */
	private async loadAnchors(): Promise<void> {
		const last = this.cards[this.cards.length - 1];
		if (!last) return;
		const v = last.versions[last.versions.length - 1];
		let text: string;
		try {
			text = this.content.get(v.id) ?? (await this.host.getContent(v));
			this.content.set(v.id, text);
		} catch {
			return;
		}
		const paras = text
			.split("\n")
			.map((s) => s.trim())
			.filter((s) => s.length >= 24 && !/^[#>\-*|`]/.test(s));
		const want = Math.min(4, paras.length);
		const picked: string[] = [];
		for (let i = 0; i < want; i++) picked.push(paras[Math.floor(((i + 0.5) * paras.length) / want)].slice(0, 22));
		this.anchors = picked;
		for (const [k, pl] of this.planes) this.fillPlane(k, pl);
		this.kick();
	}

	private drawThreads(): void {
		const svg = this.svg;
		while (svg.firstChild) svg.removeChild(svg.firstChild);
		if (!this.anchors.length) return;
		const wr = this.world.getBoundingClientRect();
		const pts = new Map<number, Map<number, { x: number; y: number; op: number }>>();
		for (const [k, pl] of this.planes) {
			const op = Number(pl.el.style.opacity || 1) * (1 - Number(pl.el.style.getPropertyValue("--fog") || 0) * 0.8);
			if (op < 0.06) continue;
			const pr = pl.face.getBoundingClientRect();
			pl.text.querySelectorAll<HTMLElement>(".vh-tt-mark").forEach((m) => {
				const r = m.getBoundingClientRect();
				const a = Number(m.dataset.a);
				const y = clamp(r.top + r.height / 2, pr.top + 24, pr.bottom - 10);
				if (!pts.has(a)) pts.set(a, new Map());
				pts.get(a)!.set(k, { x: pr.left - wr.left + 12, y: y - wr.top, op });
			});
		}
		const ns = "http://www.w3.org/2000/svg";
		for (const [, byCard] of pts) {
			// connect each moment to the one it grew from, so threads branch with the timeline
			for (const [k, p] of byCard) {
				const parent = this.cards[k].parentCard;
				const q = parent >= 0 ? byCard.get(parent) : undefined;
				if (!q) continue;
				const mx = (p.x + q.x) / 2;
				const d = `M${q.x.toFixed(1)},${q.y.toFixed(1)} C${mx.toFixed(1)},${q.y.toFixed(1)} ${mx.toFixed(1)},${p.y.toFixed(1)} ${p.x.toFixed(1)},${p.y.toFixed(1)}`;
				const op = Math.min(p.op, q.op).toFixed(2);
				for (const cls of ["vh-thread", "vh-thread-flow"]) {
					const path = document.createElementNS(ns, "path");
					path.setAttribute("d", d);
					path.setAttribute("class", this.cards[k].isFork ? `${cls} is-fork` : cls);
					path.style.opacity = op;
					svg.appendChild(path);
				}
			}
			for (const [k, p] of byCard) {
				const dot = document.createElementNS(ns, "circle");
				dot.setAttribute("cx", p.x.toFixed(1));
				dot.setAttribute("cy", p.y.toFixed(1));
				dot.setAttribute("r", k === this.target ? "3.2" : "2.2");
				dot.setAttribute("class", k === this.target ? "vh-knot is-focus" : this.cards[k].isFork ? "vh-knot is-fork" : "vh-knot");
				dot.style.opacity = p.op.toFixed(2);
				svg.appendChild(dot);
			}
		}
	}

	// ─────────────────────────── the reader ───────────────────────────

	private showReader(k: number, moving: boolean): void {
		const card = this.cards[k];
		if (!card) return;
		this.reader.toggleClass("is-moving", moving);
		if (this.shown === k && this.shownKey === cardKey(card)) return;
		this.stopReplay();
		this.shown = k;
		this.shownKey = cardKey(card);
		this.rWhen.setText(card.isLatest ? "Now" : card.title);
		this.rMeta.setText(card.meta);
		this.rTag.toggleClass("is-hidden", !card.isFork);
		this.rRestore.toggleClass("is-hidden", !this.host.canRestore(card));
		this.rPlay.addClass("is-hidden");
		this.rInfo.setText("");
		this.rFill.style.width = "0";
		const text = this.versionText(card);
		this.rBody.empty();
		if (text === undefined) {
			this.rBody.addClass("is-loading");
			this.ensureContent(card, () => {
				if (this.shown === k) {
					this.shown = -1;
					this.kick();
				}
			});
		} else {
			this.rBody.removeClass("is-loading");
			this.rBody.setText(text);
		}
	}

	private onSettled(): void {
		this.settledAt = this.target;
		const k = this.target;
		this.shown = -1;
		this.showReader(k, false);
		this.lift(k);
		for (let i = k - 2; i <= k + 1; i++) if (this.cards[i]) this.ensureContent(this.cards[i]);
		window.setTimeout(() => {
			if (this.settledAt === k && !this.drag) void this.startReplay(k);
		}, reduceMotion() ? 0 : 440);
	}

	/** The chosen panel drops down and opens up into the reader. */
	private lift(k: number): void {
		if (reduceMotion()) return;
		const pl = this.planes.get(k);
		if (!pl) return;
		const base = this.el.getBoundingClientRect();
		const from = pl.face.getBoundingClientRect();
		const to = this.reader.getBoundingClientRect();
		if (!to.width || !from.width) return;
		const ghost = this.el.createDiv({ cls: "vh-tt-ghost" });
		ghost.style.left = `${to.left - base.left}px`;
		ghost.style.top = `${to.top - base.top}px`;
		ghost.style.width = `${to.width}px`;
		ghost.style.height = `${to.height}px`;
		ghost.style.transform = `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`;
		this.reader.addClass("is-arriving");
		void ghost.offsetWidth;
		ghost.addClass("is-flying");
		ghost.style.transform = "translate(0, 0) scale(1, 1)";
		window.setTimeout(() => {
			ghost.remove();
			this.reader.removeClass("is-arriving");
		}, 560);
	}

	private async startReplay(k: number): Promise<void> {
		const card = this.cards[k];
		if (!card || this.playerIndex === k || !card.versions.some((v) => v.typing)) return;
		const token = ++this.replayToken;
		try {
			const start = card.before ? await this.host.getContent(card.before) : "";
			const parts: ReplayPart[] = [];
			for (const v of card.versions) parts.push({ rec: v.typing ? await this.host.getTyping(v) : null, text: await this.host.getContent(v) });
			if (token !== this.replayToken || this.settledAt !== k || this.shown !== k) return;
			const plan = buildReplay(start, parts);
			if (!plan.typedKeys) return;
			const mode = this.host.replayMode();
			this.rPlay.removeClass("is-hidden");
			let lastIcon = "";
			this.player = new ReplayPlayer(this.rBody, plan, {
				loop: mode === "loop",
				onUpdate: (s) => {
					const ic = s.playing ? "pause" : s.done ? "rotate-ccw" : "play";
					if (ic !== lastIcon) {
						lastIcon = ic;
						setIcon(this.rPlay, ic);
					}
					const bits: string[] = [];
					if (s.wpm !== null) bits.push(`${s.wpm} wpm`);
					if (s.speed > 1.05) bits.push(`${s.speed < 10 ? s.speed.toFixed(1) : Math.round(s.speed)}×`);
					this.rInfo.setText(bits.join("  ·  "));
					this.rFill.style.width = `${(s.progress * 100).toFixed(2)}%`;
					this.reader.toggleClass("is-playing", s.playing);
				},
			});
			this.playerIndex = k;
			if (mode !== "off") this.player.play();
		} catch {
			/* replay is a nicety; the text is already shown */
		}
	}

	private stopReplay(): void {
		this.replayToken++;
		if (!this.player) return;
		const card = this.cards[this.playerIndex];
		this.player.destroy(card ? this.versionText(card) : undefined);
		this.player = null;
		this.playerIndex = -1;
		this.reader.removeClass("is-playing");
		this.rPlay.addClass("is-hidden");
		this.rInfo.setText("");
		this.rFill.style.width = "0";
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
		const row = this.graphRows.querySelector<HTMLElement>(`.vh-tt-grow[data-index="${this.target}"]`);
		row?.addClass("is-active");
		this.graphSvg.querySelector(`.vh-gdot[data-index="${this.target}"]`)?.classList.add("is-active");
		if (row) {
			const g = this.graph;
			const top = row.offsetTop;
			if (top < g.scrollTop + 24 || top > g.scrollTop + g.clientHeight - 56) g.scrollTo({ top: top - g.clientHeight / 2 });
		}
	}
}

function clamp(n: number, lo: number, hi: number): number {
	return Math.max(lo, Math.min(hi, n));
}

function cardKey(c: TravelCard): string {
	return c.versions[c.versions.length - 1].id;
}
