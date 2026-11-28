import { describe, expect, it } from "vitest";
import { TypingRecorder, buildReplay, applyStep, TextChange } from "../src/core/typing";
import { HistoryStore } from "../src/core/store";
import { MemFs } from "./memfs";

let seed = 7;
const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

/** A pretend editor: applies changes and tells the recorder, like CodeMirror would. */
class FakeEditor {
	constructor(public text: string, public rec: TypingRecorder, public clock = { t: 1000 }) {}
	edit(c: TextChange[], dt = 120) {
		this.clock.t += dt;
		for (const x of c) this.text = this.text.slice(0, x.from) + x.insert + this.text.slice(x.to);
		this.rec.record(c, this.clock.t);
	}
	type(s: string, dt = 110) {
		for (const ch of s) {
			const p = this.cursor;
			this.edit([{ from: p, to: p, insert: ch }], dt + Math.floor(rand() * 60));
			this.cursor += ch.length;
		}
	}
	backspace(n: number) {
		for (let i = 0; i < n && this.cursor > 0; i++) {
			this.edit([{ from: this.cursor - 1, to: this.cursor, insert: "" }], 90);
			this.cursor--;
		}
	}
	cursor = 0;
}

function play(start: string, steps: ReturnType<typeof buildReplay>["steps"]) {
	let t = start;
	for (const s of steps) t = applyStep(t, s).text;
	return t;
}

describe("typing recorder + replay", () => {
	it("records typing compactly and replays it exactly", () => {
		const rec = new TypingRecorder();
		const ed = new FakeEditor("Title\n", rec);
		ed.cursor = 6;
		rec.begin(ed.text, ed.clock.t);
		ed.type("The lamp had not been lit in elevn");
		ed.backspace(2);
		ed.type("ven years.");
		ed.edit([{ from: 0, to: 5, insert: "# Title" }], 2000); // a paste-like edit
		ed.cursor += 2;
		const mark = rec.mark();
		const r = rec.take(mark, ed.text)!;
		expect(r).toBeTruthy();
		// typed runs are merged: a handful of entries, not one per key
		expect(r.e.length).toBeLessThanOrEqual(5);
		const plan = buildReplay("Title\n", [{ rec: r, text: ed.text }]);
		expect(play(plan.start, plan.steps)).toBe(ed.text);
		expect(plan.typedKeys).toBeGreaterThan(40);
		expect(plan.steps.every((s, i) => i === 0 || s.t >= plan.steps[i - 1].t)).toBe(true);
	});

	it("fuzz: random editing always replays to the exact saved text", () => {
		for (let round = 0; round < 40; round++) {
			const rec = new TypingRecorder();
			const ed = new FakeEditor("seed text here\n", rec);
			rec.begin(ed.text, ed.clock.t);
			const versions: { rec: any; text: string }[] = [];
			for (let v = 0; v < 6; v++) {
				for (let k = 0; k < 8; k++) {
					ed.cursor = Math.floor(rand() * (ed.text.length + 1));
					const r = rand();
					if (r < 0.5) ed.type(["word ", "x", "\n", "🙂", "été "][Math.floor(rand() * 5)]);
					else if (r < 0.75) ed.backspace(1 + Math.floor(rand() * 4));
					else {
						const from = Math.floor(rand() * ed.text.length);
						const to = Math.min(ed.text.length, from + Math.floor(rand() * 8));
						// multi-change transaction in sequential coordinates
						ed.edit([{ from, to, insert: "AB" }, { from: 0, to: 0, insert: ">" }]);
					}
				}
				const m = rec.mark();
				// keys typed while the version is being saved must go to the next version
				ed.cursor = ed.text.length;
				const snapshot = ed.text;
				ed.type("late");
				const r = rec.take(m, snapshot);
				versions.push({ rec: r, text: snapshot });
				// the "late" keys belong to the next record, whose base is `snapshot`
			}
			const plan = buildReplay("seed text here\n", versions);
			expect(plan.steps.filter((s) => s.kind === "set").length).toBe(0);
			expect(play(plan.start, plan.steps)).toBe(versions[versions.length - 1].text);
		}
	});

	it("falls back gracefully when a record doesn't match", () => {
		const plan = buildReplay("abc", [
			{ rec: { b: "nope", s: 0, e: [[0, 0, 0, "zzz"]] }, text: "abc def" },
			{ rec: null, text: "abc def ghi" },
		]);
		expect(plan.steps.map((s) => s.kind)).toEqual(["set", "set"]);
		expect(play(plan.start, plan.steps)).toBe("abc def ghi");
	});

	it("is stored with the version and survives a reload", async () => {
		const fs = new MemFs();
		const store = new HistoryStore(fs, { root: ".h", deviceId: "d", deviceName: "D" });
		const rec = new TypingRecorder();
		const ed = new FakeEditor("", rec);
		await store.appendVersion("n.md", "", { source: "edit" });
		rec.begin("", ed.clock.t);
		ed.type("hello world");
		const r = rec.take(rec.mark(), ed.text);
		await store.appendVersion("n.md", ed.text, { source: "edit", typing: r });
		const fresh = new HistoryStore(fs, { root: ".h", deviceId: "d", deviceName: "D" });
		const h = await fresh.loadHistory("n.md");
		expect(h.versions[1].typing).toBe(true);
		const back = await fresh.getTyping(h.versions[1]);
		const plan = buildReplay(await fresh.getContent(h.versions[0]), [{ rec: back, text: await fresh.getContent(h.versions[1]) }]);
		expect(play(plan.start, plan.steps)).toBe("hello world");
		expect(plan.typedKeys).toBe(11);
	});
});

describe("what an edit was", () => {
	it("tags pastes and undos, keeps them out of typed runs, and hands the tags to the right version", () => {
		const r = new TypingRecorder();
		r.begin("", 0);
		r.record([{ from: 0, to: 0, insert: "a" }], 10);
		r.record([{ from: 1, to: 1, insert: " pasted text" }], 20, "paste");
		r.record([{ from: 13, to: 13, insert: "b" }], 30);
		const m = r.mark();
		const rec = r.take(m, "a pasted textb")!;
		expect(rec.k).toEqual([[1, "paste"]]);
		expect(rec.e[1][3]).toBe(" pasted text");
		r.record([{ from: 1, to: 13, insert: "" }], 40, "undo");
		const rec2 = r.take(r.mark(), "ab")!;
		expect(rec2.k).toEqual([[0, "undo"]]);
	});
});
