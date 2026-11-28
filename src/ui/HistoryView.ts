import { Component, ItemView, MarkdownRenderer, MarkdownView, Menu, Notice, TFile, ViewStateResult, WorkspaceLeaf, debounce } from "obsidian";
import type VersionHistoryPlugin from "../main";
import type { ViewMode } from "../settings";
import type { NoteHistory } from "../core/store";
import { Branch, DayGroup, SessionItem, TimelineItem, TimelineVersion, buildTimeline, buildVersions } from "../core/timeline";
import { Hunk, Piece, diffStats, diffTexts, newText, revertHunk } from "../core/textdiff";
import { renderDiff } from "./diffRender";
import { TextPromptModal, undoNotice } from "./modals";
import { TimeTravel, TravelCard, TravelRemoved } from "./TimeTravel";
import { scanRemovedPassages } from "../core/removed";
import { icon as setIcon } from "./icons";
import { dayLabel, fileStamp, formatCount, plural, timeLabel, whenLabel } from "../time";
import { localDayKey } from "../core/store";

export const VIEW_TYPE_HISTORY = "autosave-version-history";

interface RemovedEntry {
	key: string;
	/** visible position of the version that held its fullest form (-1: never saved) */
	fromPos: number;
	unsaved: boolean;
	/** visible position where it was removed */
	atPos: number;
	text: string;
	words: number;
	time: number;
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
	private branches: Branch[] = [];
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
	private travel: TimeTravel | null = null;
	private removed: RemovedEntry[] = [];
	private passage: RemovedEntry | null = null;
	private showDeleted = false;
	private scanToken = 0;
	private resizeObserver: ResizeObserver | null = null;

	private titleEl!: HTMLElement;
	private subtitleEl!: HTMLElement;
	private travelBtn!: HTMLButtonElement;
	private restoreBtn!: HTMLButtonElement;
	private modeButtons = new Map<ViewMode, HTMLElement>();
	private statsEl!: HTMLElement;
	private navEl!: HTMLElement;
	private navLabel!: HTMLElement;
	private scrollerEl!: HTMLElement;
	private captionEl!: HTMLElement;
	private docEl!: HTMLElement;
	private emptyEl!: HTMLElement;
	private listEl!: HTMLElement;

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
		return `History: ${this.noteName()}`;
	}

	private noteName(): string {
		const p = this.notePath ?? "";
		return (p.split("/").pop() ?? p).replace(/\.md$/i, "");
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
			this.closeTravel(false);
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
		this.resizeObserver?.disconnect();
		this.preview?.unload();
		this.preview = null;
		this.travel?.destroy();
		this.travel = null;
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

		const header = root.createDiv({ cls: "vh-header" });
		const titles = header.createDiv({ cls: "vh-titles" });
		this.titleEl = titles.createDiv({ cls: "vh-title" });
		this.subtitleEl = titles.createDiv({ cls: "vh-subtitle" });
		const actions = header.createDiv({ cls: "vh-actions" });
		this.travelBtn = actions.createEl("button", { cls: "vh-travel-btn", attr: { "aria-label": "Fly through your versions" } });
		setIcon(this.travelBtn.createSpan({ cls: "vh-btn-icon" }), "gallery-vertical-end");
		this.travelBtn.createSpan({ text: "Time Travel" });
		this.travelBtn.addEventListener("click", () => this.openTravel());
		this.restoreBtn = actions.createEl("button", { cls: "mod-cta", text: "Restore" });
		this.restoreBtn.addEventListener("click", () => void this.restoreSelected());
		this.iconButton(actions, "more-horizontal", "More", (e) => this.moreMenu(e));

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

		this.scrollerEl = main.createDiv({ cls: "vh-scroller" });
		this.captionEl = this.scrollerEl.createDiv({ cls: "vh-caption" });
		this.docEl = this.scrollerEl.createDiv({ cls: "vh-doc" });
		this.emptyEl = main.createDiv({ cls: "vh-empty" });

		const side = body.createDiv({ cls: "vh-side" });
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
			this.renderTitle();
			this.showEmpty("Couldn't read this note's history", e instanceof Error ? e.message : String(e), false);
			return;
		}
		if (token !== this.loadToken || path !== this.notePath) return;
		this.history = h;
		const tl = buildVersions(h.versions);
		this.versions = tl.versions;
		this.branches = tl.branches;
		this.days = buildTimeline(this.versions, this.plugin.settings.sessionGapMinutes * 60_000);
		this.renderTitle();
		this.renderList();
		this.restoreSelection();
		this.travel?.update(this.travelCards(), this.travelRemoved());
		void this.scanRemovals();
	}

	/** Find passages you wrote and later deleted (not typos), so they can be seen and put back. */
	private async scanRemovals(): Promise<void> {
		const token = ++this.scanToken;
		const store = this.plugin.store;
		const vs = this.versions.filter((v) => !v.damaged);
		const latest = this.versions[this.versions.length - 1];
		if (!latest) return;
		let finalText: string;
		try {
			finalText = (await this.plugin.readNote(this.notePath ?? "")) ?? (await store.getContent(latest));
		} catch {
			return;
		}
		const found = await scanRemovedPassages(
			vs.map((v) => ({ pos: v.pos, parent: v.parent, hasTyping: !!v.typing })),
			(p) => store.getContent(this.versions[p]),
			(p) => store.getTyping(this.versions[p]),
			{
				finalText,
				pause: async () => {
					await new Promise((r) => window.setTimeout(r, 0));
					return token === this.scanToken;
				},
			}
		);
		if (token !== this.scanToken) return;
		const out: RemovedEntry[] = found.map((f) => ({
			key: `${this.versions[f.atPos].id}#${f.text.slice(0, 32)}`,
			fromPos: f.fromPos,
			atPos: f.atPos,
			unsaved: f.unsaved,
			text: f.text,
			words: f.words,
			time: this.versions[f.atPos].time,
		}));
		const changed = out.map((x) => x.key).join() !== this.removed.map((x) => x.key).join();
		this.removed = out;
		if (changed) {
			this.renderList();
			this.markSelected();
			this.travel?.update(this.travelCards(), this.travelRemoved());
		}
	}

	private travelRemoved(): TravelRemoved[] {
		const cards = this.travelCards();
		const cardOf = new Map<number, number>();
		cards.forEach((c, i) => c.versions.forEach((v) => cardOf.set(v.pos, i)));
		return this.removed
			.filter((r) => cardOf.has(r.atPos))
			.map((r) => ({ key: r.key, card: cardOf.get(r.atPos)!, text: r.text, words: r.words, title: whenLabel(r.time) }))
			.reverse();
	}

	/** Show a removed passage on its own, ready to put back. */
	private showRemoved(r: RemovedEntry): void {
		this.passage = r;
		this.renderToken++;
		this.resetDoc();
		this.setNav([]);
		this.setStats(null);
		for (const btn of this.modeButtons.values()) btn.removeClass("is-active");
		this.setCaption(
			r.unsaved
				? `Written and removed before ${timeLabel(r.time)} — it was never in a saved version, but the typing record kept it`
				: `In the version from ${whenLabel(this.versions[r.fromPos].time)} · removed by ${timeLabel(r.time)}`
		);
		this.subtitleEl.setText(`Removed passage  ·  ${plural(r.words, "word")}`);
		this.restoreBtn.addClass("is-hidden");
		const box = this.docEl.createDiv({ cls: "vh-passage" });
		box.createDiv({ cls: "vh-passage-text", text: r.text });
		const actions = box.createDiv({ cls: "vh-passage-actions" });
		if (this.noteFile()) actions.createEl("button", { cls: "mod-cta", text: "Put back" }).addEventListener("click", () => void this.putBack(r));
		actions.createEl("button", { text: "Copy" }).addEventListener("click", () => void this.copy(r.text));
		if (r.fromPos >= 0 && this.canRestore(this.versions[r.fromPos])) {
			actions.createEl("button", { text: "Restore the version with it" }).addEventListener("click", () => {
				const v = this.versions[r.fromPos];
				this.select({ pos: v.pos, basePos: v.parent, key: v.id }, { render: false });
				void this.restoreSelected();
			});
		}
		this.scrollerEl.scrollTop = 0;
	}

	/** Put a removed passage back where it was, keeping everything written since. */
	private async putBack(r: { fromPos: number; atPos: number; text: string }): Promise<void> {
		const path = this.notePath;
		if (!path || !this.noteFile()) return;
		try {
			const cur = await this.plugin.readNote(path);
			if (cur === null) return;
			if (cur.includes(r.text)) {
				new Notice("That passage is already in the note.");
				return;
			}
			if (r.fromPos < 0) {
				// never saved in place: add it as its own paragraph at the end
				const next = cur.replace(/\s*$/, "") + "\n\n" + r.text + "\n";
				const prev = await this.plugin.tracker.applyEdit(path, cur, next, "Put back a removed passage");
				undoNotice("Passage added to the end of the note.", () => this.plugin.tracker.restoreContent(path, prev, "Took a passage out again"));
				await this.reload();
				return;
			}
			const before = await this.plugin.store.getContent(this.versions[r.fromPos]);
			const pieces = diffTexts(before, cur);
			const probe = r.text.slice(0, 40);
			let idx = -1;
			let h = -1;
			let inHunk = false;
			for (const p of pieces) {
				if (p.type === "eq") {
					inHunk = false;
					continue;
				}
				if (!inHunk) {
					inHunk = true;
					h++;
				}
				if (p.type === "del" && p.text.includes(probe)) idx = h;
			}
			if (idx < 0) {
				await navigator.clipboard.writeText(r.text);
				new Notice("Couldn't find where it went, so it was copied to the clipboard instead.");
				return;
			}
			const prev = await this.plugin.tracker.applyEdit(path, cur, revertHunk(pieces, idx), "Put back a removed passage");
			undoNotice("Passage put back.", () => this.plugin.tracker.restoreContent(path, prev, "Took a passage out again"));
			await this.reload();
		} catch (e) {
			new Notice(e instanceof Error ? e.message : String(e));
		}
	}

	private items(): TimelineItem[] {
		return this.days.flatMap((d) => d.items);
	}

	private itemSelection(item: TimelineItem): Selection {
		if (item.kind === "named") return { pos: item.version.pos, basePos: item.version.parent, key: item.key };
		const last = item.versions[item.versions.length - 1];
		return { pos: last.pos, basePos: item.basePos, key: item.key };
	}

	private findSelection(key: string): Selection | null {
		for (const item of this.items()) if (item.key === key) return this.itemSelection(item);
		const v = this.versions.find((x) => x.id === key);
		return v ? { pos: v.pos, basePos: v.parent, key } : null;
	}

	private restoreSelection(): void {
		if (!this.versions.length) {
			this.sel = null;
			const exists = !!this.noteFile();
			this.showEmpty(
				"No versions yet",
				exists ? "Versions are saved automatically as you write." : "There is no saved history for this note.",
				exists
			);
			return;
		}
		this.contentEl.removeClass("is-empty");
		const prev = this.sel;
		let next: Selection | null = null;
		if (prev && !this.followLatest) next = this.findSelection(prev.key);
		if (!next) {
			const first = this.items()[0];
			next = first ? this.itemSelection(first) : null;
		}
		if (!next) return;
		const changed = !prev || prev.key !== next.key || prev.pos !== next.pos || prev.basePos !== next.basePos;
		if (this.passage) {
			this.sel = next;
			return;
		}
		this.select(next, { render: changed || this.mode === "current", fresh: changed && !prev });
	}

	private select(sel: Selection, opts: { render?: boolean; fresh?: boolean } = {}): void {
		this.sel = sel;
		this.passage = null;
		this.followLatest = sel.pos === this.versions.length - 1;
		for (const item of this.items()) {
			if (item.kind === "session" && item.key !== sel.key && item.versions.some((x) => x.id === sel.key) && !this.expanded.has(item.key)) {
				this.expanded.add(item.key);
				this.renderList();
			}
		}
		this.markSelected(true);
		this.renderSubtitle();
		this.restoreBtn.toggleClass("is-hidden", !this.canRestore(this.versions[sel.pos]));
		if (opts.render !== false) void this.renderContent(opts.fresh !== false, true);
	}

	private canRestore(v: TimelineVersion | undefined): boolean {
		return !!v && (!v.isLatest || !this.noteFile());
	}

	// ─────────────────────────── header ───────────────────────────

	private renderTitle(): void {
		this.titleEl.empty();
		this.titleEl.createSpan({ text: this.noteName() });
		if (!this.noteFile()) this.titleEl.createSpan({ cls: "vh-tag", text: "Deleted" });
	}

	private renderSubtitle(): void {
		this.subtitleEl.empty();
		const v = this.sel ? this.versions[this.sel.pos] : null;
		if (!v) return;
		const parts = [v.isLatest && this.noteFile() ? "Current version" : whenLabel(v.time), plural(v.words, "word")];
		if (v.name) parts.unshift(v.name);
		if ((this.history?.devices.length ?? 0) > 1 && v.device !== this.plugin.deviceId) parts.push(v.deviceName);
		this.subtitleEl.setText(parts.join("  ·  "));
	}

	private moreMenu(e: MouseEvent): void {
		const v = this.sel ? this.versions[this.sel.pos] : null;
		const menu = new Menu();
		if (v) {
			menu.addItem((i) => i.setTitle(v.name ? "Rename version…" : "Name this version…").setIcon("bookmark").onClick(() => this.nameVersion(v)));
			menu.addItem((i) => i.setTitle("Copy text").setIcon("copy").onClick(() => void this.copyVersion(v)));
			menu.addItem((i) => i.setTitle("Save as new note").setIcon("file-plus").onClick(() => void this.saveAsNewNote(v)));
		}
		menu.addItem((i) => i.setTitle("Open note").setIcon("file-text").onClick(() => void this.openNote()));
		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle("Hide unchanged text")
				.setChecked(this.collapse)
				.onClick(() => {
					this.collapse = !this.collapse;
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
		menu.showAtMouseEvent(e);
	}

	// ─────────────────────────── version list ───────────────────────────

	private secondary(v: TimelineVersion): string | null {
		if (v.damaged) return "Damaged";
		switch (v.source) {
			case "external":
				return v.device !== this.plugin.deviceId ? `Synced from ${v.deviceName}` : "Changed outside Obsidian";
			case "baseline":
				return "Original";
			case "restore":
				return "Restored";
			default:
				return null;
		}
	}

	private wordText(delta: number | null, total: number): string {
		if (delta === null) return plural(total, "word");
		if (delta > 0) return `+${formatCount(delta)} ${delta === 1 ? "word" : "words"}`;
		if (delta < 0) return `−${formatCount(-delta)} ${delta === -1 ? "word" : "words"}`;
		return "Edited";
	}

	/** Which branch lines pass through each row of the list (only when there are branches). */
	private laneLayout(rows: TimelineItem[]): Map<string, { lanes: number[]; own: number; start: boolean; end: boolean; join: number | null }> | null {
		if (this.branches.length < 2) return null;
		const rowOf = new Map<number, number>();
		rows.forEach((item, r) => {
			for (const v of item.kind === "named" ? [item.version] : item.versions) rowOf.set(v.pos, r);
		});
		const spans: { lane: number; top: number; bottom: number; join: number | null; fork: boolean }[] = [];
		for (const b of this.branches) {
			const rs = b.versions.map((p) => rowOf.get(p)).filter((r): r is number => r !== undefined);
			if (!rs.length) continue;
			const top = Math.min(...rs);
			let bottom = Math.max(...rs);
			let join: number | null = null;
			if (b.from >= 0 && rowOf.has(b.from)) {
				join = rowOf.get(b.from)!;
				bottom = Math.max(bottom, join);
			}
			spans.push({ lane: b.lane, top, bottom, join, fork: !b.isCurrent });
		}
		const out = new Map<string, { lanes: number[]; own: number; start: boolean; end: boolean; join: number | null }>();
		rows.forEach((item, r) => {
			const lanes: number[] = [];
			let join: number | null = null;
			for (const sp of spans) {
				if (r < sp.top || r > sp.bottom) continue;
				if (sp.join === r && sp.lane !== item.lane) join = sp.lane;
				else lanes.push(sp.lane);
			}
			const mine = spans.find((sp) => sp.lane === item.lane && r >= sp.top && r <= sp.bottom);
			out.set(item.key, {
				lanes: [...new Set(lanes)],
				own: item.lane,
				start: !!mine && mine.top === r,
				end: !!mine && mine.bottom === r && mine.join === null,
				join,
			});
		});
		return out;
	}

	private drawLanes(row: HTMLElement, info: { lanes: number[]; own: number; start: boolean; end: boolean; join: number | null }, dot = true): void {
		const g = row.createDiv({ cls: "vh-lanes" });
		const x = (l: number) => 7 + l * 11;
		for (const l of info.lanes) {
			const line = g.createDiv({ cls: l > 0 ? "vh-lane is-fork" : "vh-lane" });
			line.style.left = `${x(l)}px`;
			if (dot && l === info.own && info.start) line.addClass("is-start");
			if (dot && l === info.own && info.end) line.addClass("is-end");
		}
		if (info.join !== null) {
			const elbow = g.createDiv({ cls: "vh-lane-join" });
			elbow.style.left = `${x(info.own)}px`;
			elbow.style.width = `${x(info.join) - x(info.own)}px`;
		}
		if (dot) {
			const d = g.createDiv({ cls: info.own > 0 ? "vh-lane-dot is-fork" : "vh-lane-dot" });
			d.style.left = `${x(info.own)}px`;
		}
	}

	private renderList(): void {
		const el = this.listEl;
		el.empty();
		const multi = (this.history?.devices.length ?? 0) > 1;
		const visible: TimelineItem[] = [];
		for (const day of this.days) for (const i of day.items) if (!this.namedOnly || i.kind === "named") visible.push(i);
		if (this.removed.length || this.showDeleted) {
			const t = el.createDiv({ cls: "vh-list-toggle", attr: { role: "button" } });
			setIcon(t.createSpan({ cls: "vh-list-toggle-icon" }), this.showDeleted ? "arrow-left" : "layers");
			t.createSpan({ text: this.showDeleted ? "Versions" : `Deleted passages · ${this.removed.length}` });
			t.addEventListener("click", () => {
				this.showDeleted = !this.showDeleted;
				this.renderList();
				this.markSelected();
			});
		}
		if (this.showDeleted) {
			this.renderDeletedList(el);
			return;
		}
		const lanes = this.laneLayout(visible);
		const maxLane = this.branches.reduce((m, b) => Math.max(m, b.lane), 0);
		el.toggleClass("has-lanes", !!lanes);
		el.style.setProperty("--vh-lanes-w", `${14 + maxLane * 11}px`);
		let any = false;
		for (const day of this.days) {
			const items = this.namedOnly ? day.items.filter((i) => i.kind === "named") : day.items;
			if (!items.length) continue;
			any = true;
			const group = el.createDiv({ cls: "vh-group" });
			group.createDiv({ cls: "vh-group-title", text: dayLabel(day.day) });
			for (const item of items) {
				const before = group.childElementCount;
				if (item.kind === "named") this.renderRow(group, item.version, item.key, { named: true, multi });
				else if (item.versions.length === 1) this.renderRow(group, item.versions[0], item.key, { multi });
				else this.renderSession(group, item, multi);
				const info = lanes?.get(item.key);
				if (info) {
					const added = Array.from(group.children).slice(before) as HTMLElement[];
					added.forEach((node, i) => this.drawLanes(node, i === 0 ? info : { ...info, start: false, end: false, join: null }, i === 0));
				}
			}
		}
		if (!any && this.versions.length) {
			el.createDiv({ cls: "vh-list-empty", text: "No named versions yet. Name one from the ⋯ menu." });
		}
	}

	private renderRow(
		parent: HTMLElement,
		v: TimelineVersion,
		key: string,
		opts: { named?: boolean; child?: boolean; multi?: boolean }
	): void {
		const row = parent.createDiv({ cls: "vh-item", attr: { "data-key": key, role: "option", tabindex: "-1" } });
		if (opts.child) row.addClass("is-child");
		if (v.damaged) row.addClass("is-damaged");
		const gutter = row.createDiv({ cls: "vh-gutter" });
		if (opts.named) setIcon(gutter, "bookmark");
		const text = row.createDiv({ cls: "vh-item-text" });
		const title = text.createDiv({ cls: "vh-item-title" });
		const meta = text.createDiv({ cls: "vh-item-meta" });
		if (opts.child) {
			title.setText(timeLabel(v.time, true));
			meta.setText(v.unchanged ? "No changes" : this.wordText(v.wordDelta, v.words));
		} else {
			title.setText(opts.named ? v.name ?? "" : timeLabel(v.time));
			const bits: string[] = [];
			if (opts.named) bits.push(timeLabel(v.time));
			if (v.isLatest) bits.push("Current");
			if (v.source === "restore" && v.parent >= 0 && v.parent !== v.pos - 1) {
				bits.push(`Restored from ${timeLabel(this.versions[v.parent].time)}`);
			} else {
				bits.push(v.unchanged ? "No changes" : this.wordText(v.pos === 0 ? null : v.wordDelta, v.words));
				const s = this.secondary(v);
				if (s) bits.push(s);
			}
			if (!this.branches[v.branch]?.isCurrent) bits.push("Branch");
			if (opts.multi && v.device !== this.plugin.deviceId && v.source !== "external") bits.push(v.deviceName);
			meta.setText(bits.join(" · "));
		}
		row.addEventListener("click", () => this.select({ pos: v.pos, basePos: v.parent, key }));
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
		});
		const text = row.createDiv({ cls: "vh-item-text" });
		const a = timeLabel(s.start);
		const b = timeLabel(s.end);
		text.createDiv({ cls: "vh-item-title", text: a === b ? a : `${a} – ${b}` });
		const bits: string[] = [];
		if (last.isLatest) bits.push("Current");
		bits.push(this.wordText(s.basePos < 0 ? null : s.wordDelta, last.words));
		bits.push(plural(s.versions.length, "save"));
		if (!this.branches[last.branch]?.isCurrent) bits.push("Branch");
		if (multi && last.device !== this.plugin.deviceId) bits.push(last.deviceName);
		text.createDiv({ cls: "vh-item-meta", text: bits.join(" · ") });
		row.addEventListener("click", () => this.select(this.itemSelection(s)));
		row.addEventListener("contextmenu", (e) => this.versionMenu(e, last));
		if (open) {
			const kids = parent.createDiv({ cls: "vh-children" });
			for (let i = s.versions.length - 1; i >= 0; i--) this.renderRow(kids, s.versions[i], s.versions[i].id, { child: true });
		}
	}

	/** Everything you wrote and later deleted, newest first, grouped by day. */
	private renderDeletedList(el: HTMLElement): void {
		if (!this.removed.length) {
			el.createDiv({ cls: "vh-list-empty", text: "Nothing you've written has been deleted." });
			return;
		}
		let day = "";
		let group: HTMLElement | null = null;
		for (const r of [...this.removed].reverse()) {
			const d = dayLabel(localDayKey(r.time));
			if (d !== day || !group) {
				day = d;
				group = el.createDiv({ cls: "vh-group" });
				group.createDiv({ cls: "vh-group-title", text: d });
			}
			this.renderRemovedRow(group, r);
		}
	}

	private renderRemovedRow(parent: HTMLElement, r: RemovedEntry): void {
		const row = parent.createDiv({ cls: "vh-item vh-removed", attr: { "data-key": r.key, role: "option", tabindex: "-1" } });
		setIcon(row.createDiv({ cls: "vh-gutter" }), "corner-down-right");
		const text = row.createDiv({ cls: "vh-item-text" });
		const snippet = r.text.replace(/\s+/g, " ");
		text.createDiv({ cls: "vh-item-title vh-removed-text", text: `“${snippet.length > 70 ? snippet.slice(0, 70) + "…" : snippet}”` });
		text.createDiv({ cls: "vh-item-meta", text: `${r.unsaved ? "Typed and removed" : "Removed"} · ${timeLabel(r.time)} · ${plural(r.words, "word")}` });
		row.addEventListener("click", () => {
			this.showRemoved(r);
			this.listEl.querySelectorAll(".vh-item.is-selected").forEach((x) => x.removeClass("is-selected"));
			row.addClass("is-selected");
		});
		row.addEventListener("contextmenu", (e) => {
			e.preventDefault();
			const menu = new Menu();
			if (this.noteFile()) menu.addItem((i) => i.setTitle("Put back into the note").setIcon("undo-2").onClick(() => void this.putBack(r)));
			menu.addItem((i) => i.setTitle("Copy passage").setIcon("copy").onClick(() => void this.copy(r.text)));
			menu.showAtMouseEvent(e);
		});
	}

	private markSelected(scroll = false): void {
		this.listEl.querySelectorAll(".vh-item.is-selected").forEach((r) => r.removeClass("is-selected"));
		if (!this.sel) return;
		const row = this.listEl.querySelector<HTMLElement>(`.vh-item[data-key="${CSS.escape(this.sel.key)}"]`);
		if (!row) return;
		row.addClass("is-selected");
		if (scroll) row.scrollIntoView({ block: "nearest" });
	}

	private versionMenu(e: MouseEvent, v: TimelineVersion): void {
		e.preventDefault();
		const menu = new Menu();
		if (this.canRestore(v)) {
			menu.addItem((i) =>
				i.setTitle("Restore").setIcon("rotate-ccw").onClick(() => {
					this.select({ pos: v.pos, basePos: v.parent, key: v.id });
					void this.restoreSelected();
				})
			);
		}
		menu.addItem((i) =>
			i.setTitle("Compare with current").setIcon("git-compare").onClick(() => {
				this.mode = "current";
				this.select({ pos: v.pos, basePos: v.parent, key: v.id });
			})
		);
		menu.addItem((i) => i.setTitle(v.name ? "Rename version…" : "Name this version…").setIcon("bookmark").onClick(() => this.nameVersion(v)));
		if (v.name) menu.addItem((i) => i.setTitle("Remove name").setIcon("bookmark-minus").onClick(() => void this.setName(v, null)));
		menu.addSeparator();
		menu.addItem((i) => i.setTitle("Copy text").setIcon("copy").onClick(() => void this.copyVersion(v)));
		menu.addItem((i) => i.setTitle("Save as new note").setIcon("file-plus").onClick(() => void this.saveAsNewNote(v)));
		menu.showAtMouseEvent(e);
	}

	// ─────────────────────────── keyboard ───────────────────────────

	private step(dir: number): void {
		if (!this.sel) return;
		const pos = Math.min(this.versions.length - 1, Math.max(0, this.sel.pos + dir));
		const v = this.versions[pos];
		if (pos === this.sel.pos && this.sel.basePos === v.parent) return;
		this.select({ pos, basePos: v.parent, key: v.id });
	}

	private onKey(e: KeyboardEvent): void {
		if (this.travel) return;
		const t = e.target as HTMLElement;
		if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t.isContentEditable) return;
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		if (e.key === "ArrowUp" || e.key === "ArrowDown") {
			const rows = Array.from(this.listEl.querySelectorAll<HTMLElement>(".vh-item"));
			const i = rows.findIndex((r) => r.hasClass("is-selected"));
			const target = rows[i === -1 ? 0 : e.key === "ArrowUp" ? i - 1 : i + 1];
			target?.click();
			target?.scrollIntoView({ block: "nearest" });
			e.preventDefault();
		} else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
			this.step(e.key === "ArrowLeft" ? -1 : 1);
			e.preventDefault();
		} else if (e.key === "]" || e.key === "[") {
			this.moveChange(e.key === "]" ? 1 : -1);
			e.preventDefault();
		} else if (e.key === "t" && this.versions.length) {
			this.openTravel();
			e.preventDefault();
		}
	}

	// ─────────────────────────── time travel ───────────────────────────

	private travelCards(): TravelCard[] {
		const items = this.items().slice().reverse(); // oldest → newest
		const cardOf = new Map<number, number>();
		items.forEach((item, i) => {
			for (const v of item.kind === "named" ? [item.version] : item.versions) cardOf.set(v.pos, i);
		});
		return items.map((item) => {
			const versions = item.kind === "named" ? [item.version] : item.versions;
			const first = versions[0];
			const last = versions[versions.length - 1];
			const before = first.parent >= 0 ? this.versions[first.parent] : null;
			const day = localDayKey(last.time);
			const a = timeLabel(first.time);
			const b = timeLabel(last.time);
			const short = versions.length > 1 && a !== b ? `${a} – ${b}` : b;
			const title = versions.length > 1 && a !== b ? `${whenLabel(first.time).replace(/ at .*/, "")}, ${a} – ${b}` : whenLabel(last.time);
			const bits: string[] = [];
			if (item.kind === "named") bits.push(item.version.name ?? "");
			const delta = before ? last.words - before.words : null;
			if (last.source === "restore" && before && versions.length === 1) bits.push(`Restored from ${timeLabel(before.time)}`);
			else bits.push(last.unchanged && versions.length === 1 ? "No changes" : this.wordText(delta, last.words));
			if (versions.length > 1) bits.push(plural(versions.length, "save"));
			const s = last.source === "restore" ? null : this.secondary(last);
			if (s) bits.push(s);
			return {
				key: item.key,
				versions,
				before,
				parentCard: before ? cardOf.get(before.pos) ?? -1 : -1,
				title,
				short,
				meta: bits.join("  ·  "),
				dayLabel: dayLabel(day),
				lane: last.lane,
				isFork: !this.branches[last.branch]?.isCurrent,
				isLatest: last.isLatest,
			};
		});
	}

	private openTravel(): void {
		if (this.travel || !this.versions.length) return;
		const cards = this.travelCards();
		let index = cards.length - 1;
		if (this.sel) {
			const key = this.sel.key;
			const pos = this.sel.pos;
			const byKey = cards.findIndex((c) => c.key === key);
			index = byKey >= 0 ? byKey : cards.findIndex((c) => c.versions.some((v) => v.pos === pos));
			if (index < 0) index = cards.length - 1;
		}
		this.contentEl.addClass("is-traveling");
		let restoring = false;
		const settings = this.plugin.settings;
		const persist = () => void this.plugin.saveSettings();
		this.travel = new TimeTravel(this.contentEl, {
			noteName: this.noteName(),
			speed: () => settings.replaySpeed,
			setSpeed: (n) => {
				settings.replaySpeed = n;
				persist();
			},
			skipPauses: () => settings.skipPauses,
			setSkipPauses: (b) => {
				settings.skipPauses = b;
				persist();
			},
			motion: () => settings.travelMotion,
			setMotion: (m) => {
				settings.travelMotion = m;
				persist();
			},
			onPutBack: (r) => {
				const entry = this.removed.find((x) => x.key === r.key);
				if (entry) void this.putBack(entry);
			},
			onCopy: (t) => void this.copy(t),
			getContent: (v) => this.plugin.store.getContent(v),
			getTyping: (v) => this.plugin.store.getTyping(v),
			replayMode: () => this.plugin.settings.replay,
			canRestore: (c) => this.canRestore(c.versions[c.versions.length - 1]),
			onRestore: (c) => {
				const last = c.versions[c.versions.length - 1];
				restoring = true;
				this.closeTravel(true, c);
				this.select({ pos: last.pos, basePos: last.parent, key: c.key }, { render: false });
				void this.restoreSelected();
			},
			onClose: (c) => {
				this.travel = null;
				this.contentEl.removeClass("is-traveling");
				if (c && !restoring) {
					const sel = this.findSelection(c.key);
					if (sel) this.select(sel);
				}
				this.contentEl.focus({ preventScroll: true });
			},
		});
		this.travel.open(cards, this.travelRemoved(), index);
	}

	private closeTravel(animate: boolean, _card?: TravelCard): void {
		if (!this.travel) return;
		if (animate) {
			this.travel.close();
		} else {
			this.travel.destroy();
			this.travel = null;
			this.contentEl.removeClass("is-traveling");
		}
	}

	// ─────────────────────────── content ───────────────────────────

	private setMode(mode: ViewMode): void {
		if (this.mode === mode && !this.passage) return;
		this.passage = null;
		this.mode = mode;
		void this.renderContent(true, true);
	}

	private setCaption(text: string | null, tone: "muted" | "warn" = "muted"): void {
		this.captionEl.empty();
		this.captionEl.className = "vh-caption";
		if (!text) return;
		this.captionEl.addClass("is-visible", `is-${tone}`);
		this.captionEl.setText(text);
	}

	private showEmpty(title: string, text: string, offerSave: boolean): void {
		this.contentEl.addClass("is-empty");
		this.emptyEl.empty();
		this.listEl.empty();
		this.subtitleEl.empty();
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
		if (scroll) el.scrollIntoView({ block: "center", behavior: "smooth" });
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

	private async renderContent(scrollToFirst = true, animate = false): Promise<void> {
		const token = ++this.renderToken;
		const sel = this.sel;
		const path = this.notePath;
		if (!sel || !path) return;
		const v = this.versions[sel.pos];
		if (!v) return;
		const store = this.plugin.store;
		for (const [mode, btn] of this.modeButtons) btn.toggleClass("is-active", mode === this.mode);
		const prevScroll = this.scrollerEl.scrollTop;

		let text: string;
		try {
			text = await store.getContent(v);
		} catch {
			if (token !== this.renderToken) return;
			this.plain("", "This version was damaged on disk and can't be shown. Other versions are fine.", "warn");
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

		let oldT: string;
		let newT: string;
		let revertable = false;
		if (this.mode === "changes") {
			const base = sel.basePos >= 0 ? this.versions[sel.basePos] : null;
			if (!base) {
				this.plain(text, "First saved version");
				return;
			}
			try {
				oldT = await store.getContent(base);
			} catch {
				if (token !== this.renderToken) return;
				this.plain(text, "The version before this one is damaged, so changes can't be highlighted.", "warn");
				return;
			}
			newT = text;
			const item = this.items().find((i) => i.key === sel.key);
			if (item && item.kind === "session" && item.versions.length > 1) {
				const a = timeLabel(item.start);
				const b = timeLabel(item.end);
				this.setCaption(`${plural(item.versions.length, "save")}, ${a === b ? a : `${a} – ${b}`}`);
			} else if (v.source === "restore" && v.parent !== v.pos - 1) {
				this.setCaption(`Restored from ${whenLabel(this.versions[v.parent].time)} — the versions after it are kept as a branch`);
			} else {
				this.setCaption(null);
			}
		} else {
			const cur = await this.plugin.readNote(path);
			if (token !== this.renderToken) return;
			if (cur === null) {
				this.plain(text, "This note was deleted. Restore brings it back with this text.", "warn");
				return;
			}
			oldT = text;
			newT = cur;
			revertable = true;
			this.setCaption(cur === text ? null : "Click a change to undo just that part");
		}
		if (oldT === newT) {
			this.plain(newT, this.mode === "current" ? "Same as the current note" : "No changes in this version");
			return;
		}
		const pieces = diffTexts(oldT, newT);
		if (token !== this.renderToken) return;
		this.resetDoc();
		this.pieces = pieces;
		this.setStats(pieces);
		const els = renderDiff(this.docEl, pieces, { collapse: this.collapse, onChangeClick: (e, h) => this.onChangeClick(e, h, revertable) });
		this.setNav(els);
		if (scrollToFirst && els.length) {
			const top = els[0].offsetTop - this.scrollerEl.clientHeight * 0.35;
			this.scrollerEl.scrollTop = Math.max(0, top);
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
			undoNotice("Change undone.", () => this.plugin.tracker.restoreContent(path, before, "Brought back an undone change"));
		} catch (e) {
			new Notice(e instanceof Error ? e.message : String(e));
		}
		await this.reload();
		void this.renderContent(false);
	}

	// ─────────────────────────── actions ───────────────────────────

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
				new Notice(`“${file.basename}” is back.`);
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
			undoNotice(`Restored the version from ${whenLabel(v.time)}. Everything after it is kept as a branch.`, () =>
				this.plugin.tracker.restoreContent(path, res.before, "Undid a restore", res.beforeRef)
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
		new Notice("Copied.");
	}

	private async copyVersion(v: TimelineVersion): Promise<void> {
		try {
			await this.copy(await this.plugin.store.getContent(v));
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
			await this.reload();
		} catch (e) {
			new Notice(`Couldn't save the name: ${e instanceof Error ? e.message : e}`);
		}
	}

	private async saveAsNewNote(v: TimelineVersion): Promise<void> {
		const path = this.notePath;
		if (!path) return;
		let text: string;
		try {
			text = await this.plugin.store.getContent(v);
		} catch {
			new Notice("This version is damaged and can't be copied.");
			return;
		}
		const dot = path.lastIndexOf(".");
		const hasExt = dot > path.lastIndexOf("/");
		const stem = hasExt ? path.slice(0, dot) : path;
		const ext = hasExt ? path.slice(dot) : ".md";
		let target = `${stem} (${fileStamp(v.time)})${ext}`;
		for (let n = 2; this.app.vault.getAbstractFileByPath(target); n++) target = `${stem} (${fileStamp(v.time)}) ${n}${ext}`;
		const folder = target.includes("/") ? target.slice(0, target.lastIndexOf("/")) : "";
		if (folder && !this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
		const file = await this.app.vault.create(target, text);
		await this.app.workspace.getLeaf("tab").openFile(file);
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
