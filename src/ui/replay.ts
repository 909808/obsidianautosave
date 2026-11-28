import { ReplayPlan, applyStep } from "../core/typing";

export interface ReplayState {
	progress: number;
	/** position in the replay (ms) */
	at: number;
	/** clock time of what's on screen (epoch ms) */
	real: number;
	wpm: number | null;
	playing: boolean;
	done: boolean;
}

export interface ReplayOptions {
	loop: boolean;
	speed: number;
	onUpdate?: (s: ReplayState) => void;
}

interface Ghost {
	at: number;
	text: string;
	born: number;
	multiline: boolean;
}

const GHOST_MS = 620;

/**
 * Plays a typing record back into an element, key by key, at the real
 * speed it was typed (or faster, if you choose). Deleted text doesn't just
 * vanish: it folds closed where it was.
 */
export class ReplayPlayer {
	private text: string;
	private caret = -1;
	private next = 0;
	private elapsed = 0;
	private last = 0;
	private raf = 0;
	private holdUntil = 0;
	private playing = false;
	private done = false;
	private dirty = true;
	private ghosts: Ghost[] = [];
	private typedTimes: number[];
	private speed: number;
	private scrollTarget: number | null = null;
	/** text every 250 steps, so seeking is quick */
	private checkpoints: { i: number; text: string }[] | null = null;

	constructor(private el: HTMLElement, private plan: ReplayPlan, private opts: ReplayOptions) {
		this.speed = opts.speed;
		this.typedTimes = plan.steps.filter((s) => s.kind === "edit" && s.typed).map((s) => s.t);
		this.text = plan.start;
		el.addClass("is-replaying");
		this.render();
	}

	get duration(): number {
		return this.plan.duration;
	}

	/** The exact text on screen right now. */
	get currentText(): string {
		return this.text;
	}

	/** When the text on screen was typed (epoch ms). */
	get currentReal(): number {
		return this.next > 0 ? this.plan.steps[this.next - 1].real : this.plan.startReal;
	}

	/** Jump to a point in the replay (ms) and pause there. */
	seek(ms: number): void {
		this.pause();
		const steps = this.plan.steps;
		if (!this.checkpoints) {
			this.checkpoints = [{ i: 0, text: this.plan.start }];
			let t = this.plan.start;
			for (let i = 0; i < steps.length; i++) {
				t = applyStep(t, steps[i]).text;
				if ((i + 1) % 250 === 0) this.checkpoints.push({ i: i + 1, text: t });
			}
		}
		let cp = this.checkpoints[0];
		for (const c of this.checkpoints) if (c.i === 0 || steps[c.i - 1].t <= ms) cp = c;
		let text = cp.text;
		let i = cp.i;
		let caret = -1;
		while (i < steps.length && steps[i].t <= ms) {
			const r = applyStep(text, steps[i]);
			text = r.text;
			caret = r.caret;
			i++;
		}
		this.text = text;
		this.next = i;
		this.caret = i < steps.length ? caret : -1;
		this.elapsed = ms;
		this.done = i >= steps.length;
		this.holdUntil = 0;
		this.ghosts = [];
		this.render();
		this.emit();
	}

	setSpeed(s: number): void {
		this.speed = s;
	}

	setLoop(loop: boolean): void {
		this.opts.loop = loop;
	}

	get isPlaying(): boolean {
		return this.playing;
	}

	play(): void {
		if (this.playing) return;
		if (this.done) this.restart();
		this.playing = true;
		this.el.addClass("is-playing");
		this.last = performance.now();
		this.raf = requestAnimationFrame((t) => this.frame(t));
		this.emit();
	}

	pause(): void {
		this.playing = false;
		this.el.removeClass("is-playing");
		cancelAnimationFrame(this.raf);
		this.emit();
	}

	toggle(): void {
		if (this.playing) this.pause();
		else this.play();
	}

	restart(): void {
		this.text = this.plan.start;
		this.caret = -1;
		this.next = 0;
		this.elapsed = 0;
		this.done = false;
		this.holdUntil = 0;
		this.ghosts = [];
		this.el.scrollTop = 0;
		this.dirty = true;
		this.render();
	}

	destroy(finalText?: string): void {
		this.pause();
		this.el.removeClass("is-replaying", "is-playing");
		this.el.empty();
		this.el.setText(finalText ?? this.text);
	}

	private frame(now: number): void {
		if (!this.playing) return;
		const dt = Math.min(100, now - this.last);
		this.last = now;
		if (this.holdUntil) {
			if (now >= this.holdUntil) {
				this.holdUntil = 0;
				if (this.opts.loop) this.restart();
				else {
					this.playing = false;
					this.emit();
					return;
				}
			}
		} else {
			this.elapsed += dt * this.speed;
			const steps = this.plan.steps;
			while (this.next < steps.length && steps[this.next].t <= this.elapsed) {
				const s = steps[this.next];
				if (s.kind === "edit" && s.del > 0) {
					const removed = this.text.slice(s.pos, s.pos + s.del);
					if (removed.trim() && removed.length <= 600) {
						this.ghosts.push({ at: s.pos + s.ins.length, text: removed, born: now, multiline: removed.includes("\n") });
					}
				}
				const r = applyStep(this.text, s);
				for (const g of this.ghosts) {
					if (s.kind === "set") continue;
					if (g.born !== now && g.at > s.pos) g.at = Math.max(s.pos, g.at - s.del) + s.ins.length;
				}
				if (s.kind === "set") this.ghosts = [];
				this.text = r.text;
				this.caret = r.caret;
				this.next++;
				this.dirty = true;
			}
			if (this.next >= steps.length) {
				this.done = true;
				this.caret = -1;
				this.dirty = true;
				this.holdUntil = now + 2800;
			}
		}
		const n = this.ghosts.length;
		this.ghosts = this.ghosts.filter((g) => now - g.born < GHOST_MS);
		if (n || this.ghosts.length) this.dirty = true;
		if (this.dirty) this.render(now);
		this.followCaret();
		this.emit();
		this.raf = requestAnimationFrame((t) => this.frame(t));
	}

	private render(now = performance.now()): void {
		this.dirty = false;
		const el = this.el;
		el.empty();
		const text = this.text;
		const marks: { at: number; node: () => void }[] = [];
		for (const g of this.ghosts) {
			marks.push({
				at: g.at,
				node: () => {
					const a = Math.min(1, (now - g.born) / GHOST_MS);
					const ease = a * a * (3 - 2 * a);
					const span = el.createSpan({ cls: g.multiline ? "vh-r-ghost is-block" : "vh-r-ghost", text: g.text });
					span.style.opacity = (1 - ease).toFixed(3);
					// fold the deleted text closed so the words around it slide together
					if (!g.multiline) span.style.maxWidth = `${(g.text.length * 0.62 * (1 - ease)).toFixed(2)}em`;
				},
			});
		}
		let caretEl: HTMLElement | null = null;
		if (this.caret >= 0) marks.push({ at: this.caret, node: () => (caretEl = el.createSpan({ cls: "vh-caret" })) });
		marks.sort((a, b) => a.at - b.at);
		let from = 0;
		for (const m of marks) {
			const at = Math.min(m.at, text.length);
			if (at > from) el.appendText(text.slice(from, at));
			from = Math.max(from, at);
			m.node();
		}
		if (from < text.length) el.appendText(text.slice(from));
		const c = caretEl as HTMLElement | null;
		if (c) {
			const top = c.offsetTop;
			const h = el.clientHeight;
			if (top < el.scrollTop + 30 || top > el.scrollTop + h - 60) this.scrollTarget = Math.max(0, top - h * 0.45);
		}
	}

	private followCaret(): void {
		if (this.scrollTarget === null) return;
		const cur = this.el.scrollTop;
		const d = this.scrollTarget - cur;
		if (Math.abs(d) < 1) {
			this.el.scrollTop = this.scrollTarget;
			this.scrollTarget = null;
		} else {
			this.el.scrollTop = cur + d * 0.16;
		}
	}

	private wpm(): number | null {
		const t = this.elapsed;
		const win = 6000;
		let n = 0;
		for (let i = this.typedTimes.length - 1; i >= 0; i--) {
			const x = this.typedTimes[i];
			if (x > t) continue;
			if (x < t - win) break;
			n++;
		}
		if (n < 4) return null;
		return Math.round((n / 5) * (60_000 / win));
	}

	private emit(): void {
		this.opts.onUpdate?.({
			progress: this.plan.duration ? Math.min(1, this.elapsed / this.plan.duration) : 1,
			at: Math.min(this.elapsed, this.plan.duration),
			real: this.currentReal,
			wpm: this.done ? null : this.wpm(),
			playing: this.playing,
			done: this.done,
		});
	}
}
