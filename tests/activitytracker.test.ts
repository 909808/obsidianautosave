import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Events, MarkdownView, TFile } from "obsidian";
import { ActivityTracker } from "../src/activity";
import { MemFs } from "./memfs";

// ── a small stand-in for Obsidian: a workspace with note views, a vault, and the window ──

let focused = true;
const dom = new Map<string, ((e: unknown) => void)[]>();
(globalThis as any).document = { hasFocus: () => focused };
(globalThis as any).Element = class {};
(globalThis as any).window.getSelection = () => ({ toString: () => "" });

function file(path: string, size = 0): TFile {
	const f = new TFile();
	f.path = path;
	f.name = path.split("/").pop()!;
	f.basename = f.name.replace(/\.md$/, "");
	f.stat = { size, mtime: 0, ctime: 0 };
	return f;
}

class Note extends MarkdownView {
	mode: "source" | "preview" = "source";
	sourceMode = false;
	scroll = 0;
	sel = "";
	cursor = 0;
	containerEl = { contains: () => true, offsetParent: {} };
	constructor(public file: TFile) {
		super();
	}
	getMode() {
		return this.mode;
	}
	getState() {
		return { source: this.sourceMode };
	}
	getViewType() {
		return "markdown";
	}
	get currentMode() {
		return { getScroll: () => this.scroll };
	}
	get editor() {
		return {
			lineCount: () => 120,
			getSelection: () => this.sel,
			getCursor: () => ({ line: 0, ch: this.cursor }),
			posToOffset: (p: { ch: number }) => p.ch,
		};
	}
}

function setup(opts: { tracked?: (p: string) => boolean; record?: boolean; keys?: boolean } = {}) {
	const fs = new MemFs();
	const texts = new Map<string, string>();
	const files = new Map<string, TFile>();
	const vault = Object.assign(new Events(), {
		adapter: fs,
		getAbstractFileByPath: (p: string) => files.get(p) ?? null,
		cachedRead: async (f: TFile) => texts.get(f.path) ?? "",
	});
	let active: Note | null = null;
	const leaves: Note[] = [];
	const workspace = Object.assign(new Events(), {
		getMostRecentLeaf: () => (active ? { view: active } : null),
		getActiveViewOfType: () => active,
		iterateAllLeaves: (cb: (l: { view: Note }) => void) => leaves.forEach((v) => cb({ view: v })),
		getLeavesOfType: () => [],
	});
	const intervals: (() => void)[] = [];
	const plugin: any = {
		app: { vault, workspace },
		settings: { enabled: true, recordActivity: opts.record ?? true, recordKeys: opts.keys ?? false },
		store: { root: ".version-history" },
		deviceId: "dev1",
		deviceName: "Laptop",
		manifest: { version: "2.1.0" },
		tracker: { isTrackedPath: opts.tracked ?? ((p: string) => p.endsWith(".md") && !p.startsWith("private/")) },
		registerEvent: () => undefined,
		registerDomEvent: (_el: unknown, type: string, cb: (e: unknown) => void) => {
			if (!dom.has(type)) dom.set(type, []);
			dom.get(type)!.push(cb);
		},
		registerInterval: () => undefined,
	};
	const realSetInterval = window.setInterval;
	(window as any).setInterval = (cb: () => void) => (intervals.push(cb), 0);
	const tracker = new ActivityTracker(plugin);
	tracker.register();
	(window as any).setInterval = realSetInterval;
	const api = {
		fs,
		tracker,
		add(path: string, text = "", size = 0) {
			files.set(path, file(path, size));
			texts.set(path, text);
			return files.get(path)!;
		},
		open(path: string) {
			active = new Note(files.get(path)!);
			leaves.push(active);
			workspace.trigger("active-leaf-change");
			return active;
		},
		create(path: string, size = 0) {
			const f = api.add(path, "", size);
			vault.trigger("create", f);
		},
		tick: () => intervals.forEach((cb) => cb()),
		fire: (type: string, e: unknown = {}) => dom.get(type)?.forEach((cb) => cb(e)),
		paste: (path: string, text: string, at = 0) =>
			workspace.trigger(
				"editor-paste",
				{ clipboardData: { getData: () => text, files: [] } },
				{ getCursor: () => ({ ch: at }), posToOffset: (p: { ch: number }) => p.ch },
				{ file: files.get(path) }
			),
		/** everything logged so far: what's been written out, then what's still waiting */
		events: () => {
			const written = [...(fs as unknown as { files: Map<string, { data: string }> }).files.values()]
				.flatMap((f) => f.data.split("\n"))
				.filter((l) => l.trim())
				.map((l) => JSON.parse(l));
			const waiting = (tracker.log as unknown as { buf: Record<string, unknown>[] }).buf;
			return [...written, ...waiting].map(({ t, ...rest }) => rest);
		},
	};
	return api;
}

beforeEach(() => {
	vi.useFakeTimers();
	focused = true;
	dom.clear();
});
afterEach(() => vi.useRealTimers());

describe("the activity tracker, in a pretend Obsidian", () => {
	it("knows which note you're in, how you're looking at it, and how far you've read", () => {
		const o = setup();
		o.add("essays/Gulls.md");
		const v = o.open("essays/Gulls.md");
		o.tick(); // nothing moved yet: just where you are
		v.scroll = 14.26;
		o.tick();
		v.scroll = 14.5; // less than a line: not worth a line in the log
		o.tick();
		v.mode = "preview";
		v.scroll = 40;
		o.tick();
		expect(o.events()).toEqual([
			{ e: "start", device: "Laptop", version: "2.1.0" },
			{ e: "open", p: "essays/Gulls.md", mode: "live" },
			{ e: "scroll", p: "essays/Gulls.md", s: 0, n: 120, mode: "live" },
			{ e: "scroll", p: "essays/Gulls.md", s: 14.3, n: 120, mode: "live" },
			{ e: "mode", p: "essays/Gulls.md", mode: "read" },
			{ e: "scroll", p: "essays/Gulls.md", s: 40, n: 120, mode: "read" },
		]);
	});

	it("says where a new note came from, and the line that linked to it", async () => {
		const o = setup();
		o.add("Daily/2026-11-28.md", "Coffee.\nThe gulls left when the light went out, see [[Gulls]].\n");
		o.open("Daily/2026-11-28.md");
		o.create("Gulls.md");
		await vi.runAllTimersAsync();
		expect(o.events().at(-1)).toEqual({
			e: "create",
			p: "Gulls.md",
			bytes: 0,
			from: "Daily/2026-11-28.md",
			link: true,
			ctx: "The gulls left when the light went out, see [[Gulls]].",
		});
		// a note that lands while you're away (a sync) doesn't claim to come from anywhere
		focused = false;
		o.create("Synced.md", 900);
		await vi.runAllTimersAsync();
		expect(o.events().at(-1)).toEqual({ e: "create", p: "Synced.md", bytes: 900 });
	});

	it("traces a paste back to its copy, and marks pastes from outside Obsidian", () => {
		const o = setup();
		o.add("Daily.md");
		o.add("Gulls.md");
		const daily = o.open("Daily.md");
		daily.sel = "The gulls left when the light went out.";
		daily.cursor = 57;
		o.fire("copy", { type: "copy", target: {} });
		o.open("Gulls.md");
		o.paste("Gulls.md", "The gulls left when the light went out.\n", 3);
		o.paste("Gulls.md", "Something from a web page", 10);
		const ev = o.events();
		expect(ev.find((e) => e.e === "copy")).toMatchObject({ p: "Daily.md", at: 57, len: 39 });
		const pastes = ev.filter((e) => e.e === "paste");
		expect(pastes[0]).toMatchObject({ p: "Gulls.md", at: 3, src: { p: "Daily.md", at: 57 } });
		expect(pastes[1]).toMatchObject({ p: "Gulls.md", at: 10, src: "outside" });
	});

	it("never names notes AutoSave doesn't track", () => {
		const o = setup();
		o.add("private/diary.md");
		const v = o.open("private/diary.md");
		v.sel = "secret";
		o.fire("copy", { type: "copy", target: {} });
		o.paste("private/diary.md", "secret");
		o.tracker.selection("private/diary.md", 0, 5, 1);
		vi.advanceTimersByTime(1000);
		v.scroll = 30;
		o.tick();
		expect(JSON.stringify(o.events())).not.toContain("diary");
		expect(o.events().find((e) => e.e === "open")).toEqual({ e: "open", view: "untracked" });
	});

	it("logs cursor jumps and selections once they settle, not every step", () => {
		const o = setup();
		o.add("a.md");
		o.open("a.md");
		o.tracker.edited("a.md", 10); // typing on line 10
		o.tracker.selection("a.md", 300, 300, 11); // the next line: just moving along
		vi.advanceTimersByTime(800);
		o.tracker.selection("a.md", 20, 20, 2);
		o.tracker.selection("a.md", 25, 25, 2); // still settling
		vi.advanceTimersByTime(800);
		o.tracker.selection("a.md", 40, 90, 3); // a selection
		o.tracker.edited("a.md", 3); // …then typed over it: logged right away
		const sel = o.events().filter((e) => e.e === "sel");
		expect(sel).toEqual([
			{ e: "sel", p: "a.md", at: 25, l: 2 },
			{ e: "sel", p: "a.md", a: 40, h: 90, l: 3, len: 50 },
		]);
	});

	it("notices when you step away and come back", async () => {
		const o = setup();
		o.fire("blur");
		await vi.runAllTimersAsync();
		o.fire("focus");
		vi.advanceTimersByTime(4 * 60_000);
		o.tick();
		o.tick();
		o.fire("mousemove");
		expect(o.events().map((e) => e.e).filter((e) => e !== "start")).toEqual(["blur", "focus", "idle", "back"]);
	});

	it("records nothing when it's turned off", () => {
		const o = setup({ record: false });
		o.add("a.md");
		o.open("a.md");
		o.paste("a.md", "x");
		expect(o.events()).toEqual([]);
	});

	it("writes the day's events into the history folder", async () => {
		const o = setup();
		o.add("a.md");
		o.open("a.md");
		await o.tracker.flush();
		const files = [...(o.fs as unknown as { files: Map<string, unknown> }).files.keys()];
		expect(files).toHaveLength(1);
		expect(files[0]).toMatch(/^\.version-history\/\.activity\/dev1\/\d{4}-\d\d-\d\d\.jsonl$/);
	});
	it("records every keystroke, with where it went, and leaves out skipped folders", () => {
		const o = setup({ keys: true });
		o.add("Daily.md");
		o.add("private/Journal.md");
		const daily = o.open("Daily.md");
		const inNote = { closest: (s: string) => (s === ".workspace-leaf-content" ? { getAttribute: () => "markdown" } : null) };
		const key = (key: string, code = `Key${key.toUpperCase()}`) => {
			o.fire("keydown", { key, code, target: inNote, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, repeat: false });
			vi.advanceTimersByTime(80);
			o.fire("keyup", { key, code });
			vi.advanceTimersByTime(40);
		};
		key("h");
		key("i");
		// the same keys in a note in a skipped folder
		o.open("private/Journal.md");
		(daily as any).containerEl = { contains: () => false, offsetParent: {} }; // the key lands in the journal's tab
		key("x");
		vi.advanceTimersByTime(2000);
		o.tick();
		const keys = o.events().filter((e) => e.e === "keys");
		expect(keys).toEqual([{ e: "keys", ctx: "note", p: "Daily.md", k: [[0, "h", 80, 0], [120, "i", 80, 0]] }]);
	});

	it("records no keystrokes when they're switched off", () => {
		const o = setup({ keys: false });
		o.add("Daily.md");
		o.open("Daily.md");
		o.fire("keydown", { key: "a", code: "KeyA", target: { closest: () => null }, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, repeat: false });
		o.tracker.keys.flush();
		expect(o.events().filter((e) => e.e === "keys")).toEqual([]);
	});
});
