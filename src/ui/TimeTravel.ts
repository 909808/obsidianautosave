import { buildReplay, ReplayPart } from "../core/typing";
import type { TimelineVersion } from "../core/timeline";
import type { TypingRecording } from "../core/typing";
import { ReplayPlayer } from "./replay";
import { icon as setIcon } from "./icons";


/** One window in the stack: a single save, a named version, or a whole editing session. */
export interface TravelCard {
	key: string;
	/** versions in this card, oldest → newest (the card shows the last one) */
	versions: TimelineVersion[];
	/** the version just before this card, or null */
	before: TimelineVersion | null;
	title: string;
	meta: string;
	tick: string;
	dayLabel: string;
	isLatest: boolean;
}

export interface TravelHost {
	getContent(v: TimelineVersion): Promise<string>;
	getTyping(v: TimelineVersion): Promise<TypingRecording | null>;
	replayMode(): "loop" | "once" | "off";
	canRestore(card: TravelCard): boolean;
	onRestore(card: TravelCard): void;
	onClose(card: TravelCard | null): void;
}

const DEPTH = 7; // windows visible behind the front one
const reduceMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/**
 * "Time Travel": versions as a stack of windows receding into depth.
 * Movement uses a critically-damped spring, so it glides and settles like
 * macOS animations instead of jumping.
 */
export class TimeTravel {
	readonly el: HTMLElement;
	private stage: HTMLElement;
	private space: HTMLElement;
	private rail: HTMLElement;
	private railTicks: HTMLElement;
	private railHover: HTMLElement;
	private whenEl: HTMLElement;
	private metaEl: HTMLElement;
	private restoreBtn: HTMLButtonElement;
	private cards: TravelCard[] = [];
	private nodes = new Map<number, HTMLElement>();
	private content = new Map<string, string>();
	private loading = new Set<string>();
	private pos = 0;
	private vel = 0;
	private target = 0;
	private raf = 0;
	private lastFrame = 0;
	private settledAt = -1;
	private player: ReplayPlayer | null = null;
	private playerIndex = -1;
	private replayToken = 0;
	private wheelAcc = 0;
	private wheelLast = 0;
	private resize: ResizeObserver;
	private ticks: { el: HTMLElement; y: number; index: number }[] = [];
	private closing = false;

	constructor(parent: HTMLElement, private host: TravelHost) {
		this.el = parent.createDiv({ cls: "vh-tt", attr: { tabindex: "-1" } });
		this.stage = this.el.createDiv({ cls: "vh-tt-stage" });
		this.space = this.stage.createDiv({ cls: "vh-tt-space" });

		const nav = this.el.createDiv({ cls: "vh-tt-nav" });
		const up = nav.createDiv({ cls: "vh-tt-navbtn", attr: { "aria-label": "Back in time  ↑", role: "button" } });
		setIcon(up, "chevron-up");
		up.addEventListener("click", () => this.go(this.target - 1));
		const down = nav.createDiv({ cls: "vh-tt-navbtn", attr: { "aria-label": "Forward in time  ↓", role: "button" } });
		setIcon(down, "chevron-down");
		down.addEventListener("click", () => this.go(this.target + 1));

		this.rail = this.el.createDiv({ cls: "vh-tt-rail" });
		this.railTicks = this.rail.createDiv({ cls: "vh-tt-ticks" });
		this.railHover = this.rail.createDiv({ cls: "vh-tt-hover" });
		this.rail.addEventListener("mousemove", (e) => this.magnify(e));
		this.rail.addEventListener("mouseleave", () => this.magnify(null));
		this.rail.addEventListener("click", (e) => {
			const t = this.nearestTick(e);
			if (t) this.go(t.index);
		});

		const foot = this.el.createDiv({ cls: "vh-tt-foot" });
		const label = foot.createDiv({ cls: "vh-tt-label" });
		this.whenEl = label.createDiv({ cls: "vh-tt-when" });
		this.metaEl = label.createDiv({ cls: "vh-tt-meta" });
		const buttons = foot.createDiv({ cls: "vh-tt-buttons" });
		buttons.createEl("button", { text: "Done" }).addEventListener("click", () => this.close());
		this.restoreBtn = buttons.createEl("button", { cls: "mod-cta", text: "Restore" });
		this.restoreBtn.addEventListener("click", () => {
			const c = this.cards[this.target];
			if (c) this.host.onRestore(c);
		});

		this.el.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
		this.el.addEventListener("keydown", (e) => this.onKey(e));
		this.resize = new ResizeObserver(() => {
			this.renderRail();
			this.layout();
		});
		this.resize.observe(this.el);
	}

	// ─────────────────────────── lifecycle ───────────────────────────

	open(cards: TravelCard[], index: number): void {
		this.cards = cards;
		this.target = clamp(index, 0, cards.length - 1);
		// fly in from "now": the stack slides back to the chosen moment
		this.pos = reduceMotion() ? this.target : Math.min(cards.length - 1 + 1.6, this.target + 2.2);
		this.vel = 0;
		this.el.addClass("is-open");
		this.el.focus({ preventScroll: true });
		this.renderRail();
		this.updateLabels();
		this.kick();
	}

	update(cards: TravelCard[]): void {
		const followLatest = this.target === this.cards.length - 1;
		const key = this.cards[this.target]?.key;
		this.cards = cards;
		let idx = followLatest ? cards.length - 1 : cards.findIndex((c) => c.key === key);
		if (idx < 0) idx = Math.min(this.target, cards.length - 1);
		const moved = idx !== this.target;
		this.target = idx;
		if (moved) this.pos = idx;
		// a session that grew shows new text
		for (const [i, n] of this.nodes) {
			const c = cards[i];
			if (!c || n.dataset.key !== cardKey(c)) {
				n.remove();
				this.nodes.delete(i);
			}
		}
		if (this.playerIndex === this.target && this.player && !this.nodes.has(this.target)) this.stopReplay();
		this.renderRail();
		this.updateLabels();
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
		}, reduceMotion() ? 0 : 220);
	}

	destroy(): void {
		cancelAnimationFrame(this.raf);
		this.stopReplay();
		this.resize.disconnect();
		this.el.remove();
	}

	go(index: number): void {
		const i = clamp(index, 0, this.cards.length - 1);
		if (i === this.target) return;
		this.stopReplay();
		this.target = i;
		// a long jump flies through the last few windows only
		if (Math.abs(this.target - this.pos) > 10) this.pos = this.target + Math.sign(this.pos - this.target) * 10;
		if (reduceMotion()) this.pos = this.target;
		this.updateLabels();
		this.kick();
	}

	// ─────────────────────────── animation ───────────────────────────

	private kick(): void {
		this.settledAt = -1;
		if (!this.raf) {
			this.lastFrame = performance.now();
			this.raf = requestAnimationFrame((t) => this.frame(t));
		}
	}

	private frame(now: number): void {
		this.raf = 0;
		let dt = Math.min(0.05, (now - this.lastFrame) / 1000);
		this.lastFrame = now;
		// critically damped spring, integrated in small steps for stability
		const k = 150;
		const c = 2 * Math.sqrt(k);
		while (dt > 0) {
			const h = Math.min(dt, 1 / 240);
			const a = k * (this.target - this.pos) - c * this.vel;
			this.vel += a * h;
			this.pos += this.vel * h;
			dt -= h;
		}
		const settled = Math.abs(this.target - this.pos) < 0.0015 && Math.abs(this.vel) < 0.002;
		if (settled) {
			this.pos = this.target;
			this.vel = 0;
		}
		this.layout();
		if (settled) {
			this.onSettled();
			return;
		}
		this.raf = requestAnimationFrame((t) => this.frame(t));
	}

	private layout(): void {
		const W = this.stage.clientWidth;
		const H = this.stage.clientHeight;
		if (!W || !H) return;
		const cardW = Math.min(760, Math.max(300, W * 0.58));
		const cardH = Math.max(220, Math.min(H * 0.56, cardW * 0.9, H - 210));
		this.stage.style.setProperty("--card-w", `${cardW}px`);
		this.stage.style.setProperty("--card-h", `${cardH}px`);
		const lo = Math.max(0, Math.floor(this.pos - DEPTH));
		const hi = Math.min(this.cards.length - 1, Math.ceil(this.pos + 1));
		for (const [i, n] of this.nodes) {
			if (i < lo || i > hi) {
				if (i === this.playerIndex) this.stopReplay();
				n.remove();
				this.nodes.delete(i);
			}
		}
		for (let i = lo; i <= hi; i++) {
			const d = this.pos - i; // 0 = front, >0 = further back (older), <0 = flying past (newer)
			if (d > DEPTH || d < -1) continue;
			const n = this.nodes.get(i) ?? this.makeCard(i);
			let ty: number, tz: number, op: number, fog: number, rx: number;
			if (d >= 0) {
				ty = -d * 22;
				tz = -d * 120;
				// windows further back lean away; the front one stands upright and crisp
				rx = Math.min(d, 1.2) * 6;
				op = d < DEPTH - 1 ? 1 : Math.max(0, DEPTH - d);
				fog = Math.min(0.7, d * 0.11);
			} else {
				const k = -d;
				ty = k * 60;
				tz = k * 200;
				rx = -k * 3;
				op = Math.max(0, 1 - k * 2.4);
				fog = 0;
			}
			n.style.transform =
				Math.abs(d) < 0.001
					? "translateX(-50%)"
					: `translate3d(-50%, ${ty.toFixed(2)}px, ${tz.toFixed(1)}px) rotateX(${rx.toFixed(2)}deg)`;
			n.style.opacity = op.toFixed(3);
			n.style.setProperty("--fog", fog.toFixed(3));
			n.style.zIndex = String(1000 - Math.round(d * 20));
			n.toggleClass("is-front", Math.abs(d) < 0.02);
			n.toggleClass("is-past", d < -0.02);
		}
		this.markRail();
	}

	private makeCard(i: number): HTMLElement {
		const card = this.cards[i];
		const n = this.space.createDiv({ cls: "vh-tt-card" });
		n.dataset.key = cardKey(card);
		const bar = n.createDiv({ cls: "vh-tt-bar" });
		bar.createDiv({ cls: "vh-tt-dots" });
		bar.createDiv({ cls: "vh-tt-bar-title", text: card.title });
		bar.createDiv({ cls: "vh-tt-replay" });
		const body = n.createDiv({ cls: "vh-tt-body" });
		n.createDiv({ cls: "vh-tt-progress" }).createDiv({ cls: "vh-tt-progress-fill" });
		n.addEventListener("click", () => {
			if (i !== this.target) this.go(i);
		});
		this.nodes.set(i, n);
		this.fill(i, body);
		return n;
	}

	private fill(i: number, body: HTMLElement): void {
		const card = this.cards[i];
		const v = card.versions[card.versions.length - 1];
		const text = this.content.get(v.id);
		if (text !== undefined) {
			body.setText(i === this.target ? text : text.slice(0, 5000));
			return;
		}
		body.addClass("is-loading");
		if (this.loading.has(v.id)) return;
		this.loading.add(v.id);
		this.host
			.getContent(v)
			.then((t) => this.content.set(v.id, t))
			.catch(() => this.content.set(v.id, "This version is damaged and can't be shown."))
			.finally(() => {
				this.loading.delete(v.id);
				const n = this.nodes.get(i);
				const b = n?.querySelector<HTMLElement>(".vh-tt-body");
				if (b && n?.dataset.key === cardKey(card)) {
					b.removeClass("is-loading");
					this.fill(i, b);
				}
			});
	}

	private onSettled(): void {
		this.settledAt = this.target;
		const n = this.nodes.get(this.target);
		const body = n?.querySelector<HTMLElement>(".vh-tt-body");
		if (body && !body.hasClass("is-replaying")) this.fill(this.target, body);
		// prefetch neighbours so the next move is instant
		for (let i = this.target - 3; i <= this.target + 1; i++) {
			const c = this.cards[i];
			if (c) {
				const v = c.versions[c.versions.length - 1];
				if (!this.content.has(v.id) && !this.loading.has(v.id)) {
					this.loading.add(v.id);
					this.host.getContent(v).then((t) => this.content.set(v.id, t)).catch(() => undefined).finally(() => this.loading.delete(v.id));
				}
			}
		}
		void this.startReplay(this.target);
	}

	// ─────────────────────────── replay ───────────────────────────

	private async startReplay(index: number): Promise<void> {
		const mode = this.host.replayMode();
		const card = this.cards[index];
		if (!card || this.playerIndex === index) return;
		const token = ++this.replayToken;
		const typed = card.versions.some((v) => v.typing);
		const n = this.nodes.get(index);
		const ctl = n?.querySelector<HTMLElement>(".vh-tt-replay");
		if (!typed || !n || !ctl) return;
		try {
			const start = card.before ? await this.host.getContent(card.before) : "";
			const parts: ReplayPart[] = [];
			for (const v of card.versions) {
				parts.push({ rec: v.typing ? await this.host.getTyping(v) : null, text: await this.host.getContent(v) });
			}
			if (token !== this.replayToken || this.target !== index || this.settledAt !== index) return;
			const plan = buildReplay(start, parts);
			if (!plan.typedKeys) return;
			const body = n.querySelector<HTMLElement>(".vh-tt-body");
			if (!body) return;
			const fill = n.querySelector<HTMLElement>(".vh-tt-progress-fill");
			ctl.empty();
			ctl.addClass("is-visible");
			const btn = ctl.createDiv({ cls: "vh-tt-replay-btn", attr: { role: "button", "aria-label": "Play / pause  (Space)" } });
			const info = ctl.createDiv({ cls: "vh-tt-replay-info" });
			btn.addEventListener("click", (e) => {
				e.stopPropagation();
				this.player?.toggle();
			});
			let lastIcon = "";
			this.player = new ReplayPlayer(body, plan, {
				loop: mode === "loop",
				onUpdate: (s) => {
					const ic = s.playing ? "pause" : s.done ? "rotate-ccw" : "play";
					if (ic !== lastIcon) {
						lastIcon = ic;
						setIcon(btn, ic);
					}
					const bits: string[] = [];
					if (s.wpm !== null) bits.push(`${s.wpm} wpm`);
					if (s.speed > 1.05) bits.push(`${s.speed < 10 ? s.speed.toFixed(1) : Math.round(s.speed)}×`);
					info.setText(bits.join(" · "));
					if (fill) fill.style.width = `${(s.progress * 100).toFixed(2)}%`;
					n.toggleClass("is-playing", s.playing);
				},
			});
			this.playerIndex = index;
			if (mode !== "off") window.setTimeout(() => this.playerIndex === index && this.player?.play(), 380);
		} catch {
			/* replay is a nicety; the text is already shown */
		}
	}

	private stopReplay(): void {
		this.replayToken++;
		if (!this.player) return;
		const n = this.nodes.get(this.playerIndex);
		const card = this.cards[this.playerIndex];
		const v = card?.versions[card.versions.length - 1];
		this.player.destroy(v ? this.content.get(v.id) : undefined);
		this.player = null;
		if (n) {
			n.removeClass("is-playing");
			const ctl = n.querySelector<HTMLElement>(".vh-tt-replay");
			ctl?.empty();
			ctl?.removeClass("is-visible");
			const fill = n.querySelector<HTMLElement>(".vh-tt-progress-fill");
			if (fill) fill.style.width = "0";
		}
		this.playerIndex = -1;
	}

	// ─────────────────────────── timeline rail ───────────────────────────

	private renderRail(): void {
		this.railTicks.empty();
		this.ticks = [];
		const H = this.rail.clientHeight;
		const n = this.cards.length;
		if (!H || !n) return;
		const pad = 28;
		const usable = Math.max(1, H - pad * 2);
		// one tick per window if they fit, otherwise one per day
		let entries: { index: number; label: string | null }[] = [];
		if (n * 5 <= usable) {
			entries = this.cards.map((c, i) => ({ index: i, label: i === 0 || this.cards[i - 1].dayLabel !== c.dayLabel ? c.dayLabel : null }));
		} else {
			this.cards.forEach((c, i) => {
				if (i === n - 1 || this.cards[i + 1].dayLabel !== c.dayLabel) entries.push({ index: i, label: c.dayLabel });
			});
		}
		const m = entries.length;
		// stacked up from "now" at the bottom, never spread thinner than ~40px apart
		const gap = m > 1 ? Math.min(40, usable / (m - 1)) : 0;
		entries.forEach((e, j) => {
			const y = H - pad - (m - 1 - j) * gap;
			const t = this.railTicks.createDiv({ cls: "vh-tt-tick" });
			t.style.top = `${y}px`;
			if (e.label) t.createDiv({ cls: "vh-tt-tick-label", text: e.label });
			this.ticks.push({ el: t, y, index: e.index });
		});
		this.markRail();
	}

	private markRail(): void {
		let best: { el: HTMLElement; y: number; index: number } | null = null;
		for (const t of this.ticks) {
			if (t.index <= this.target && (!best || t.index > best.index)) best = t;
		}
		for (const t of this.ticks) t.el.toggleClass("is-active", t === best);
	}

	private nearestTick(e: MouseEvent) {
		const r = this.rail.getBoundingClientRect();
		const y = e.clientY - r.top;
		let best: (typeof this.ticks)[number] | null = null;
		for (const t of this.ticks) if (!best || Math.abs(t.y - y) < Math.abs(best.y - y)) best = t;
		return best && Math.abs(best.y - y) < 40 ? best : null;
	}

	/** Dock-style magnification around the pointer. */
	private magnify(e: MouseEvent | null): void {
		if (!e) {
			for (const t of this.ticks) t.el.style.removeProperty("--mag");
			this.railHover.removeClass("is-visible");
			this.rail.removeClass("is-hovering");
			return;
		}
		this.rail.addClass("is-hovering");
		const r = this.rail.getBoundingClientRect();
		const y = e.clientY - r.top;
		for (const t of this.ticks) {
			const dy = (t.y - y) / 42;
			t.el.style.setProperty("--mag", (1 + 1.6 * Math.exp(-dy * dy)).toFixed(3));
		}
		const near = this.nearestTick(e);
		if (near) {
			const c = this.cards[near.index];
			this.railHover.setText(c.isLatest ? "Now" : c.tick);
			this.railHover.style.top = `${near.y}px`;
			this.railHover.addClass("is-visible");
		} else {
			this.railHover.removeClass("is-visible");
		}
	}

	// ─────────────────────────── labels & input ───────────────────────────

	private updateLabels(): void {
		const c = this.cards[this.target];
		if (!c) return;
		this.whenEl.setText(c.isLatest ? "Now" : c.title);
		this.metaEl.setText(c.meta);
		this.restoreBtn.toggleClass("is-hidden", !this.host.canRestore(c));
	}

	private onWheel(e: WheelEvent): void {
		if ((e.target as HTMLElement).closest(".vh-tt-card.is-front .vh-tt-body")) {
			const b = (e.target as HTMLElement).closest(".vh-tt-body") as HTMLElement;
			if (b.scrollHeight > b.clientHeight + 4) return; // let the front window scroll its text
		}
		e.preventDefault();
		const now = performance.now();
		if (now - this.wheelLast > 250) this.wheelAcc = 0;
		this.wheelLast = now;
		this.wheelAcc += e.deltaY;
		const stepSize = 60;
		while (Math.abs(this.wheelAcc) >= stepSize) {
			const dir = Math.sign(this.wheelAcc);
			this.wheelAcc -= dir * stepSize;
			// scrolling up travels back in time, like Time Machine
			this.go(this.target + dir);
		}
	}

	private onKey(e: KeyboardEvent): void {
		if (e.key === "Escape") {
			e.preventDefault();
			this.close();
		} else if (e.key === "ArrowUp" || e.key === "ArrowLeft" || e.key === "PageUp") {
			e.preventDefault();
			this.go(this.target - 1);
		} else if (e.key === "ArrowDown" || e.key === "ArrowRight" || e.key === "PageDown") {
			e.preventDefault();
			this.go(this.target + 1);
		} else if (e.key === "Home") {
			e.preventDefault();
			this.go(0);
		} else if (e.key === "End") {
			e.preventDefault();
			this.go(this.cards.length - 1);
		} else if (e.key === " ") {
			e.preventDefault();
			this.player?.toggle();
		}
	}
}

function clamp(n: number, lo: number, hi: number): number {
	return Math.max(lo, Math.min(hi, n));
}

function cardKey(c: TravelCard): string {
	return c.versions[c.versions.length - 1].id;
}
