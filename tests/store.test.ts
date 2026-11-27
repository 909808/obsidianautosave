import { describe, expect, it } from "vitest";
import { HistoryStore, DamagedVersionError } from "../src/core/store";
import { visibleVersions, buildTimeline } from "../src/core/timeline";
import { MemFs } from "./memfs";

const ROOT = ".version-history";
const DAY = 24 * 3600 * 1000;

function makeStore(fs: MemFs, device = "dev1", clock = { t: new Date(2026, 10, 27, 9, 0, 0).getTime() }) {
	return {
		clock,
		store: new HistoryStore(fs, { root: ROOT, deviceId: device, deviceName: device.toUpperCase(), now: () => clock.t, maxChain: 10, maxSegmentSize: 2000 }),
	};
}

describe("history store", () => {
	it("saves every version and rebuilds each one exactly", async () => {
		const fs = new MemFs();
		const { store, clock } = makeStore(fs);
		const texts: string[] = [];
		let text = "# My note\n";
		for (let i = 0; i < 120; i++) {
			text += `Line ${i} with some words.\n`;
			if (i % 7 === 0) text = text.replace("words", "WORDS");
			texts.push(text);
			clock.t += 5000;
			await store.appendVersion("Folder/My note.md", text, { source: "edit" });
		}
		const fresh = makeStore(fs).store; // a brand new session reads from disk
		const h = await fresh.loadHistory("Folder/My note.md");
		expect(h.versions.length).toBe(120);
		expect(h.damagedLines).toBe(0);
		for (let i = 0; i < 120; i++) expect(await fresh.getContent(h.versions[i])).toBe(texts[i]);
		// backwards too (cursor cache must not break anything)
		for (let i = 119; i >= 0; i -= 13) expect(await fresh.getContent(h.versions[i])).toBe(texts[i]);
		// storage is mostly small deltas, split into several segment files
		const segs = [...fs.files.keys()].filter((f) => f.endsWith(".jsonl"));
		expect(segs.length).toBeGreaterThan(1);
		const total = [...fs.files.values()].reduce((n, f) => n + f.data.length, 0);
		const naive = texts.reduce((n, t) => n + t.length, 0);
		expect(total).toBeLessThan(naive / 3);
	});

	it("starts a new file each day and each session", async () => {
		const fs = new MemFs();
		const { store, clock } = makeStore(fs);
		await store.appendVersion("a.md", "one", { source: "edit" });
		clock.t += DAY;
		await store.appendVersion("a.md", "two", { source: "edit" });
		const s2 = makeStore(fs, "dev1", clock).store;
		clock.t += 1000;
		await s2.appendVersion("a.md", "three", { source: "edit" });
		const files = (await fs.list(`${ROOT}/a.md`)).files;
		expect(files.length).toBe(3);
		const h = await s2.loadHistory("a.md");
		expect(await Promise.all(h.versions.map((v) => s2.getContent(v)))).toEqual(["one", "two", "three"]);
	});

	it("contains damage: a torn line only affects versions until the next full copy", async () => {
		const fs = new MemFs();
		const { store, clock } = makeStore(fs);
		let t = "start";
		for (let i = 0; i < 5; i++) {
			t += ` w${i}`;
			clock.t += 1000;
			await store.appendVersion("n.md", t, { source: "edit" });
		}
		fs.failNextAppend = true;
		clock.t += 1000;
		await expect(store.appendVersion("n.md", t + " lost?", { source: "edit" })).rejects.toThrow();
		// the next save after a failure must start a clean file
		clock.t += 1000;
		await store.appendVersion("n.md", t + " recovered", { source: "edit" });
		const h = await makeStore(fs).store.loadHistory("n.md");
		const ok = h.versions.filter((v) => !v.damaged);
		expect(ok.length).toBe(6);
		expect(h.damagedLines).toBe(1);
		const s = makeStore(fs).store;
		expect(await s.getContent(ok[ok.length - 1])).toBe(t + " recovered");
		expect(await s.getContent(ok[4])).toBe(t);
	});

	it("detects corrupted content instead of showing wrong text", async () => {
		const fs = new MemFs();
		const { store, clock } = makeStore(fs);
		await store.appendVersion("n.md", "hello world", { source: "edit" });
		clock.t += 1000;
		await store.appendVersion("n.md", "hello brave world", { source: "edit" });
		const [file] = [...fs.files.keys()];
		const f = fs.files.get(file)!;
		f.data = f.data.replace('"c":"hello world"', '"c":"hellx world"');
		f.mtime++;
		const s = makeStore(fs).store;
		const h = await s.loadHistory("n.md");
		await expect(s.getContent(h.versions[1])).rejects.toBeInstanceOf(DamagedVersionError);
	});

	it("two devices never write the same file, and both histories merge", async () => {
		const fs = new MemFs();
		const clock = { t: new Date(2026, 10, 27, 9, 0, 0).getTime() };
		const a = makeStore(fs, "laptop", clock).store;
		const b = makeStore(fs, "desktop", clock).store;
		await a.appendVersion("n.md", "v1", { source: "edit" });
		clock.t += 1000;
		await b.appendVersion("n.md", "v1 v2", { source: "edit" });
		clock.t += 1000;
		await a.appendVersion("n.md", "v1 v2 v3", { source: "edit" });
		const files = (await fs.list(`${ROOT}/n.md`)).files;
		expect(files.length).toBe(2);
		const h = await a.loadHistory("n.md");
		expect(h.versions.map((v) => v.deviceName)).toEqual(["LAPTOP", "DESKTOP", "LAPTOP"]);
		expect(await a.getContent(h.versions[2])).toBe("v1 v2 v3");
		expect((await a.getLatestMeta("n.md"))?.hash).toBe(h.versions[2].hash);
	});

	it("moves history on rename, merges, handles case-only renames and folders", async () => {
		const fs = new MemFs();
		fs.caseInsensitive = true;
		const { store, clock } = makeStore(fs);
		await store.appendVersion("Projects/idea.md", "first", { source: "edit" });
		await store.moveHistory("Projects/idea.md", "Projects/Idea.md");
		clock.t += 1000;
		await store.appendVersion("Projects/Idea.md", "second", { source: "edit" });
		// folder rename (Obsidian may also send per-file events: must be harmless)
		await store.moveHistory("Projects", "Work");
		await store.moveHistory("Projects/Idea.md", "Work/Idea.md");
		const h = await store.loadHistory("Work/Idea.md");
		expect(await Promise.all(h.versions.map((v) => store.getContent(v)))).toEqual(["first", "second"]);
		expect(await fs.exists(`${ROOT}/Projects`)).toBe(false);
		// rename onto a note that already has history -> merge, nothing lost
		await store.appendVersion("Other.md", "other", { source: "edit" });
		await store.moveHistory("Work/Idea.md", "Other.md");
		const merged = await store.loadHistory("Other.md");
		expect(merged.versions.length).toBe(3);
	});

	it("names versions and lists deleted notes", async () => {
		const fs = new MemFs();
		const { store, clock } = makeStore(fs);
		const v = await store.appendVersion("n.md", "draft", { source: "edit" });
		clock.t += 1000;
		await store.setLabel("n.md", v, "Draft 1");
		const h = await makeStore(fs).store.loadHistory("n.md");
		expect(h.versions[0].name).toBe("Draft 1");
		await store.setLabel("n.md", h.versions[0], null);
		expect((await makeStore(fs).store.loadHistory("n.md")).versions[0].name).toBeUndefined();
		const notes = await store.listNotes();
		expect(notes.map((n) => n.path)).toEqual(["n.md"]);
	});

	it("groups saves into sessions per day and drops no-change duplicates", async () => {
		const fs = new MemFs();
		const { store, clock } = makeStore(fs);
		const save = (t: string) => store.appendVersion("n.md", t, { source: "edit" });
		await save("a");
		clock.t += 10_000;
		await save("a b");
		clock.t += 10_000;
		await save("a b"); // duplicate
		clock.t += 60 * 60 * 1000;
		await save("a b c");
		const v = visibleVersions((await store.loadHistory("n.md")).versions);
		expect(v.length).toBe(3);
		const days = buildTimeline(v, 15 * 60 * 1000);
		expect(days.length).toBe(1);
		expect(days[0].items.length).toBe(2);
		const [latest, first] = days[0].items;
		expect(latest.kind === "session" && latest.versions.length).toBe(1);
		expect(first.kind === "session" && first.versions.length).toBe(2);
		expect(first.kind === "session" && first.wordDelta).toBe(2);
	});
});
