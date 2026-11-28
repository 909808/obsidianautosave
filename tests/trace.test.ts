import { describe, expect, it } from "vitest";
import { Trace, buildTrace, countCuts, hunkOffsets, mapOffset } from "../src/core/trace";
import { buildHunks, newText } from "../src/core/textdiff";
import { hashText } from "../src/core/hash";
import type { TypingRecording } from "../src/core/typing";

const dels = (t: Trace, min = 3) => t.pieces(min).filter((p) => p.type === "del").map((p) => p.text);

describe("the trace of a stretch of writing", () => {
	it("keeps a sentence written and deleted between two saves of the same session", () => {
		const t = new Trace("Intro.");
		t.step("Intro. The ferry smelled of diesel and rope.", null);
		t.step("Intro. The ferry smelled of diesel and rope. It stopped running.", null);
		t.step("Intro. It stopped running.", null);
		expect(newText(t.pieces())).toBe("Intro. It stopped running.");
		expect(dels(t).map((d) => d.trim())).toEqual(["The ferry smelled of diesel and rope."]);
	});

	it("always shows what was there before and got deleted, even a single word", () => {
		const t = new Trace("No ships today. No storms.");
		t.step("No ships. No storms.", null);
		expect(dels(t)).toEqual([" today"]);
	});

	it("leaves out a half-typed word or a typo written and fixed along the way", () => {
		const t = new Trace("");
		t.step("The gull", null);
		t.step("The gulls left.", null);
		t.step("The gulls lft.", null);
		t.step("The gulls left.", null);
		expect(t.pieces()).toEqual([{ type: "ins", text: "The gulls left." }]);
	});

	it("catches text typed and deleted before it was ever saved, from the typing record", () => {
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
		const t = new Trace(base);
		t.step("Start. Kept.", rec);
		expect(newText(t.pieces())).toBe("Start. Kept.");
		expect(dels(t)).toEqual([typed]);
	});

	it("ignores a typing record that doesn't match, and still gets the text right", () => {
		const t = new Trace("Start.");
		const bad: TypingRecording = { b: hashText("something else"), s: 0, e: [[0, 0, 0, "x"]] };
		t.step("Start. More.", bad);
		expect(newText(t.pieces())).toBe("Start. More.");
	});

	it("shows a cut passage the way it was when it went, without a typo deleted inside it earlier", () => {
		const base = "Before.";
		const rec: TypingRecording = {
			b: hashText(base),
			s: 0,
			e: [
				[0, 7, 0, " The gk", []],
				[100, 13, 1, "", []], // backspace the typo
				[100, 13, 0, "ulls left the harbour.", []],
			],
		};
		const t = new Trace(base);
		t.step("Before. The gulls left the harbour.", rec);
		t.step("Before.", null);
		expect(dels(t)).toEqual([" The gulls left the harbour."]);
	});

	it("joins a passage deleted a few words at a time into one cut", () => {
		const t = new Trace("Kept. There had been a ferry once, a flat thing.");
		t.step("Kept. There had been a ferry once,", null);
		t.step("Kept. There had been", null);
		t.step("Kept.", null);
		expect(dels(t)).toEqual([" There had been a ferry once, a flat thing."]);
		expect(countCuts(t.pieces())).toBe(1);
	});

	it("builds from saved versions and their typing", async () => {
		const versions = ["a b c", "a b c d e f", "a f"];
		const t = await buildTrace(
			"",
			versions.map((v) => ({ text: async () => v, typing: async () => null }))
		);
		expect(newText(t.pieces(1))).toBe("a f");
		expect(dels(t, 1).join("|")).toContain("b c d e");
	});

	it("knows where each change sits, so a cut can be put back in the right place", () => {
		const t = new Trace("One. Two. Three.");
		t.step("One. Three.", null);
		const p = t.pieces();
		const [at] = hunkOffsets(p);
		const cut = p.find((x) => x.type === "del")!.text;
		const now = newText(p);
		expect(now.slice(0, at) + cut + now.slice(at)).toBe("One. Two. Three.");
		expect(mapOffset("One. Three.", "New line.\nOne. Three.", 5)).toBe(15);
	});
});

describe("telling changes apart", () => {
	it("keeps a deletion and unrelated new text next to it as separate changes", () => {
		const t = new Trace("Until the night.\n");
		t.step("Until the night.\nA sentence I am going to delete.\n", null);
		t.step("Until the night.\nA sentence I am going to delete.\nThe light came back on.\n", null);
		t.step("Until the night.\nThe light came back on.\n", null);
		const hunks = buildHunks(t.pieces());
		expect(hunks.map((h) => [h.del, h.ins])).toEqual([
			["A sentence I am going to delete.\n", ""],
			["", "The light came back on.\n"],
		]);
	});

	it("keeps a replacement together as one change", () => {
		const t = new Trace("The lamp had not been lit in eleven years.");
		t.step("The lamp had not been lit in nine years.", null);
		const hunks = buildHunks(t.pieces(1));
		expect(hunks).toHaveLength(1);
		expect(hunks[0].del).toContain("eleven".slice(0, 2));
		expect(newText(t.pieces(1))).toBe("The lamp had not been lit in nine years.");
	});
});

describe("saves that catch you mid-word", () => {
	it("doesn't leave half-typed words behind in a later cut", () => {
		const t = new Trace("Before.\n");
		t.step("Before.\nThe gulls had stopped comin", null);
		t.step("Before.\nThe gulls had stopped coming the year the light went out, and nobod", null);
		t.step("Before.\nThe gulls had stopped coming the year the light went out, and nobody could say.\n", null);
		t.step("Before.\n", null);
		expect(dels(t)).toEqual(["The gulls had stopped coming the year the light went out, and nobody could say.\n"]);
	});
});
