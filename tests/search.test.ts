import { describe, expect, it } from "vitest";
import { queryPattern } from "../src/core/search";
import { LifeIndex, LifeSource } from "../src/core/lifeindex";
import { hashText } from "../src/core/hash";
import type { TypingRecording } from "../src/core/typing";

function source(texts: string[], typing: Record<number, TypingRecording> = {}): LifeSource {
	return {
		count: texts.length,
		id: (p) => `v${p}:${texts[p].length}`,
		text: async (p) => texts[p],
		typing: async (p) => typing[p] ?? null,
	};
}
async function index(texts: string[], typing: Record<number, TypingRecording> = {}) {
	return (await LifeIndex.update(null, source(texts, typing)))!.index;
}

describe("searching a note's whole life", () => {
	it("ignores case and treats any whitespace alike", () => {
		const re = queryPattern("the  Ferry\nonce")!;
		expect(re.test("There was THE ferry   once")).toBe(true);
		expect(queryPattern("   ")).toBeNull();
	});

	it("finds what's in the note now, and when it was written", async () => {
		const idx = await index(["a", "a lighthouse", "a lighthouse b"]);
		const hits = idx.search("lighthouse");
		expect(hits).toEqual([expect.objectContaining({ state: "current", writtenPos: 1, cutPos: -1 })]);
	});

	it("finds text that was cut, with when it was written and when it was cut, reading as it did then", async () => {
		const idx = await index(["Intro.", "Intro. The ferry smelled of diesel.", "Intro. The ferry smelled of diesel and rope.", "Intro. Later."]);
		const hits = idx.search("ferry");
		expect(hits).toHaveLength(1);
		expect(hits[0]).toMatchObject({ state: "cut", writtenPos: 1, cutPos: 3 });
		expect(hits[0].snippet.before).toContain("Intro.");
		expect(hits[0].snippet.after).toContain("smelled of diesel and rope");
	});

	it("finds text typed and deleted before it was ever saved", async () => {
		const base = "Start.";
		const typed = " A sentence about the harbour wall.";
		const rec: TypingRecording = {
			b: hashText(base),
			s: 0,
			e: [
				[0, 6, 0, typed, []],
				[900, 6, typed.length, "", []],
				[900, 6, 0, " Kept.", []],
			],
		};
		const idx = await index([base, "Start. Kept."], { 1: rec });
		const hits = idx.search("harbour wall");
		expect(hits).toHaveLength(1);
		expect(hits[0]).toMatchObject({ state: "unsaved", cutPos: 1 });
	});

	it("finds a phrase that only came together after something between its words was deleted", async () => {
		const idx = await index(["the old cat sat", "the cat sat"]);
		expect(idx.search("the cat")).toEqual([expect.objectContaining({ state: "current" })]);
		// and the old wording, which was cut
		expect(idx.search("old cat")).toEqual([expect.objectContaining({ state: "cut", cutPos: 1 })]);
	});

	it("doesn't stitch together words that were never there at the same time", async () => {
		const idx = await index(["red", "", "fox"]);
		expect(idx.search("red fox")).toEqual([]);
		expect(idx.search("redfox")).toEqual([]);
	});

	it("keeps up a save at a time, and starts over if the history doesn't match", async () => {
		const texts = ["one", "one two", "one two three"];
		const first = (await LifeIndex.update(null, source(texts.slice(0, 2))))!.index;
		expect(first.count).toBe(2);
		const more = (await LifeIndex.update(first, source(texts)))!;
		expect(more.index).toBe(first);
		expect(more.index.count).toBe(3);
		expect(more.index.search("three")).toHaveLength(1);
		const other = (await LifeIndex.update(first, source(["x", "y", "z", "w"])))!;
		expect(other.index).not.toBe(first);
		expect(other.index.search("three")).toEqual([]);
	});

	it("saves and loads, and searches the same after", async () => {
		const idx = await index(["Intro.", "Intro. The ferry.", "Intro."]);
		const back = LifeIndex.fromJSON(JSON.parse(JSON.stringify(idx.toJSON())))!;
		expect(back.search("ferry")).toEqual(idx.search("ferry"));
		expect(back.count).toBe(3);
		expect(LifeIndex.fromJSON({ v: 2 })).toBeNull();
	});
});
