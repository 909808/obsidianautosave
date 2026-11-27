import DiffMatchPatch from "diff-match-patch";
import { countWords } from "./words";

/**
 * Human-friendly, word-level comparison of two texts — the "track changes"
 * view. Words are compared as whole units so a changed word shows up as
 * "old word" struck through followed by "new word", like Word does.
 */

export type PieceType = "eq" | "ins" | "del";
export interface Piece {
	type: PieceType;
	text: string;
}

export interface DiffStats {
	addedWords: number;
	removedWords: number;
	changes: number;
}

const dmp = new DiffMatchPatch();
dmp.Diff_Timeout = 1.5;

const TOKEN_RE =
	/\r\n|\n|\r|[^\S\r\n]+|[぀-ヿ㐀-䶿一-鿿豈-﫿]|[\p{L}\p{N}_'’]+|[^\s\p{L}\p{N}_'’]/gu;

export function tokenize(text: string): string[] {
	return text.match(TOKEN_RE) ?? [];
}

const MAX_TOKENS = 0xffff - 0x100 - 0x800;

function idToChar(id: number): string {
	let code = 0x100 + id;
	if (code >= 0xd800) code += 0x800; // skip the surrogate range
	return String.fromCharCode(code);
}

function charToId(ch: string): number {
	let code = ch.charCodeAt(0);
	if (code >= 0xe000) code -= 0x800;
	return code - 0x100;
}

function wordDiff(a: string, b: string): DiffMatchPatch.Diff[] | null {
	const ta = tokenize(a);
	const tb = tokenize(b);
	if (ta.join("") !== a || tb.join("") !== b) return null;
	const ids = new Map<string, number>();
	const list: string[] = [];
	const encode = (tokens: string[]): string | null => {
		const out: string[] = [];
		for (const t of tokens) {
			let id = ids.get(t);
			if (id === undefined) {
				id = list.length;
				if (id >= MAX_TOKENS) return null;
				ids.set(t, id);
				list.push(t);
			}
			out.push(idToChar(id));
		}
		return out.join("");
	};
	const ea = encode(ta);
	const eb = encode(tb);
	if (ea === null || eb === null) return null;
	const diffs = dmp.diff_main(ea, eb, false);
	dmp.diff_cleanupSemantic(diffs);
	for (const d of diffs) {
		let s = "";
		for (let i = 0; i < d[1].length; i++) s += list[charToId(d[1][i])];
		d[1] = s;
	}
	return diffs;
}

function charDiff(a: string, b: string): DiffMatchPatch.Diff[] {
	const diffs = dmp.diff_main(a, b, false);
	dmp.diff_cleanupSemantic(diffs);
	return diffs;
}

/** Compare two texts. Every change run is normalised to "deleted, then inserted". */
export function diffTexts(a: string, b: string): Piece[] {
	if (a === b) return a ? [{ type: "eq", text: a }] : [];
	const diffs = wordDiff(a, b) ?? charDiff(a, b);
	const pieces: Piece[] = [];
	let del = "";
	let ins = "";
	const flush = () => {
		if (del) pieces.push({ type: "del", text: del });
		if (ins) pieces.push({ type: "ins", text: ins });
		del = "";
		ins = "";
	};
	for (const [op, text] of diffs) {
		if (!text) continue;
		if (op === 0) {
			flush();
			const last = pieces[pieces.length - 1];
			if (last && last.type === "eq") last.text += text;
			else pieces.push({ type: "eq", text });
		} else if (op === -1) del += text;
		else ins += text;
	}
	flush();
	return pieces;
}

export interface Hunk {
	index: number;
	del: string;
	ins: string;
	/** index of the first piece of this hunk in the pieces array */
	start: number;
	/** index after the last piece of this hunk */
	end: number;
}

export function buildHunks(pieces: Piece[]): Hunk[] {
	const hunks: Hunk[] = [];
	let i = 0;
	while (i < pieces.length) {
		if (pieces[i].type === "eq") {
			i++;
			continue;
		}
		const h: Hunk = { index: hunks.length, del: "", ins: "", start: i, end: i };
		while (i < pieces.length && pieces[i].type !== "eq") {
			if (pieces[i].type === "del") h.del += pieces[i].text;
			else h.ins += pieces[i].text;
			i++;
		}
		h.end = i;
		hunks.push(h);
	}
	return hunks;
}

/** The "new" text, except that one change is put back the way it was in the "old" text. */
export function revertHunk(pieces: Piece[], hunkIndex: number): string {
	const out: string[] = [];
	let h = -1;
	let inHunk = false;
	for (const p of pieces) {
		if (p.type === "eq") {
			inHunk = false;
			out.push(p.text);
			continue;
		}
		if (!inHunk) {
			inHunk = true;
			h++;
		}
		if (h === hunkIndex) {
			if (p.type === "del") out.push(p.text);
		} else if (p.type === "ins") {
			out.push(p.text);
		}
	}
	return out.join("");
}

export function oldText(pieces: Piece[]): string {
	return pieces.filter((p) => p.type !== "ins").map((p) => p.text).join("");
}

export function newText(pieces: Piece[]): string {
	return pieces.filter((p) => p.type !== "del").map((p) => p.text).join("");
}

export function diffStats(pieces: Piece[]): DiffStats {
	let addedWords = 0;
	let removedWords = 0;
	for (const p of pieces) {
		if (p.type === "ins") addedWords += countWords(p.text);
		else if (p.type === "del") removedWords += countWords(p.text);
	}
	return { addedWords, removedWords, changes: buildHunks(pieces).length };
}
