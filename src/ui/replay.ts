import { ReplayPlan, ReplayStep, applyStep } from "../core/typing";

export interface ReplayOptions {
	loop: boolean;
	/** longest a replay may take before it speeds up (ms) */
	maxDuration?: number;
	onUpdate?: (state: { progress: number; wpm: number | null; speed: number; playing: boolean; done: boolean }) => void;
}

/**
 * Plays a typing record into an element, key by key, with a caret — like a
 * screen recording of the writing, but made from text so it stays tiny.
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
	private beforeNode: Text;
	private afterNode: Text;
	private caretEl: HTMLElement;
	private typedTimes: number[];
	readonly speed: number;
	private scrollTarget: number | null = null;

	constructor(private el: HTMLElement, private plan: ReplayPlan, private opts: ReplayOptions) {
		const max = opts.maxDuration ?? 24_000;
		this.speed = plan.duration > max ? Math.min(60, plan.duration / max) : 1;
		this.typedTimes = plan.steps.filter((s) => s.kind === "edit" && s.typed).map((s) => s.t);
		this.text = plan.start;
		el.empty();
		el.addClass("is-replaying");
		this.beforeNode = document.createTextNode("");
		this.caretEl = createSpan({ cls: "vh-caret" });
		this.afterNode = document.createTextNode("");
		el.append(this.beforeNode, this.caretEl, this.afterNode);
		this.render();
	}

	get isPlaying(): boolean {
		return this.playing;
	}

	play(): void {
		if (this.playing) return;
		if (this.done) this.restart();
		this.playing = true;
		this.last = performance.now();
		this.raf = requestAnimationFrame((t) => this.frame(t));
		this.emit();
	}

	pause(): void {
		this.playing = false;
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
		this.el.scrollTop = 0;
		this.render();
	}

	/** Stop and leave the finished text in place. */
	destroy(finalText?: string): void {
		this.pause();
		this.el.removeClass("is-replaying");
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
				if (this.opts.loop) {
					this.el.addClass("is-rewinding");
					window.setTimeout(() => this.el.removeClass("is-rewinding"), 300);
					this.restart();
				} else {
					this.playing = false;
					this.emit();
					return;
				}
			}
		} else {
			this.elapsed += dt * this.speed;
			let changed = false;
			const steps = this.plan.steps;
			while (this.next < steps.length && steps[this.next].t <= this.elapsed) {
				const r = applyStep(this.text, steps[this.next] as ReplayStep);
				this.text = r.text;
				this.caret = r.caret;
				this.next++;
				changed = true;
			}
			if (changed) this.render();
			if (this.next >= steps.length) {
				this.done = true;
				this.caret = -1;
				this.render();
				this.holdUntil = now + 2600;
			}
		}
		this.followCaret();
		this.emit();
		this.raf = requestAnimationFrame((t) => this.frame(t));
	}

	private render(): void {
		const c = this.caret < 0 ? this.text.length : this.caret;
		this.beforeNode.nodeValue = this.text.slice(0, c);
		this.afterNode.nodeValue = this.text.slice(c);
		this.caretEl.toggleClass("is-hidden", this.caret < 0);
		if (this.caret >= 0) {
			const top = this.caretEl.offsetTop;
			const h = this.el.clientHeight;
			if (top < this.el.scrollTop + 40 || top > this.el.scrollTop + h - 80) this.scrollTarget = Math.max(0, top - h * 0.45);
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
			this.el.scrollTop = cur + d * 0.18;
		}
	}

	private wpm(): number | null {
		const t = this.elapsed;
		const win = 6000;
		let n = 0;
		// typed keys in the last few seconds of (original) typing time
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
			wpm: this.done ? null : this.wpm(),
			speed: this.speed,
			playing: this.playing,
			done: this.done,
		});
	}
}
