import { describe, expect, it } from "vitest";
import { ActivityLog, ClipboardTrail, linkContext } from "../src/core/activity";
import { HistoryStore } from "../src/core/store";
import { MemFs } from "./memfs";

const DAY1 = new Date(2026, 10, 27, 23, 59).getTime();
const DAY2 = new Date(2026, 10, 28, 0, 1).getTime();

function lines(fs: MemFs, path: string): Record<string, unknown>[] {
	const f = (fs as unknown as { files: Map<string, { data: string }> }).files.get(path);
	return (f?.data ?? "")
		.split("\n")
		.filter((l) => l.trim())
		.flatMap((l) => {
			try {
				return [JSON.parse(l)];
			} catch {
				return [];
			}
		});
}

describe("the activity log", () => {
	it("writes one file per computer per day, appending", async () => {
		const fs = new MemFs();
		let now = DAY1;
		const log = new ActivityLog(fs, { root: () => ".version-history", device: () => "dev1", now: () => now });
		log.log("open", { p: "a.md" });
		now = DAY2;
		log.log("scroll", { p: "a.md", s: 12 });
		await log.flush();
		log.log("blur");
		await log.flush();
		expect(lines(fs, ".version-history/.activity/dev1/2026-11-27.jsonl")).toEqual([{ t: DAY1, e: "open", p: "a.md" }]);
		expect(lines(fs, ".version-history/.activity/dev1/2026-11-28.jsonl").map((e) => e.e)).toEqual(["scroll", "blur"]);
		expect(log.pending).toBe(0);
	});

	it("keeps events when a write fails, and a torn write can't spoil the next line", async () => {
		const fs = new MemFs();
		const log = new ActivityLog(fs, { root: () => "h", device: () => "d", now: () => DAY2 });
		log.log("a");
		await log.flush();
		fs.failNextAppend = true;
		log.log("b");
		await log.flush();
		expect(log.pending).toBe(1);
		await log.flush();
		expect(lines(fs, "h/.activity/d/2026-11-28.jsonl").map((e) => e.e)).toEqual(["a", "b"]);
	});

	it("caps what it holds if writing keeps failing, and says how much it dropped", async () => {
		const fs = new MemFs();
		const log = new ActivityLog(fs, { root: () => "h", device: () => "d", now: () => DAY2, max: 3 });
		for (let i = 0; i < 5; i++) log.log("x", { i });
		await log.flush();
		const out = lines(fs, "h/.activity/d/2026-11-28.jsonl");
		expect(out[0]).toMatchObject({ e: "dropped", n: 2 });
		expect(out.slice(1).map((e) => e.i)).toEqual([2, 3, 4]);
	});

	it("isn't mistaken for a note's history", async () => {
		const fs = new MemFs();
		const store = new HistoryStore(fs, { root: ".version-history", deviceId: "dev1", deviceName: "Laptop" });
		await store.appendVersion("notes/a.md", "hello", { source: "edit" });
		const log = new ActivityLog(fs, { root: () => store.root, device: () => "dev1" });
		log.log("open", { p: "notes/a.md" });
		await log.flush();
		expect((await store.listNotes()).map((n) => n.path)).toEqual(["notes/a.md"]);
	});
});

describe("where text and notes came from", () => {
	it("matches a paste to the copy it came from, ignoring line-ending and edge whitespace differences", () => {
		const trail = new ClipboardTrail();
		trail.copied("A paragraph about gulls.\r\n", { p: "daily/2026-11-28.md", at: 120, t: 1 });
		expect(trail.source("  A paragraph about gulls.\n")).toEqual({ p: "daily/2026-11-28.md", at: 120, t: 1 });
		expect(trail.source("Something else")).toBeNull();
		trail.rename("daily/2026-11-28.md", "daily/Nov 28.md");
		expect(trail.source("A paragraph about gulls.")?.p).toBe("daily/Nov 28.md");
	});

	it("finds the line that links to a new note", () => {
		const text = "Morning.\nThe gulls left when the light went out, see [[Gulls|why the gulls left]].\nMore.";
		expect(linkContext(text, "Gulls")).toBe("The gulls left when the light went out, see [[Gulls|why the gulls left]].");
		expect(linkContext("see [[essays/Gulls#start]] now", "Gulls")).toBe("see [[essays/Gulls#start]] now");
		expect(linkContext("see [[Gullsy]]", "Gulls")).toBeNull();
		expect(linkContext("no links", "Gulls")).toBeNull();
	});
});
