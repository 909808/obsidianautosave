// Chinese / Japanese characters are counted one "word" each, like Obsidian does.
const CJK = "\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff";
const WORD_RE = new RegExp(`[${CJK}]|[^\\s${CJK}]+`, "g");
const HAS_LETTER = /[\p{L}\p{N}]/u;

export function countWords(text: string): number {
	let n = 0;
	const matches = text.match(WORD_RE);
	if (!matches) return 0;
	for (const m of matches) if (HAS_LETTER.test(m)) n++;
	return n;
}
