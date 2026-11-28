import DiffMatchPatch from "diff-match-patch";
import { hashText } from "./hash";
import { diffTexts, Piece, PieceType } from "./textdiff";
import type { TypingRecording } from "./typing";

/**
 * The full story of a stretch of writing: the text as it ended, with every
 * piece deleted along the way kept where it was.
 *
 * It's built step by step (save by save, and keystroke by keystroke where the
 * typing record has it), so nothing written and deleted in between is lost to
 * a before/after comparison. A deleted piece stays in place, marked, instead
 * of disappearing.
 */

const dmp = new DiffMatchPatch();
dmp.Diff_Timeout = 1;

export interface TraceRun {
	text: string;
	/** written during this stretch (not in the text it started from) */
	added: boolean;
	/** id of the edit that deleted it (0 = still there) */
	del: number;
	/** id of the edit that wrote it */
	by?: number;
}

const WORD = /[\p{L}\p{N}'’]+/gu;
export const countCutWords = (t: string) => (t.match(WORD) ?? []).length;

export class Trace {
	private runs: TraceRun[];
	private edits = 0;
	/** edits that replaced text (deleted some and wrote something in its place) */
	private replaced = new Set<number>();

	constructor(base: string) {
		this.runs = base ? [{ text: base, added: false, del: 0 }] : [];
	}

	/** how many edits so far (each edit has an id, 1, 2, 3… in the order they happened) */
	get editCount(): number {
		return this.edits;
	}

	/** Every piece of text, in place: what's there now, and everything deleted along the way. */
	allRuns(): readonly TraceRun[] {
		this.compact();
		return this.runs;
	}

	/** For saving and loading (the search index keeps a note's whole trace). */
	exportState(): { runs: TraceRun[]; edits: number; replaced: number[] } {
		this.compact();
		return { runs: this.runs, edits: this.edits, replaced: [...this.replaced] };
	}

	static fromState(st: { runs: TraceRun[]; edits: number; replaced: number[] }): Trace {
		const t = new Trace("");
		t.runs = st.runs;
		t.edits = st.edits;
		t.replaced = new Set(st.replaced);
		return t;
	}

	/** the text as it stands now */
	get text(): string {
		let s = "";
		for (const r of this.runs) if (!r.del) s += r.text;
		return s;
	}

	/** Index of the first visible run starting at visible offset `pos` (splitting one if needed); deleted runs there stay to its left. */
	private split(pos: number): number {
		let seen = 0;
		for (let i = 0; i < this.runs.length; i++) {
			const r = this.runs[i];
			if (r.del) continue;
			if (seen + r.text.length > pos) {
				const k = pos - seen;
				if (k === 0) return i;
				this.runs.splice(i, 1, { ...r, text: r.text.slice(0, k) }, { ...r, text: r.text.slice(k) });
				return i + 1;
			}
			seen += r.text.length;
		}
		return this.runs.length;
	}

	/** Delete `len` characters at `pos` (of the text as it stands) and insert `ins` there. */
	edit(pos: number, len: number, ins: string): void {
		const id = ++this.edits;
		let i = this.split(pos);
		let left = len;
		while (left > 0 && i < this.runs.length) {
			const r = this.runs[i];
			if (r.del) {
				i++;
				continue;
			}
			if (r.text.length > left) {
				this.runs.splice(i, 1, { ...r, text: r.text.slice(0, left), del: id }, { ...r, text: r.text.slice(left) });
				left = 0;
			} else {
				r.del = id;
				left -= r.text.length;
			}
			i++;
		}
		if (ins) {
			this.runs.splice(i, 0, { text: ins, added: true, del: 0, by: id });
			if (len > 0) this.replaced.add(id);
		}
		if (this.runs.length > 4000) this.compact();
	}

	/** Step to `next` by its differences from the text as it stands (word by word, so a changed word reads as one). */
	diffTo(next: string): void {
		const cur = this.text;
		if (cur === next) return;
		const pieces = diffTexts(cur, next);
		let pos = 0;
		for (let k = 0; k < pieces.length; k++) {
			const p = pieces[k];
			const nx = pieces[k + 1];
			if (p.type === "eq") {
				pos += p.text.length;
			} else if (p.type === "del") {
				// a deletion next to an insertion is one replacement
				const ins = nx?.type === "ins" ? nx.text : "";
				pos = this.replace(pos, p.text, ins);
				if (ins) k++;
			} else if (nx?.type === "del") {
				pos = this.replace(pos, nx.text, p.text);
				k++;
			} else {
				this.edit(pos, 0, p.text);
				pos += p.text.length;
			}
		}
	}

	/**
	 * Replace `del` (at `pos`) with `ins`; returns the position after it. A word
	 * caught half-typed by a save ("nobod" → "nobody") is just finished, not
	 * replaced, and one cut short ("nobody" → "nobo") just loses its end.
	 */
	private replace(pos: number, del: string, ins: string): number {
		if (del && ins && ins.startsWith(del)) {
			this.edit(pos + del.length, 0, ins.slice(del.length));
		} else if (del && ins && del.startsWith(ins)) {
			this.edit(pos + ins.length, del.length - ins.length, "");
		} else {
			this.edit(pos, del.length, ins);
		}
		return pos + ins.length;
	}

	/**
	 * Step to `next`, keystroke by keystroke if the typing record matches
	 * (so text typed and deleted between saves is kept), otherwise by difference.
	 */
	step(next: string, rec: TypingRecording | null): void {
		if (rec && rec.e.length && hashText(this.text) === rec.b) {
			const saved = this.runs.map((r) => ({ ...r }));
			const savedEdits = this.edits;
			const savedReplaced = new Set(this.replaced);
			let ok = true;
			let len = this.text.length;
			for (const [, pos, del, ins] of rec.e) {
				if (pos < 0 || pos + del > len) {
					ok = false;
					break;
				}
				this.edit(pos, del, ins);
				len += ins.length - del;
			}
			if (ok && this.text === next) return;
			this.runs = saved;
			this.edits = savedEdits;
			this.replaced = savedReplaced;
		}
		this.diffTo(next);
	}

	private compact(): void {
		const out: TraceRun[] = [];
		for (const r of this.runs) {
			if (!r.text) continue;
			const last = out[out.length - 1];
			if (last && last.added === r.added && last.del === r.del && last.by === r.by) last.text += r.text;
			else out.push({ ...r });
		}
		this.runs = out;
	}

	/**
	 * For display: the text as it ended, with deleted pieces as "del".
	 * Text that was there before this stretch and got deleted always shows.
	 * Text written and deleted within the stretch shows when it's at least
	 * `minWords` words (a typo fix or a half-typed word doesn't clutter it).
	 * A typo deleted inside a passage that was later cut is left out of that
	 * passage, so the cut reads the way it was when it went.
	 */
	pieces(minWords = 3): Piece[] {
		this.compact();
		const runs = this.runs;
		const out: Piece[] = [];
		const push = (type: PieceType, text: string) => {
			if (!text) return;
			const last = out[out.length - 1];
			if (last && last.type === type) last.text += text;
			else out.push({ type, text });
		};
		let i = 0;
		while (i < runs.length) {
			const r = runs[i];
			if (!r.del) {
				push(r.added ? "ins" : "eq", r.text);
				i++;
				continue;
			}
			// a stretch of deleted runs with nothing visible between them
			let j = i;
			while (j < runs.length && runs[j].del) j++;
			const group = runs.slice(i, j);
			const keep = group.filter((g, k) => {
				const before = group[k - 1];
				const after = group[k + 1];
				// deleted before the text on both sides of it was: it wasn't there when they went
				if (before && after && g.del < before.del && g.del < after.del) return false;
				// a word or two written and then retyped differently: a correction, not a cut
				if (g.added && this.replaced.has(g.del) && countCutWords(g.text) < minWords) return false;
				return true;
			});
			const text = keep.map((g) => g.text).join("");
			const fromBefore = keep.some((g) => !g.added);
			if (fromBefore || countCutWords(text) >= minWords) {
				// keep it a change of its own, unless the text right after it is what replaced it
				const sep = () => out.push({ type: "eq", text: "" });
				if (out[out.length - 1]?.type === "ins") sep();
				push("del", text);
				const next = runs[j];
				const ids = new Set(keep.map((g) => g.del));
				if (next && !next.del && next.added && !(next.by !== undefined && ids.has(next.by) && this.replaced.has(next.by))) sep();
			}
			i = j;
		}
		return out;
	}
}

/** Build the trace of a stretch: from `base`, through each version in order. */
export async function buildTrace(
	base: string,
	steps: { text(): Promise<string | null>; typing(): Promise<TypingRecording | null> }[]
): Promise<Trace> {
	const t = new Trace(base);
	for (const s of steps) {
		const next = await s.text();
		if (next === null) continue;
		t.step(next, await s.typing());
	}
	return t;
}

/** Cuts in a set of pieces: deleted stretches of at least `minWords` words. */
export function countCuts(pieces: Piece[], minWords = 3): number {
	return pieces.filter((p) => p.type === "del" && countCutWords(p.text) >= minWords).length;
}

/** Where each change (hunk) sits in the final text, in the order renderDiff numbers them. */
export function hunkOffsets(pieces: Piece[]): number[] {
	const out: number[] = [];
	let at = 0;
	let inHunk = false;
	for (const p of pieces) {
		if (p.type === "eq") {
			inHunk = false;
			at += p.text.length;
			continue;
		}
		if (!inHunk) {
			inHunk = true;
			out.push(at);
		}
		if (p.type === "ins") at += p.text.length;
	}
	return out;
}

/** Where offset `pos` of `from` lands in `to`. */
export function mapOffset(from: string, to: string, pos: number): number {
	if (from === to) return pos;
	const diffs = dmp.diff_main(from, to);
	return dmp.diff_xIndex(diffs, pos);
}
