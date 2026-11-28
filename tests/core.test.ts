import { describe, expect, it } from "vitest";
import { applyDelta, makeDelta } from "../src/core/delta";
import { buildHunks, diffStats, diffTexts, newText, oldText, revertHunk, tokenize } from "../src/core/textdiff";
import { countWords } from "../src/core/words";
import { anchorOf, cutsOnly, injectCuts } from "../src/core/cuts";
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

import { scanRemovedPassages } from "../src/core/removed";
import { TypingRecorder } from "../src/core/typing";

async function scan(texts: string[], typing: Record<number, any> = {}) {
	const vs = texts.map((_, i) => ({ pos: i, parent: i - 1, hasTyping: !!typing[i] }));
	return scanRemovedPassages(vs, async (p) => texts[p], async (p) => typing[p] ?? null, { finalText: texts[texts.length - 1] });
}

describe("removed passages", () => {
	const para = "It came as three short flashes from the far side of the bay, where no lighthouse had ever stood.";
	it("finds a paragraph deleted all at once", async () => {
		const r = await scan([`Intro.\n${para}\nOutro.`, "Intro.\nOutro."]);
		expect(r.map((x) => x.text)).toEqual([para]);
		expect(r[0].fromPos).toBe(0);
	});
	it("finds a paragraph typed over several saves and backspaced away over several saves — in its fullest form", async () => {
		const steps = [10, 30, 60, para.length];
		const texts = ["Intro.", ...steps.map((n) => `Intro.\n${para.slice(0, n)}`), `Intro.\n${para.slice(0, 50)}`, `Intro.\n${para.slice(0, 12)}`, "Intro."];
		const r = await scan(texts);
		expect(r.length).toBe(1);
		expect(r[0].text).toBe(para);
		expect(r[0].fromPos).toBe(4);
	});
	it("finds text typed and deleted between two saves, from the typing record", async () => {
		const rec = new TypingRecorder();
		let t = "Intro.";
		rec.begin(t, 0);
		let clock = 0;
		const extra = "\nA whole paragraph that was written quickly and then thrown away before any save.";
		for (const ch of extra) {
			rec.record([{ from: t.length, to: t.length, insert: ch }], (clock += 100));
			t += ch;
		}
		for (let i = 0; i < extra.length; i++) {
			rec.record([{ from: t.length - 1, to: t.length, insert: "" }], (clock += 40));
			t = t.slice(0, -1);
		}
		t += " Done.";
		const r0 = rec.take(rec.mark(), "Intro.");
		void r0;
		// build a record that ends at the saved text "Intro. Done."
		const rec2 = new TypingRecorder();
		let u = "Intro.";
		rec2.begin(u, 0);
		for (const ch of extra) {
			rec2.record([{ from: u.length, to: u.length, insert: ch }], (clock += 100));
			u += ch;
		}
		for (let i = 0; i < extra.length; i++) {
			rec2.record([{ from: u.length - 1, to: u.length, insert: "" }], (clock += 40));
			u = u.slice(0, -1);
		}
		rec2.record([{ from: u.length, to: u.length, insert: " Done." }], (clock += 400));
		u += " Done.";
		const typing = rec2.take(rec2.mark(), u);
		const r = await scan(["Intro.", u], { 1: typing });
		expect(r.length).toBe(1);
		expect(r[0].unsaved).toBe(true);
		expect(r[0].text).toBe(extra.trim());
	});
	it("keeps the complete last word when two saves have the same word count", async () => {
		const r = await scan(["Intro.", `Intro.\n${para.slice(0, -3)}`, `Intro.\n${para}`, "Intro."]);
		expect(r[0].text).toBe(para);
	});
	it("ignores typo fixes, rewrites and moves", async () => {
		expect(await scan(["The lamp had not been lit in elevn years, not once.", "The lamp had not been lit in eleven years, not once."])).toEqual([]);
		expect(await scan([`A.\n${para}`, "A.\nIt came as three long flashes from the far side of the harbour, where no lighthouse had ever stood."])).toEqual([]);
		expect(await scan([`${para}\n\nB.`, `B.\n\n${para}`])).toEqual([]);
	});
});

describe("cuts, shown where they were", () => {
	const kept = "Why do lighthouses matter?\n\nThey mark the edge of the known.";
	const cut = "There was a ferry once, a flat thing that crossed twice a day and smelled of diesel.";
	const before = `Why do lighthouses matter?\n\n${cut}\n\nThey mark the edge of the known.`;

	it("finds where a cut passage sat in the text that came after", () => {
		const at = anchorOf(before, kept, cut);
		expect(at).not.toBeNull();
		expect(kept.slice(0, at!)).toBe("Why do lighthouses matter?\n\n");
	});

	it("puts cuts back into the diff as deletions, at their place, without changing the final text", () => {
		const pieces = diffTexts(kept, kept);
		const out = injectCuts(pieces, [{ text: cut, at: anchorOf(before, kept, cut) }]);
		expect(newText(out)).toBe(kept);
		expect(oldText(out)).toBe(`Why do lighthouses matter?\n\n${cut}\n\nThey mark the edge of the known.`);
	});

	it("puts cuts with no known place at the end", () => {
		const out = injectCuts(diffTexts("", kept), [{ text: "A stray line that went nowhere at all.", at: null }]);
		expect(newText(out)).toBe(kept);
		expect(out[out.length - 1]).toEqual({ type: "del", text: "\n\nA stray line that went nowhere at all." });
	});

	it("keeps several cuts in order", () => {
		const text = "One.\n\nTwo.\n\nThree.";
		const out = injectCuts(diffTexts(text, text), [
			{ text: "after two", at: text.indexOf("Three") },
			{ text: "after one", at: text.indexOf("Two") },
		]);
		expect(newText(out)).toBe(text);
		expect(oldText(out)).toBe("One.\n\nafter one\n\nTwo.\n\nafter two\n\nThree.");
	});
});

describe("the cuts view", () => {
	it("keeps two neighbouring cuts apart", () => {
		const text = "Kept.\n\nAlso kept.";
		const pieces = [
			{ type: "eq" as const, text: "Kept.\n\n" },
			{ type: "del" as const, text: "There had been a ferry once and it smelled of diesel" },
			{ type: "eq" as const, text: "Also kept." },
		];
		const out = injectCuts(pieces, [{ text: "The gulls had stopped coming the year the light went out.", at: "Kept.\n\n".length }]);
		expect(oldText(out)).toContain("diesel\n\nThe gulls");
		expect(newText(out)).toBe(text);
	});

	it("shows only real cuts: small edits drop out, additions read as plain text", () => {
		const before = "The lamp had not been lit in eleven years.\n\nThere had been a ferry once, a flat thing that crossed twice a day.\n\nEnd.";
		const after = "The lamp had not been lit in nine years.\n\nEnd. New line.";
		const out = cutsOnly(diffTexts(before, after), 6);
		expect(newText(out)).toBe(after);
		expect(out.filter((p) => p.type === "ins")).toEqual([]);
		const dels = out.filter((p) => p.type === "del").map((p) => p.text);
		expect(dels.length).toBe(1);
		expect(dels[0]).toContain("ferry");
	});
});
