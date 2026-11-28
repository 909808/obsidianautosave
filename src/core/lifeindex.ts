import { Trace, TraceRun } from "./trace";
import { queryPattern, snippetAt, Snippet } from "./search";
import type { TypingRecording } from "./typing";

/**
 * A note's whole life, ready to search: every piece of text it ever had, in
 * place, with when it was written and when (if ever) it was cut. Built once
 * from the history and then kept up to date a save at a time, so a search
 * reads this instead of every version of every note.
 *
 * Built save by save, and keystroke by keystroke where the typing record has
 * it, so text typed and deleted between saves is in here too.
 */

export type LifeState = "current" | "cut" | "unsaved";

export interface LifeHit {
	/** where the match starts in the note's whole-life text (unique within one search) */
	at: number;
	/** the matched text, as it was */
	text: string;
	/** the match with some text around it, as it read at the time */
	snippet: Snippet;
	/** in the note now / cut at some point / typed and deleted before it was ever saved */
	state: LifeState;
	/** the save in which it was first there in full */
	writtenPos: number;
	/** the save that no longer had it (-1 if it's still in the note) */
	cutPos: number;
}

/** What the index reads a note's history from: versions oldest first, by position. */
export interface LifeSource {
	count: number;
	id(pos: number): string;
	text(pos: number): Promise<string | null>;
	typing(pos: number): Promise<TypingRecording | null>;
}

interface Saved {
	v: 1;
	count: number;
	lastId: string;
	edits: number;
	replaced: number[];
	/** [text, written by edit, deleted by edit (0 = still there)] */
	runs: [string, number, number][];
	/** edit id → the version it happened in */
	ev: number[];
}

const ROOM = 60;

export class LifeIndex {
	private trace = new Trace("");
	/** edit id → the version (position) it happened in */
	private editVersion: number[] = [0];
	/** versions read so far */
	count = 0;
	/** id of the last version read (to tell that the history still matches) */
	lastId = "";

	/**
	 * Bring an index up to date with the history: carry on from where it left
	 * off if the history still starts the same way, otherwise start over.
	 * `pause` lets a long build yield; returning false stops it (null).
	 */
	static async update(prev: LifeIndex | null, src: LifeSource, pause?: () => Promise<boolean>): Promise<{ index: LifeIndex; changed: boolean } | null> {
		const fits = !!prev && prev.count > 0 && prev.count <= src.count && src.id(prev.count - 1) === prev.lastId;
		const idx = fits && prev ? prev : new LifeIndex();
		if (idx.count === src.count && (fits || src.count === 0)) return { index: idx, changed: !fits };
		for (let pos = idx.count; pos < src.count; pos++) {
			if (pause && pos % 25 === 24 && !(await pause())) return null;
			const text = await src.text(pos);
			if (text !== null) {
				const before = idx.trace.editCount;
				idx.trace.step(text, await src.typing(pos));
				for (let e = before + 1; e <= idx.trace.editCount; e++) idx.editVersion[e] = pos;
			}
			idx.count = pos + 1;
			idx.lastId = src.id(pos);
		}
		return { index: idx, changed: true };
	}

	/** Every place the query appears (or appeared), newest goings first, then what's in the note now. */
	search(query: string, limit = 200): LifeHit[] {
		const re = queryPattern(query);
		if (!re) return [];
		const all = new RegExp(re.source, "giu");
		const runs = this.trace.allRuns();
		const hits: LifeHit[] = [];
		const ver = (edit: number) => this.editVersion[edit] ?? 0;

		// what's in the note now
		const cur: number[] = []; // visible runs, in order
		let curText = "";
		const curStart: number[] = [];
		runs.forEach((r, i) => {
			if (r.del) return;
			cur.push(i);
			curStart.push(curText.length);
			curText += r.text;
		});
		const coveringCur = (a: number, b: number): number[] => {
			const out: number[] = [];
			for (let k = upper(curStart, a); k < cur.length && curStart[k] < b; k++) out.push(cur[k]);
			return out;
		};
		for (let m = all.exec(curText); m && hits.length < limit; m = all.exec(curText)) {
			if (!m[0].length) {
				all.lastIndex++;
				continue;
			}
			const covered = coveringCur(m.index, m.index + m[0].length);
			const by = Math.max(0, ...covered.map((i) => runs[i].by ?? 0));
			hits.push({ at: -1 - m.index, text: m[0], snippet: snippetAt(curText, m.index, m[0].length, ROOM), state: "current", writtenPos: ver(by), cutPos: -1 });
		}

		// everything, cut text included, where it was
		let full = "";
		const start: number[] = [];
		for (const r of runs) {
			start.push(full.length);
			full += r.text;
		}
		const gone: LifeHit[] = [];
		all.lastIndex = 0;
		for (let m = all.exec(full); m && gone.length < limit; m = all.exec(full)) {
			if (!m[0].length) {
				all.lastIndex++;
				continue;
			}
			const a = m.index;
			const b = a + m[0].length;
			const covered: number[] = [];
			for (let i = upper(start, a); i < runs.length && start[i] < b; i++) covered.push(i);
			// still all there: already found above
			if (covered.every((i) => !runs[i].del)) continue;
			const by = Math.max(0, ...covered.map((i) => runs[i].by ?? 0));
			const del = Math.min(...covered.map((i) => runs[i].del || Infinity));
			// its parts were never there at the same time
			if (!(by < del)) continue;
			const t = del - 1;
			gone.push({
				at: a,
				text: m[0],
				snippet: this.snippetAt(runs, start, a, b, t),
				state: ver(by) === ver(del) ? "unsaved" : "cut",
				writtenPos: ver(by),
				cutPos: ver(del),
			});
		}
		gone.sort((x, y) => y.cutPos - x.cutPos || x.at - y.at);
		return [...gone, ...hits].slice(0, limit);
	}

	/** The match with the text around it as it read just before it was cut (only what was there at that moment). */
	private snippetAt(runs: readonly TraceRun[], start: number[], a: number, b: number, t: number): Snippet {
		const alive = (r: TraceRun) => (r.by ?? 0) <= t && (r.del === 0 || r.del > t);
		let before = "";
		for (let i = upper(start, a); i >= 0 && before.length < ROOM; i--) {
			const r = runs[i];
			const end = Math.min(r.text.length, a - start[i]);
			if (end <= 0 || !alive(r)) continue;
			before = r.text.slice(Math.max(0, end - (ROOM - before.length)), end) + before;
		}
		let after = "";
		for (let i = upper(start, b - 1); i < runs.length && after.length < ROOM; i++) {
			const r = runs[i];
			const from = Math.max(0, b - start[i]);
			if (from >= r.text.length || !alive(r)) continue;
			after += r.text.slice(from, from + (ROOM - after.length));
		}
		let match = "";
		for (let i = upper(start, a); i < runs.length && start[i] < b; i++) {
			const r = runs[i];
			match += r.text.slice(Math.max(0, a - start[i]), Math.min(r.text.length, b - start[i]));
		}
		// cut long context at a word boundary
		const cutBefore = before.length >= ROOM;
		const cutAfter = after.length >= ROOM;
		if (cutBefore) before = before.replace(/^\S*\s/, "");
		if (cutAfter) after = after.replace(/\s\S*$/, "");
		const flat = (x: string) => x.replace(/\s+/g, " ");
		return { before: (cutBefore ? "…" : "") + flat(before), match: flat(match), after: flat(after) + (cutAfter ? "…" : "") };
	}

	toJSON(): Saved {
		const st = this.trace.exportState();
		return {
			v: 1,
			count: this.count,
			lastId: this.lastId,
			edits: st.edits,
			replaced: st.replaced,
			runs: st.runs.map((r) => [r.text, r.by ?? 0, r.del]),
			ev: this.editVersion,
		};
	}

	static fromJSON(o: unknown): LifeIndex | null {
		const s = o as Partial<Saved> | null;
		if (!s || s.v !== 1 || !Array.isArray(s.runs) || !Array.isArray(s.ev) || typeof s.count !== "number") return null;
		const idx = new LifeIndex();
		idx.trace = Trace.fromState({
			runs: s.runs.map(([text, by, del]) => ({ text, added: true, del, by })),
			edits: s.edits ?? 0,
			replaced: s.replaced ?? [],
		});
		idx.editVersion = s.ev;
		idx.count = s.count;
		idx.lastId = s.lastId ?? "";
		return idx;
	}
}

/** Index of the last entry in sorted `starts` that is ≤ x (0 if none). */
function upper(starts: number[], x: number): number {
	let lo = 0;
	let hi = starts.length - 1;
	let ans = 0;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (starts[mid] <= x) {
			ans = mid;
			lo = mid + 1;
		} else hi = mid - 1;
	}
	return ans;
}
