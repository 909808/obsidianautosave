import { Component, ItemView, MarkdownRenderer, MarkdownView, Menu, Notice, TFile, ViewStateResult, WorkspaceLeaf, debounce } from "obsidian";
import type VersionHistoryPlugin from "../main";
import type { ViewMode } from "../settings";
import type { NoteHistory } from "../core/store";
import { DayGroup, SessionItem, TimelineItem, TimelineVersion, buildTimeline, buildVersions } from "../core/timeline";
import { Hunk, Piece, diffStats, diffTexts, newText, revertHunk } from "../core/textdiff";
import { Trace, buildTrace, countCutWords, countCuts, hunkOffsets, mapOffset } from "../core/trace";
import { queryPattern, searchHistory, SearchHit } from "../core/search";
import { clipHash } from "../core/activity";
import { renderDiff } from "./diffRender";
import { HistoryGraph } from "./HistoryGraph";
import { buildGraph, dotOfVersion, GraphDot } from "../core/graph";
import { TextPromptModal } from "./modals";
import { icon as setIcon } from "./icons";
import { dayLabel, formatCount, plural, timeLabel, whenLabel } from "../time";

import { VIEW_TYPE_HISTORY } from "./viewType";
export { VIEW_TYPE_HISTORY };

/** What the view can be opened with. */
export interface HistoryState {
	path?: string;
	/** search this note's history for this */
	query?: string;
	/** select this version (id) */
	version?: string;
}

interface Selection {
	pos: number;
	basePos: number;
	key: string;
}

const MODES: { mode: ViewMode; label: string; tip: string }[] = [
	{ mode: "changes", label: "Changes", tip: "What changed in this version" },
	{ mode: "current", label: "Compare", tip: "How this version differs from the note now" },
	{ mode: "preview", label: "Read", tip: "Read this version" },
];

export class HistoryView extends ItemView {
	notePath: string | null = null;

	private history: NoteHistory | null = null;
	private versions: TimelineVersion[] = [];
	private days: DayGroup[] = [];
	private sel: Selection | null = null;
	private followLatest = true;
	private mode: ViewMode;
	private collapse: boolean;
	private namedOnly = false;
	private expanded = new Set<string>();
	private loadToken = 0;
	private renderToken = 0;
	private pieces: Piece[] | null = null;
	private changeEls: HTMLElement[] = [];
	private focusedChange = -1;
	private preview: Component | null = null;
	/** number of cuts per list row ("2 cuts"), worked out in the background; key: first…last version */
	private cutCounts = new Map<string, number>();
	/** what's on screen in Changes: the text it ends with (to place put-backs) */
	private shownText = "";
	/** after the next render, scroll to the first cut */
	private revealCuts = false;
	private scanToken = 0;
	private resizeObserver: ResizeObserver | null = null;

	// the version tree (a whole-panel view, toggled from the header)
	/** versions with restores followed: what grew from what */
	private tree: TimelineVersion[] = [];
	private graph: HistoryGraph | null = null;
	private graphDots: GraphDot[] = [];
	private graphBtn: HTMLElement | null = null;

	// search
	private query = "";
	private hits: SearchHit[] | null = null;
	private searchToken = 0;
	private typedHit: SearchHit | null = null;
	private pendingVersion: string | null = null;

	private restoreBtn!: HTMLButtonElement;
	private modeButtons = new Map<ViewMode, HTMLElement>();
	private statsEl!: HTMLElement;
	private navEl!: HTMLElement;
	private navLabel!: HTMLElement;
	private scrollerEl!: HTMLElement;
	private captionEl!: HTMLElement;
	private docEl!: HTMLElement;
	private emptyEl!: HTMLElement;
	private searchEl!: HTMLInputElement;
	private listEl!: HTMLElement;

	private scheduleReload = debounce(() => void this.reload(), 350, true);
	private scheduleRender = debounce(() => void this.renderContent(false), 500, true);
	private scheduleSearch = debounce(() => void this.runSearch(), 220, true);

	constructor(leaf: WorkspaceLeaf, private plugin: VersionHistoryPlugin) {
		super(leaf);
		this.mode = plugin.settings.defaultMode;
		this.collapse = plugin.settings.collapseUnchanged;
	}

	getViewType(): string {
		return VIEW_TYPE_HISTORY;
	}

	getIcon(): string {
		return "history";
	}

	getDisplayText(): string {
		if (!this.notePath) return "Version history";
		const gone = !(this.app.vault.getAbstractFileByPath(this.notePath) instanceof TFile);
		return `History: ${this.noteName()}${gone ? " (deleted)" : ""}`;
	}

	private noteName(): string {
		const p = this.notePath ?? "";
		return (p.split("/").pop() ?? p).replace(/\.md$/i, "");
	}

	getState(): Record<string, unknown> {
		return { path: this.notePath };
	}

	async setState(state: unknown, result: ViewStateResult): Promise<void> {
		const st = (state ?? {}) as HistoryState;
		if (typeof st.query === "string") {
			this.query = st.query;
			if (this.searchEl) this.searchEl.value = st.query;
		}
		if (typeof st.version === "string") this.pendingVersion = st.version;
		if (typeof st.path === "string" && st.path !== this.notePath) {
			this.notePath = st.path;
			this.sel = null;
			this.followLatest = true;
			this.expanded.clear();
			this.cutCounts.clear();
			this.updateTabTitle();
			await this.reload();
		} else if (typeof st.query === "string" || this.pendingVersion) {
			await this.runSearch();
			this.restoreSelection();
		}
		await super.setState(state, result);
	}

	private updateTabTitle(): void {
		(this.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
	}

	// ─────────────────────────── layout ───────────────────────────

	async onOpen(): Promise<void> {
		this.buildDom();
		this.graphBtn = this.addAction("git-fork", "Version tree  (G)", () => this.toggleGraph());
		const tracker = this.plugin.tracker;
		this.registerEvent(
			tracker.on("version", (...a: unknown[]) => {
				if (a[0] === this.notePath) this.scheduleReload();
			})
		);
		this.registerEvent(
			tracker.on("renamed", (...a: unknown[]) => {
				const [oldPath, newPath] = a as [string, string];
				if (!this.notePath) return;
				if (this.notePath === oldPath) this.notePath = newPath;
				else if (this.notePath.startsWith(oldPath + "/")) this.notePath = newPath + this.notePath.slice(oldPath.length);
				else return;
				this.updateTabTitle();
				this.app.workspace.requestSaveLayout();
				void this.reload();
			})
		);
		this.registerEvent(
			tracker.on("deleted", (...a: unknown[]) => {
				const p = a[0] as string;
				if (this.notePath && (p === this.notePath || this.notePath.startsWith(p + "/"))) this.scheduleReload();
			})
		);
		this.registerEvent(
			this.app.vault.on("modify", (f) => {
				if (f.path === this.notePath && this.mode === "current") this.scheduleRender();
			})
		);
		this.registerDomEvent(this.contentEl, "keydown", (e) => this.onKey(e));
		this.resizeObserver = new ResizeObserver(() => {
			this.contentEl.toggleClass("is-narrow", this.contentEl.clientWidth < 720);
		});
		this.resizeObserver.observe(this.contentEl);
		if (this.notePath) await this.reload();
	}

	async onClose(): Promise<void> {
		this.graph?.destroy();
		this.resizeObserver?.disconnect();
		this.preview?.unload();
		this.preview = null;
	}

	private iconButton(parent: HTMLElement, icon: string, label: string, onClick: (e: MouseEvent) => void): HTMLElement {
		const b = parent.createDiv({ cls: "clickable-icon", attr: { "aria-label": label, role: "button", tabindex: "0" } });
		setIcon(b, icon);
		b.addEventListener("click", onClick);
		b.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				b.click();
			}
		});
		return b;
	}

	private buildDom(): void {
		const root = this.contentEl;
		root.empty();
		root.addClass("vh-view");
		root.tabIndex = -1;

		const body = root.createDiv({ cls: "vh-body" });
		const main = body.createDiv({ cls: "vh-main" });
		const bar = main.createDiv({ cls: "vh-bar" });
		const seg = bar.createDiv({ cls: "vh-seg", attr: { role: "tablist" } });
		for (const m of MODES) {
			const b = seg.createEl("button", { text: m.label, attr: { "aria-label": m.tip, role: "tab" } });
			b.addEventListener("click", () => this.setMode(m.mode));
			this.modeButtons.set(m.mode, b);
		}
		const info = bar.createDiv({ cls: "vh-bar-info" });
		this.statsEl = info.createDiv({ cls: "vh-stats" });
		this.navEl = info.createDiv({ cls: "vh-nav" });
		this.iconButton(this.navEl, "chevron-up", "Previous change  [", () => this.moveChange(-1));
		this.navLabel = this.navEl.createSpan({ cls: "vh-nav-label" });
		this.iconButton(this.navEl, "chevron-down", "Next change  ]", () => this.moveChange(1));
		this.restoreBtn = info.createEl("button", {
			cls: "mod-cta vh-restore",
			text: "Restore",
			attr: { "aria-label": "Make this the note again. What you write next branches from here." },
		});
		this.restoreBtn.addEventListener("click", () => void this.restoreSelected());

		this.scrollerEl = main.createDiv({ cls: "vh-scroller" });
		this.captionEl = this.scrollerEl.createDiv({ cls: "vh-caption" });
		this.docEl = this.scrollerEl.createDiv({ cls: "vh-doc" });
		this.emptyEl = main.createDiv({ cls: "vh-empty" });

		const side = body.createDiv({ cls: "vh-side" });
		const search = side.createDiv({ cls: "vh-search" });
		setIcon(search.createDiv({ cls: "vh-search-icon" }), "search");
		this.searchEl = search.createEl("input", { type: "search", attr: { placeholder: "Search history", spellcheck: "false", "aria-label": "Search every version, and what was deleted" } });
		this.searchEl.value = this.query;
		this.searchEl.addEventListener("input", () => {
			this.query = this.searchEl.value;
			this.scheduleSearch();
		});
		this.searchEl.addEventListener("keydown", (e) => {
			if (e.key === "Escape" && this.searchEl.value) {
				e.preventDefault();
				e.stopPropagation();
				this.searchEl.value = "";
				this.query = "";
				void this.runSearch();
			} else if (e.key === "ArrowDown" || e.key === "Enter") {
				e.preventDefault();
				(this.listEl.querySelector(".vh-item") as HTMLElement | null)?.click();
				this.contentEl.focus({ preventScroll: true });
			}
		});
		this.listEl = side.createDiv({ cls: "vh-list", attr: { role: "listbox", "aria-label": "Versions" } });
	}

	// ─────────────────────────── data ───────────────────────────

	private noteFile(): TFile | null {
		const f = this.notePath ? this.app.vault.getAbstractFileByPath(this.notePath) : null;
		return f instanceof TFile ? f : null;
	}

	private async reload(): Promise<void> {
		if (!this.notePath || !this.docEl) return;
		const path = this.notePath;
		const token = ++this.loadToken;
		let h: NoteHistory;
		try {
			h = await this.plugin.store.loadHistory(path);
		} catch (e) {
			if (token !== this.loadToken) return;
			this.updateTabTitle();
			this.showEmpty("Couldn't read this note's history", e instanceof Error ? e.message : String(e), false);
			return;
		}
		if (token !== this.loadToken || path !== this.notePath) return;
		this.history = h;
		this.versions = buildVersions(h.versions, { linear: true }).versions;
		this.tree = buildVersions(h.versions).versions;
		this.graphDots = [];
		this.days = buildTimeline(this.versions, this.plugin.settings.sessionGapMinutes * 60_000);
		this.updateTabTitle();
		if (this.query.trim().length >= 2) await this.runSearch();
		else this.renderList();
		this.restoreSelection();
		void this.countAllCuts();
		if (this.graph?.isOpen) this.drawGraph();
	}

	/**
	 * The trace of a stretch of versions: its text as it ended, with everything
	 * deleted along the way kept in place. It starts from the version before it
	 * in time, or (`fromTree`) from the one it grew from on the tree.
	 */
	private async traceOf(versions: TimelineVersion[], fromTree = false): Promise<Trace | null> {
		const store = this.plugin.store;
		const first = versions[0];
		if (!first) return null;
		const before = fromTree ? this.tree[this.tree[first.pos]?.parent ?? -1] : this.versions[first.pos - 1];
		let base = "";
		if (before) {
			try {
				base = await store.getContent(before);
			} catch {
				return null;
			}
		}
		return buildTrace(
			base,
			versions.map((v) => ({
				text: async () => {
					try {
						return await store.getContent(v);
					} catch {
						return null;
					}
				},
				typing: () => (v.typing ? store.getTyping(v) : Promise.resolve(null)),
			}))
		);
	}

	private cutKey(versions: TimelineVersion[]): string {
		return `${versions[0]?.id}…${versions[versions.length - 1]?.id}`;
	}

	/** Count the cuts in every row of the list, in the background (finished rows are remembered). */
	private async countAllCuts(): Promise<void> {
		const token = ++this.scanToken;
		const rows: TimelineVersion[][] = [];
		for (const item of this.items()) {
			const vs = item.kind === "named" ? [item.version] : item.versions;
			rows.push(vs);
			if (item.kind === "session" && this.expanded.has(item.key)) for (const v of vs) rows.push([v]);
		}
		let changed = false;
		for (const vs of rows) {
			const key = this.cutKey(vs);
			if (this.cutCounts.has(key)) continue;
			await new Promise((r) => window.setTimeout(r, 0));
			if (token !== this.scanToken) return;
			const t = await this.traceOf(vs);
			if (token !== this.scanToken) return;
			const n = t ? countCuts(t.pieces()) : 0;
			this.cutCounts.set(key, n);
			if (n) changed = true;
		}
		if (changed && !this.hits) {
			this.renderList();
			this.markSelected();
		}
	}

	/**
	 * Put deleted text back where it was in the note as it is now. `at` is its
	 * place in the text on screen; `replacing` is text that took its place
	 * there, which goes (undoing that change) if it's still there.
	 */
	private async putBack(text: string, at: number, replacing = ""): Promise<void> {
		const path = this.notePath;
		if (!path || !this.noteFile() || !text) return;
		try {
			const cur = await this.plugin.readNote(path);
			if (cur === null) return;
			const pos = Math.max(0, Math.min(cur.length, mapOffset(this.shownText, cur, at)));
			let next: string;
			if (replacing && cur.slice(pos, pos + replacing.length) === replacing) next = cur.slice(0, pos) + text + cur.slice(pos + replacing.length);
			else next = cur.slice(0, pos) + text + cur.slice(pos);
			const prev = await this.plugin.tracker.applyEdit(path, cur, next, "Put back deleted text");
			this.plugin.activity?.emit("putback", { p: path, v: this.sel ? this.versions[this.sel.pos]?.id : null, len: text.length, h: clipHash(text) });
			this.done("Put back", () => this.plugin.tracker.restoreContent(path, prev, "Took it out again"));
			await this.reload();
		} catch (e) {
			this.plugin.center.error(e instanceof Error ? e.message : String(e), this.notePath ?? undefined);
		}
	}

	private items(): TimelineItem[] {
		return this.days.flatMap((d) => d.items);
	}

	private itemSelection(item: TimelineItem): Selection {
		if (item.kind === "named") return { pos: item.version.pos, basePos: item.version.pos - 1, key: item.key };
		const last = item.versions[item.versions.length - 1];
		return { pos: last.pos, basePos: item.basePos, key: item.key };
	}

	private findSelection(key: string): Selection | null {
		const dot = /^g:(\d+)-(\d+)$/.exec(key);
		if (dot) {
			const a = Number(dot[1]);
			const b = Number(dot[2]);
			return this.versions[b] ? { pos: b, basePos: a - 1, key } : null;
		}
		const hit = /^hit:(\d+):/.exec(key);
		if (hit) {
			const pos = Number(hit[1]);
			return this.versions[pos] ? { pos, basePos: pos - 1, key } : null;
		}
		for (const item of this.items()) if (item.key === key) return this.itemSelection(item);
		const v = this.versions.find((x) => x.id === key);
		return v ? { pos: v.pos, basePos: v.pos - 1, key } : null;
	}

	private restoreSelection(): void {
		if (!this.versions.length) {
			this.sel = null;
			const exists = !!this.noteFile();
			this.showEmpty("No versions yet", exists ? "Versions are saved as you write." : "There's no saved history for this note.", exists);
			return;
		}
		this.contentEl.removeClass("is-empty");
		if (this.pendingVersion) {
			const v = this.versions.find((x) => x.id === this.pendingVersion);
			this.pendingVersion = null;
			if (v) {
				const row = this.hits ? this.hitKey(this.hits.find((h) => h.pos === v.pos && !h.typed)) : null;
				this.select({ pos: v.pos, basePos: v.pos - 1, key: row ?? v.id });
				return;
			}
		}
		const prev = this.sel;
		let next: Selection | null = null;
		if (prev && !this.followLatest) next = this.findSelection(prev.key);
		if (!next) {
			const first = this.items()[0];
			next = first ? this.itemSelection(first) : null;
		}
		if (!next) return;
		const changed = !prev || prev.key !== next.key || prev.pos !== next.pos || prev.basePos !== next.basePos;
		this.select(next, { render: changed || this.mode === "current", fresh: changed && !prev, auto: true });
	}

	private select(sel: Selection, opts: { render?: boolean; fresh?: boolean; auto?: boolean } = {}): void {
		this.sel = sel;
		if (!opts.auto && this.notePath && this.versions[sel.pos]) this.plugin.activity?.viewed(this.notePath, this.versions[sel.pos].id, this.mode);
		if (!sel.key.startsWith("hit:")) this.typedHit = null;
		this.followLatest = sel.pos === this.versions.length - 1 && !sel.key.startsWith("hit:");
		if (!this.hits) {
			for (const item of this.items()) {
				if (item.kind === "session" && item.key !== sel.key && item.versions.some((x) => x.id === sel.key) && !this.expanded.has(item.key)) {
					this.expanded.add(item.key);
					this.renderList();
				}
			}
		}
		this.markSelected(true);
		this.restoreBtn.toggleClass("is-hidden", !this.canRestore(this.versions[sel.pos]));
		if (opts.render !== false) void this.renderContent(opts.fresh !== false, true);
	}

	private canRestore(v: TimelineVersion | undefined): boolean {
		return !!v && (!v.isLatest || !this.noteFile());
	}

	// ─────────────────────────── header ───────────────────────────

	/** The view's own ⋯ menu (in the header) carries the less frequent actions. */
	onPaneMenu(menu: Menu, source: string): void {
		const v = this.sel ? this.versions[this.sel.pos] : null;
		if (v) {
			menu.addItem((i) => i.setTitle(v.name ? "Rename version…" : "Name this version…").setIcon("bookmark").onClick(() => this.nameVersion(v)));
			menu.addItem((i) => i.setTitle("Copy text").setIcon("copy").onClick(() => void this.copyVersion(v)));
		}
		menu.addItem((i) => i.setTitle("Open note").setIcon("file-text").onClick(() => void this.openNote()));
		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle("Hide unchanged text")
				.setChecked(this.collapse)
				.onClick(() => {
					this.collapse = !this.collapse;
					// remembered for next time
					this.plugin.settings.collapseUnchanged = this.collapse;
					void this.plugin.saveSettings();
					void this.renderContent(false);
				})
		);
		menu.addItem((i) =>
			i
				.setTitle("Named versions only")
				.setChecked(this.namedOnly)
				.onClick(() => {
					this.namedOnly = !this.namedOnly;
					this.renderList();
					this.markSelected();
				})
		);
		menu.addSeparator();
		super.onPaneMenu(menu, source);
	}

	// ─────────────────────────── version list ───────────────────────────

	private secondary(v: TimelineVersion): string | null {
		if (v.damaged) return "Damaged";
		switch (v.source) {
			case "external":
				return v.device !== this.plugin.deviceId ? `Synced from ${v.deviceName}` : "Changed outside Obsidian";
			case "baseline":
				return "Original";
			default:
				return null;
		}
	}

	private restoredFrom(v: TimelineVersion): string | null {
		if (v.source !== "restore" || !v.forkOf) return null;
		const t = v.forkOf.time;
		return `Restored from ${moment0(t) === moment0(v.time) ? timeLabel(t) : whenLabel(t)}`;
	}

	/** "2 cuts", clickable: shows them where they were. */
	private cutsLink(meta: HTMLElement, versions: TimelineVersion[], sel: Selection): void {
		const n = this.cutCounts.get(this.cutKey(versions)) ?? 0;
		if (!n) return;
		const link = meta.createSpan({ cls: "vh-cuts-link", text: `${n} ${n === 1 ? "cut" : "cuts"}`, attr: { role: "button", "aria-label": "Show what was deleted, where it was" } });
		link.addEventListener("click", (e) => {
			e.stopPropagation();
			this.mode = "changes";
			this.revealCuts = true;
			this.select(sel);
		});
	}

	private wordText(delta: number | null, total: number): string {
		if (delta === null) return plural(total, "word");
		if (delta > 0) return `+${formatCount(delta)} ${delta === 1 ? "word" : "words"}`;
		if (delta < 0) return `−${formatCount(-delta)} ${delta === -1 ? "word" : "words"}`;
		return "Edited";
	}

	private renderList(): void {
		if (this.hits) {
			this.renderHits(this.hits);
			return;
		}
		const el = this.listEl;
		el.empty();
		const multi = (this.history?.devices.length ?? 0) > 1;
		let any = false;
		for (const day of this.days) {
			const items = this.namedOnly ? day.items.filter((i) => i.kind === "named") : day.items;
			if (!items.length) continue;
			any = true;
			const group = el.createDiv({ cls: "vh-group" });
			group.createDiv({ cls: "vh-group-title", text: dayLabel(day.day) });
			for (const item of items) {
				if (item.kind === "named") this.renderRow(group, item.version, item.key, { named: true, multi });
				else if (item.versions.length === 1) this.renderRow(group, item.versions[0], item.key, { multi });
				else this.renderSession(group, item, multi);
			}
		}
		if (!any && this.versions.length) el.createDiv({ cls: "vh-list-empty", text: "No named versions yet." });
	}

	private renderRow(parent: HTMLElement, v: TimelineVersion, key: string, opts: { named?: boolean; child?: boolean; multi?: boolean }): void {
		const row = parent.createDiv({ cls: "vh-item", attr: { "data-key": key, role: "option", tabindex: "-1" } });
		if (opts.child) row.addClass("is-child");
		if (v.damaged) row.addClass("is-damaged");
		const gutter = row.createDiv({ cls: "vh-gutter" });
		if (opts.named) setIcon(gutter, "bookmark");
		const text = row.createDiv({ cls: "vh-item-text" });
		const title = text.createDiv({ cls: "vh-item-title" });
		const meta = text.createDiv({ cls: "vh-item-meta" });
		const bits: string[] = [];
		if (opts.child) {
			title.setText(timeLabel(v.time, true));
			bits.push(this.restoredFrom(v) ?? (v.unchanged ? "No changes" : this.wordText(v.wordDelta, v.words)));
		} else {
			title.setText(opts.named ? v.name ?? "" : timeLabel(v.time));
			if (opts.named) bits.push(timeLabel(v.time));
			if (v.isLatest) bits.push("Current");
			const restored = this.restoredFrom(v);
			if (restored) bits.push(restored);
			else {
				bits.push(v.unchanged ? "No changes" : this.wordText(v.pos === 0 ? null : v.wordDelta, v.words));
				const s = this.secondary(v);
				if (s) bits.push(s);
			}
			if (opts.multi && v.device !== this.plugin.deviceId && v.source !== "external") bits.push(v.deviceName);
		}
		meta.setText(bits.join(" · "));
		this.cutsLink(meta, [v], { pos: v.pos, basePos: v.pos - 1, key });
		row.addEventListener("click", () => this.select({ pos: v.pos, basePos: v.pos - 1, key }));
		row.addEventListener("contextmenu", (e) => this.versionMenu(e, v));
	}

	private renderSession(parent: HTMLElement, s: SessionItem, multi: boolean): void {
		const open = this.expanded.has(s.key);
		const last = s.versions[s.versions.length - 1];
		const row = parent.createDiv({ cls: "vh-item", attr: { "data-key": s.key, role: "option", tabindex: "-1" } });
		const gutter = row.createDiv({ cls: "vh-gutter vh-disclosure", attr: { "aria-label": open ? "Hide saves" : "Show every save" } });
		setIcon(gutter, "chevron-right");
		row.toggleClass("is-open", open);
		gutter.addEventListener("click", (e) => {
			e.stopPropagation();
			if (open) this.expanded.delete(s.key);
			else this.expanded.add(s.key);
			this.renderList();
			this.markSelected();
			if (!open) void this.countAllCuts();
		});
		const text = row.createDiv({ cls: "vh-item-text" });
		const a = timeLabel(s.start);
		const b = timeLabel(s.end);
		text.createDiv({ cls: "vh-item-title", text: a === b ? a : `${a} – ${b}` });
		const bits: string[] = [];
		if (last.isLatest) bits.push("Current");
		bits.push(this.wordText(s.basePos < 0 ? null : s.wordDelta, last.words));
		bits.push(plural(s.versions.length, "save"));
		if (multi && last.device !== this.plugin.deviceId) bits.push(last.deviceName);
		const meta = text.createDiv({ cls: "vh-item-meta", text: bits.join(" · ") });
		this.cutsLink(meta, s.versions, this.itemSelection(s));
		row.addEventListener("click", () => this.select(this.itemSelection(s)));
		row.addEventListener("contextmenu", (e) => this.versionMenu(e, last));
		if (open) {
			const kids = parent.createDiv({ cls: "vh-children" });
			for (let i = s.versions.length - 1; i >= 0; i--) this.renderRow(kids, s.versions[i], s.versions[i].id, { child: true });
		}
	}

	private markSelected(scroll = false): void {
		this.listEl.querySelectorAll(".vh-item.is-selected").forEach((r) => r.removeClass("is-selected"));
		if (!this.sel) return;
		let row = this.listEl.querySelector<HTMLElement>(`.vh-item[data-key="${CSS.escape(this.sel.key)}"]`);
		if (!row) {
			// opened from the tree (or a search): mark the row that holds it
			const pos = this.sel.pos;
			const item = this.items().find((i) => (i.kind === "named" ? [i.version] : i.versions).some((v) => v.pos === pos));
			if (item) row = this.listEl.querySelector<HTMLElement>(`.vh-item[data-key="${CSS.escape(item.key)}"]`);
		}
		if (!row) return;
		row.addClass("is-selected");
		if (scroll) {
			// by hand: scrollIntoView would also scroll the panes around the list
			const list = this.listEl;
			if (list.clientHeight) {
				const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
				if (top < list.scrollTop) list.scrollTop = top - 8;
				else if (top + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + row.offsetHeight - list.clientHeight + 8;
			}
		}
	}

	private versionMenu(e: MouseEvent, v: TimelineVersion): void {
		e.preventDefault();
		const menu = new Menu();
		if (this.canRestore(v)) {
			menu.addItem((i) =>
				i.setTitle("Restore").setIcon("rotate-ccw").onClick(() => {
					this.select({ pos: v.pos, basePos: v.pos - 1, key: v.id });
					void this.restoreSelected();
				})
			);
		}
		menu.addItem((i) =>
			i.setTitle("Compare with current").setIcon("git-compare").onClick(() => {
				this.mode = "current";
				this.select({ pos: v.pos, basePos: v.pos - 1, key: v.id });
			})
		);
		menu.addItem((i) => i.setTitle(v.name ? "Rename version…" : "Name this version…").setIcon("bookmark").onClick(() => this.nameVersion(v)));
		if (v.name) menu.addItem((i) => i.setTitle("Remove name").setIcon("bookmark-minus").onClick(() => void this.setName(v, null)));
		menu.addSeparator();
		menu.addItem((i) => i.setTitle("Copy text").setIcon("copy").onClick(() => void this.copyVersion(v)));
		menu.showAtMouseEvent(e);
	}

	// ─────────────────────────── the version tree ───────────────────────────

	private toggleGraph(): void {
		if (this.graph?.isOpen) this.closeGraph();
		else this.openGraph();
	}

	private dots(): GraphDot[] {
		if (!this.graphDots.length && this.tree.length) this.graphDots = buildGraph(this.tree, this.plugin.settings.sessionGapMinutes * 60_000);
		return this.graphDots;
	}

	/** The dot holding the version you're looking at. */
	private selectedDot(): number {
		const dots = this.dots();
		const i = this.sel ? dotOfVersion(dots, this.sel.pos) : -1;
		return i >= 0 ? i : dots.length - 1;
	}

	private drawGraph(): void {
		this.graph?.render(this.dots(), this.selectedDot());
	}

	/** Switch to the tree, at the version you're looking at. */
	private openGraph(): void {
		if (!this.versions.length) return;
		if (!this.graph) {
			this.graph = new HistoryGraph(this.contentEl, {
				label: (d) => this.dotLabel(d),
				open: (d) => this.openDot(d),
				menu: (e, d) => this.versionMenu(e, d.versions[d.versions.length - 1]),
				close: () => this.closeGraph(),
			});
		}
		this.graph.show(this.dots(), this.selectedDot());
		this.contentEl.addClass("is-graph");
		if (this.graphBtn) {
			setIcon(this.graphBtn, "file-text");
			this.graphBtn.setAttr("aria-label", "Back to the text  (G)");
			this.graphBtn.addClass("is-active");
		}
		if (this.notePath) this.plugin.activity?.emit("tree", { p: this.notePath });
	}

	private closeGraph(): void {
		this.graph?.hide();
		this.contentEl.removeClass("is-graph");
		if (this.graphBtn) {
			setIcon(this.graphBtn, "git-fork");
			this.graphBtn.setAttr("aria-label", "Version tree  (G)");
			this.graphBtn.removeClass("is-active");
		}
		this.contentEl.focus({ preventScroll: true });
	}

	/** A dot was clicked: back to the text, at that stretch. */
	private openDot(d: GraphDot): void {
		const vs = d.versions;
		const first = vs[0];
		const last = vs[vs.length - 1];
		const same = (item: TimelineItem) => {
			const iv = item.kind === "named" ? [item.version] : item.versions;
			return iv.length === vs.length && iv[0].pos === first.pos && iv[iv.length - 1].pos === last.pos;
		};
		const item = this.items().find(same);
		this.closeGraph();
		if (this.hits) {
			this.searchEl.value = "";
			this.query = "";
			void this.runSearch();
		}
		this.select(item ? this.itemSelection(item) : { pos: last.pos, basePos: first.pos - 1, key: `g:${first.pos}-${last.pos}` });
	}

	/** What a dot's row in the tree says. */
	private dotLabel(d: GraphDot): { day: string; time: string; meta: string; name?: string } {
		const first = d.versions[0];
		const last = d.versions[d.versions.length - 1];
		const a = timeLabel(first.time);
		const b = timeLabel(last.time);
		const before = first.parent >= 0 ? this.tree[first.parent] : null;
		const words = this.wordText(before ? last.words - before.words : null, last.words).toLowerCase();
		let meta = words;
		if (first.source === "restore" && first.forkOf) {
			const from = `went back to ${moment0(first.forkOf.time) === moment0(first.time) ? timeLabel(first.forkOf.time) : whenLabel(first.forkOf.time)}`;
			meta = d.versions.length > 1 ? `${from} · ${words}` : from;
		}
		return { day: dayLabel(localDay(first.time)), time: a === b ? a : `${a} – ${b}`, meta, name: last.name };
	}

	// ─────────────────────────── search ───────────────────────────

	private hitKey(h: SearchHit | undefined): string | null {
		return h ? `hit:${h.pos}:${h.typed ? "t" : "s"}:${h.firstPos}:${h.snippet.match}` : null;
	}

	/** Search every version of this note, and what was typed and deleted between saves. */
	private async runSearch(): Promise<void> {
		const token = ++this.searchToken;
		const q = this.query.trim();
		const on = q.length >= 2 && this.versions.length > 0;
		this.contentEl.toggleClass("is-searching", on);
		if (!on) {
			const was = !!this.hits;
			this.hits = null;
			this.typedHit = null;
			if (was || !this.listEl.childElementCount) {
				this.renderList();
				this.markSelected(true);
			}
			this.highlight();
			return;
		}
		const store = this.plugin.store;
		const vs = this.versions;
		const hits = await searchHistory(
			{
				count: vs.length,
				text: async (p) => {
					try {
						return await store.getContent(vs[p]);
					} catch {
						return null;
					}
				},
				hasTyping: (p) => !!vs[p].typing,
				typing: (p) => store.getTyping(vs[p]),
			},
			q,
			{
				pause: async () => {
					await new Promise((r) => window.setTimeout(r, 0));
					return token === this.searchToken;
				},
			}
		);
		if (token !== this.searchToken) return;
		this.hits = hits;
		this.plugin.activity?.searched(q, "note", this.notePath, hits.length);
		this.renderList();
		this.markSelected();
		this.highlight();
	}

	private renderHits(hits: SearchHit[]): void {
		const el = this.listEl;
		el.empty();
		if (!hits.length) {
			el.createDiv({ cls: "vh-list-empty", text: "Nothing found" });
			return;
		}
		for (const h of hits) {
			const v = this.versions[h.pos];
			const key = this.hitKey(h)!;
			const row = el.createDiv({ cls: "vh-item vh-hit", attr: { "data-key": key, role: "option", tabindex: "-1" } });
			row.createDiv({ cls: "vh-gutter" });
			const text = row.createDiv({ cls: "vh-item-text" });
			const title = text.createDiv({ cls: "vh-item-title", text: whenLabel(v.time) });
			if (h.typed || !h.current) title.createSpan({ cls: "vh-hit-tag", text: h.typed ? "deleted before saving" : "deleted" });
			const snip = text.createDiv({ cls: "vh-hit-snippet" });
			snip.appendText(h.snippet.before);
			snip.createEl("mark", { text: h.snippet.match });
			snip.appendText(h.snippet.after);
			row.addEventListener("click", () => {
				this.typedHit = h.typed ? h : null;
				this.plugin.activity?.emit("hopen", { p: this.notePath, v: v.id, q: this.query.trim(), scope: "note", ...(h.typed ? { typed: true } : {}) });
				this.select({ pos: h.pos, basePos: h.pos - 1, key });
			});
		}
	}

	/** Mark the search in what's on screen, and bring the first one into view. */
	private highlight(): void {
		this.docEl.querySelectorAll(".vh-typed").forEach((n) => n.remove());
		this.docEl.querySelectorAll("mark.vh-mark").forEach((m) => m.replaceWith(document.createTextNode(m.textContent ?? "")));
		this.docEl.normalize();
		const re = this.hits ? queryPattern(this.query) : null;
		if (!re) return;
		const typed = this.typedHit;
		if (typed?.text && this.sel?.pos === typed.pos) {
			const box = createDiv({ cls: "vh-typed" });
			const head = box.createDiv({ cls: "vh-typed-head" });
			head.createSpan({ text: "Deleted before it was saved" });
			const copy = head.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Copy" } });
			setIcon(copy, "copy");
			copy.addEventListener("click", () => void this.copy(typed.text ?? "", this.versions[typed.pos]));
			box.createDiv({ cls: "vh-typed-text", text: typed.text.trim() });
			this.docEl.prepend(box);
		}
		const all = new RegExp(re.source, "giu");
		const walker = document.createTreeWalker(this.docEl, NodeFilter.SHOW_TEXT);
		const nodes: Text[] = [];
		for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
		let first: HTMLElement | null = null;
		for (const node of nodes) {
			const t = node.data;
			all.lastIndex = 0;
			let m = all.exec(t);
			if (!m) continue;
			const frag = document.createDocumentFragment();
			let from = 0;
			while (m) {
				if (m.index > from) frag.appendChild(document.createTextNode(t.slice(from, m.index)));
				const mark = createEl("mark", { cls: "vh-mark", text: m[0] });
				first ??= mark;
				frag.appendChild(mark);
				from = m.index + m[0].length;
				if (!m[0].length) all.lastIndex++;
				m = all.exec(t);
			}
			if (from < t.length) frag.appendChild(document.createTextNode(t.slice(from)));
			node.replaceWith(frag);
		}
		if (first) {
			const top = first.getBoundingClientRect().top - this.scrollerEl.getBoundingClientRect().top + this.scrollerEl.scrollTop;
			this.scrollerEl.scrollTop = Math.max(0, top - this.scrollerEl.clientHeight * 0.35);
		}
	}

	// ─────────────────────────── keyboard ───────────────────────────

	private step(dir: number): void {
		if (!this.sel) return;
		const pos = Math.min(this.versions.length - 1, Math.max(0, this.sel.pos + dir));
		const v = this.versions[pos];
		if (pos === this.sel.pos && this.sel.basePos === pos - 1) return;
		this.select({ pos, basePos: pos - 1, key: v.id });
	}

	private onKey(e: KeyboardEvent): void {
		const t = e.target as HTMLElement;
		if (this.graph?.isOpen) return; // the tree handles its own keys
		if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
			this.searchEl.focus();
			this.searchEl.select();
			e.preventDefault();
			return;
		}
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t.isContentEditable) return;
		if (e.key === "g" || e.key === "G") {
			this.openGraph();
			e.preventDefault();
		} else if (e.key === "/") {
			this.searchEl.focus();
			e.preventDefault();
		} else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
			const rows = Array.from(this.listEl.querySelectorAll<HTMLElement>(".vh-item"));
			const i = rows.findIndex((r) => r.hasClass("is-selected"));
			const target = rows[i === -1 ? 0 : e.key === "ArrowUp" ? i - 1 : i + 1];
			target?.click();
			e.preventDefault();
		} else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
			this.step(e.key === "ArrowLeft" ? -1 : 1);
			e.preventDefault();
		} else if (e.key === "]" || e.key === "[") {
			this.moveChange(e.key === "]" ? 1 : -1);
			e.preventDefault();
		}
	}

	// ─────────────────────────── content ───────────────────────────

	private setMode(mode: ViewMode): void {
		if (this.mode === mode) return;
		this.mode = mode;
		// the history opens in whichever view you used last
		this.plugin.settings.defaultMode = mode;
		void this.plugin.saveSettings();
		const v = this.sel ? this.versions[this.sel.pos] : null;
		if (v && this.notePath) this.plugin.activity?.viewed(this.notePath, v.id, mode);
		void this.renderContent(true, true);
	}

	/** what you're looking at ("Today at 9:15 AM · 141 words"), shown above the text */
	private info = "";

	private setCaption(text: string | null, tone: "muted" | "warn" = "muted"): void {
		this.captionEl.empty();
		this.captionEl.className = "vh-caption is-visible";
		if (tone === "warn") this.captionEl.addClass("is-warn");
		if (this.info) this.captionEl.createSpan({ cls: "vh-caption-info", text: this.info });
		if (text) this.captionEl.createSpan({ cls: "vh-caption-note", text });
	}

	private showEmpty(title: string, text: string, offerSave: boolean): void {
		this.contentEl.addClass("is-empty");
		this.emptyEl.empty();
		this.listEl.empty();
		const box = this.emptyEl.createDiv({ cls: "vh-empty-box" });
		setIcon(box.createDiv({ cls: "vh-empty-icon" }), "history");
		box.createDiv({ cls: "vh-empty-title", text: title });
		box.createDiv({ cls: "vh-empty-text", text });
		if (offerSave && this.notePath) {
			const path = this.notePath;
			box.createEl("button", { text: "Save a version now" }).addEventListener("click", async () => {
				await this.plugin.tracker.capture(path, { source: "manual", force: true });
				void this.reload();
			});
		}
	}

	private setStats(pieces: Piece[] | null): void {
		this.statsEl.empty();
		if (!pieces) return;
		const s = diffStats(pieces);
		if (s.addedWords) this.statsEl.createSpan({ cls: "vh-plus", text: `+${formatCount(s.addedWords)}` });
		if (s.removedWords) this.statsEl.createSpan({ cls: "vh-minus", text: `−${formatCount(s.removedWords)}` });
		if (!s.addedWords && !s.removedWords && s.changes) this.statsEl.createSpan({ text: "Formatting" });
		this.statsEl.setAttr("aria-label", `${plural(s.addedWords, "word")} added, ${plural(s.removedWords, "word")} removed`);
	}

	private setNav(els: HTMLElement[]): void {
		this.changeEls = els;
		this.focusedChange = -1;
		this.navEl.toggleClass("is-hidden", els.length < 2);
		this.navLabel.setText(els.length ? plural(els.length, "change") : "");
	}

	private moveChange(dir: number): void {
		if (!this.changeEls.length) return;
		let i = this.focusedChange + dir;
		if (i < 0) i = this.changeEls.length - 1;
		if (i >= this.changeEls.length) i = 0;
		this.focusChange(i, true);
	}

	private focusChange(i: number, scroll: boolean): void {
		this.changeEls[this.focusedChange]?.removeClass("is-focused");
		this.focusedChange = i;
		const el = this.changeEls[i];
		if (!el) return;
		el.addClass("is-focused");
		this.navLabel.setText(`${i + 1} / ${this.changeEls.length}`);
		if (scroll) {
			const top = el.getBoundingClientRect().top - this.scrollerEl.getBoundingClientRect().top + this.scrollerEl.scrollTop;
			this.scrollerEl.scrollTo({ top: Math.max(0, top - this.scrollerEl.clientHeight * 0.4), behavior: "smooth" });
		}
	}

	private resetDoc(): void {
		this.preview?.unload();
		this.preview = null;
		this.docEl.empty();
		this.docEl.className = "vh-doc";
		this.changeEls = [];
	}

	private plain(text: string, caption: string | null, tone: "muted" | "warn" = "muted"): void {
		this.resetDoc();
		this.setNav([]);
		this.setStats(null);
		this.pieces = null;
		this.setCaption(caption, tone);
		this.docEl.setText(text);
	}

	/** The versions a selection covers: a whole session, a stretch on the tree, or one version. */
	private selVersions(sel: Selection): TimelineVersion[] {
		const dot = /^g:(\d+)-(\d+)$/.exec(sel.key);
		if (dot) {
			// follow the line back from the last version to the first
			const a = Number(dot[1]);
			const out: TimelineVersion[] = [];
			for (let p = Number(dot[2]); p >= a && p >= 0 && this.tree[p]; p = this.tree[p].parent) out.unshift(this.versions[p]);
			return out.filter(Boolean);
		}
		const item = this.items().find((i) => i.key === sel.key);
		if (item?.kind === "session") return item.versions;
		return [this.versions[sel.pos]].filter(Boolean);
	}

	private async renderContent(scrollToFirst = true, animate = false): Promise<void> {
		const token = ++this.renderToken;
		await this.draw(token, scrollToFirst, animate);
		if (token === this.renderToken) this.highlight();
	}

	private async draw(token: number, scrollToFirst: boolean, animate: boolean): Promise<void> {
		const sel = this.sel;
		const path = this.notePath;
		if (!sel || !path) return;
		const v = this.versions[sel.pos];
		if (!v) return;
		const store = this.plugin.store;
		for (const [mode, btn] of this.modeButtons) btn.toggleClass("is-active", mode === this.mode);
		const prevScroll = this.scrollerEl.scrollTop;
		const bits = [v.isLatest && this.noteFile() ? "Current version" : whenLabel(v.time), plural(v.words, "word")];
		if (v.name) bits.unshift(`“${v.name}”`);
		this.info = bits.join(" · ");

		let text: string;
		try {
			text = await store.getContent(v);
		} catch {
			if (token !== this.renderToken) return;
			this.plain("", "This version is damaged and can't be shown. The others are fine.", "warn");
			return;
		}
		if (token !== this.renderToken) return;
		if (animate) {
			this.scrollerEl.removeClass("is-entering");
			void this.scrollerEl.offsetWidth;
			this.scrollerEl.addClass("is-entering");
		}

		if (this.mode === "preview") {
			this.resetDoc();
			this.setNav([]);
			this.setStats(null);
			this.setCaption(null);
			this.docEl.addClass("vh-preview", "markdown-rendered");
			const comp = new Component();
			comp.load();
			this.preview = comp;
			await MarkdownRenderer.render(this.app, text, this.docEl, path, comp);
			if (scrollToFirst) this.scrollerEl.scrollTop = 0;
			return;
		}

		let pieces: Piece[];
		let revertable = false;
		if (this.mode === "changes") {
			// everything that happened in this stretch, save by save: what's there now, and everything deleted along the way, where it was
			const versions = this.selVersions(sel);
			// a dot opened from the tree shows what was written on that branch, from where it grew
			const trace = await this.traceOf(versions, sel.key.startsWith("g:"));
			if (token !== this.renderToken) return;
			if (!trace) {
				this.plain(text, "The version before this one is damaged, so changes can't be shown.", "warn");
				return;
			}
			pieces = trace.pieces();
			// the very first version has nothing before it: show its text plainly (but keep what was deleted)
			if (versions[0]?.pos === 0) pieces = pieces.map((p) => (p.type === "ins" ? { type: "eq", text: p.text } : p));
		} else {
			const cur = await this.plugin.readNote(path);
			if (token !== this.renderToken) return;
			if (cur === null) {
				this.plain(text, "This note was deleted. Restore brings it back.", "warn");
				return;
			}
			pieces = diffTexts(text, cur);
			revertable = true;
		}
		this.setCaption(null);
		if (!pieces.some((p) => p.type !== "eq")) {
			this.plain(newText(pieces), null);
			return;
		}
		this.resetDoc();
		this.pieces = pieces;
		this.shownText = newText(pieces);
		this.setStats(pieces);
		const els = renderDiff(this.docEl, pieces, { collapse: this.collapse, onChangeClick: (e, h) => this.onChangeClick(e, h, revertable) });
		this.setNav(els);
		const firstCut = this.revealCuts ? els.findIndex((el) => countCutWords(Array.from(el.querySelectorAll("del, .vh-del")).map((d) => d.textContent ?? "").join(" ")) >= 3) : -1;
		this.revealCuts = false;
		if (firstCut >= 0) {
			this.focusChange(firstCut, false);
			this.scrollerEl.scrollTop = Math.max(0, els[firstCut].offsetTop - this.scrollerEl.clientHeight * 0.35);
		} else if (scrollToFirst && els.length) {
			this.scrollerEl.scrollTop = Math.max(0, els[0].offsetTop - this.scrollerEl.clientHeight * 0.35);
		} else {
			this.scrollerEl.scrollTop = prevScroll;
		}
	}

	private onChangeClick(evt: MouseEvent, hunk: Hunk, revertable: boolean): void {
		this.focusChange(hunk.index, false);
		const menu = new Menu();
		if (revertable && this.noteFile()) {
			const title = hunk.del && hunk.ins ? "Undo this change" : hunk.del ? "Put this back" : "Remove this";
			menu.addItem((i) => i.setTitle(title).setIcon("undo-2").onClick(() => void this.revertChange(hunk.index)));
		} else if (hunk.del && this.noteFile() && this.pieces) {
			// deleted here: put it back into the note as it is now, where it was
			const at = hunkOffsets(this.pieces)[hunk.index] ?? 0;
			menu.addItem((i) =>
				i
					.setTitle(hunk.ins.trim() ? "Undo this change" : "Put back into the note")
					.setIcon("undo-2")
					.onClick(() => void this.putBack(hunk.del, at, hunk.ins))
			);
		}
		const shown = this.sel ? this.versions[this.sel.pos] : undefined;
		if (hunk.del.trim()) menu.addItem((i) => i.setTitle("Copy deleted text").setIcon("copy").onClick(() => void this.copy(hunk.del, shown)));
		if (hunk.ins.trim()) menu.addItem((i) => i.setTitle("Copy added text").setIcon("copy").onClick(() => void this.copy(hunk.ins, shown)));
		menu.showAtMouseEvent(evt);
	}

	private async revertChange(index: number): Promise<void> {
		const path = this.notePath;
		const v = this.sel ? this.versions[this.sel.pos] : null;
		if (!this.pieces || !path || !v) return;
		const expected = newText(this.pieces);
		const next = revertHunk(this.pieces, index);
		try {
			const before = await this.plugin.tracker.applyEdit(path, expected, next, `Undid one change (compared with ${whenLabel(v.time)})`);
			this.plugin.activity?.emit("revert", { p: path, v: v.id });
			this.done("Change undone", () => this.plugin.tracker.restoreContent(path, before, "Brought back an undone change"));
		} catch (e) {
			this.plugin.center.error(e instanceof Error ? e.message : String(e), this.notePath ?? undefined);
		}
		await this.reload();
		void this.renderContent(false);
	}

	// ─────────────────────────── actions ───────────────────────────

	/** It's done: into the notification center, with Undo (no pop-up). */
	private done(message: string, undo: () => Promise<unknown>): void {
		this.plugin.center.add({ kind: "done", title: message, path: this.notePath ?? undefined, actions: [{ label: "Undo", run: undo }] });
	}

	/** Word-style: the old text becomes the current text (as a new version). Nothing is lost. */
	private async restoreSelected(): Promise<void> {
		const v = this.sel ? this.versions[this.sel.pos] : null;
		const path = this.notePath;
		if (!v || !path) return;
		let text: string;
		try {
			text = await this.plugin.store.getContent(v);
		} catch {
			new Notice("This version is damaged and can't be restored. Try one next to it.");
			return;
		}
		const label = `Restored the version from ${whenLabel(v.time)}`;
		try {
			if (!this.noteFile()) {
				const file = await this.plugin.tracker.recreate(path, text, label, { time: v.time, hash: v.hash });
				this.plugin.center.add({ kind: "done", title: `“${file.basename}” is back`, path: file.path });
				if (file.path !== path) await this.plugin.openHistory(file.path);
				else {
					this.followLatest = true;
					await this.reload();
				}
				return;
			}
			const res = await this.plugin.tracker.restoreContent(path, text, label, { time: v.time, hash: v.hash });
			if (!res.changed) {
				new Notice("The note already matches this version.");
				return;
			}
			this.done(label, () => this.plugin.tracker.restoreContent(path, res.before, "Undid a restore", res.beforeRef));
			this.plugin.activity?.emit("restore", { p: path, v: v.id });
			this.followLatest = true;
			this.sel = null;
			await this.reload();
		} catch (e) {
			this.plugin.center.error(`Couldn't restore: ${e instanceof Error ? e.message : e}`, path);
		}
	}

	/** Copy from history (remembered, so a paste later knows where it came from). */
	private async copy(text: string, v?: TimelineVersion): Promise<void> {
		await navigator.clipboard.writeText(text);
		if (this.notePath) this.plugin.activity?.copied(text, { p: this.notePath, from: "history", v: v?.id });

	}

	private async copyVersion(v: TimelineVersion): Promise<void> {
		try {
			await this.copy(await this.plugin.store.getContent(v), v);
		} catch {
			new Notice("This version is damaged and can't be copied.");
		}
	}

	private nameVersion(v: TimelineVersion): void {
		new TextPromptModal(this.app, {
			title: v.name ? "Rename version" : "Name this version",
			description: whenLabel(v.time),
			placeholder: "First draft",
			value: v.name ?? "",
			cta: "Save",
			onSubmit: (name) => void this.setName(v, name || null),
		}).open();
	}

	private async setName(v: TimelineVersion, name: string | null): Promise<void> {
		if (!this.notePath) return;
		try {
			await this.plugin.tracker.setLabel(this.notePath, v, name);
			this.plugin.activity?.emit("name", { p: this.notePath, v: v.id, name });
			await this.reload();
		} catch (e) {
			this.plugin.center.error(`Couldn't save the name: ${e instanceof Error ? e.message : e}`, this.notePath ?? undefined);
		}
	}

	private async openNote(): Promise<void> {
		const file = this.noteFile();
		if (!file) {
			new Notice("This note was deleted. Use Restore to bring it back.");
			return;
		}
		const existing = this.app.workspace.getLeavesOfType("markdown").find((l) => l.view instanceof MarkdownView && l.view.file?.path === file.path);
		if (existing) this.app.workspace.setActiveLeaf(existing, { focus: true });
		else await this.app.workspace.getLeaf("tab").openFile(file);
	}
}

/** the local day an instant falls on, as dayLabel takes it */
function localDay(t: number): string {
	const d = new Date(t);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** the local day an instant falls on */
function moment0(t: number): string {
	const d = new Date(t);
	return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}
