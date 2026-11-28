
/** Matching and snippets for search (the searching itself is in lifeindex.ts). */

export interface Snippet {
	before: string;
	match: string;
	after: string;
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
