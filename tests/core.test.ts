import { describe, expect, it } from "vitest";
import { applyDelta, makeDelta } from "../src/core/delta";
import { buildHunks, diffStats, diffTexts, newText, oldText, revertHunk, tokenize } from "../src/core/textdiff";
import { countWords } from "../src/core/words";
import { hashText } from "../src/core/hash";
import { lengthFromHash, parseSegment } from "../src/core/format";

let seed = 12345;
function rand() {
	seed = (seed * 1103515245 + 12345) & 0x7fffffff;
	return seed / 0x7fffffff;
}
const WORDS = ["the", "cat", "sat", "on", "a", "mat", "\n", "\n\n", "Émile", "日本語", "🙂", "don't", "—", "# Heading", "- [ ] task", "  ", "x"];
function randomText(n: number) {
	let s = "";
	for (let i = 0; i < n; i++) s += WORDS[Math.floor(rand() * WORDS.length)] + (rand() < 0.7 ? " " : "");
	return s;
}
function mutate(s: string) {
	const ops = 1 + Math.floor(rand() * 4);
	for (let k = 0; k < ops; k++) {
		const pos = Math.floor(rand() * (s.length + 1));
		const r = rand();
		if (r < 0.4) s = s.slice(0, pos) + randomText(1 + Math.floor(rand() * 6)) + s.slice(pos);
		else if (r < 0.8) s = s.slice(0, pos) + s.slice(pos + Math.floor(rand() * 30));
		else s = s.slice(0, pos) + randomText(2) + s.slice(pos + Math.floor(rand() * 10));
	}
	return s;
}

describe("delta", () => {
	it("round-trips random edits exactly (incl. emoji and CJK)", () => {
		let a = randomText(200);
		for (let i = 0; i < 400; i++) {
			const b = mutate(a);
			const d = makeDelta(a, b);
			expect(applyDelta(a, d)).toBe(b);
			a = b;
		}
	});
	it("survives JSON serialisation even when a diff splits an emoji", () => {
		const a = "hi 🙂 there";
		const b = "hi 🙃 there";
		const d = JSON.parse(JSON.stringify(makeDelta(a, b)));
		expect(applyDelta(a, d)).toBe(b);
	});
	it("refuses to apply to the wrong base text", () => {
		const d = makeDelta("hello world", "hello brave world");
		expect(() => applyDelta("hello", d)).toThrow();
	});
});

describe("text diff", () => {
	it("tokenizes losslessly", () => {
		for (let i = 0; i < 50; i++) {
			const t = randomText(80) + "\r\nend\rx";
			expect(tokenize(t).join("")).toBe(t);
		}
	});
	it("pieces rebuild both sides, and reverting each change is exact", () => {
		for (let i = 0; i < 150; i++) {
			const a = randomText(60);
			const b = mutate(mutate(a));
			const pieces = diffTexts(a, b);
			expect(oldText(pieces)).toBe(a);
			expect(newText(pieces)).toBe(b);
			const hunks = buildHunks(pieces);
			// reverting every hunk one after the other gets us back to a
			let cur = b;
			for (let h = hunks.length - 1; h >= 0; h--) {
				const p = diffTexts(a, cur);
				const hs = buildHunks(p);
				if (!hs.length) break;
				cur = revertHunk(p, hs.length - 1);
			}
			expect(cur).toBe(a);
		}
	});
	it("shows a replaced word as delete + insert at word level", () => {
		const p = diffTexts("The quick brown fox", "The slow brown fox");
		expect(p).toEqual([
			{ type: "eq", text: "The " },
			{ type: "del", text: "quick" },
			{ type: "ins", text: "slow" },
			{ type: "eq", text: " brown fox" },
		]);
		expect(diffStats(p)).toEqual({ addedWords: 1, removedWords: 1, changes: 1 });
	});
});

describe("words + hash + format", () => {
	it("counts words like a writer would", () => {
		expect(countWords("Hello, world! — it's 2026.")).toBe(4);
		expect(countWords("日本語")).toBe(3);
		expect(countWords("   ")).toBe(0);
	});
	it("hash encodes length and differs for small changes", () => {
		expect(hashText("abc")).not.toBe(hashText("abd"));
		expect(lengthFromHash(hashText("hello"))).toBe(5);
	});
	it("parser skips torn / unknown lines", () => {
		const r = parseSegment('{"k":"head","v":1,"t":1,"p":"a.md","dev":"x"}\n{"k":"full","t":2,"c":"hi","h":"z","w":1}\n{"k":"fu\n{"k":"future","t":3}\n');
		expect(r.length).toBe(4);
		expect(r[2]).toBe(null);
		expect(r[3]).toBe("skip");
	});
});

import { findRemovals } from "../src/core/removed";

describe("removed passages", () => {
	const para = "It came as three short flashes from the far side of the bay, where no lighthouse had ever stood.";
	it("finds a deleted paragraph", () => {
		const r = findRemovals(`Intro line.\n\n${para}\n\nOutro line.`, "Intro line.\n\nOutro line.");
		expect(r.length).toBe(1);
		expect(r[0].text).toBe(para);
	});
	it("ignores typo fixes, rewrites and moves", () => {
		expect(findRemovals("The lamp had not been lit in elevn years.", "The lamp had not been lit in eleven years.")).toEqual([]);
		expect(findRemovals(`A.\n${para}`, `A.\nIt came as three long flashes from the near side of the harbour, where a lighthouse had always stood.`)).toEqual([]);
		expect(findRemovals(`${para}\n\nB.`, `B.\n\n${para}`)).toEqual([]);
	});
});
