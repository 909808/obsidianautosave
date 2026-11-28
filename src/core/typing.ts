import { hashText } from "./hash";

/**
 * Key-by-key typing record, stored next to each version so Lanes can
 * replay how the text was written, at the speed it was written.
 *
 * Entry: [msSincePreviousKey, position, deletedCount, insertedText, gaps?]
 *   gaps present → it happened key by key (a typed run or a run of backspaces);
 *   gaps[i] is the pause before key i+1, in 10 ms units.
 *   gaps absent  → one instant edit (paste, autocomplete, Enter with indent…).
 * A minute of typing is roughly 1–2 KB.
 *
 * Edits that weren't typing are tagged in `k` (entry index → what it was):
 * paste, cut, undo, redo, drop (drag and drop), complete (autocomplete).
 */
export type TypingEntry = [number, number, number, string, number[]?];

export interface TypingRecording {
	/** fingerprint of the text the edits start from */
	b: string;
	/** time of the first edit (epoch ms) */
	s: number;
	e: TypingEntry[];
	/** [entry index, kind] for edits that weren't typed: paste, cut, undo, redo, drop, complete */
	k?: [number, EditKind][];
}

export type EditKind = "paste" | "cut" | "undo" | "redo" | "drop" | "complete";

/** An edit in sequential coordinates (each applies to the result of the previous one). */
export interface TextChange {
	from: number;
	to: number;
	insert: string;
}

const RUN_BREAK_MS = 3000;

export class TypingRecorder {
	private base: string | null = null;
	private length = 0;
	private start = 0;
	private lastKey = 0;
	private entries: TypingEntry[] = [];
	private kinds: [number, EditKind][] = [];
	/** entries before this index are frozen (a version may be about to take them) */
	private sealed = 0;

	get active(): boolean {
		return this.base !== null;
	}

	begin(baseText: string, now: number): void {
		this.base = hashText(baseText);
		this.length = baseText.length;
		this.start = now;
		this.lastKey = now;
		this.entries = [];
		this.kinds = [];
		this.sealed = 0;
	}

	reset(): void {
		this.base = null;
		this.entries = [];
		this.kinds = [];
		this.sealed = 0;
	}

	/** `kind`: what the edit was, when it wasn't typing (a paste, an undo…) */
	record(changes: TextChange[], now: number, kind?: EditKind): void {
		if (!this.active) return;
		changes.forEach((c, i) => this.push(c, i === 0 ? now : this.lastKey, kind));
	}

	private push(c: TextChange, now: number, kind?: EditKind): void {
		const del = c.to - c.from;
		const ins = c.insert;
		if (del === 0 && !ins) return;
		this.length += ins.length - del;
		const gapMs = Math.max(0, now - this.lastKey);
		const gap = Math.min(600, Math.round(gapMs / 10));
		this.lastKey = now;
		if (kind) {
			// never folded into a typed run
			this.entries.push([Math.round(gapMs), c.from, del, ins]);
			this.kinds.push([this.entries.length - 1, kind]);
			return;
		}
		const last = this.entries.length > this.sealed ? this.entries[this.entries.length - 1] : undefined;
		if (last && last[4] && gapMs < RUN_BREAK_MS) {
			// next key of a typed run
			if (last[2] === 0 && del === 0 && ins.length === 1 && c.from === last[1] + last[3].length) {
				last[3] += ins;
				last[4].push(gap);
				return;
			}
			// next backspace of a run of backspaces
			if (last[3] === "" && last[2] > 0 && !ins && del === 1 && c.to === last[1]) {
				last[1] = c.from;
				last[2] += 1;
				last[4].push(gap);
				return;
			}
		}
		const keyByKey = (del === 0 && ins.length === 1) || (!ins && del === 1);
		this.entries.push(keyByKey ? [Math.round(gapMs), c.from, del, ins, []] : [Math.round(gapMs), c.from, del, ins]);
	}

	/** Freeze what's been typed so far; returns what a version taken now would contain. */
	mark(): { count: number; length: number; time: number } {
		this.sealed = this.entries.length;
		return { count: this.entries.length, length: this.length, time: this.lastKey };
	}

	/**
	 * Hand the edits up to `mark` to a version whose text is `content`, and
	 * start the next record from that text. Returns null if nothing usable.
	 */
	take(mark: { count: number; length: number; time: number }, content: string): TypingRecording | null {
		if (!this.active || mark.count === 0) return null;
		const head = this.entries.slice(0, mark.count);
		const rest = this.entries.slice(mark.count);
		const headKinds = this.kinds.filter(([i]) => i < mark.count);
		const rec: TypingRecording | null =
			mark.length === content.length && this.base ? { b: this.base, s: this.start, e: head, ...(headKinds.length ? { k: headKinds } : {}) } : null;
		this.base = hashText(content);
		this.start = mark.time;
		this.entries = rest;
		this.kinds = this.kinds.filter(([i]) => i >= mark.count).map(([i, k]) => [i - mark.count, k]);
		this.sealed = 0;
		return rec;
	}
}

// ───────────────────────────── replay ─────────────────────────────

/** t = position in the replay (ms, long pauses shortened); real = the clock time it happened (epoch ms) */
export type ReplayStep =
	| { t: number; real: number; kind: "edit"; pos: number; del: number; ins: string; typed: boolean }
	| { t: number; real: number; kind: "set"; text: string };

export interface ReplayPlan {
	start: string;
	/** clock time of the start text */
	startReal: number;
	steps: ReplayStep[];
	/** total replay length in ms (pauses already shortened) */
	duration: number;
	typedKeys: number;
}

export interface ReplayPart {
	rec: TypingRecording | null;
	/** exact text of the version this part ends at */
	text: string;
	/** when that version was saved */
	time?: number;
}

/**
 * Turn a chain of versions (with or without typing records) into a timed list
 * of edits. Typing is replayed exactly; any version without a usable record
 * is simply swapped in, so the replay always ends on the real text.
 */
export function buildReplay(
	start: string,
	parts: ReplayPart[],
	opts: { maxPause?: number; maxKeyGap?: number } = {}
): ReplayPlan {
	const maxPause = opts.maxPause ?? 1200;
	const maxKeyGap = opts.maxKeyGap ?? 700;
	const steps: ReplayStep[] = [];
	let cur = start;
	let t = 0;
	let typedKeys = 0;
	const first = parts[0];
	const startReal = first?.rec?.s ?? first?.time ?? 0;
	let real = startReal;
	for (const part of parts) {
		if (part.rec && hashText(cur) === part.rec.b) {
			const local: ReplayStep[] = [];
			let sim = cur;
			let lt = t;
			let lr = Math.max(real, part.rec.s);
			let keys = 0;
			let ok = true;
			for (const [dt, pos, del, ins, gaps] of part.rec.e) {
				if (pos < 0 || pos + del > sim.length) {
					ok = false;
					break;
				}
				lt += Math.min(dt, maxPause);
				lr += dt;
				if (gaps && del === 0 && ins.length) {
					for (let i = 0; i < ins.length; i++) {
						if (i > 0) {
							const g = (gaps[i - 1] ?? 0) * 10;
							lt += Math.min(g, maxKeyGap);
							lr += g;
						}
						local.push({ t: lt, real: lr, kind: "edit", pos: pos + i, del: 0, ins: ins[i], typed: true });
					}
					keys += ins.length;
				} else if (gaps && !ins && del > 0) {
					for (let i = 0; i < del; i++) {
						if (i > 0) {
							const g = (gaps[i - 1] ?? 0) * 10;
							lt += Math.min(g, maxKeyGap);
							lr += g;
						}
						local.push({ t: lt, real: lr, kind: "edit", pos: pos + del - 1 - i, del: 1, ins: "", typed: true });
					}
					keys += del;
				} else {
					local.push({ t: lt, real: lr, kind: "edit", pos, del, ins, typed: false });
				}
				sim = sim.slice(0, pos) + ins + sim.slice(pos + del);
			}
			if (ok && sim === part.text) {
				steps.push(...local);
				t = lt;
				real = lr;
				typedKeys += keys;
				cur = sim;
				continue;
			}
		}
		if (cur !== part.text) {
			t += 350;
			real = part.time ?? real;
			steps.push({ t, real, kind: "set", text: part.text });
			cur = part.text;
		}
	}
	return { start, startReal, steps, duration: t, typedKeys };
}

export function applyStep(text: string, s: ReplayStep): { text: string; caret: number } {
	if (s.kind === "set") return { text: s.text, caret: -1 };
	return { text: text.slice(0, s.pos) + s.ins + text.slice(s.pos + s.del), caret: s.pos + s.ins.length };
}
