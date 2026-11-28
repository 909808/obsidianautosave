import { Events, MarkdownView, Notice, TAbstractFile, TFile, TFolder } from "obsidian";
import type VersionHistoryPlugin from "./main";
import { hashText } from "./core/hash";
import { lengthFromHash, VersionSource } from "./core/format";
import type { VersionMeta } from "./core/store";
import { parseExtensions, parseFolders } from "./settings";

export type SaveState = "idle" | "pending" | "saving" | "saved" | "error";

interface TypingCaptureLike {
	mark(path: string): { count: number; length: number; time: number } | null;
}

interface NoteState {
	loaded: boolean;
	/** fingerprint of the newest version in history (from any device) */
	lastHash: string | null;
	lastLength: number;
	lastWords: number;
	/** what the note looked like when opened, before it had any history */
	knownContent: string | null;
	knownTime: number;
	timer: number | null;
	lastCapture: number;
	lastEditorChange: number;
	lastWarning: number;
	retries: number;
	state: SaveState;
	lastSaved: number;
	error?: string;
}

export interface CaptureOptions {
	source?: VersionSource;
	name?: string;
	message?: string;
	/** write a version even if the text is identical to the last one */
	force?: boolean;
	/** read the file from disk instead of from an open editor */
	fromDisk?: boolean;
	/** the version this text was restored from (starts a branch) */
	forkOf?: { time: number; hash: string } | null;
}

export class NoteChangedError extends Error {
	constructor() {
		super("The note changed while you were looking at it. The comparison has been refreshed — please try again.");
	}
}

/**
 * Watches notes and decides when to save a version.
 *  - while you type: a version every few seconds (setting), plus one when you pause
 *  - when a note changes outside the editor (sync, another app, a plugin): a version
 *  - when a note is opened and differs from its last version: a version
 * All work for one note happens strictly one step at a time (a per-note lock).
 */
export class Tracker extends Events {
	private notes = new Map<string, NoteState>();
	private locks = new Map<string, Promise<unknown>>();
	private exts = new Set<string>();
	private excluded: string[] = [];

	constructor(private plugin: VersionHistoryPlugin) {
		super();
		this.refreshFilters();
	}

	private get app() {
		return this.plugin.app;
	}
	private get store() {
		return this.plugin.store;
	}
	private get settings() {
		return this.plugin.settings;
	}

	refreshFilters(): void {
		this.exts = new Set(parseExtensions(this.settings.extensions));
		this.excluded = parseFolders(this.settings.excludedFolders);
	}

	isTrackedPath(path: string): boolean {
		const dot = path.lastIndexOf(".");
		if (dot <= path.lastIndexOf("/")) return false;
		if (!this.exts.has(path.slice(dot + 1).toLowerCase())) return false;
		const root = this.store.root;
		if (path === root || path.startsWith(root + "/")) return false;
		const config = this.app.vault.configDir;
		if (path.startsWith(config + "/")) return false;
		for (const f of this.excluded) if (path === f || path.startsWith(f + "/")) return false;
		return true;
	}

	isTracked(file: TAbstractFile | null): file is TFile {
		return file instanceof TFile && this.isTrackedPath(file.path);
	}

	private state(path: string): NoteState {
		let st = this.notes.get(path);
		if (!st) {
			st = {
				loaded: false,
				lastHash: null,
				lastLength: 0,
				lastWords: 0,
				knownContent: null,
				knownTime: 0,
				timer: null,
				lastCapture: 0,
				lastEditorChange: 0,
				lastWarning: 0,
				retries: 0,
				state: "idle",
				lastSaved: 0,
			};
			this.notes.set(path, st);
		}
		return st;
	}

	getStatus(path: string): { state: SaveState; lastSaved: number; error?: string } {
		const st = this.notes.get(path);
		return st ? { state: st.state, lastSaved: st.lastSaved, error: st.error } : { state: "idle", lastSaved: 0 };
	}

	private setSaveState(path: string, st: NoteState, s: SaveState): void {
		st.state = s;
		this.trigger("status", path);
	}

	/** Run fn after every earlier task for this note has finished. */
	lock<T>(path: string, fn: () => Promise<T>): Promise<T> {
		const prev = this.locks.get(path) ?? Promise.resolve();
		const run = prev.then(fn, fn);
		const tail = run.catch(() => undefined);
		this.locks.set(path, tail);
		void tail.then(() => {
			if (this.locks.get(path) === tail) this.locks.delete(path);
		});
		return run;
	}

	// ─────────────────────────── events ───────────────────────────

	onEditorChange(file: TFile | null): void {
		if (!this.settings.enabled || !this.isTracked(file)) return;
		this.state(file.path).lastEditorChange = Date.now();
		this.schedule(file.path);
	}

	onModify(file: TAbstractFile): void {
		if (!this.settings.enabled || !this.isTracked(file)) return;
		this.schedule(file.path);
	}

	private schedule(path: string): void {
		const st = this.state(path);
		if (st.timer !== null) {
			if (st.state !== "pending") this.setSaveState(path, st, "pending");
			return;
		}
		const interval = Math.max(1, this.settings.intervalSeconds) * 1000;
		const wait = Math.max(1500, st.lastCapture + interval - Date.now());
		st.timer = window.setTimeout(() => {
			st.timer = null;
			void this.capture(path);
		}, wait);
		this.setSaveState(path, st, "pending");
	}

	async onFileOpen(file: TFile | null): Promise<void> {
		if (!this.settings.enabled || !this.isTracked(file)) return;
		const path = file.path;
		await this.lock(path, async () => {
			const st = this.state(path);
			await this.ensureLoaded(path, st);
			if (file.stat.size > this.settings.maxFileSizeKB * 1024) return;
			const disk = await this.app.vault.read(file);
			if (st.lastHash === null) {
				if (st.knownContent === null) {
					st.knownContent = disk;
					st.knownTime = Date.now();
				}
			} else if (hashText(disk) !== st.lastHash) {
				await this.captureInner(path, { source: "external", fromDisk: true });
			}
			this.trigger("status", path);
		}).catch((e) => console.error("[Version history] could not check note on open", e));
	}

	async onRename(file: TAbstractFile, oldPath: string): Promise<void> {
		if (file instanceof TFolder) {
			const moved: string[] = [];
			for (const [p, st] of [...this.notes]) {
				if (p.startsWith(oldPath + "/")) {
					if (st.timer !== null) {
						window.clearTimeout(st.timer);
						st.timer = null;
						moved.push(file.path + p.slice(oldPath.length));
					}
					this.notes.delete(p);
					this.notes.set(file.path + p.slice(oldPath.length), st);
				}
			}
			try {
				await this.store.moveHistory(oldPath, file.path);
			} catch (e) {
				this.reportMoveError(oldPath, e);
			}
			this.plugin.typing?.rename(oldPath, file.path);
			moved.forEach((p) => this.schedule(p));
			this.trigger("renamed", oldPath, file.path);
			return;
		}
		if (!(file instanceof TFile)) return;
		if (!this.isTrackedPath(oldPath) && !this.isTrackedPath(file.path)) return;
		const st = this.notes.get(oldPath);
		const hadTimer = !!st && st.timer !== null;
		if (st && st.timer !== null) {
			window.clearTimeout(st.timer);
			st.timer = null;
		}
		try {
			await this.lock(oldPath, () => this.store.moveHistory(oldPath, file.path));
		} catch (e) {
			this.reportMoveError(oldPath, e);
		}
		this.plugin.typing?.rename(oldPath, file.path);
		this.notes.delete(oldPath);
		if (st) this.notes.set(file.path, st);
		if (hadTimer) this.schedule(file.path);
		this.trigger("renamed", oldPath, file.path);
	}

	private reportMoveError(oldPath: string, e: unknown): void {
		console.error("[Version history] could not move history for", oldPath, e);
		new Notice(
			`Version history: couldn't move the history of “${oldPath}” after the rename. Nothing is lost — it's still in the history folder under the old name, and you can find it with “Recover deleted notes”.`,
			12000
		);
	}

	onDelete(file: TAbstractFile): void {
		const drop = (p: string) => {
			const st = this.notes.get(p);
			if (st?.timer != null) window.clearTimeout(st.timer);
			this.notes.delete(p);
			this.store.closeActive(p);
			this.plugin.typing?.reset(p);
		};
		if (file instanceof TFolder) {
			for (const p of [...this.notes.keys()]) if (p.startsWith(file.path + "/")) drop(p);
		} else {
			drop(file.path);
		}
		this.trigger("deleted", file.path);
	}

	/** Save anything that's waiting (used when Obsidian closes). */
	flushAll(): Promise<unknown> {
		const jobs: Promise<unknown>[] = [];
		for (const [path, st] of this.notes) {
			if (st.timer !== null) {
				window.clearTimeout(st.timer);
				st.timer = null;
				jobs.push(this.capture(path));
			}
		}
		return Promise.all(jobs);
	}

	cancelAll(): void {
		for (const st of this.notes.values()) {
			if (st.timer !== null) window.clearTimeout(st.timer);
			st.timer = null;
		}
	}

	// ─────────────────────────── capturing ───────────────────────────

	capture(path: string, opts: CaptureOptions = {}): Promise<VersionMeta | null> {
		return this.lock(path, () => this.captureInner(path, opts)).then(
			(v) => {
				const st = this.notes.get(path);
				if (st) st.retries = 0;
				return v;
			},
			(e) => {
				console.error("[Version history] could not save a version of", path, e);
				// Try again by itself (15s, 30s, 1 min … up to every 5 min) until it works.
				const st = this.notes.get(path);
				if (st && st.timer === null && this.settings.enabled) {
					st.retries++;
					const delay = Math.min(300_000, 15_000 * 2 ** Math.min(st.retries - 1, 5));
					st.timer = window.setTimeout(() => {
						st.timer = null;
						void this.capture(path);
					}, delay);
				}
				return null;
			}
		);
	}

	private openViews(path: string): MarkdownView[] {
		const out: MarkdownView[] = [];
		this.app.workspace.getLeavesOfType("markdown").forEach((leaf) => {
			const view = leaf.view;
			if (view instanceof MarkdownView && view.file?.path === path) out.push(view);
		});
		return out;
	}

	private liveContent(path: string): string | null {
		const view = this.openViews(path)[0];
		if (!view) return null;
		try {
			return view.getViewData();
		} catch {
			return null;
		}
	}

	private async ensureLoaded(path: string, st: NoteState): Promise<void> {
		if (st.loaded) return;
		st.loaded = true;
		try {
			const latest = await this.store.getLatestMeta(path);
			if (latest) {
				st.lastHash = latest.hash;
				st.lastLength = lengthFromHash(latest.hash);
				st.lastWords = latest.words;
				st.lastSaved = latest.time;
			}
		} catch (e) {
			console.warn("[Version history] could not read existing history for", path, e);
		}
	}

	private async captureInner(path: string, opts: CaptureOptions): Promise<VersionMeta | null> {
		const st = this.state(path);
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile) || file.stat.size > this.settings.maxFileSizeKB * 1024) {
			this.setSaveState(path, st, st.lastSaved ? "saved" : "idle");
			return null;
		}
		this.setSaveState(path, st, "saving");
		try {
			const recentEdit = Date.now() - st.lastEditorChange < 20_000;
			let content: string | null = null;
			let typingMark: ReturnType<TypingCaptureLike["mark"]> = null;
			// Prefer the live editor text: it may be newer than what's on disk yet.
			if (!opts.fromDisk && (recentEdit || opts.source === "manual")) {
				content = this.liveContent(path);
				// freeze the typing record at exactly this moment (no await in between)
				if (content !== null) typingMark = this.plugin.typing?.mark(path) ?? null;
			}
			if (content === null) {
				content = await this.app.vault.read(file);
				// text didn't come from the editor, so a typing record can't line up with it
				this.plugin.typing?.reset(path);
			}

			const hash = hashText(content);
			await this.ensureLoaded(path, st);
			const firstEver = st.lastHash === null && st.knownContent === null;
			const source: VersionSource = opts.source ?? (recentEdit ? "edit" : firstEver ? "baseline" : "external");

			if (hash === st.lastHash && !opts.name && !opts.force) {
				st.lastCapture = Date.now();
				this.setSaveState(path, st, "saved");
				return null;
			}
			if (source === "external" && !opts.name && !opts.force && st.lastHash !== null) {
				// Another device with this plugin may already have recorded this exact text.
				const latest = await this.store.getLatestMeta(path);
				if (latest && latest.hash === hash) {
					st.lastHash = hash;
					st.lastLength = content.length;
					st.lastWords = latest.words;
					st.lastSaved = latest.time;
					this.setSaveState(path, st, "saved");
					return null;
				}
			}
			if (st.lastHash === null && st.knownContent !== null && st.knownContent !== content) {
				await this.store.appendVersion(path, st.knownContent, { source: "baseline", time: st.knownTime });
			}
			st.knownContent = null;

			const prevLength = st.lastHash !== null ? st.lastLength : null;
			const typing = typingMark ? this.plugin.typing?.take(path, typingMark, content) ?? null : null;
			const v = await this.store.appendVersion(path, content, {
				source,
				name: opts.name,
				message: opts.message,
				typing,
				forkOf: opts.forkOf ?? null,
			});
			st.lastHash = hash;
			st.lastLength = content.length;
			st.lastWords = v.words;
			st.lastCapture = Date.now();
			st.lastSaved = v.time;
			st.error = undefined;

			// The note may have been renamed while we were writing: keep history with it.
			if (file.path !== path) await this.store.moveHistory(path, file.path);

			this.setSaveState(path, st, "saved");
			this.trigger("version", file.path, v);
			this.checkDeletion(file, prevLength, content.length, source);
			return v;
		} catch (e) {
			st.error = e instanceof Error ? e.message : String(e);
			this.setSaveState(path, st, "error");
			throw e;
		}
	}

	private checkDeletion(file: TFile, prevLength: number | null, newLength: number, source: VersionSource): void {
		if (!this.settings.deletionGuard || prevLength === null || source === "restore") return;
		const lost = prevLength - newLength;
		if (lost <= 0) return;
		const pct = Math.round((lost / prevLength) * 100);
		const big = prevLength >= 300 && pct >= this.settings.deletionThreshold;
		const wiped = prevLength >= 30 && newLength === 0;
		if (!big && !wiped) return;
		const st = this.state(file.path);
		if (Date.now() - st.lastWarning < 60_000) return;
		st.lastWarning = Date.now();
		const path = file.path;
		const frag = createFragment((f) => {
			const box = f.createDiv({ cls: "vh-notice" });
			box.createDiv({
				cls: "vh-notice-title",
				text: wiped ? `“${file.basename}” is now empty` : `${pct}% of “${file.basename}” was just removed`,
			});
			box.createDiv({
				cls: "vh-notice-body",
				text:
					(source === "external" ? "This came from outside the editor (sync or another app). " : "") +
					"Don't worry — the text from before is safe in version history.",
			});
			const btn = box.createEl("button", { cls: "mod-cta", text: "Review changes" });
			btn.addEventListener("click", () => void this.plugin.openHistory(path));
		});
		new Notice(frag, 15000);
	}

	// ─────────────────────── restoring / editing ───────────────────────

	private async writeContent(file: TFile, transform: (current: string) => string): Promise<void> {
		const view = this.openViews(file.path)[0];
		if (view) {
			// Edit through the editor so Ctrl/Cmd+Z can undo it too.
			const editor = view.editor;
			const cur = editor.getValue();
			const next = transform(cur);
			if (next === cur) return;
			let p = 0;
			const max = Math.min(cur.length, next.length);
			while (p < max && cur.charCodeAt(p) === next.charCodeAt(p)) p++;
			let s = 0;
			while (s < max - p && cur.charCodeAt(cur.length - 1 - s) === next.charCodeAt(next.length - 1 - s)) s++;
			editor.replaceRange(next.slice(p, next.length - s), editor.offsetToPos(p), editor.offsetToPos(cur.length - s));
			if (editor.getValue() !== next) editor.setValue(next);
			await view.save();
		} else {
			await this.app.vault.process(file, transform);
		}
	}

	private async saveOpenEditors(path: string): Promise<void> {
		for (const v of this.openViews(path)) {
			try {
				await v.save();
			} catch {
				/* ignore */
			}
		}
	}

	/** Replace the note with older text. The current text is saved first, so this is always undoable. */
	/**
	 * Replace the note with older text. The current text is saved first, and
	 * the restored version is recorded as a new branch from `forkOf`, so the
	 * versions you moved past stay intact on their own branch.
	 */
	restoreContent(
		path: string,
		content: string,
		message: string,
		forkOf: { time: number; hash: string } | null = null
	): Promise<{ before: string; changed: boolean; beforeRef: { time: number; hash: string } | null }> {
		return this.lock(path, async () => {
			const file = this.app.vault.getAbstractFileByPath(path);
			if (!(file instanceof TFile)) throw new Error("The note no longer exists.");
			await this.saveOpenEditors(path);
			await this.captureInner(path, { fromDisk: true });
			const st = this.state(path);
			const beforeRef = st.lastHash ? { time: st.lastSaved, hash: st.lastHash } : null;
			const before = await this.app.vault.read(file);
			if (before === content) return { before, changed: false, beforeRef };
			await this.writeContent(file, () => content);
			await this.captureInner(path, { source: "restore", message, fromDisk: true, forkOf });
			return { before, changed: true, beforeRef };
		});
	}

	/** Apply an edit computed against `expected`; refuses if the note changed in the meantime. */
	applyEdit(path: string, expected: string, next: string, message: string): Promise<string> {
		return this.lock(path, async () => {
			const file = this.app.vault.getAbstractFileByPath(path);
			if (!(file instanceof TFile)) throw new Error("The note no longer exists.");
			await this.saveOpenEditors(path);
			await this.captureInner(path, { fromDisk: true });
			const before = await this.app.vault.read(file);
			await this.writeContent(file, (cur) => {
				if (cur !== expected) throw new NoteChangedError();
				return next;
			});
			await this.captureInner(path, { source: "restore", message, fromDisk: true });
			return before;
		});
	}

	/** Recreate a deleted note from history. */
	async recreate(path: string, content: string, message: string, forkOf: { time: number; hash: string } | null = null): Promise<TFile> {
		const vault = this.app.vault;
		let target = path;
		if (vault.getAbstractFileByPath(target)) {
			const dot = path.lastIndexOf(".");
			const stem = path.slice(0, dot);
			const ext = path.slice(dot);
			for (let n = 1; vault.getAbstractFileByPath(target); n++) target = `${stem} (recovered${n > 1 ? " " + n : ""})${ext}`;
		}
		const folder = target.includes("/") ? target.slice(0, target.lastIndexOf("/")) : "";
		if (folder && !vault.getAbstractFileByPath(folder)) await vault.createFolder(folder);
		const file = await vault.create(target, content);
		await this.capture(target, { source: "restore", message, fromDisk: true, forkOf: target === path ? forkOf : null });
		return file;
	}

	/** Name the current text of a note as a version ("Draft 2"). */
	saveNamed(path: string, name: string): Promise<VersionMeta | null> {
		return this.lock(path, () => this.captureInner(path, { source: "manual", name, force: true }));
	}

	setLabel(path: string, v: VersionMeta, name: string | null): Promise<void> {
		return this.lock(path, () => this.store.setLabel(path, v, name)).then(() => {
			this.trigger("version", path, v);
		});
	}

	/** Take a first snapshot of every note that has no history yet. */
	async snapshotAll(onProgress: (done: number, total: number) => void): Promise<number> {
		const max = this.settings.maxFileSizeKB * 1024;
		const files = this.app.vault.getFiles().filter((f) => this.isTracked(f) && f.stat.size <= max);
		let created = 0;
		for (let i = 0; i < files.length; i++) {
			const f = files[i];
			await this.lock(f.path, async () => {
				const st = this.state(f.path);
				await this.ensureLoaded(f.path, st);
				if (st.lastHash !== null) return;
				const content = await this.app.vault.read(f);
				const v = await this.store.appendVersion(f.path, content, { source: "baseline" });
				this.store.closeActive(f.path);
				st.lastHash = v.hash;
				st.lastLength = content.length;
				st.lastWords = v.words;
				st.lastSaved = v.time;
				st.knownContent = null;
				created++;
			}).catch((e) => console.error("[Version history] snapshot failed for", f.path, e));
			if (i % 10 === 0 || i === files.length - 1) onProgress(i + 1, files.length);
		}
		return created;
	}
}
