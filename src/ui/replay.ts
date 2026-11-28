import { ReplayPlan } from "../core/typing";

export interface ReplayState {
	progress: number;
	wpm: number | null;
	speed: number;
	playing: boolean;
	done: boolean;
}

export interface ReplayOptions {
	loop: boolean;
	/** longest a replay may take before it speeds up (ms) */
	maxDuration?: number;
	onUpdate?: (s: ReplayState) => void;
}

interface Ghost {
	at: number;
	text: string;
	born: number;
}

/**
 * Plays a typing record back into an element, key by key.
 * Text typed in this stretch that made it into the saved version is marked
 * as kept; text that was typed and later deleted is shown as not kept, and
 * fades away where it was deleted.
 */
export class ReplayPlayer {
	private text: string;
	/** per character: 0 = was already there, >0 = typed during this replay */
	private ids: number[];
	private kept = new Set<number>();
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
	readonly speed: number;
	private scrollTarget: number | null = null;
	private caretEl: HTMLElement | null = null;
	private nextId = 1;

	constructor(private el: HTMLElement, private plan: ReplayPlan, private opts: ReplayOptions) {
		const max = opts.maxDuration ?? 24_000;
		this.speed = plan.duration > max ? Math.min(60, plan.duration / max) : 1;
		this.typedTimes = plan.steps.filter((s) => s.kind === "edit" && s.typed).map((s) => s.t);
		this.computeKept();
		this.text = plan.start;
		this.ids = new Array(plan.start.length).fill(0);
		el.addClass("is-replaying");
		this.render();
	}

	/** Which typed characters survive to the end of the replay. */
	private computeKept(): void {
		let ids: number[] = new Array(this.plan.start.length).fill(0);
		let id = 1;
		for (const s of this.plan.steps) {
			if (s.kind === "set") {
				ids = new Array(s.text.length).fill(0);
				continue;
			}
			const add = Array.from({ length: s.ins.length }, () => id++);
			ids.splice(s.pos, s.del, ...add);
		}
		for (const x of ids) if (x) this.kept.add(x);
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
		this.ids = new Array(this.text.length).fill(0);
		this.caret = -1;
		this.next = 0;
		this.elapsed = 0;
		this.done = false;
		this.holdUntil = 0;
		this.ghosts = [];
		this.nextId = 1;
		this.el.scrollTop = 0;
		this.dirty = true;
		this.render();
	}

	destroy(finalText?: string): void {
		this.pause();
		this.el.removeClass("is-replaying");
		this.el.empty();
		this.el.setText(finalText ?? this.text);
	}

	private apply(i: number, now: number): void {
		const s = this.plan.steps[i];
		if (s.kind === "set") {
			this.text = s.text;
			this.ids = new Array(s.text.length).fill(0);
			this.caret = -1;
			this.ghosts = [];
			return;
		}
		const removed = this.text.slice(s.pos, s.pos + s.del);
		this.text = this.text.slice(0, s.pos) + s.ins + this.text.slice(s.pos + s.del);
		const add: number[] = [];
		for (let k = 0; k < s.ins.length; k++) add.push(this.nextId++);
		this.ids.splice(s.pos, s.del, ...add);
		this.caret = s.pos + s.ins.length;
		for (const g of this.ghosts) {
			if (g.at > s.pos) g.at = Math.max(s.pos, g.at - s.del) + s.ins.length;
		}
		if (removed.trim() && s.typed) this.ghosts.push({ at: s.pos, text: removed, born: now });
	}

	private frame(now: number): void {
		if (!this.playing) return;
		const dt = Math.min(100, now - this.last);
		this.last = now;
		if (this.holdUntil) {
			if (now >= this.holdUntil) {
				this.holdUntil = 0;
				if (this.opts.loop) {
					this.restart();
				} else {
					this.playing = false;
					this.emit();
					return;
				}
			}
		} else {
			this.elapsed += dt * this.speed;
			const steps = this.plan.steps;
			while (this.next < steps.length && steps[this.next].t <= this.elapsed) {
				this.apply(this.next, now);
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
		const before = this.ghosts.length;
		this.ghosts = this.ghosts.filter((g) => now - g.born < 520);
		if (this.ghosts.length || before) this.dirty = true;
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
		const ids = this.ids;
		const caret = this.caret;
		const ghosts = this.ghosts.slice().sort((a, b) => a.at - b.at);
		let g = 0;
		const cls = (id: number) => (id === 0 ? "" : this.kept.has(id) ? "vh-r-kept" : "vh-r-gone");
		const putGhosts = (at: number) => {
			while (g < ghosts.length && ghosts[g].at === at) {
				const age = Math.min(1, (now - ghosts[g].born) / 520);
				const span = el.createSpan({ cls: "vh-r-ghost", text: ghosts[g].text });
				span.style.opacity = (1 - age).toFixed(2);
				g++;
			}
		};
		let i = 0;
		while (i <= text.length) {
			if (i === caret) this.caretEl = el.createSpan({ cls: "vh-caret" });
			putGhosts(i);
			if (i === text.length) break;
			const c = cls(ids[i]);
			let j = i + 1;
			while (j < text.length && cls(ids[j]) === c && j !== caret && !(g < ghosts.length && ghosts[g].at === j)) j++;
			const chunk = text.slice(i, j);
			if (c) el.createSpan({ cls: c, text: chunk });
			else el.appendText(chunk);
			i = j;
		}
		while (g < ghosts.length) putGhosts(ghosts[g].at);
		if (caret < 0) this.caretEl = null;
		if (this.caretEl) {
			const top = this.caretEl.offsetTop;
			const h = el.clientHeight;
			if (top < el.scrollTop + 40 || top > el.scrollTop + h - 80) this.scrollTarget = Math.max(0, top - h * 0.45);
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
			wpm: this.done ? null : this.wpm(),
			speed: this.speed,
			playing: this.playing,
			done: this.done,
		});
	}
}
