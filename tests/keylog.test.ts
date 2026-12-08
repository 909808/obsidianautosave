import { describe, expect, it } from "vitest";
import { KeyLog, KeyPlace, modsOf, placeOf, PlaceProbe } from "../src/keylog";

const note: KeyPlace = { ctx: "note", path: "Daily.md", mask: false, skip: false };

function recorder(opts: { idleMs?: number; max?: number } = {}) {
	const out: { data: Record<string, unknown>; time: number }[] = [];
	const log = new KeyLog((data, time) => out.push({ data, time }), opts);
	let now = 1000;
	const press = (key: string, place: KeyPlace = note, o: { gap?: number; hold?: number; mods?: number; code?: string } = {}) => {
		now += o.gap ?? 100;
		const code = o.code ?? `Key${key}`;
		log.keydown({ time: now, key, code, mods: o.mods ?? 0, repeat: false, place });
		if (o.hold !== undefined) log.keyup(code, now + o.hold);
	};
	return { log, out, press, at: () => now, wait: (ms: number) => (now += ms) };
}

describe("every keystroke", () => {
	it("groups a stretch of typing into one burst, with gaps, hold times and modifiers", () => {
		const r = recorder();
		r.press("H", note, { gap: 0, hold: 90, mods: 1 });
		r.press("i", note, { gap: 140, hold: 75 });
		r.press("Backspace", note, { gap: 400, hold: 60, code: "Backspace" });
		r.log.flush();
		expect(r.out).toEqual([
			{
				time: 1000,
				data: {
					ctx: "note",
					p: "Daily.md",
					k: [
						[0, "H", 90, 1],
						[140, "i", 75, 0],
						[400, "Backspace", 60, 0],
					],
				},
			},
		]);
	});

	it("starts a new burst after a pause, in another place, or when one gets long", () => {
		const r = recorder({ idleMs: 1500, max: 3 });
		r.press("a");
		r.press("b", note, { gap: 2000 }); // a pause
		r.press("c", { ctx: "search", mask: false, skip: false }); // somewhere else
		r.press("d", { ctx: "search", mask: false, skip: false });
		r.press("e", { ctx: "search", mask: false, skip: false });
		r.press("f", { ctx: "search", mask: false, skip: false }); // fourth: too long
		r.log.flush();
		expect(r.out.map((o) => [o.data.ctx, (o.data.k as unknown[][]).map((k) => k[1]).join("")])).toEqual([
			["note", "a"],
			["note", "b"],
			["search", "cde"],
			["search", "f"],
		]);
	});

	it("closes a burst once typing has stopped", () => {
		const r = recorder({ idleMs: 1500 });
		r.press("a");
		r.log.tick(r.at() + 1000);
		expect(r.out).toHaveLength(0);
		r.log.tick(r.at() + 1600);
		expect(r.out).toHaveLength(1);
	});

	it("marks held-down repeats, and leaves the hold time open if the release was missed", () => {
		const r = recorder();
		r.press("x", note, { gap: 0 });
		r.log.keydown({ time: r.at() + 500, key: "x", code: "Keyx", mods: 0, repeat: true, place: note });
		r.log.keydown({ time: r.at() + 530, key: "x", code: "Keyx", mods: 0, repeat: true, place: note });
		r.log.keyup("Keyx", r.at() + 600);
		r.press("y", note, { gap: 700 }); // never released
		r.log.flush();
		expect(r.out[0].data.k).toEqual([
			[0, "x", 600, 0],
			[500, "x", -1, 0, 1],
			[30, "x", -1, 0, 1],
			[170, "y", -1, 0],
		]);
	});

	it("hides the characters typed in Settings, and records nothing in a password field", () => {
		const r = recorder();
		const settings: KeyPlace = { ctx: "settings", mask: true, skip: false };
		r.press("s", settings);
		r.press("k", settings);
		r.press("Enter", settings, { code: "Enter" });
		r.press("p", { ctx: "password", mask: false, skip: true });
		r.log.flush();
		expect(r.out).toHaveLength(1);
		expect(r.out[0].data).toEqual({
			ctx: "settings",
			k: [
				[0, "•", -1, 0],
				[100, "•", -1, 0],
				[100, "Enter", -1, 0],
			],
		});
	});

	it("adds modifiers up into one number", () => {
		expect(modsOf({ shiftKey: true, ctrlKey: true, altKey: false, metaKey: false })).toBe(3);
		expect(modsOf({ shiftKey: false, ctrlKey: false, altKey: true, metaKey: true })).toBe(12);
	});
});

// ── where a key went ──

/** A pretend element: the selectors it's inside, the tab type it's in, and its input type. */
function el(inside: string[], o: { tab?: string; tag?: string; type?: string } = {}): PlaceProbe {
	return {
		tagName: o.tag,
		type: o.type,
		closest: (selector: string) => {
			for (const s of selector.split(",").map((x) => x.trim())) {
				if (s === ".workspace-leaf-content" && o.tab) return { getAttribute: () => o.tab! };
				if (inside.includes(s)) return { getAttribute: () => null };
			}
			return null;
		},
	};
}

const tracked = (p: string) => !p.startsWith("private/");

describe("where a key went", () => {
	it("names the note, and its title", () => {
		expect(placeOf(el([".cm-content"], { tab: "markdown" }), () => "Daily.md", tracked)).toEqual({ ctx: "note", path: "Daily.md", mask: false, skip: false });
		expect(placeOf(el([".inline-title"], { tab: "markdown" }), () => "Daily.md", tracked)).toMatchObject({ ctx: "title", path: "Daily.md" });
	});

	it("keeps skipped folders skipped", () => {
		expect(placeOf(el([], { tab: "markdown" }), () => "private/Journal.md", tracked).skip).toBe(true);
	});

	it("never records a password field, and hides what's typed in Settings", () => {
		expect(placeOf(el([".modal"], { tag: "input", type: "password" }), () => undefined, tracked)).toMatchObject({ ctx: "password", skip: true });
		expect(placeOf(el([".modal.mod-settings", ".modal"], { tag: "input", type: "text" }), () => undefined, tracked)).toMatchObject({ ctx: "settings", mask: true, skip: false });
	});

	it("knows the command palette, history, other dialogs, search, the file list and Canvas", () => {
		const ctx = (inside: string[], tab?: string, file?: string) => placeOf(el(inside, { tab }), () => file, tracked).ctx;
		expect(ctx([".prompt", ".modal"])).toBe("prompt");
		expect(ctx([".vh-view"], "version-history")).toBe("history");
		expect(ctx([".modal"])).toBe("modal");
		expect(ctx([], "search")).toBe("search");
		expect(ctx([], "file-explorer")).toBe("files");
		expect(ctx(["[contenteditable]"], "file-explorer")).toBe("rename");
		expect(placeOf(el([], { tab: "canvas" }), () => "Board.canvas", tracked)).toMatchObject({ ctx: "canvas", path: "Board.canvas" });
		expect(ctx([])).toBe("other");
		expect(placeOf(null, () => undefined, tracked).ctx).toBe("other");
	});
});
