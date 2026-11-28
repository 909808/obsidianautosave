import { MarkdownView, Notice, Platform, Plugin, TFile, View, normalizePath } from "obsidian";
import { HistoryStore } from "./core/store";
import { DEFAULT_SETTINGS, VHSettings } from "./settings";
import { Tracker } from "./tracker";
import { HistoryState, HistoryView, VIEW_TYPE_HISTORY } from "./ui/HistoryView";
import { SearchAllModal } from "./ui/SearchAllModal";
import { ActivityTracker } from "./activity";
import { DeletedNotesModal, TextPromptModal } from "./ui/modals";
import { VHSettingTab } from "./ui/SettingsTab";
import { StatusBar } from "./ui/StatusBar";
import { TypingCapture } from "./typingCapture";

const LS_DEVICE_ID = "autosave-version-history:device-id";
const LS_DEVICE_NAME = "autosave-version-history:device-name";

export default class VersionHistoryPlugin extends Plugin {
	settings!: VHSettings;
	store!: HistoryStore;
	tracker!: Tracker;
	statusBar: StatusBar | null = null;
	typing: TypingCapture | null = null;
	/** how you work, for a future model (see src/core/activity.ts) */
	activity: ActivityTracker | null = null;
	deviceId = "";
	deviceName = "";
	private headerButtons = new Map<View, HTMLElement>();
	private ribbonIcon: HTMLElement | null = null;

	/** Show or hide the history icon in the left sidebar. */
	refreshRibbonIcon(): void {
		if (this.ribbonIcon) this.ribbonIcon.style.display = this.settings.showRibbonIcon ? "" : "none";
	}

	async onload(): Promise<void> {
		await this.loadSettings();
		this.initDevice();
		this.store = new HistoryStore(this.app.vault.adapter, {
			root: normalizePath(this.settings.historyFolder),
			deviceId: this.deviceId,
			deviceName: this.deviceName,
		});
		this.tracker = new Tracker(this);
		this.typing = new TypingCapture(this);
		this.registerEditorExtension(this.typing.extension());

		this.registerView(VIEW_TYPE_HISTORY, (leaf) => new HistoryView(leaf, this));
		this.ribbonIcon = this.addRibbonIcon("history", "Version history", () => void this.openHistoryForActive());
		this.refreshRibbonIcon();
		this.addSettingTab(new VHSettingTab(this.app, this));
		this.statusBar = new StatusBar(this, this.addStatusBarItem());
		this.registerCommands();

		this.app.workspace.onLayoutReady(() => this.onLayoutReady());
	}

	onunload(): void {
		void this.activity?.stop();
		void this.tracker.flushAll();
		for (const el of this.headerButtons.values()) el.remove();
		this.headerButtons.clear();
	}

	private onLayoutReady(): void {
		const { vault, workspace } = this.app;
		const tracker = this.tracker;
		this.activity = new ActivityTracker(this);
		this.activity.register();

		this.registerEvent(vault.on("modify", (f) => tracker.onModify(f)));
		this.registerEvent(vault.on("rename", (f, old) => void tracker.onRename(f, old)));
		this.registerEvent(vault.on("delete", (f) => tracker.onDelete(f)));
		this.registerEvent(workspace.on("editor-change", (_e, info) => tracker.onEditorChange(info.file ?? null)));
		this.registerEvent(
			workspace.on("file-open", (file) => {
				void tracker.onFileOpen(file);
				this.statusBar?.update();
			})
		);
		this.registerEvent(workspace.on("active-leaf-change", () => this.statusBar?.update()));
		this.registerEvent(workspace.on("layout-change", () => this.refreshHeaderButtons()));
		this.registerEvent(tracker.on("status", () => this.statusBar?.update()));
		this.registerEvent(
			workspace.on("quit", (tasks) => {
				tasks.add(async () => {
					await tracker.flushAll();
					await this.activity?.stop();
				});
			})
		);
		this.registerEvent(
			workspace.on("file-menu", (menu, file) => {
				if (!(file instanceof TFile) || !tracker.isTracked(file)) return;
				menu.addItem((i) =>
					i
						.setTitle("Version history")
						.setIcon("history")
						.setSection("view")
						.onClick(() => void this.openHistory(file.path))
				);
			})
		);
		this.registerEvent(
			workspace.on("editor-menu", (menu, _editor, info) => {
				const file = info.file;
				if (!file || !tracker.isTracked(file)) return;
				menu.addItem((i) =>
					i
						.setTitle("Version history")
						.setIcon("history")
						.setSection("view")
						.onClick(() => void this.openHistory(file.path))
				);
			})
		);

		// notes that were already open when Obsidian started
		for (const leaf of workspace.getLeavesOfType("markdown")) {
			const view = leaf.view;
			if (view instanceof MarkdownView && view.file) void tracker.onFileOpen(view.file);
		}
		this.refreshHeaderButtons();
		this.statusBar?.update();
	}

	private registerCommands(): void {
		const activeTracked = (): TFile | null => {
			const f = this.app.workspace.getActiveFile();
			return f && this.tracker.isTracked(f) ? f : null;
		};

		this.addCommand({
			id: "open-version-history",
			name: "Open version history for this note",
			icon: "history",
			checkCallback: (checking) => {
				const f = activeTracked();
				if (!f) return false;
				if (!checking) void this.openHistory(f.path);
				return true;
			},
		});

		const mark = async (f: TFile, kind: "draft" | "finished") => {
			try {
				let name = "Finished";
				if (kind === "draft") {
					const h = await this.store.loadHistory(f.path).catch(() => null);
					const n = (h?.versions ?? []).filter((v) => /^Draft \d+$/.test(v.name ?? "")).length;
					name = `Draft ${n + 1}`;
				}
				const v = await this.tracker.saveNamed(f.path, name);
				if (!v) return;
				this.activity?.emit("mark", { p: f.path, kind, v: v.id, name });
				new Notice(kind === "draft" ? `${name} starts here.` : "Marked as finished.");
			} catch (e) {
				new Notice(`Couldn't mark it: ${e instanceof Error ? e.message : e}`);
			}
		};

		this.addCommand({
			id: "mark-new-draft",
			name: "Mark: a new draft starts here",
			icon: "flag",
			checkCallback: (checking) => {
				const f = activeTracked();
				if (!f) return false;
				if (!checking) void mark(f, "draft");
				return true;
			},
		});

		this.addCommand({
			id: "mark-finished",
			name: "Mark: finished",
			icon: "check-circle",
			checkCallback: (checking) => {
				const f = activeTracked();
				if (!f) return false;
				if (!checking) void mark(f, "finished");
				return true;
			},
		});

		this.addCommand({
			id: "search-all-history",
			name: "Search version history (all notes)",
			icon: "search",
			callback: () => new SearchAllModal(this.app, this).open(),
		});

		this.addCommand({
			id: "name-current-version",
			name: "Name the current version…",
			icon: "bookmark-plus",
			checkCallback: (checking) => {
				const f = activeTracked();
				if (!f) return false;
				if (!checking) {
					new TextPromptModal(this.app, {
						title: "Name this version",
						description: `Save “${f.basename}” as it is right now under a name, so it's easy to find later.`,
						placeholder: "e.g. First draft",
						cta: "Save version",
						onSubmit: async (name) => {
							try {
								const v = await this.tracker.saveNamed(f.path, name || "Saved version");
								if (v) new Notice(`Saved “${v.name}”.`);
							} catch (e) {
								new Notice(`Couldn't save the version: ${e instanceof Error ? e.message : e}`);
							}
						},
					}).open();
				}
				return true;
			},
		});

		this.addCommand({
			id: "save-version-now",
			name: "Save a version now",
			icon: "save",
			checkCallback: (checking) => {
				const f = activeTracked();
				if (!f) return false;
				if (!checking) {
					void this.tracker.capture(f.path, { source: "manual" }).then((v) => {
						new Notice(v ? "Version saved." : "Nothing changed since the last version.");
					});
				}
				return true;
			},
		});

		this.addCommand({
			id: "recover-deleted-notes",
			name: "Recover deleted notes",
			icon: "archive-restore",
			callback: () => new DeletedNotesModal(this).open(),
		});

		this.addCommand({
			id: "toggle-autosave",
			name: "Turn AutoSave on or off",
			icon: "power",
			callback: () => void this.setEnabled(!this.settings.enabled),
		});

		this.addCommand({
			id: "snapshot-all-notes",
			name: "Snapshot every note (backup point for the whole vault)",
			icon: "camera",
			callback: () => void this.snapshotAll(),
		});
	}

	// ─────────────────────────── device ───────────────────────────

	private loadLocal(key: string): string | null {
		try {
			const app = this.app as unknown as { loadLocalStorage?: (k: string) => unknown };
			const v = app.loadLocalStorage ? app.loadLocalStorage(key) : window.localStorage.getItem(`${this.app.vault.getName()}:${key}`);
			return typeof v === "string" && v ? v : null;
		} catch {
			return null;
		}
	}

	private saveLocal(key: string, value: string): void {
		try {
			const app = this.app as unknown as { saveLocalStorage?: (k: string, v: unknown) => void };
			if (app.saveLocalStorage) app.saveLocalStorage(key, value);
			else window.localStorage.setItem(`${this.app.vault.getName()}:${key}`, value);
		} catch {
			/* not fatal: a new id just means new history files */
		}
	}

	defaultDeviceName(): string {
		if (Platform.isDesktopApp) {
			try {
				// eslint-disable-next-line @typescript-eslint/no-var-requires
				const host = (require("os") as { hostname(): string }).hostname();
				if (host) return host.replace(/\.local$/i, "");
			} catch {
				/* ignore */
			}
			return Platform.isMacOS ? "Mac" : Platform.isWin ? "Windows PC" : "Computer";
		}
		if (Platform.isIosApp) return Platform.isTablet ? "iPad" : "iPhone";
		if (Platform.isAndroidApp) return Platform.isTablet ? "Android tablet" : "Android phone";
		return "This device";
	}

	private initDevice(): void {
		let id = this.loadLocal(LS_DEVICE_ID);
		if (!id || !/^[a-z0-9]{4,16}$/.test(id)) {
			id = Math.random().toString(36).slice(2, 8).padEnd(6, "0");
			this.saveLocal(LS_DEVICE_ID, id);
		}
		this.deviceId = id;
		this.deviceName = this.loadLocal(LS_DEVICE_NAME) ?? this.defaultDeviceName();
	}

	setDeviceName(name: string): void {
		this.deviceName = name;
		this.saveLocal(LS_DEVICE_NAME, name);
		this.store.setDeviceName(name);
	}

	// ─────────────────────────── settings ───────────────────────────

	async loadSettings(): Promise<void> {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	async setEnabled(on: boolean): Promise<void> {
		this.settings.enabled = on;
		await this.saveSettings();
		if (!on) await this.tracker.flushAll();
		new Notice(on ? "AutoSave is on — every change will be saved." : "AutoSave is off. Turn it back on any time from the status bar.");
		if (on) {
			const f = this.app.workspace.getActiveFile();
			if (f) void this.tracker.onFileOpen(f);
		}
		this.statusBar?.update();
	}

	async moveHistoryFolder(target: string): Promise<void> {
		await this.tracker.flushAll();
		await this.store.moveRoot(target);
		this.settings.historyFolder = target;
		await this.saveSettings();
	}

	// ─────────────────────────── UI helpers ───────────────────────────

	refreshHeaderButtons(): void {
		const show = this.settings.showHeaderButton;
		const live = new Set<View>();
		if (show) {
			for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
				const view = leaf.view;
				if (!(view instanceof MarkdownView)) continue;
				live.add(view);
				if (this.headerButtons.has(view)) continue;
				const el = view.addAction("history", "Version history", () => {
					if (view.file) void this.openHistory(view.file.path);
				});
				el.addClass("vh-header-action");
				this.headerButtons.set(view, el);
			}
		}
		for (const [view, el] of [...this.headerButtons]) {
			if (!live.has(view)) {
				el.remove();
				this.headerButtons.delete(view);
			}
		}
	}

	/** Live text of a note (from an open editor if there is one), or null if it doesn't exist. */
	async readNote(path: string): Promise<string | null> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return null;
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const view = leaf.view;
			if (view instanceof MarkdownView && view.file?.path === path) return view.getViewData();
		}
		return this.app.vault.read(file);
	}

	async openHistoryForActive(): Promise<void> {
		const f = this.app.workspace.getActiveFile();
		if (!f || !this.tracker.isTracked(f)) {
			new Notice("Open a note first to see its version history.");
			return;
		}
		await this.openHistory(f.path);
	}

	/** Open a note's history; optionally searching it for `query`, at version `version`. */
	async openHistory(path: string, opts: { query?: string; version?: string } = {}): Promise<void> {
		// make sure the very latest text is in history before showing it
		if (this.settings.enabled && this.app.vault.getAbstractFileByPath(path) instanceof TFile) {
			await this.tracker.capture(path);
		}
		const { workspace } = this.app;
		const state: HistoryState & Record<string, unknown> = { path, ...opts };
		const existing = workspace.getLeavesOfType(VIEW_TYPE_HISTORY).find((l) => (l.view as HistoryView).notePath === path);
		if (existing) {
			workspace.setActiveLeaf(existing, { focus: true });
			if (opts.query !== undefined || opts.version) await existing.view.setState(state, { history: false });
			return;
		}
		const leaf = workspace.getLeaf("tab");
		await leaf.setViewState({ type: VIEW_TYPE_HISTORY, active: true, state });
		workspace.setActiveLeaf(leaf, { focus: true });
	}

	async recoverDeleted(path: string): Promise<TFile | null> {
		const h = await this.store.loadHistory(path);
		for (let i = h.versions.length - 1; i >= 0; i--) {
			const v = h.versions[i];
			if (v.damaged) continue;
			try {
				const text = await this.store.getContent(v);
				const file = await this.tracker.recreate(path, text, "Recovered after it was deleted");
				new Notice(`“${file.basename}” is back.`);
				await workspaceOpen(this, file);
				return file;
			} catch {
				// try the version before
			}
		}
		new Notice("Couldn't recover this note — its history is damaged.");
		return null;
	}

	async snapshotAll(): Promise<void> {
		const notice = new Notice("Taking a snapshot of every note…", 0);
		try {
			const created = await this.tracker.snapshotAll((done, total) => {
				notice.setMessage(`Taking a snapshot of every note… ${done} / ${total}`);
			});
			notice.setMessage(created ? `Done — saved a first version of ${created} note${created === 1 ? "" : "s"}.` : "Done — every note already had history.");
		} catch (e) {
			notice.setMessage(`Snapshot stopped: ${e instanceof Error ? e.message : e}`);
		}
		window.setTimeout(() => notice.hide(), 6000);
	}
}

async function workspaceOpen(plugin: Plugin, file: TFile): Promise<void> {
	await plugin.app.workspace.getLeaf("tab").openFile(file);
}
