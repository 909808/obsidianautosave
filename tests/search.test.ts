import { describe, expect, it } from "vitest";
import { queryPattern, searchHistory, SearchSource } from "../src/core/search";
import { hashText } from "../src/core/hash";
import type { TypingRecording } from "../src/core/typing";

function source(texts: string[], typing: Record<number, TypingRecording> = {}): SearchSource {
	return {
		count: texts.length,
		text: async (p) => texts[p],
		hasTyping: (p) => !!typing[p],
		typing: async (p) => typing[p] ?? null,
	};
}

describe("searching history", () => {
	it("ignores case and treats any whitespace alike", () => {
		const re = queryPattern("the  Ferry\nonce")!;
		expect(re.test("There was THE ferry   once")).toBe(true);
		expect(queryPattern("   ")).toBeNull();
	});

	it("finds text that was deleted, pointing at the last version that had it", async () => {
		const hits = await searchHistory(source(["Intro.", "Intro. The ferry smelled of diesel.", "Intro. The ferry smelled of diesel and rope.", "Intro."]), "ferry");
		expect(hits).toHaveLength(1);
		expect(hits[0]).toMatchObject({ pos: 2, firstPos: 1, current: false, typed: false });
		expect(hits[0].snippet.match).toBe("ferry");
		expect(hits[0].snippet.after).toContain("smelled of diesel and rope");
	});

	it("knows when it's still in the note", async () => {
		const hits = await searchHistory(source(["a", "a lighthouse", "a lighthouse b"]), "lighthouse");
		expect(hits).toEqual([expect.objectContaining({ pos: 2, firstPos: 1, current: true })]);
	});

	it("finds each separate stretch, newest first", async () => {
		const hits = await searchHistory(source(["gulls", "x", "gulls again", "y"]), "gulls");
		expect(hits.map((h) => [h.firstPos, h.pos])).toEqual([
			[2, 2],
			[0, 0],
		]);
	});

	it("finds text typed and deleted before it was ever saved", async () => {
		const base = "Start.";
		const rec: TypingRecording = {
			b: hashText(base),
			s: 0,
			e: [
				[0, 6, 0, " A sentence about the harbour wall."],
				[500, 6, 34, ""],
				[500, 6, 0, " Kept."],
			],
		};
		const hits = await searchHistory(source([base, "Start. Kept."], { 1: rec }), "harbour wall");
		expect(hits).toHaveLength(1);
		expect(hits[0]).toMatchObject({ pos: 1, typed: true, current: false });
		expect(hits[0].text).toContain("harbour wall");
	});
});
