import { buildHunks, diffTexts } from "./textdiff";
import { makeDelta } from "./delta";
import { countWords } from "./words";

export interface Removal {
	/** the passage that disappeared */
	text: string;
	words: number;
}

/**
 * Passages (not typos) that were in `before` and are gone in `after`:
 * at least `minWords` words, mostly deleted rather than rewritten, and not
 * simply moved somewhere else in the note.
 */
export function findRemovals(before: string, after: string, minWords = 8): Removal[] {
	if (before === after) return [];
	// quick check on the raw edit: skip the word diff unless enough text vanished
	let deleted = 0;
	for (const op of makeDelta(before, after)) if (typeof op === "number" && op < 0) deleted -= op;
	if (deleted < minWords * 3) return [];
	const out: Removal[] = [];
	for (const h of buildHunks(diffTexts(before, after))) {
		const dw = countWords(h.del);
		if (dw < minWords) continue;
		if (countWords(h.ins) > dw * 0.4) continue; // rewritten, not removed
		const text = h.del.trim();
		const probe = text.slice(0, 60);
		if (probe.length >= 20 && after.includes(probe)) continue; // moved, not removed
		out.push({ text, words: dw });
	}
	return out;
}
