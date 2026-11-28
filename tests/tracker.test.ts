import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TFile, TFolder, notices } from "obsidian";
import { HistoryStore } from "../src/core/store";
import { DEFAULT_SETTINGS } from "../src/settings";
import { NoteChangedError, Tracker } from "../src/tracker";
import { MemFs } from "./memfs";

/** A fake vault: notes live in a Map; history goes through the real store on a MemFs. */
function setup() {
	const notes = new Map<string, string>();
	const files = new Map<string, TFile>();
	const fileFor = (path: string) => {
		let f = files.get(path);
		if (!f) {
			f = new TFile();
			files.set(path, f);
		}
		f.path = path;
		f.name = path.split("/").pop()!;
		f.basename = f.name.replace(/\.md$/, "");
		f.stat.size = notes.get(path)?.length ?? 0;
		return f;
	};
	const vault = {
		configDir: ".obsidian",
		getAbstractFileByPath: (p: string) => (notes.has(p) ? fileFor(p) : null),
		read: async (f: TFile) => notes.get(f.path)!,
		process: async (f: TFile, fn: (s: string) => string) => {
			const next = fn(notes.get(f.path)!);
			notes.set(f.path, next);
			return next;
		},
		create: async (p: string, c: string) => {
			notes.set(p, c);
			return fileFor(p);
		},
		createFolder: async () => undefined,
		getFiles: () => [...notes.keys()].map(fileFor),
	};
	const app = { vault, workspace: { getLeavesOfType: () => [] } };
	const fs = new MemFs();
	const store = new HistoryStore(fs, { root: ".version-history", deviceId: "dev1", deviceName: "Desk" });
	const center = { add: vi.fn(), error: vi.fn() };
	const plugin: any = { app, store, settings: { ...DEFAULT_SETTINGS }, openHistory: vi.fn(), center };
	const tracker = new Tracker(plugin);
	plugin.tracker = tracker;
	const write = (p: string, c: string) => {
		notes.set(p, c);
		return fileFor(p);
	};
	const history = async (p: string) => {
		const h = await store.loadHistory(p);
		return Promise.all(h.versions.map((v) => store.getContent(v)));
	};
	return { notes, fileFor, vault, store, fs, tracker, plugin, write, history };
}

beforeEach(() => {
	vi.useFakeTimers();
	notices.length = 0;
});
afterEach(() => vi.useRealTimers());

describe("tracker", () => {
	it("keeps the original text from before the first edit", async () => {
		const t = setup();
		const f = t.write("a.md", "original text");
		await t.tracker.onFileOpen(f);
		expect(await t.history("a.md")).toEqual([]); // just opening writes nothing
		t.write("a.md", "original text, edited");
		t.tracker.onModify(f);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await t.history("a.md")).toEqual(["original text", "original text, edited"]);
		const h = await t.store.loadHistory("a.md");
		expect(h.versions[0].source).toBe("baseline");
		expect(h.versions[1].source).toBe("external"); // no editor typing in this test
	});

	it("does not save duplicates and batches rapid changes", async () => {
		const t = setup();
		const f = t.write("a.md", "v0");
		for (let i = 1; i <= 10; i++) {
			t.write("a.md", `v${i}`);
			t.tracker.onModify(f);
			await vi.advanceTimersByTimeAsync(300);
		}
		await vi.advanceTimersByTimeAsync(10_000);
		t.tracker.onModify(f); // nothing actually changed
		await vi.advanceTimersByTimeAsync(10_000);
		const texts = await t.history("a.md");
		expect(texts[texts.length - 1]).toBe("v10");
		expect(texts.length).toBeLessThanOrEqual(3);
		expect(new Set(texts).size).toBe(texts.length);
	});

	it("flushes pending saves when Obsidian closes", async () => {
		const t = setup();
		const f = t.write("a.md", "one");
		t.tracker.onModify(f);
		await vi.advanceTimersByTimeAsync(5000);
		t.write("a.md", "one two");
		t.tracker.onModify(f);
		await t.tracker.flushAll();
		expect(await t.history("a.md")).toEqual(["one", "one two"]);
	});

	it("warns on a large deletion and keeps the old text", async () => {
		const t = setup();
		const long = "word ".repeat(200);
		const f = t.write("a.md", long);
		await t.tracker.capture("a.md");
		t.write("a.md", "word ");
		await t.tracker.capture("a.md");
		// no pop-up: it lands in the notification center, with a way to review it
		const center = (t as any).plugin?.center ?? (t.tracker as any).plugin.center;
		expect(center.add).toHaveBeenCalledWith(expect.objectContaining({ kind: "warn", title: expect.stringContaining("was removed at once") }));
		expect(notices.some((n) => n.includes("removed"))).toBe(false);
		expect((await t.history("a.md"))[0]).toBe(long);
		void f;
	});

	it("restores a version, saving the current text first, and can be undone", async () => {
		const t = setup();
		t.write("a.md", "draft one");
		await t.tracker.capture("a.md");
		t.write("a.md", "draft two");
		// note: "draft two" was never captured yet — restore must save it first
		const res = await t.tracker.restoreContent("a.md", "draft one", "Restored");
		expect(t.notes.get("a.md")).toBe("draft one");
		expect(res.before).toBe("draft two");
		expect(await t.history("a.md")).toEqual(["draft one", "draft two", "draft one"]);
		await t.tracker.restoreContent("a.md", res.before, "Undo");
		expect(t.notes.get("a.md")).toBe("draft two");
	});

	it("refuses a partial revert if the note changed in the meantime", async () => {
		const t = setup();
		t.write("a.md", "hello world");
		await t.tracker.capture("a.md");
		t.write("a.md", "hello brave new world");
		await expect(t.tracker.applyEdit("a.md", "hello brave world", "hello world", "x")).rejects.toBeInstanceOf(NoteChangedError);
		expect(t.notes.get("a.md")).toBe("hello brave new world");
		await t.tracker.applyEdit("a.md", "hello brave new world", "hello new world", "x");
		expect(t.notes.get("a.md")).toBe("hello new world");
	});

	it("moves history with renamed notes and folders", async () => {
		const t = setup();
		t.write("Drafts/a.md", "text");
		await t.tracker.capture("Drafts/a.md");
		t.notes.set("Drafts/b.md", t.notes.get("Drafts/a.md")!);
		t.notes.delete("Drafts/a.md");
		const f = t.fileFor("Drafts/b.md");
		await t.tracker.onRename(f, "Drafts/a.md");
		expect(await t.history("Drafts/b.md")).toEqual(["text"]);
		const folder = Object.assign(new TFolder(), { path: "Final" });
		t.notes.set("Final/b.md", t.notes.get("Drafts/b.md")!);
		t.notes.delete("Drafts/b.md");
		await t.tracker.onRename(folder, "Drafts");
		expect(await t.history("Final/b.md")).toEqual(["text"]);
		expect(await t.history("Drafts/b.md")).toEqual([]);
	});

	it("brings back a deleted note from history", async () => {
		const t = setup();
		t.write("gone.md", "precious words");
		await t.tracker.capture("gone.md");
		t.notes.delete("gone.md");
		t.tracker.onDelete(t.fileFor("gone.md"));
		const notesWithHistory = await t.store.listNotes();
		expect(notesWithHistory.map((n) => n.path)).toContain("gone.md");
		await t.tracker.recreate("gone.md", "precious words", "Recovered");
		expect(t.notes.get("gone.md")).toBe("precious words");
	});

	it("ignores attachments, the history folder and excluded folders", () => {
		const t = setup();
		t.plugin.settings.excludedFolders = "Templates";
		t.tracker.refreshFilters();
		expect(t.tracker.isTrackedPath("note.md")).toBe(true);
		expect(t.tracker.isTrackedPath("image.png")).toBe(false);
		expect(t.tracker.isTrackedPath("video.mp4")).toBe(false);
		expect(t.tracker.isTrackedPath(".version-history/x.md")).toBe(false);
		expect(t.tracker.isTrackedPath("Templates/daily.md")).toBe(false);
		expect(t.tracker.isTrackedPath(".obsidian/snippets/x.md")).toBe(false);
	});
});

describe("tracker recovery", () => {
	it("retries a failed save by itself", async () => {
		const t = setup();
		t.write("a.md", "first");
		await t.tracker.capture("a.md");
		t.write("a.md", "first second");
		const realAppend = t.fs.append.bind(t.fs);
		let failures = 2;
		t.fs.append = async (p: string, d: string) => {
			if (failures-- > 0) throw new Error("file is locked by OneDrive");
			return realAppend(p, d);
		};
		const realWrite = t.fs.write.bind(t.fs);
		let wfail = 2;
		t.fs.write = async (p: string, d: string) => {
			if (p.endsWith(".jsonl") && wfail-- > 0) throw new Error("file is locked by OneDrive");
			return realWrite(p, d);
		};
		expect(await t.tracker.capture("a.md")).toBeNull();
		expect(t.tracker.getStatus("a.md").state).toBe("error");
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(await t.history("a.md")).toEqual(["first", "first second"]);
		expect(t.tracker.getStatus("a.md").state).toBe("saved");
	});
});
