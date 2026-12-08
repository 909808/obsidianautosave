/**
 * Every keystroke in Obsidian, for the activity log: which key, when, how long
 * it was held, with which modifiers, and where you were (a note, search, the
 * command palette, a rename, Canvas…).
 *
 * Keys come in bursts: one log line per stretch of typing in one place,
 * {"e":"keys","ctx":"note","p":"Daily/2026-12-08.md","k":[[dt, key, held, mods, repeat?], …]}
 *   dt     ms since the previous key in the burst (0 for the first)
 *   key    the key as the browser names it ("a", "A", "Enter", "Backspace", "ArrowLeft"…)
 *   held   ms between pressing and releasing it (-1 if the release wasn't seen)
 *   mods   1 Shift · 2 Ctrl · 4 Alt · 8 Cmd/Win, added together
 *   repeat 1 when the key was held down and auto-repeated
 *
 * Password fields are never recorded. In Settings (where keys and tokens get
 * typed) every character is replaced by "•"; named keys like Enter still show.
 */

export interface KeyPlace {
	/** where the key went: note, title, search, prompt, settings, history, canvas, files, modal, other… */
	ctx: string;
	/** the note or file, if there is one */
	path?: string;
	/** hide which characters were typed */
	mask: boolean;
	/** don't record this key at all */
	skip: boolean;
}

export interface KeyDown {
	time: number;
	key: string;
	code: string;
	mods: number;
	repeat: boolean;
	place: KeyPlace;
}

type Entry = (number | string)[];

export class KeyLog {
	private burst: { t: number; ctx: string; path?: string; keys: Entry[]; last: number } | null = null;
	private held = new Map<string, { entry: Entry; time: number }>();

	constructor(
		/** where finished bursts go (the activity log), stamped with when they began */
		private out: (data: Record<string, unknown>, time: number) => void,
		private opts: { idleMs?: number; max?: number } = {}
	) {}

	keydown(k: KeyDown): void {
		if (k.place.skip) return;
		const idle = this.opts.idleMs ?? 1500;
		const max = this.opts.max ?? 300;
		const key = k.place.mask && k.key.length === 1 ? "•" : k.key;
		const b = this.burst;
		if (!b || b.ctx !== k.place.ctx || b.path !== k.place.path || k.time - b.last > idle || b.keys.length >= max) {
			this.flush();
			this.burst = { t: k.time, ctx: k.place.ctx, path: k.place.path, keys: [], last: k.time };
		}
		const cur = this.burst!;
		const entry: Entry = [cur.keys.length ? Math.max(0, Math.round(k.time - cur.last)) : 0, key, -1, k.mods];
		if (k.repeat) entry.push(1);
		cur.keys.push(entry);
		cur.last = k.time;
		if (!k.repeat) this.held.set(k.code || key, { entry, time: k.time });
	}

	keyup(code: string, time: number): void {
		const h = this.held.get(code);
		if (!h) return;
		this.held.delete(code);
		h.entry[2] = Math.max(0, Math.round(time - h.time));
	}

	/** Close a burst once typing has paused. */
	tick(now: number): void {
		const b = this.burst;
		if (b && now - b.last > (this.opts.idleMs ?? 1500)) this.flush();
	}

	flush(): void {
		const b = this.burst;
		this.burst = null;
		if (!b || !b.keys.length) return;
		this.out({ ctx: b.ctx, ...(b.path ? { p: b.path } : {}), k: b.keys }, b.t);
		// keys still held belong to a closed burst now
		if (this.held.size > 50) this.held.clear();
	}
}

/** Modifiers as one number: 1 Shift · 2 Ctrl · 4 Alt · 8 Cmd/Win. */
export function modsOf(e: { shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean }): number {
	return (e.shiftKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0);
}

/** The bit of the page an element is in, as far as recording keys goes. */
export interface PlaceProbe {
	closest(selector: string): { getAttribute(name: string): string | null } | null;
	/** for inputs: their type */
	type?: string;
	tagName?: string;
}

/**
 * Where a key went. `fileOf` finds the note or file of the tab the element is
 * in; `tracked` says whether a note is one AutoSave keeps (skipped folders stay
 * skipped).
 */
export function placeOf(el: PlaceProbe | null, fileOf: () => string | undefined, tracked: (path: string) => boolean): KeyPlace {
	const place = (ctx: string, extra: Partial<KeyPlace> = {}): KeyPlace => ({ ctx, mask: false, skip: false, ...extra });
	if (!el) return place("other");
	if ((el.tagName ?? "").toUpperCase() === "INPUT" && (el.type ?? "").toLowerCase() === "password") return place("password", { skip: true });
	if (el.closest(".modal.mod-settings, .vertical-tab-content")) return place("settings", { mask: true });
	if (el.closest(".prompt")) return place("prompt");
	if (el.closest(".vh-view, .vh-search-modal")) return place("history");
	if (el.closest(".modal")) return place("modal");
	const leaf = el.closest(".workspace-leaf-content");
	const type = leaf?.getAttribute("data-type") ?? "";
	if (type === "markdown") {
		const path = fileOf();
		if (path && !tracked(path)) return place("note", { skip: true });
		return place(el.closest(".inline-title") ? "title" : "note", { path });
	}
	if (type === "canvas") return place("canvas", { path: fileOf() });
	if (type === "search") return place("search");
	if (type === "file-explorer") return place(el.closest("[contenteditable]") ? "rename" : "files");
	if (type) return place(type, { path: fileOf() });
	return place("other");
}
