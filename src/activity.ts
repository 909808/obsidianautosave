import { Editor, MarkdownFileInfo, MarkdownView, TAbstractFile, TFile, debounce } from "obsidian";
import type VersionHistoryPlugin from "./main";
import { ActivityLog, ClipboardTrail, clipHash, linkContext } from "./core/activity";
import { VIEW_TYPE_HISTORY } from "./ui/viewType";
import { KeyLog, modsOf, placeOf } from "./keylog";

const TICK_MS = 2000;
const FLUSH_EVERY = 5; // ticks
const IDLE_MS = 3 * 60_000;

type Mode = "read" | "live" | "source";

/**
 * Listens to Obsidian and writes the activity log. Only notes AutoSave
 * tracks are ever named in it, and nothing outside Obsidian is seen. Every
 * handler is guarded: if one fails, writing goes on untouched.
 */
export class ActivityTracker {
	readonly log: ActivityLog;
	/** every keystroke in Obsidian (its own switch: "Every keystroke") */
	readonly keys: KeyLog;
	private clip = new ClipboardTrail();
	private active = "";
	/** the last note you were in (for where a new note came from) */
	private lastNote: string | null = null;
	private view: { p: string; mode: Mode; s: number } | null = null;
	private focused = document.hasFocus();
	private lastPoke = Date.now();
	private idle = false;
	private ticks = 0;
	private layoutSig = "";
	private sel: { p: string; a: number; h: number; l: number } | null = null;
	private selTimer = 0;
	private lastLine = new Map<string, number>();
	private searchTimers = new Map<string, number>();
	private viewTimer = 0;

	constructor(private plugin: VersionHistoryPlugin) {
		this.log = new ActivityLog(plugin.app.vault.adapter, { root: () => plugin.store.root, device: () => plugin.deviceId });
		this.keys = new KeyLog((data, time) => {
			try {
				this.log.log("keys", data, time);
			} catch {
				/* never let logging get in the way */
			}
		});
	}

	private get keysOn(): boolean {
		return this.plugin.settings.enabled && this.plugin.settings.recordKeys;
	}

	private get on(): boolean {
		return this.plugin.settings.enabled && this.plugin.settings.recordActivity;
	}

	/** Only notes AutoSave keeps history for (your file types, minus skipped folders) are ever named. */
	private tracked(path: string | null | undefined): path is string {
		return !!path && this.plugin.tracker.isTrackedPath(path);
	}

	emit(e: string, data: Record<string, unknown> = {}): void {
		if (!this.on) return;
		try {
			this.log.log(e, data);
		} catch {
			/* never let logging get in the way */
		}
	}

	private guard<A extends unknown[]>(fn: (...a: A) => void | Promise<void>): (...a: A) => void {
		return (...a: A) => {
			try {
				const r = fn(...a);
				if (r instanceof Promise) r.catch(() => undefined);
			} catch {
				/* never let logging get in the way */
			}
		};
	}

	register(): void {
		const p = this.plugin;
		const { workspace, vault } = p.app;
		this.emit("start", { device: p.deviceName, version: p.manifest.version });
		p.registerEvent(workspace.on("active-leaf-change", this.guard(() => this.checkActive())));
		p.registerEvent(workspace.on("file-open", this.guard(() => this.checkActive())));
		p.registerEvent(workspace.on("layout-change", this.guard(() => {
			this.scheduleLayout();
		})));
		p.registerEvent(vault.on("create", this.guard((f: TAbstractFile) => this.onCreate(f))));
		p.registerEvent(vault.on("rename", this.guard((f: TAbstractFile, old: string) => this.onRename(f, old))));
		p.registerEvent(vault.on("delete", this.guard((f: TAbstractFile) => this.onDelete(f))));
		p.registerEvent(workspace.on("editor-paste", this.guard((evt: ClipboardEvent, editor: Editor, info: MarkdownView | MarkdownFileInfo) => this.onPaste(evt, editor, info))));
		p.registerDomEvent(document, "copy", this.guard((evt: ClipboardEvent) => this.onCopy(evt)), { capture: true });
		p.registerDomEvent(document, "cut", this.guard((evt: ClipboardEvent) => this.onCopy(evt)), { capture: true });
		p.registerDomEvent(window, "blur", this.guard(() => this.setFocus(false)));
		p.registerDomEvent(window, "focus", this.guard(() => this.setFocus(true)));
		const poke = this.guard(() => this.poke());
		for (const type of ["mousemove", "pointerdown", "keydown", "wheel"] as const) p.registerDomEvent(document, type, poke, { capture: true, passive: true });
		p.registerInterval(window.setInterval(this.guard(() => this.tick()), TICK_MS));
		// every keystroke, in the main window and any pop-out window
		this.listenForKeys(document);
		p.registerEvent(workspace.on("window-open", this.guard((win: { doc: Document }) => this.listenForKeys(win.doc))));
		this.checkActive();
	}

	private listenForKeys(doc: Document): void {
		const p = this.plugin;
		p.registerDomEvent(doc, "keydown", this.guard((e: KeyboardEvent) => this.onKeyDown(e)), { capture: true, passive: true });
		p.registerDomEvent(doc, "keyup", this.guard((e: KeyboardEvent) => this.keys.keyup(e.code || e.key, Date.now())), { capture: true, passive: true });
	}

	private onKeyDown(e: KeyboardEvent): void {
		if (!this.keysOn || !e.key) return;
		// not `instanceof Element`: a pop-out window has its own Element
		const t = e.target as (Element & { type?: string }) | null;
		const target = t && typeof t.closest === "function" ? t : null;
		const place = placeOf(
			target,
			() => this.fileOfElement(target),
			(path) => this.tracked(path)
		);
		this.keys.keydown({
			time: Date.now(),
			key: e.key,
			code: e.code || e.key,
			mods: modsOf(e),
			repeat: e.repeat,
			place,
		});
	}

	/** The note or file of the tab an element is in. */
	private fileOfElement(el: Element | null): string | undefined {
		if (!el) return undefined;
		let found: string | undefined;
		this.plugin.app.workspace.iterateAllLeaves((leaf) => {
			if (found || !leaf.view.containerEl.contains(el)) return;
			found = (leaf.view as { file?: TFile | null }).file?.path;
		});
		return found;
	}

	async flush(): Promise<void> {
		this.flushSelection();
		this.keys.flush();
		await this.log.flush();
	}

	/** Plugin unloading: settle what's pending and write it out. */
	stop(): Promise<void> {
		for (const t of this.searchTimers.values()) window.clearTimeout(t);
		window.clearTimeout(this.viewTimer);
		return this.flush();
	}

	// ─────────────────────────── where you are and how you're looking ───────────────────────────

	private mode(v: MarkdownView): Mode {
		if (v.getMode() === "preview") return "read";
		return (v.getState() as { source?: boolean }).source ? "source" : "live";
	}

	private checkActive(): void {
		const leaf = this.plugin.app.workspace.getMostRecentLeaf();
		const v = leaf?.view;
		if (!v) return;
		let ev: Record<string, unknown>;
		if (v instanceof MarkdownView) {
			const path = v.file?.path;
			if (!this.tracked(path)) {
				ev = { view: "untracked" };
			} else {
				this.lastNote = path;
				const mode = this.mode(v);
				if (this.view?.p !== path) this.view = { p: path, mode, s: -1 };
				ev = { p: path, mode };
			}
		} else {
			const type = v.getViewType();
			const file = (v as { file?: TFile | null }).file?.path;
			const note = type === VIEW_TYPE_HISTORY ? (v as unknown as { notePath: string | null }).notePath : file;
			ev = { view: type, ...(note && (type === VIEW_TYPE_HISTORY || this.tracked(note)) ? { p: note } : {}) };
			this.view = null;
		}
		// a new "open" only when you move to another note or view (a mode switch is its own event)
		const sig = `${ev.view ?? ""}|${ev.p ?? ""}`;
		if (sig === this.active) return;
		this.active = sig;
		this.emit("open", ev);
	}

	/** Every couple of seconds: reading position, reading mode, idle, and writing the log out. */
	private tick(): void {
		this.keys.tick(Date.now());
		this.checkActive();
		if (this.focused && !this.idle && Date.now() - this.lastPoke > IDLE_MS) {
			this.idle = true;
			this.emit("idle", { since: this.lastPoke });
		}
		const v = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
		const cur = this.view;
		if (v && cur && v.file?.path === cur.p && this.focused && !this.idle) {
			const mode = this.mode(v);
			if (mode !== cur.mode) {
				cur.mode = mode;
				this.emit("mode", { p: cur.p, mode });
			}
			const s = v.currentMode.getScroll();
			if (Number.isFinite(s) && Math.abs(s - cur.s) >= 1) {
				cur.s = s;
				this.emit("scroll", { p: cur.p, s: Math.round(s * 10) / 10, n: v.editor.lineCount(), mode });
			}
		}
		if (++this.ticks % FLUSH_EVERY === 0 || this.log.pending > 200) void this.log.flush();
	}

	private setFocus(on: boolean): void {
		if (on === this.focused) return;
		this.focused = on;
		if (on) this.lastPoke = Date.now();
		this.emit(on ? "focus" : "blur");
		if (!on) void this.flush();
	}

	private poke(): void {
		this.lastPoke = Date.now();
		if (this.idle) {
			this.idle = false;
			this.emit("back");
		}
	}

	/** Which notes are on screen together. */
	private scheduleLayout = debounce(() => this.guard(() => this.checkLayout())(), 1000, true);

	private checkLayout(): void {
		const vis: string[] = [];
		this.plugin.app.workspace.iterateAllLeaves((leaf) => {
			const v = leaf.view;
			if (v instanceof MarkdownView && v.file && this.tracked(v.file.path) && v.containerEl.offsetParent !== null) vis.push(v.file.path);
		});
		vis.sort();
		const sig = vis.join("\n");
		if (sig === this.layoutSig) return;
		this.layoutSig = sig;
		this.emit("layout", { vis });
	}

	// ─────────────────────────── where notes and text came from ───────────────────────────

	private async onCreate(f: TAbstractFile): Promise<void> {
		if (!(f instanceof TFile) || !this.tracked(f.path)) return;
		const ev: Record<string, unknown> = { p: f.path, bytes: f.stat.size };
		// only claim where it came from if you were here when it appeared (not a sync landing in the background)
		const from = document.hasFocus() && this.lastNote && this.lastNote !== f.path ? this.lastNote : null;
		if (from) {
			ev.from = from;
			const src = this.plugin.app.vault.getAbstractFileByPath(from);
			if (src instanceof TFile) {
				const ctx = linkContext(await this.plugin.app.vault.cachedRead(src), f.basename);
				if (ctx) {
					ev.link = true;
					ev.ctx = ctx;
				}
			}
		}
		this.emit("create", ev);
	}

	private onRename(f: TAbstractFile, old: string): void {
		if (!(f instanceof TFile)) return;
		if (!this.tracked(f.path)) return;
		this.clip.rename(old, f.path);
		if (this.lastNote === old) this.lastNote = f.path;
		if (this.view?.p === old) this.view.p = f.path;
		this.emit("rename", { p: f.path, from: old });
	}

	private onDelete(f: TAbstractFile): void {
		if (!(f instanceof TFile) || !this.tracked(f.path)) return;
		this.emit("delete", { p: f.path });
	}

	private onCopy(evt: ClipboardEvent): void {
		const target = evt.target as Node | null;
		const md = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
		let text = "";
		let p: string | null = null;
		let at: number | undefined;
		let from: string | undefined;
		if (md && md.file && target && md.containerEl.contains(target)) {
			if (!this.tracked(md.file.path)) return;
			p = md.file.path;
			if (md.getMode() === "source") {
				text = md.editor.getSelection();
				at = md.editor.posToOffset(md.editor.getCursor("from"));
			} else text = window.getSelection()?.toString() ?? "";
		} else {
			const hv = (target instanceof Element ? target : target?.parentElement)?.closest(".vh-view");
			if (!hv) return;
			const leaf = this.plugin.app.workspace.getLeavesOfType(VIEW_TYPE_HISTORY).find((l) => (l.view as unknown as { contentEl: HTMLElement }).contentEl === hv);
			p = (leaf?.view as unknown as { notePath?: string | null } | undefined)?.notePath ?? null;
			from = "history";
			text = window.getSelection()?.toString() ?? "";
		}
		if (!text || !p) return;
		this.copied(text, { p, at, from, kind: evt.type });
	}

	/** Something was copied (from a note, or from its history): remember it for the paste that follows. */
	copied(text: string, src: { p: string; at?: number; from?: string; v?: string; kind?: string }): void {
		if (!this.on || !text) return;
		const h = this.clip.copied(text, { p: src.p, at: src.at, from: src.from, t: Date.now() });
		this.emit(src.kind === "cut" ? "cut" : "copy", {
			p: src.p,
			...(src.at !== undefined ? { at: src.at } : {}),
			...(src.from ? { from: src.from } : {}),
			...(src.v ? { v: src.v } : {}),
			len: text.length,
			h,
		});
	}

	private onPaste(evt: ClipboardEvent, editor: Editor, info: MarkdownView | MarkdownFileInfo): void {
		const p = info.file?.path;
		if (!this.tracked(p)) return;
		const at = editor.posToOffset(editor.getCursor("from"));
		const text = evt.clipboardData?.getData("text/plain") ?? "";
		if (!text) {
			if (evt.clipboardData?.files.length) this.emit("paste", { p, at, kind: "file" });
			return;
		}
		const src = this.clip.source(text);
		this.emit("paste", { p, at, len: text.length, h: clipHash(text), src: src ?? "outside" });
	}

	// ─────────────────────────── moving around inside a note ───────────────────────────

	/** The cursor or selection moved without typing (a click, arrows, selecting). Logged once it settles, and only jumps and selections. */
	selection(p: string, a: number, h: number, line: number): void {
		if (!this.on || !this.tracked(p)) return;
		this.sel = { p, a, h, l: line };
		window.clearTimeout(this.selTimer);
		this.selTimer = window.setTimeout(this.guard(() => this.flushSelection()), 700);
	}

	/** You typed: whatever selection move came before it is settled now. */
	edited(p: string, line: number): void {
		this.flushSelection();
		this.lastLine.set(p, line);
	}

	private flushSelection(): void {
		window.clearTimeout(this.selTimer);
		const s = this.sel;
		this.sel = null;
		if (!s) return;
		const prev = this.lastLine.get(s.p);
		this.lastLine.set(s.p, s.l);
		if (s.a === s.h && prev !== undefined && Math.abs(s.l - prev) <= 1) return;
		this.emit("sel", s.a === s.h ? { p: s.p, at: s.h, l: s.l } : { p: s.p, a: s.a, h: s.h, l: s.l, len: Math.abs(s.h - s.a) });
	}

	// ─────────────────────────── what you went back for ───────────────────────────

	/** A history search, logged once the query settles. */
	searched(q: string, scope: "note" | "all", p: string | null, n: number): void {
		if (!this.on) return;
		window.clearTimeout(this.searchTimers.get(scope));
		this.searchTimers.set(
			scope,
			window.setTimeout(() => this.emit("hsearch", { q, scope, ...(p ? { p } : {}), n }), 1500)
		);
	}

	/** A version looked at in the history view, logged once you settle on it. */
	viewed(p: string, v: string, mode: string): void {
		if (!this.on) return;
		window.clearTimeout(this.viewTimer);
		this.viewTimer = window.setTimeout(() => this.emit("hview", { p, v, mode }), 1200);
	}
}
