import {
	Component,
	ItemView,
	MarkdownRenderer,
	MarkdownView,
	Menu,
	Notice,
	TFile,
	ViewStateResult,
	WorkspaceLeaf,
	debounce,
} from "obsidian";
import { icon as setIcon } from "./icons";
import type VersionHistoryPlugin from "../main";
import type { ViewMode } from "../settings";
import type { NoteHistory } from "../core/store";
import { DayGroup, SessionItem, TimelineVersion, buildTimeline, visibleVersions } from "../core/timeline";
import { Hunk, Piece, diffStats, diffTexts, newText, revertHunk } from "../core/textdiff";
import { renderDiff } from "./diffRender";
import { TextPromptModal, undoNotice } from "./modals";
import { dayLabel, fileStamp, formatCount, plural, timeLabel, whenLabel } from "../time";

export const VIEW_TYPE_HISTORY = "autosave-version-history";

interface Selection {
	/** visible position of the version being shown */
	pos: number;
	/** position of the version it is compared with in "Changes" mode (-1: none) */
	basePos: number;
	/** which timeline row is selected */
	key: string;
}

const MODES: { mode: ViewMode; label: string; tip: string }[] = [
	{ mode: "changes", label: "Changes", tip: "What changed in this version" },
	{ mode: "current", label: "Compare with now", tip: "How this version differs from the note as it is now" },
	{ mode: "preview", label: "Read", tip: "Read this version as formatted text" },
];

function sourceLabel(v: TimelineVersion): { text: string; tip: string } | null {
	if (v.damaged) return { text: "Damaged", tip: "This version was damaged on disk and can't be shown" };
	switch (v.source) {
		case "external":
			return { text: "Outside change", tip: "Changed outside the editor — by sync, another app, or a plugin" };
		case "baseline":
			return { text: "Original", tip: "How the note looked before the first tracked change" };
		case "restore":
			return { text: "Restored", tip: v.message ?? "An older version was restored" };
		case "manual":
			return { text: "Saved by you", tip: "Saved on purpose" };
		default:
			return null;
	}
}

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
	private shownText: string | null = null;
	private preview: Component | null = null;
	private resizeObserver: ResizeObserver | null = null;
	private scrubFrame = 0;

	// DOM
	private noteNameEl!: HTMLElement;
	private subtitleEl!: HTMLElement;
	private restoreBtn!: HTMLButtonElement;
	private modeButtons = new Map<ViewMode, HTMLElement>();
	private statsEl!: HTMLElement;
	private navLabel!: HTMLElement;
	private navEl!: HTMLElement;
	private collapseBtn!: HTMLElement;
	private bannerEl!: HTMLElement;
	private scrollerEl!: HTMLElement;
	private docEl!: HTMLElement;
	private emptyEl!: HTMLElement;
	private scrubberEl!: HTMLElement;
	private rangeEl!: HTMLInputElement;
	private ticksEl!: HTMLElement;
	private scrubLabel!: HTMLElement;
	private timelineEl!: HTMLElement;
	private sideCountEl!: HTMLElement;
	private namedBtn!: HTMLElement;

	private scheduleReload = debounce(() => void this.reload(), 350, true);
	private scheduleRender = debounce(() => void this.renderContent(false), 500, true);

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
		const name = this.notePath.split("/").pop() ?? this.notePath;
		return `History: ${name.replace(/\.md$/i, "")}`;
	}

	getState(): Record<string, unknown> {
		return { path: this.notePath };
	}

	async setState(state: unknown, result: ViewStateResult): Promise<void> {
		const path = (state as { path?: unknown } | null)?.path;
		if (typeof path === "string" && path !== this.notePath) {
			this.notePath = path;
			this.sel = null;
			this.followLatest = true;
			this.expanded.clear();
			this.updateTabTitle();
			await this.reload();
		}
		await super.setState(state, result);
	}

	private updateTabTitle(): void {
		(this.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
	}

	// ─────────────────────────── layout ───────────────────────────

	async onOpen(): Promise<void> {
		this.buildDom();
		const tracker = this.plugin.tracker;
		this.registerEvent(
			tracker.on("version", (...args: unknown[]) => {
				if (args[0] === this.notePath) this.scheduleReload();
			})
		);
		this.registerEvent(
			tracker.on("renamed", (...args: unknown[]) => {
				const [oldPath, newPath] = args as [string, string];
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
			tracker.on("deleted", (...args: unknown[]) => {
				const p = args[0] as string;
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
			this.contentEl.toggleClass("is-narrow", this.contentEl.clientWidth < 760);
		});
		this.resizeObserver.observe(this.contentEl);
		if (this.notePath) await this.reload();
	}

	async onClose(): Promise<void> {
		this.resizeObserver?.disconnect();
		this.preview?.unload();
		this.preview = null;
	}

	private iconButton(parent: HTMLElement, icon: string, label: string, onClick: (e: MouseEvent) => void): HTMLElement {
		const b = parent.createDiv({ cls: "clickable-icon vh-icon-btn", attr: { "aria-label": label, role: "button", tabindex: "0" } });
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

		// Header
		const header = root.createDiv({ cls: "vh-header" });
		const titleBox = header.createDiv({ cls: "vh-header-main" });
		const eyebrow = titleBox.createDiv({ cls: "vh-eyebrow" });
		setIcon(eyebrow.createSpan({ cls: "vh-eyebrow-icon" }), "history");
		eyebrow.createSpan({ text: "Version history" });
		this.noteNameEl = titleBox.createDiv({ cls: "vh-note-name" });
		this.subtitleEl = titleBox.createDiv({ cls: "vh-subtitle" });
		const actions = header.createDiv({ cls: "vh-actions" });
		this.iconButton(actions, "copy", "Copy this version's text", () => void this.copySelected());
		this.iconButton(actions, "bookmark-plus", "Name this version…", () => this.nameSelected());
		this.iconButton(actions, "file-plus-2", "Save this version as a new note", () => void this.saveAsNewNote());
		this.iconButton(actions, "file-text", "Open the note", () => void this.openNote());
		this.restoreBtn = actions.createEl("button", { cls: "mod-cta vh-restore" });
		this.restoreBtn.addEventListener("click", () => void this.restoreSelected());

		const body = root.createDiv({ cls: "vh-body" });

		// Main column
		const main = body.createDiv({ cls: "vh-main" });
		const toolbar = main.createDiv({ cls: "vh-toolbar" });
		const seg = toolbar.createDiv({ cls: "vh-seg", attr: { role: "tablist" } });
		for (const m of MODES) {
			const b = seg.createEl("button", { text: m.label, attr: { "aria-label": m.tip, role: "tab" } });
			b.addEventListener("click", () => this.setMode(m.mode));
			this.modeButtons.set(m.mode, b);
		}
		this.statsEl = toolbar.createDiv({ cls: "vh-stats" });
		toolbar.createDiv({ cls: "vh-spacer" });
		this.navEl = toolbar.createDiv({ cls: "vh-nav" });
		this.iconButton(this.navEl, "chevron-up", "Previous change  [", () => this.moveChange(-1));
		this.navLabel = this.navEl.createSpan({ cls: "vh-nav-label" });
		this.iconButton(this.navEl, "chevron-down", "Next change  ]", () => this.moveChange(1));
		this.collapseBtn = this.iconButton(toolbar, "fold-vertical", "", () => {
			this.collapse = !this.collapse;
			void this.renderContent(false);
		});

		this.bannerEl = main.createDiv({ cls: "vh-banner" });
		this.scrollerEl = main.createDiv({ cls: "vh-scroller" });
		this.docEl = this.scrollerEl.createDiv({ cls: "vh-doc" });
		this.emptyEl = main.createDiv({ cls: "vh-empty" });

		this.scrubberEl = main.createDiv({ cls: "vh-scrubber" });
		this.iconButton(this.scrubberEl, "chevron-left", "Older version  ←", () => this.step(-1));
		const track = this.scrubberEl.createDiv({ cls: "vh-track" });
		this.ticksEl = track.createDiv({ cls: "vh-ticks" });
		this.rangeEl = track.createEl("input", { type: "range", attr: { min: "0", step: "1", "aria-label": "Move through time" } });
		this.rangeEl.addEventListener("input", () => this.scrubTo(Number(this.rangeEl.value)));
		this.iconButton(this.scrubberEl, "chevron-right", "Newer version  →", () => this.step(1));
		this.scrubLabel = this.scrubberEl.createDiv({ cls: "vh-scrub-label" });

		// Timeline column
		const side = body.createDiv({ cls: "vh-side" });
		const sideHeader = side.createDiv({ cls: "vh-side-header" });
		this.sideCountEl = sideHeader.createDiv({ cls: "vh-side-count" });
		this.namedBtn = this.iconButton(sideHeader, "star", "Show only named versions", () => {
			this.namedOnly = !this.namedOnly;
			this.namedBtn.toggleClass("is-active", this.namedOnly);
			this.renderTimeline();
			this.markSelectedRow();
		});
		this.timelineEl = side.createDiv({ cls: "vh-timeline" });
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
			this.renderHeader();
			this.showEmpty("alert-triangle", "Couldn't read this note's history", e instanceof Error ? e.message : String(e), false);
			return;
		}
		if (token !== this.loadToken || path !== this.notePath) return;
		this.history = h;
		this.versions = visibleVersions(h.versions);
		this.days = buildTimeline(this.versions, this.plugin.settings.sessionGapMinutes * 60_000);
		this.renderHeader();
		this.renderTimeline();
		this.restoreSelection();
	}

	private sessionSelection(s: SessionItem): Selection {
		const last = s.versions[s.versions.length - 1];
		return { pos: last.pos, basePos: s.basePos, key: s.key };
	}

	private findSelection(key: string): Selection | null {
		for (const d of this.days) {
			for (const item of d.items) {
				if (item.key === key) {
					return item.kind === "session"
						? this.sessionSelection(item)
						: { pos: item.version.pos, basePos: item.version.pos - 1, key };
				}
			}
		}
		const v = this.versions.find((x) => x.id === key);
		return v ? { pos: v.pos, basePos: v.pos - 1, key } : null;
	}

	private newestSelection(): Selection | null {
		const item = this.days[0]?.items[0];
		if (!item) return null;
		return item.kind === "session"
			? this.sessionSelection(item)
			: { pos: item.version.pos, basePos: item.version.pos - 1, key: item.key };
	}

	private restoreSelection(): void {
		if (!this.versions.length) {
			this.sel = null;
			const exists = !!this.noteFile();
			this.showEmpty(
				"history",
				"No versions yet",
				exists
					? "Versions are saved automatically while you write. Start editing this note and its history will appear here."
					: "There is no saved history for this note.",
				exists
			);
			return;
		}
		this.contentEl.removeClass("is-empty");
		const prev = this.sel;
		let next: Selection | null = null;
		if (prev && !this.followLatest) next = this.findSelection(prev.key);
		if (!next) next = this.newestSelection();
		if (!next) return;
		const changed = !prev || prev.key !== next.key || prev.pos !== next.pos || prev.basePos !== next.basePos;
		this.select(next, { render: changed || this.mode === "current", scroll: changed && !prev });
	}

	private select(sel: Selection, opts: { render?: boolean; scroll?: boolean } = {}): void {
		this.sel = sel;
		this.followLatest = sel.pos === this.versions.length - 1;
		// make sure the row is visible in the timeline (expand its session)
		const v = this.versions[sel.pos];
		for (const d of this.days) {
			for (const item of d.items) {
				if (item.kind === "session" && item.key !== sel.key && item.versions.some((x) => x.id === sel.key)) {
					if (!this.expanded.has(item.key)) {
						this.expanded.add(item.key);
						this.renderTimeline();
					}
				}
			}
		}
		this.markSelectedRow(true);
		this.updateScrubber();
		this.renderSubtitle(v);
		this.updateRestoreButton(v);
		if (opts.render !== false) void this.renderContent(opts.scroll !== false);
	}

	// ─────────────────────────── header ───────────────────────────

	private renderHeader(): void {
		const path = this.notePath ?? "";
		const name = (path.split("/").pop() ?? path).replace(/\.md$/i, "");
		this.noteNameEl.empty();
		this.noteNameEl.createSpan({ text: name });
		if (!this.noteFile()) this.noteNameEl.createSpan({ cls: "vh-deleted-badge", text: "Deleted" });
		this.noteNameEl.setAttr("aria-label", path);
	}

	private renderSubtitle(v: TimelineVersion | undefined): void {
		this.subtitleEl.empty();
		if (!v) return;
		this.subtitleEl.createSpan({ text: `Viewing ${whenLabel(v.time)}` });
		if (v.name) this.subtitleEl.createSpan({ cls: "vh-subtitle-name", text: `“${v.name}”` });
		this.subtitleEl.createSpan({ text: plural(v.words, "word") });
		if ((this.history?.devices.length ?? 0) > 1) {
			this.subtitleEl.createSpan({ text: v.device === this.plugin.deviceId ? "on this device" : `on ${v.deviceName}` });
		}
	}

	private updateRestoreButton(v: TimelineVersion | undefined): void {
		const exists = !!this.noteFile();
		const b = this.restoreBtn;
		b.disabled = false;
		b.removeClass("is-current");
		if (!exists) {
			b.setText("Restore note");
			b.setAttr("aria-label", "Bring this note back with the text of this version");
		} else if (v?.isLatest) {
			b.setText("Current version");
			b.disabled = true;
			b.addClass("is-current");
			b.setAttr("aria-label", "This is what your note looks like now");
		} else {
			b.setText("Restore this version");
			b.setAttr("aria-label", "Make the note look like this version again. Your current text is kept in history.");
		}
	}

	// ─────────────────────────── timeline ───────────────────────────

	private renderTimeline(): void {
		const el = this.timelineEl;
		el.empty();
		const n = this.versions.length;
		this.sideCountEl.setText(n ? plural(n, "version") : "");
		const multiDevice = (this.history?.devices.length ?? 0) > 1;
		let any = false;
		for (const day of this.days) {
			const items = this.namedOnly ? day.items.filter((i) => i.kind === "named") : day.items;
			if (!items.length) continue;
			any = true;
			const dayEl = el.createDiv({ cls: "vh-day" });
			dayEl.createDiv({ cls: "vh-day-label", text: dayLabel(day.day) });
			for (const item of items) {
				if (item.kind === "named") this.renderVersionRow(dayEl, item.version, item.key, { named: true, multiDevice });
				else if (item.versions.length === 1) this.renderVersionRow(dayEl, item.versions[0], item.key, { multiDevice });
				else this.renderSessionRow(dayEl, item, multiDevice);
			}
		}
		if (!any && n) {
			const hint = el.createDiv({ cls: "vh-timeline-hint" });
			setIcon(hint.createDiv({ cls: "vh-empty-icon" }), "star");
			hint.createDiv({ text: "No named versions yet." });
			hint.createDiv({
				cls: "vh-muted",
				text: "Name a version (like “First draft”) with the bookmark button above, or with the command “Name the current version”.",
			});
		}
	}

	private wordChip(parent: HTMLElement, delta: number | null, total: number): void {
		if (delta === null) {
			parent.createSpan({ cls: "vh-words", text: plural(total, "word") });
		} else if (delta > 0) {
			parent.createSpan({ cls: "vh-words is-plus", text: `+${formatCount(delta)} ${delta === 1 ? "word" : "words"}` });
		} else if (delta < 0) {
			parent.createSpan({ cls: "vh-words is-minus", text: `−${formatCount(-delta)} ${delta === -1 ? "word" : "words"}` });
		} else {
			parent.createSpan({ cls: "vh-words", text: "edited" });
		}
	}

	private renderVersionRow(
		parent: HTMLElement,
		v: TimelineVersion,
		key: string,
		opts: { named?: boolean; compact?: boolean; multiDevice?: boolean }
	): void {
		const row = parent.createDiv({ cls: "vh-row", attr: { "data-key": key, role: "button", tabindex: "-1" } });
		if (opts.compact) row.addClass("is-compact");
		if (opts.named) row.addClass("is-named");
		if (v.isLatest) row.addClass("is-latest");
		if (v.damaged) row.addClass("is-damaged");
		const node = row.createDiv({ cls: "vh-node" });
		if (opts.named) setIcon(node, "star");
		const body = row.createDiv({ cls: "vh-row-body" });
		const title = body.createDiv({ cls: "vh-row-title" });
		if (opts.named) title.createSpan({ cls: "vh-row-name", text: v.name ?? "" });
		else title.createSpan({ text: timeLabel(v.time, opts.compact) });
		if (v.isLatest && !opts.compact) title.createSpan({ cls: "vh-badge", text: "Current" });
		const sub = body.createDiv({ cls: "vh-row-sub" });
		if (opts.named) sub.createSpan({ text: timeLabel(v.time) });
		if (v.unchanged) sub.createSpan({ cls: "vh-words", text: "no changes" });
		else this.wordChip(sub, v.pos === 0 ? null : v.wordDelta, v.words);
		const src = sourceLabel(v);
		if (src) sub.createSpan({ cls: `vh-src is-${v.damaged ? "damaged" : v.source}`, text: src.text, attr: { "aria-label": src.tip } });
		if (opts.multiDevice && v.device !== this.plugin.deviceId) sub.createSpan({ cls: "vh-device", text: v.deviceName });
		row.addEventListener("click", () => this.select({ pos: v.pos, basePos: v.pos - 1, key }, { scroll: true }));
		row.addEventListener("contextmenu", (e) => this.versionMenu(e, v));
	}

	private renderSessionRow(parent: HTMLElement, s: SessionItem, multiDevice: boolean): void {
		const wrap = parent.createDiv({ cls: "vh-session" });
		const open = this.expanded.has(s.key);
		wrap.toggleClass("is-expanded", open);
		const last = s.versions[s.versions.length - 1];
		const row = wrap.createDiv({ cls: "vh-row vh-session-row", attr: { "data-key": s.key, role: "button", tabindex: "-1" } });
		if (last.isLatest) row.addClass("is-latest");
		row.createDiv({ cls: "vh-node" });
		const body = row.createDiv({ cls: "vh-row-body" });
		const title = body.createDiv({ cls: "vh-row-title" });
		const a = timeLabel(s.start);
		const b = timeLabel(s.end);
		title.createSpan({ text: a === b ? a : `${a} – ${b}` });
		if (last.isLatest) title.createSpan({ cls: "vh-badge", text: "Current" });
		const sub = body.createDiv({ cls: "vh-row-sub" });
		sub.createSpan({ text: plural(s.versions.length, "save") });
		this.wordChip(sub, s.basePos < 0 ? null : s.wordDelta, last.words);
		const outside = s.versions.find((v) => v.source !== "edit");
		const src = outside ? sourceLabel(outside) : null;
		if (src) sub.createSpan({ cls: `vh-src is-${outside?.source}`, text: src.text, attr: { "aria-label": src.tip } });
		if (multiDevice && last.device !== this.plugin.deviceId) sub.createSpan({ cls: "vh-device", text: last.deviceName });
		const toggle = row.createDiv({
			cls: "vh-expand clickable-icon",
			attr: { "aria-label": open ? "Hide individual saves" : "Show every save in this session" },
		});
		setIcon(toggle, "chevron-right");
		toggle.addEventListener("click", (e) => {
			e.stopPropagation();
			if (open) this.expanded.delete(s.key);
			else this.expanded.add(s.key);
			this.renderTimeline();
			this.markSelectedRow();
		});
		row.addEventListener("click", () => this.select(this.sessionSelection(s), { scroll: true }));
		row.addEventListener("contextmenu", (e) => this.versionMenu(e, last));
		if (open) {
			const kids = wrap.createDiv({ cls: "vh-session-children" });
			for (let i = s.versions.length - 1; i >= 0; i--) {
				this.renderVersionRow(kids, s.versions[i], s.versions[i].id, { compact: true });
			}
		}
	}

	private markSelectedRow(scrollIntoView = false): void {
		this.timelineEl.querySelectorAll(".vh-row.is-selected").forEach((r) => r.removeClass("is-selected"));
		if (!this.sel) return;
		const row = this.timelineEl.querySelector<HTMLElement>(`.vh-row[data-key="${CSS.escape(this.sel.key)}"]`);
		if (row) {
			row.addClass("is-selected");
			if (scrollIntoView) row.scrollIntoView({ block: "nearest" });
		}
	}

	private versionMenu(e: MouseEvent, v: TimelineVersion): void {
		e.preventDefault();
		const menu = new Menu();
		const exists = !!this.noteFile();
		if (!v.isLatest || !exists) {
			menu.addItem((i) =>
				i.setTitle(exists ? "Restore this version" : "Restore note from this version").setIcon("rotate-ccw").onClick(() => {
					this.select({ pos: v.pos, basePos: v.pos - 1, key: v.id });
					void this.restoreSelected();
				})
			);
		}
		menu.addItem((i) =>
			i.setTitle("Compare with now").setIcon("git-compare").onClick(() => {
				this.mode = "current";
				this.select({ pos: v.pos, basePos: v.pos - 1, key: v.id });
			})
		);
		menu.addItem((i) =>
			i.setTitle(v.name ? "Rename version…" : "Name this version…").setIcon("bookmark-plus").onClick(() => this.nameVersion(v))
		);
		if (v.name) menu.addItem((i) => i.setTitle("Remove name").setIcon("bookmark-minus").onClick(() => void this.setName(v, null)));
		menu.addSeparator();
		menu.addItem((i) => i.setTitle("Copy text").setIcon("copy").onClick(() => void this.copyVersion(v)));
		menu.addItem((i) => i.setTitle("Save as new note").setIcon("file-plus").onClick(() => void this.saveAsNewNote(v)));
		menu.showAtMouseEvent(e);
	}

	// ─────────────────────────── scrubber ───────────────────────────

	private updateScrubber(): void {
		const n = this.versions.length;
		this.scrubberEl.toggleClass("is-hidden", n < 2);
		if (!this.sel || n < 2) return;
		this.rangeEl.max = String(n - 1);
		this.rangeEl.value = String(this.sel.pos);
		this.rangeEl.style.setProperty("--vh-fill", `${(this.sel.pos / (n - 1)) * 100}%`);
		const v = this.versions[this.sel.pos];
		this.scrubLabel.empty();
		this.scrubLabel.createSpan({ cls: "vh-scrub-when", text: whenLabel(v.time) });
		this.scrubLabel.createSpan({ cls: "vh-scrub-count", text: `${formatCount(this.sel.pos + 1)} of ${formatCount(n)}` });
		this.ticksEl.empty();
		for (const x of this.versions) {
			if (!x.name) continue;
			const t = this.ticksEl.createDiv({ cls: "vh-tick", attr: { "aria-label": x.name } });
			t.style.left = `${(x.pos / (n - 1)) * 100}%`;
		}
	}

	private scrubTo(pos: number): void {
		cancelAnimationFrame(this.scrubFrame);
		this.scrubFrame = requestAnimationFrame(() => {
			const v = this.versions[pos];
			if (v) this.select({ pos, basePos: pos - 1, key: v.id }, { scroll: true });
		});
	}

	private step(dir: number): void {
		if (!this.sel) return;
		const pos = Math.min(this.versions.length - 1, Math.max(0, this.sel.pos + dir));
		if (pos === this.sel.pos && this.sel.basePos === pos - 1) return;
		this.select({ pos, basePos: pos - 1, key: this.versions[pos].id }, { scroll: true });
	}

	private onKey(e: KeyboardEvent): void {
		const t = e.target as HTMLElement;
		if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t.isContentEditable) return;
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "k" || e.key === "j") {
			const rows = Array.from(this.timelineEl.querySelectorAll<HTMLElement>(".vh-row"));
			const i = rows.findIndex((r) => r.hasClass("is-selected"));
			const up = e.key === "ArrowUp" || e.key === "k";
			const target = rows[i === -1 ? 0 : up ? i - 1 : i + 1];
			if (target) {
				target.click();
				target.scrollIntoView({ block: "nearest" });
			}
			e.preventDefault();
		} else if (e.key === "ArrowLeft") {
			this.step(-1);
			e.preventDefault();
		} else if (e.key === "ArrowRight") {
			this.step(1);
			e.preventDefault();
		} else if (e.key === "]") {
			this.moveChange(1);
			e.preventDefault();
		} else if (e.key === "[") {
			this.moveChange(-1);
			e.preventDefault();
		}
	}

	// ─────────────────────────── content ───────────────────────────

	private setMode(mode: ViewMode): void {
		if (this.mode === mode) return;
		this.mode = mode;
		void this.renderContent(true);
	}

	private setBanner(kind: "info" | "warn" | "hint" | null, text = "", icon?: string): void {
		this.bannerEl.empty();
		this.bannerEl.className = "vh-banner";
		if (!kind) return;
		this.bannerEl.addClass("is-visible", `is-${kind}`);
		setIcon(this.bannerEl.createSpan({ cls: "vh-banner-icon" }), icon ?? (kind === "warn" ? "alert-triangle" : kind === "hint" ? "mouse-pointer-click" : "info"));
		this.bannerEl.createSpan({ text });
	}

	private showEmpty(icon: string, title: string, text: string, offerSave: boolean): void {
		this.contentEl.addClass("is-empty");
		this.emptyEl.empty();
		this.timelineEl.empty();
		this.sideCountEl.setText("");
		this.subtitleEl.empty();
		const box = this.emptyEl.createDiv({ cls: "vh-empty-box" });
		setIcon(box.createDiv({ cls: "vh-empty-icon is-large" }), icon);
		box.createDiv({ cls: "vh-empty-title", text: title });
		box.createDiv({ cls: "vh-empty-text", text });
		if (offerSave && this.notePath) {
			const path = this.notePath;
			box.createEl("button", { cls: "mod-cta", text: "Save a version now" }).addEventListener("click", async () => {
				await this.plugin.tracker.capture(path, { source: "manual", force: true });
				void this.reload();
			});
		}
		this.restoreBtn.disabled = true;
		this.restoreBtn.setText("Restore this version");
	}

	private async readCurrent(): Promise<string | null> {
		return this.notePath ? this.plugin.readNote(this.notePath) : null;
	}

	private setStats(pieces: Piece[] | null, words?: number): void {
		this.statsEl.empty();
		if (pieces) {
			const s = diffStats(pieces);
			if (s.addedWords) this.statsEl.createSpan({ cls: "vh-stat is-plus", text: `+${formatCount(s.addedWords)} added` });
			if (s.removedWords) this.statsEl.createSpan({ cls: "vh-stat is-minus", text: `−${formatCount(s.removedWords)} removed` });
			if (!s.addedWords && !s.removedWords && s.changes) this.statsEl.createSpan({ cls: "vh-stat", text: "Spacing / formatting only" });
		} else if (words !== undefined) {
			this.statsEl.createSpan({ cls: "vh-stat", text: plural(words, "word") });
		}
	}

	private setNav(els: HTMLElement[]): void {
		this.changeEls = els;
		this.focusedChange = -1;
		this.navEl.toggleClass("is-hidden", els.length === 0);
		this.navLabel.setText(els.length ? plural(els.length, "change") : "");
		this.collapseBtn.toggleClass("is-hidden", els.length === 0);
		this.collapseBtn.toggleClass("is-active", this.collapse);
		setIcon(this.collapseBtn, this.collapse ? "unfold-vertical" : "fold-vertical");
		this.collapseBtn.setAttr("aria-label", this.collapse ? "Show the whole note" : "Only show the parts that changed");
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
		this.navLabel.setText(`${i + 1} of ${this.changeEls.length}`);
		if (scroll) el.scrollIntoView({ block: "center", behavior: "smooth" });
	}

	private async renderContent(scrollToFirstChange = true): Promise<void> {
		const token = ++this.renderToken;
		const sel = this.sel;
		const path = this.notePath;
		if (!sel || !path) return;
		const v = this.versions[sel.pos];
		if (!v) return;
		const store = this.plugin.store;
		for (const [mode, btn] of this.modeButtons) btn.toggleClass("is-active", mode === this.mode);

		const prevScroll = this.scrollerEl.scrollTop;
		const done = (pieces: Piece[] | null, words?: number) => {
			this.pieces = pieces;
			this.setStats(pieces, words);
		};

		let text: string;
		try {
			text = await store.getContent(v);
		} catch {
			if (token !== this.renderToken) return;
			this.resetDoc();
			this.setNav([]);
			done(null);
			this.setBanner("warn", "This version was damaged on disk (for example by an interrupted sync) and can't be shown. Other versions are not affected.");
			return;
		}
		if (token !== this.renderToken) return;
		this.shownText = text;

		if (this.mode === "preview") {
			this.resetDoc();
			this.setNav([]);
			done(null, v.words);
			this.setBanner(null);
			this.docEl.addClass("vh-preview", "markdown-rendered");
			const comp = new Component();
			comp.load();
			this.preview = comp;
			await MarkdownRenderer.render(this.app, text, this.docEl, path, comp);
			return;
		}

		let oldT: string;
		let newT: string;
		let revertable = false;
		if (this.mode === "changes") {
			const base = sel.basePos >= 0 ? this.versions[sel.basePos] : null;
			if (!base) {
				this.resetDoc();
				this.setNav([]);
				done(null, v.words);
				this.setBanner("info", "This is the first saved version of this note — there's nothing earlier to compare it with.");
				this.docEl.setText(text);
				return;
			}
			try {
				oldT = await store.getContent(base);
			} catch {
				if (token !== this.renderToken) return;
				this.resetDoc();
				this.setNav([]);
				done(null, v.words);
				this.setBanner("warn", "The version before this one is damaged, so its changes can't be highlighted. Here is the full text.");
				this.docEl.setText(text);
				return;
			}
			newT = text;
			const span = sel.pos - sel.basePos;
			if (span > 1) {
				this.setBanner("info", `Showing everything that changed across ${span} saves, from ${timeLabel(this.versions[sel.basePos + 1].time)} to ${timeLabel(v.time)}.`, "layers");
			} else {
				this.setBanner(null);
			}
		} else {
			const cur = await this.readCurrent();
			if (token !== this.renderToken) return;
			if (cur === null) {
				this.resetDoc();
				this.setNav([]);
				done(null, v.words);
				this.setBanner("warn", "This note has been deleted. Use “Restore note” to bring it back with this text.");
				this.docEl.setText(text);
				return;
			}
			if (cur === text) {
				this.resetDoc();
				this.setNav([]);
				done(null, v.words);
				this.setBanner("info", "This version is identical to the note as it is now.", "check-circle");
				this.docEl.setText(text);
				return;
			}
			oldT = text;
			newT = cur;
			revertable = true;
			this.setBanner("hint", "Green was added after this version, red was removed. Click any change to undo just that part.");
		}

		if (oldT === newT) {
			this.resetDoc();
			this.setNav([]);
			done(null, v.words);
			this.setBanner("info", v.name ? "The text didn't change here — this is a named snapshot of the note." : "The text didn't change in this version.", "check-circle");
			this.docEl.setText(newT);
			return;
		}
		const pieces = diffTexts(oldT, newT);
		if (token !== this.renderToken) return;
		this.resetDoc();
		done(pieces);
		const els = renderDiff(this.docEl, pieces, {
			collapse: this.collapse,
			onChangeClick: (e, h) => this.onChangeClick(e, h, revertable),
		});
		this.setNav(els);
		if (scrollToFirstChange && els.length) {
			this.focusChange(0, false);
			els[0].scrollIntoView({ block: "center" });
		} else {
			this.scrollerEl.scrollTop = prevScroll;
		}
	}

	private resetDoc(): void {
		this.preview?.unload();
		this.preview = null;
		this.docEl.empty();
		this.docEl.className = "vh-doc";
		this.changeEls = [];
	}

	private onChangeClick(evt: MouseEvent, hunk: Hunk, revertable: boolean): void {
		this.focusChange(hunk.index, false);
		const menu = new Menu();
		if (revertable && this.noteFile()) {
			const title = hunk.del && hunk.ins ? "Undo this change" : hunk.del ? "Put this text back" : "Remove this added text";
			menu.addItem((i) => i.setTitle(title).setIcon("undo-2").onClick(() => void this.revertChange(hunk.index)));
		}
		if (hunk.del.trim()) menu.addItem((i) => i.setTitle("Copy removed text").setIcon("copy").onClick(() => void this.copy(hunk.del)));
		if (hunk.ins.trim()) menu.addItem((i) => i.setTitle("Copy added text").setIcon("copy").onClick(() => void this.copy(hunk.ins)));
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
			undoNotice("Change undone. The text from before is saved in history.", () =>
				this.plugin.tracker.restoreContent(path, before, "Brought back an undone change")
			);
		} catch (e) {
			new Notice(e instanceof Error ? e.message : String(e));
		}
		await this.reload();
		void this.renderContent(false);
	}

	// ─────────────────────────── actions ───────────────────────────

	private selected(): TimelineVersion | null {
		return this.sel ? this.versions[this.sel.pos] ?? null : null;
	}

	private async restoreSelected(): Promise<void> {
		const v = this.selected();
		const path = this.notePath;
		if (!v || !path) return;
		let text: string;
		try {
			text = await this.plugin.store.getContent(v);
		} catch {
			new Notice("This version is damaged and can't be restored. Try a neighbouring version.");
			return;
		}
		const label = `Restored the version from ${whenLabel(v.time)}`;
		try {
			if (!this.noteFile()) {
				const file = await this.plugin.tracker.recreate(path, text, label);
				new Notice(`“${file.basename}” is back.`);
				if (file.path !== path) {
					await this.plugin.openHistory(file.path);
				} else {
					this.followLatest = true;
					await this.reload();
				}
				return;
			}
			const res = await this.plugin.tracker.restoreContent(path, text, label);
			if (!res.changed) {
				new Notice("The note already matches this version.");
				return;
			}
			undoNotice(`${label}. Your previous text is saved in history.`, () =>
				this.plugin.tracker.restoreContent(path, res.before, "Undid a restore")
			);
			this.followLatest = true;
			this.sel = null;
			await this.reload();
		} catch (e) {
			new Notice(`Couldn't restore: ${e instanceof Error ? e.message : e}`);
		}
	}

	private async copy(text: string): Promise<void> {
		await navigator.clipboard.writeText(text);
		new Notice("Copied to clipboard.");
	}

	private async copyVersion(v: TimelineVersion): Promise<void> {
		try {
			await this.copy(await this.plugin.store.getContent(v));
		} catch {
			new Notice("This version is damaged and can't be copied.");
		}
	}

	private async copySelected(): Promise<void> {
		const v = this.selected();
		if (v) await this.copyVersion(v);
	}

	private nameSelected(): void {
		const v = this.selected();
		if (v) this.nameVersion(v);
	}

	private nameVersion(v: TimelineVersion): void {
		new TextPromptModal(this.app, {
			title: v.name ? "Rename version" : "Name this version",
			description: `Named versions are easy to find later — they're marked with a star. (${whenLabel(v.time)})`,
			placeholder: "e.g. First draft, Sent to editor…",
			value: v.name ?? "",
			cta: "Save name",
			onSubmit: (name) => void this.setName(v, name || null),
		}).open();
	}

	private async setName(v: TimelineVersion, name: string | null): Promise<void> {
		if (!this.notePath) return;
		try {
			await this.plugin.tracker.setLabel(this.notePath, v, name);
			await this.reload();
		} catch (e) {
			new Notice(`Couldn't save the name: ${e instanceof Error ? e.message : e}`);
		}
	}

	private async saveAsNewNote(v: TimelineVersion | null = this.selected()): Promise<void> {
		const path = this.notePath;
		if (!v || !path) return;
		let text: string;
		try {
			text = await this.plugin.store.getContent(v);
		} catch {
			new Notice("This version is damaged and can't be copied.");
			return;
		}
		const dot = path.lastIndexOf(".");
		const stem = dot > path.lastIndexOf("/") ? path.slice(0, dot) : path;
		const ext = dot > path.lastIndexOf("/") ? path.slice(dot) : ".md";
		let target = `${stem} (${fileStamp(v.time)})${ext}`;
		for (let n = 2; this.app.vault.getAbstractFileByPath(target); n++) target = `${stem} (${fileStamp(v.time)}) ${n}${ext}`;
		const folder = target.includes("/") ? target.slice(0, target.lastIndexOf("/")) : "";
		if (folder && !this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
		const file = await this.app.vault.create(target, text);
		await this.app.workspace.getLeaf("tab").openFile(file);
		new Notice(`Saved as “${file.basename}”.`);
	}

	private async openNote(): Promise<void> {
		const file = this.noteFile();
		if (!file) {
			new Notice("This note has been deleted. Use “Restore note” to bring it back.");
			return;
		}
		const existing = this.app.workspace
			.getLeavesOfType("markdown")
			.find((l) => l.view instanceof MarkdownView && l.view.file?.path === file.path);
		if (existing) this.app.workspace.setActiveLeaf(existing, { focus: true });
		else await this.app.workspace.getLeaf("tab").openFile(file);
	}
}
