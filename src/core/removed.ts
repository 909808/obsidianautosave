import DiffMatchPatch from "diff-match-patch";
import { hashText } from "./hash";
import type { TypingRecording } from "./typing";
import { countWords } from "./words";

/**
 * Finds passages you wrote and later removed — however they were removed:
 * all at once, a few words per save while holding backspace, or typed and
 * deleted before a save ever happened (from the typing record).
 *
 * Each paragraph is followed from save to save as it grows, shrinks and is
 * edited; when one disappears, its fullest form is what's reported.
 */

export interface FoundPassage {
	text: string;
	words: number;
	/** version that held its fullest form (-1 if it was never in a saved version) */
	fromPos: number;
	/** version in which it was gone */
	atPos: number;
	/** only seen in the typing record, never in a saved version */
	unsaved: boolean;
}

export interface ScanVersion {
	pos: number;
	parent: number;
	hasTyping: boolean;
}

const dmp = new DiffMatchPatch();
dmp.Diff_Timeout = 0.5;
const WORD = /[\p{L}\p{N}'’]+/gu;

/** Same paragraph, edited? (grew or shrank at either end, or shares most words) */
export function sameParagraph(a: string, b: string): boolean {
	a = a.trim();
	b = b.trim();
	if (!a || !b) return false;
	const n = Math.min(a.length, b.length, 16);
	if (n >= 6 && (a.slice(0, n) === b.slice(0, n) || a.slice(-n) === b.slice(-n))) return true;
	const wa = new Set(a.toLowerCase().match(WORD) ?? []);
	const wb = new Set(b.toLowerCase().match(WORD) ?? []);
	if (wa.size < 3 || wb.size < 3) return false;
	let common = 0;
	for (const w of wa) if (wb.has(w)) common++;
	return common / (wa.size + wb.size - common) >= 0.5;
}

/** Carry paragraph identities from one text to the next; returns ids for the new lines and ids that ended. */
export function carryLines(prev: string[], prevIds: number[], next: string[]): { ids: number[]; ended: number[] } {
	const conv = dmp.diff_linesToChars_(prev.join("\n") + "\n", next.join("\n") + "\n");
	const diffs = dmp.diff_main(conv.chars1, conv.chars2, false);
	const ids = new Array<number>(next.length).fill(0);
	const ended: number[] = [];
	let i = 0;
	let j = 0;
	let k = 0;
	while (k < diffs.length) {
		if (diffs[k][0] === 0) {
			for (let c = 0; c < diffs[k][1].length; c++) ids[j++] = prevIds[i++];
			k++;
			continue;
		}
		const dels: number[] = [];
		const ins: number[] = [];
		while (k < diffs.length && diffs[k][0] !== 0) {
			for (let c = 0; c < diffs[k][1].length; c++) {
				if (diffs[k][0] === -1) dels.push(i++);
				else ins.push(j++);
			}
			k++;
		}
		const used = new Set<number>();
		for (const d of dels) {
			const m = ins.find((x) => !used.has(x) && sameParagraph(prev[d], next[x]));
			if (m !== undefined) {
				used.add(m);
				ids[m] = prevIds[d];
			} else {
				ended.push(prevIds[d]);
			}
		}
	}
	return { ids, ended };
}

/** Chunks deleted while typing (backspace runs, selections), replayed from a typing record. */
export function typingDeletions(base: string, rec: TypingRecording): string[] {
	if (hashText(base) !== rec.b) return [];
	let text = base;
	const out: string[] = [];
	for (const [, pos, del, ins] of rec.e) {
		if (pos < 0 || pos + del > text.length) return out;
		if (del > 0) out.push(text.slice(pos, pos + del));
		text = text.slice(0, pos) + ins + text.slice(pos + del);
	}
	return out;
}

export async function scanRemovedPassages(
	versions: ScanVersion[],
	getText: (pos: number) => Promise<string>,
	getTyping: (pos: number) => Promise<TypingRecording | null>,
	opts: { minWords?: number; finalText: string; pause?: () => Promise<boolean> }
): Promise<FoundPassage[]> {
	const minWords = opts.minWords ?? 6;
	const children = new Map<number, number>();
	for (const v of versions) if (v.parent >= 0) children.set(v.parent, (children.get(v.parent) ?? 0) + 1);
	const state = new Map<number, { lines: string[]; ids: number[] }>();
	const best = new Map<number, { text: string; words: number; pos: number }>();
	const found: FoundPassage[] = [];
	let nextId = 1;
	let n = 0;

	for (const v of versions) {
		let text: string;
		try {
			text = await getText(v.pos);
		} catch {
			continue;
		}
		const lines = text.split("\n");
		const ps = v.parent >= 0 ? state.get(v.parent) : undefined;
		let ids: number[];
		if (!ps) {
			ids = lines.map(() => nextId++);
		} else {
			const r = carryLines(ps.lines, ps.ids, lines);
			ids = r.ids.map((x) => x || nextId++);
			for (const e of r.ended) {
				const b = best.get(e);
				if (b && b.words >= minWords) found.push({ text: b.text, words: b.words, fromPos: b.pos, atPos: v.pos, unsaved: false });
			}
			if (v.hasTyping) {
				try {
					const rec = await getTyping(v.pos);
					if (rec) {
						for (const chunk of typingDeletions(ps.lines.join("\n"), rec)) {
							const t = chunk.trim();
							const w = countWords(t);
							if (w >= minWords) found.push({ text: t, words: w, fromPos: -1, atPos: v.pos, unsaved: true });
						}
					}
				} catch {
					/* a damaged record just means fewer finds */
				}
			}
			const left = (children.get(v.parent) ?? 1) - 1;
			children.set(v.parent, left);
			if (left <= 0) state.delete(v.parent);
		}
		lines.forEach((ln, idx) => {
			const w = countWords(ln);
			const b = best.get(ids[idx]);
			const t = ln.trim();
			if (!b || w > b.words || (w === b.words && t.length > b.text.length)) best.set(ids[idx], { text: t, words: w, pos: v.pos });
		});
		if ((children.get(v.pos) ?? 0) > 0) state.set(v.pos, { lines, ids });
		if (++n % 12 === 0 && opts.pause && !(await opts.pause())) return [];
	}

	// keep only what's really gone from the note now, once each
	const seen = new Set<string>();
	const final = opts.finalText;
	const out: FoundPassage[] = [];
	for (const f of found.sort((a, b) => b.words - a.words || Number(a.unsaved) - Number(b.unsaved))) {
		const probe = f.text.slice(0, 48);
		if (final.includes(probe)) continue;
		const key = f.text.slice(0, 64).toLowerCase();
		if ([...seen].some((s) => s.startsWith(key.slice(0, 32)) || key.startsWith(s.slice(0, 32)))) continue;
		seen.add(key);
		out.push(f);
	}
	return out.sort((a, b) => a.atPos - b.atPos);
}
