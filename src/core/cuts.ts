import { diffTexts, Piece } from "./textdiff";

/**
 * Cuts: passages you wrote and later cut. They're shown where they were —
 * inside the text of the moment that cut them — not in a list of their own.
 */

export interface PlacedCut {
	text: string;
	/** where it was, as an offset into the text it's shown in (null: unknown, shown at the end) */
	at: number | null;
}

/** First few words of a passage, enough to recognise it inside a diff. */
export function probeOf(text: string): string {
	return text.trim().slice(0, 24);
}

/**
 * Where did `cut` sit in `to`? `from` is a text that still had it; the cut
 * shows up as a deletion in the diff from → to, and its position there (in
 * `to`'s coordinates) is where it was.
 */
export function anchorOf(from: string, to: string, cut: string): number | null {
	const probe = probeOf(cut);
	if (!probe) return null;
	let at = 0;
	for (const p of diffTexts(from, to)) {
		if (p.type === "del") {
			if (p.text.includes(probe)) return at;
			continue;
		}
		at += p.text.length;
	}
	return null;
}

/**
 * Add cuts into a diff (as deletions) at their places, so the text reads as it
 * ended with each cut shown where it was. Offsets are in the diff's new text.
 */
export function injectCuts(pieces: Piece[], cuts: PlacedCut[]): Piece[] {
	if (!cuts.length) return pieces;
	const full = pieces.filter((p) => p.type !== "del").map((p) => p.text).join("");
	const sep = (at: number, text: string): string => {
		const t = text.trim();
		if (at >= full.length) return (full === "" ? "" : full.endsWith("\n") ? "\n" : "\n\n") + t;
		if (at === 0 || full[at - 1] === "\n") return t + "\n\n";
		return "\n\n" + t;
	};
	const placed = cuts
		.map((c) => ({ at: c.at === null ? full.length : Math.max(0, Math.min(full.length, c.at)), text: c.text }))
		.sort((a, b) => a.at - b.at);
	const out: Piece[] = [];
	let offset = 0;
	let i = 0;
	for (const p of pieces) {
		if (p.type === "del") {
			out.push(p);
			continue;
		}
		let rest = p.text;
		let start = offset;
		while (i < placed.length && placed[i].at < start + rest.length) {
			const cut = Math.max(0, placed[i].at - start);
			if (cut > 0) out.push({ type: p.type, text: rest.slice(0, cut) });
			out.push({ type: "del", text: apart(out, sep(placed[i].at, placed[i].text)) });
			rest = rest.slice(cut);
			start += cut;
			i++;
		}
		if (rest) out.push({ type: p.type, text: rest });
		offset += p.text.length;
	}
	for (; i < placed.length; i++) out.push({ type: "del", text: apart(out, sep(placed[i].at, placed[i].text)) });
	return out;
}

/** Keep a cut from running into a deletion right before it ("…father diedThe gulls…"). */
function apart(out: Piece[], text: string): string {
	const prev = out[out.length - 1];
	if (prev && prev.type === "del" && !/\n$/.test(prev.text) && !text.startsWith("\n")) return "\n\n" + text;
	return text;
}

/**
 * Only the cuts: small deletions (a word swapped, a typo) are dropped and
 * additions read as plain text, so what's left is the text as it ended with
 * each cut passage shown where it was.
 */
export function cutsOnly(pieces: Piece[], minWords: number): Piece[] {
	const words = (t: string) => (t.match(/[\p{L}\p{N}'’]+/gu) ?? []).length;
	const out: Piece[] = [];
	for (const p of pieces) {
		if (p.type === "del" && words(p.text) < minWords) continue;
		const type = p.type === "ins" ? "eq" : p.type;
		const last = out[out.length - 1];
		if (last && last.type === type) last.text += p.text;
		else out.push({ type, text: p.text });
	}
	return out;
}
