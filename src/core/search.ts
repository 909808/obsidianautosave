import type { TypingRecording } from "./typing";
import { typingDeletions } from "./removed";

/**
 * Search everything a note has ever said: every saved version, plus text that
 * was typed and deleted before it was ever saved (from the typing record).
 */

export interface Snippet {
	before: string;
	match: string;
	after: string;
}

export interface SearchHit {
	/** the last version (in time) that still had it */
	pos: number;
	/** the first version that had it */
	firstPos: number;
	snippet: Snippet;
	/** still in the newest version */
	current: boolean;
	/** typed, then deleted before it was ever saved */
	typed: boolean;
	/** the deleted text itself, for typed hits */
	text?: string;
}

/** A pattern for the query: case doesn't matter, and any run of spaces or line breaks matches any other. */
export function queryPattern(query: string): RegExp | null {
	const words = query.trim().split(/\s+/).filter(Boolean);
	if (!words.length) return null;
	return new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"), "iu");
}

export function snippetAt(text: string, at: number, len: number, room = 60): Snippet {
	let a = Math.max(0, at - room);
	let b = Math.min(text.length, at + len + room);
	if (a > 0) {
		const s = text.indexOf(" ", a);
		if (s >= 0 && s < at) a = s + 1;
	}
	if (b < text.length) {
		const s = text.lastIndexOf(" ", b);
		if (s > at + len) b = s;
	}
	const flat = (s: string) => s.replace(/\s+/g, " ");
	return {
		before: (a > 0 ? "…" : "") + flat(text.slice(a, at)),
		match: flat(text.slice(at, at + len)),
		after: flat(text.slice(at + len, b)) + (b < text.length ? "…" : ""),
	};
}

export interface SearchSource {
	/** number of versions, oldest first */
	count: number;
	/** a version's text, or null if it can't be read */
	text(pos: number): Promise<string | null>;
	hasTyping(pos: number): boolean;
	typing(pos: number): Promise<TypingRecording | null>;
}

/**
 * Every stretch of history where the query appears. A run of consecutive
 * versions that contain it is one hit, pointing at the last version that
 * still had it. Newest first.
 */
export async function searchHistory(
	src: SearchSource,
	query: string,
	opts: { pause?: () => Promise<boolean>; limit?: number } = {}
): Promise<SearchHit[]> {
	const re = queryPattern(query);
	if (!re) return [];
	const limit = opts.limit ?? 200;
	const hits: SearchHit[] = [];
	let run: { first: number; last: number; text: string; at: number; len: number } | null = null;
	let prev: string | null = null;
	const close = (current: boolean) => {
		if (!run) return;
		hits.push({ pos: run.last, firstPos: run.first, snippet: snippetAt(run.text, run.at, run.len), current, typed: false });
		run = null;
	};
	for (let pos = 0; pos < src.count && hits.length < limit; pos++) {
		if (opts.pause && pos % 20 === 19 && !(await opts.pause())) return [];
		const text = await src.text(pos);
		if (text === null) continue;
		const m = re.exec(text);
		if (m) {
			if (run) {
				run.last = pos;
				run.text = text;
				run.at = m.index;
				run.len = m[0].length;
			} else run = { first: pos, last: pos, text, at: m.index, len: m[0].length };
		} else close(false);

		// typed and deleted between saves: only the typing record has it
		if (prev !== null && src.hasTyping(pos) && !m && !re.test(prev)) {
			const rec = await src.typing(pos);
			if (rec) {
				const seen = new Set<string>();
				for (const d of typingDeletions(prev, rec)) {
					const dm = re.exec(d);
					if (!dm || seen.has(d)) continue;
					seen.add(d);
					hits.push({ pos, firstPos: pos, snippet: snippetAt(d, dm.index, dm[0].length), current: false, typed: true, text: d });
				}
			}
		}
		prev = text;
	}
	close(run !== null && (run as { last: number }).last === src.count - 1);
	return hits.sort((a, b) => b.pos - a.pos || Number(a.typed) - Number(b.typed));
}
