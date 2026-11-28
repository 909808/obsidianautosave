import { Component, ItemView, MarkdownRenderer, MarkdownView, Menu, Notice, TFile, ViewStateResult, WorkspaceLeaf, debounce } from "obsidian";
import type VersionHistoryPlugin from "../main";
import type { ViewMode } from "../settings";
import type { NoteHistory } from "../core/store";
import { Branch, DayGroup, SessionItem, TimelineItem, TimelineVersion, buildTimeline, buildVersions } from "../core/timeline";
import { Hunk, Piece, diffStats, diffTexts, newText, revertHunk } from "../core/textdiff";
import { renderDiff } from "./diffRender";
import { TextPromptModal, undoNotice } from "./modals";
import { LaneBranch, LaneCard, LaneMoment, Lanes } from "./Lanes";
import { anchorOf, cutsOnly, injectCuts, PlacedCut, probeOf } from "../core/cuts";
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

/** An exact moment from the typing replay (or a saved version), opened from Lanes. */
interface Instance {
	text: string;
	time: number;
	exact: boolean;
	/** text it grew from, for "Changes" */
	base: string | null;
	/** the saved version it belongs to, so restoring it starts a branch from there */
	fork: { time: number; hash: string } | null;
	cardKey: string;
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
	private lanes: Lanes | null = null;
	private lanesBtn: HTMLElement | null = null;
	private instance: Instance | null = null;
	private removed: RemovedEntry[] = [];
	/** cuts added into the diff on screen (made inside the selected versions, so the diff alone wouldn't show them) */
	private injected: RemovedEntry[] = [];
	/** after the next render, scroll to the first cut */
	private revealCuts = false;
	private scanToken = 0;
	private resizeObserver: ResizeObserver | null = null;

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
		const gone = this.notePath && !(this.app.vault.getAbstractFileByPath(this.notePath) instanceof TFile);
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
		const path = (state as { path?: unknown } | null)?.path;
		if (typeof path === "string" && path !== this.notePath) {
			this.notePath = path;
			this.sel = null;
			this.followLatest = true;
			this.expanded.clear();
			this.instance = null;
			this.closeLanes();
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
		// the history's own buttons live in the view header, like any other tab
		this.lanesBtn = this.addAction("git-branch", "Lanes: see the history as a map", () => this.toggleLanes());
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
		// this pane never scrolls as a whole (only its parts do); a stray scroll would push Lanes off-centre
		this.registerDomEvent(this.contentEl, "scroll", () => {
			if (this.contentEl.scrollTop || this.contentEl.scrollLeft) {
				this.contentEl.scrollTop = 0;
				this.contentEl.scrollLeft = 0;
			}
		});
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
		this.lanes?.destroy();
		this.lanes = null;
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
		this.restoreBtn = info.createEl("button", { cls: "mod-cta vh-restore", text: "Restore" });
		this.restoreBtn.addEventListener("click", () => void this.restoreSelected());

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
			this.updateTabTitle();
			this.showEmpty("Couldn't read this note's history", e instanceof Error ? e.message : String(e), false);
			return;
		}
		if (token !== this.loadToken || path !== this.notePath) return;
		this.history = h;
		const tl = buildVersions(h.versions);
		this.versions = tl.versions;
		this.branches = tl.branches;
		this.days = buildTimeline(this.versions, this.plugin.settings.sessionGapMinutes * 60_000);
		this.updateTabTitle();
		this.renderList();
		this.restoreSelection();
		this.lanes?.update(this.laneCards(), this.laneBranches());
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
			this.lanes?.update(this.laneCards(), this.laneBranches());
		}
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
		if (this.instance) {
			this.sel = next;
			if (this.mode === "current") void this.renderContent(false);
			return;
		}
		this.select(next, { render: changed || this.mode === "current", fresh: changed && !prev });
	}

	private select(sel: Selection, opts: { render?: boolean; fresh?: boolean } = {}): void {
		this.sel = sel;
		this.instance = null;
		this.followLatest = sel.pos === this.versions.length - 1;
		for (const item of this.items()) {
			if (item.kind === "session" && item.key !== sel.key && item.versions.some((x) => x.id === sel.key) && !this.expanded.has(item.key)) {
				this.expanded.add(item.key);
				this.renderList();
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
		const v = !this.instance && this.sel ? this.versions[this.sel.pos] : null;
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
			case "restore":
				return "Restored";
			default:
				return null;
		}
	}

	/** Cuts made in these versions: passages written, then cut, that aren't in the note now. */
	private cutsIn(positions: number[]): RemovedEntry[] {
		const set = new Set(positions);
		return this.removed.filter((r) => set.has(r.atPos));
	}

	/** "2 cuts", clickable: shows them where they were. */
	private cutsLink(meta: HTMLElement, positions: number[], sel: Selection): void {
		const n = this.cutsIn(positions).length;
		if (!n) return;
		const link = meta.createSpan({ cls: "vh-cuts-link", text: `${n} ${n === 1 ? "cut" : "cuts"}`, attr: { role: "button", "aria-label": "See what was cut, where it was" } });
		link.addEventListener("click", (e) => {
			e.stopPropagation();
			this.mode = "changes";
			this.revealCuts = true;
			this.select(sel);
		});
	}

	/** "Main" for the line that leads to the note now; the others numbered in the order they began. */
	private branchName(id: number): string {
		const b = this.branches[id];
		if (!b || b.isCurrent) return "Main";
		const start = (x: Branch) => this.versions[x.versions[0]]?.time ?? 0;
		const order = this.branches.filter((x) => !x.isCurrent).sort((a, c) => start(a) - start(c));
		return `Branch ${order.indexOf(b) + 1}`;
	}

	private laneBranches(): LaneBranch[] {
		return this.branches.map((b) => ({
			name: this.branchName(b.id),
			detail: b.isCurrent ? (this.noteFile() ? "leads to the note as it is now" : "where the note ended") : b.from >= 0 ? `grew from ${whenLabel(this.versions[b.from].time)}` : "a separate start",
			lane: b.lane,
			isCurrent: b.isCurrent,
		}));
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
			if (!this.branches[v.branch]?.isCurrent) bits.push(this.branchName(v.branch));
			if (opts.multi && v.device !== this.plugin.deviceId && v.source !== "external") bits.push(v.deviceName);
			meta.setText(bits.join(" · "));
			this.cutsLink(meta, [v.pos], { pos: v.pos, basePos: v.parent, key });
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
		if (!this.branches[last.branch]?.isCurrent) bits.push(this.branchName(last.branch));
		if (multi && last.device !== this.plugin.deviceId) bits.push(last.deviceName);
		const meta = text.createDiv({ cls: "vh-item-meta", text: bits.join(" · ") });
		this.cutsLink(meta, s.versions.map((v) => v.pos), this.itemSelection(s));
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
		const t = e.target as HTMLElement;
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		if (this.lanes) {
			// Esc in Lanes: close the open moment first, then go back to the list
			if (e.key === "Escape" && !e.defaultPrevented) {
				this.closeLanes();
				e.preventDefault();
			}
			return;
		}
		if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t.isContentEditable) return;
		if (e.key === "l" || e.key === "L") {
			this.openLanes();
			e.preventDefault();
		} else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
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
		}
	}

	// ─────────────────────────── lanes ───────────────────────────

	private laneCards(): LaneCard[] {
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
			const a = timeLabel(first.time);
			const b = timeLabel(last.time);
			const title = versions.length > 1 && a !== b ? `${whenLabel(first.time).replace(/ at .*/, "")}, ${a} – ${b}` : whenLabel(last.time);
			const bits: string[] = [];
			if (item.kind === "named") bits.push(item.version.name ?? "");
			if (last.source === "restore" && before && versions.length === 1) bits.push(`Restored from ${timeLabel(before.time)}`);
			else bits.push(last.unchanged && versions.length === 1 ? "No changes" : this.wordText(before ? last.words - before.words : null, last.words));
			return {
				key: item.key,
				versions,
				before,
				parentCard: before ? cardOf.get(before.pos) ?? -1 : -1,
				title,
				time: versions.length > 1 && a !== b ? `${a} – ${b}` : a,
				day: dayLabel(localDayKey(last.time)),
				meta: bits.join(" · "),
				lane: last.lane,
				branch: last.branch,
				isFork: !this.branches[last.branch]?.isCurrent,
				isLatest: last.isLatest,
				cuts: this.cutsIn(versions.map((v) => v.pos)).length,
			};
		});
	}

	private toggleLanes(): void {
		if (this.lanes) this.closeLanes();
		else this.openLanes();
	}

	/** Lanes: the same history, as a map you can roam. */
	private openLanes(): void {
		if (this.lanes || !this.versions.length) return;
		const cards = this.laneCards();
		let index = cards.length - 1;
		if (this.sel) {
			const key = this.sel.key;
			const pos = this.sel.pos;
			const byKey = cards.findIndex((c) => c.key === key);
			index = byKey >= 0 ? byKey : cards.findIndex((c) => c.versions.some((v) => v.pos === pos));
			if (index < 0) index = cards.length - 1;
		}
		const settings = this.plugin.settings;
		this.contentEl.addClass("is-lanes");
		this.lanesBtn?.addClass("is-active");
		if (this.lanesBtn) setIcon(this.lanesBtn, "list");
		this.lanesBtn?.setAttr("aria-label", "Back to the list");
		this.lanes = new Lanes(this.contentEl, {
			getContent: (v) => this.plugin.store.getContent(v),
			getTyping: (v) => this.plugin.store.getTyping(v),
			replayMode: () => settings.replay,
			speed: () => settings.replaySpeed,
			setSpeed: (n) => {
				settings.replaySpeed = n;
				void this.plugin.saveSettings();
			},
			skipPauses: () => settings.skipPauses,
			canRestore: (c) => this.canRestore(c.versions[c.versions.length - 1]),
			onRestore: (c) => {
				const last = c.versions[c.versions.length - 1];
				this.closeLanes();
				this.select({ pos: last.pos, basePos: last.parent, key: c.key }, { render: false });
				void this.restoreSelected();
			},
			onOpenMoment: (m) => void this.openMoment(m),
			renderCuts: (c, el) => this.renderCuts(c, el),
		});
		this.lanes.open(cards, this.laneBranches(), index);
	}

	private closeLanes(): void {
		if (!this.lanes) return;
		this.lanes.destroy();
		this.lanes = null;
		this.contentEl.removeClass("is-lanes");
		this.lanesBtn?.removeClass("is-active");
		if (this.lanesBtn) setIcon(this.lanesBtn, "git-branch");
		this.lanesBtn?.setAttr("aria-label", "Lanes: see the history as a map");
		this.contentEl.focus({ preventScroll: true });
	}

	/** Open an exact moment (from the typing replay) in the regular view. */
	private async openMoment(m: LaneMoment): Promise<void> {
		const last = m.card.versions[m.card.versions.length - 1];
		this.closeLanes();
		// the saved version this moment belongs to: the last one at or before it
		const owner = [...m.card.versions].reverse().find((v) => v.time <= m.time) ?? m.card.before ?? last;
		let base: string | null = null;
		try {
			base = m.card.before ? await this.plugin.store.getContent(m.card.before) : null;
		} catch {
			base = null;
		}
		const sel = this.findSelection(m.card.key);
		const lastText = await this.plugin.store.getContent(last).catch(() => null);
		if (!m.exact || m.text === lastText) {
			// it's a saved version: just show it like any other
			this.instance = null;
			if (sel) this.select(sel);
			return;
		}
		if (sel) this.select(sel, { render: false });
		this.instance = {
			text: m.text,
			time: m.time,
			exact: true,
			base,
			fork: owner ? { time: owner.time, hash: owner.hash } : null,
			cardKey: m.card.key,
		};
		this.restoreBtn.removeClass("is-hidden");
		void this.renderContent(true, true);
	}

	// ─────────────────────────── content ───────────────────────────

	private setMode(mode: ViewMode): void {
		if (this.mode === mode) return;
		this.mode = mode;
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

	/** The versions a selection covers: a whole session, or one version. */
	private selVersions(sel: Selection): TimelineVersion[] {
		const item = this.items().find((i) => i.key === sel.key);
		if (item?.kind === "session") return item.versions;
		return [this.versions[sel.pos]].filter(Boolean);
	}

	/**
	 * Cuts made within these versions that a plain before → after diff can't
	 * show (written and cut in the same stretch), placed where they were.
	 */
	private async placeCuts(versions: TimelineVersion[], baseText: string, finalText: string): Promise<{ cuts: RemovedEntry[]; placed: PlacedCut[] }> {
		const cuts: RemovedEntry[] = [];
		const placed: PlacedCut[] = [];
		for (const c of this.cutsIn(versions.map((v) => v.pos))) {
			const probe = probeOf(c.text);
			if (!probe || baseText.includes(probe) || finalText.includes(probe)) continue;
			let at: number | null = null;
			if (c.fromPos >= 0) {
				try {
					at = anchorOf(await this.plugin.store.getContent(this.versions[c.fromPos]), finalText, c.text);
				} catch {
					at = null;
				}
			}
			cuts.push(c);
			placed.push({ text: c.text, at });
		}
		return { cuts, placed };
	}

	/** Lanes: a moment's text, with what was cut shown where it was. */
	private async renderCuts(card: LaneCard, el: HTMLElement): Promise<void> {
		const store = this.plugin.store;
		const last = card.versions[card.versions.length - 1];
		const text = await store.getContent(last);
		const base = card.before ? await store.getContent(card.before) : "";
		const extra = await this.placeCuts(card.versions, base, text);
		const pieces = cutsOnly(injectCuts(diffTexts(base, text), extra.placed), 6);
		el.empty();
		const n = card.cuts;
		el.createDiv({ cls: "vh-lanes-cuts-note", text: n ? `${plural(n, "cut")}, shown where ${n === 1 ? "it was" : "they were"} · click one to put it back` : "Nothing was cut here." });
		const doc = el.createDiv({ cls: "vh-lanes-cuts-doc" });
		renderDiff(doc, pieces, {
			collapse: false,
			onChangeClick: (e, h) => {
				if (!h.del.trim()) return;
				const menu = new Menu();
				const own = extra.cuts.find((c) => h.del.includes(probeOf(c.text)));
				if (this.noteFile()) {
					menu.addItem((i) =>
						i
							.setTitle("Put back into the note")
							.setIcon("undo-2")
							.onClick(() => void this.putBack(own ? own : { fromPos: card.before?.pos ?? -1, atPos: last.pos, text: h.del.trim() }))
					);
				}
				menu.addItem((i) => i.setTitle("Copy").setIcon("copy").onClick(() => void this.copy(own ? own.text : h.del.trim())));
				menu.showAtMouseEvent(e);
			},
		});
	}

	private async renderContent(scrollToFirst = true, animate = false): Promise<void> {
		const token = ++this.renderToken;
		const sel = this.sel;
		const path = this.notePath;
		if (!sel || !path) return;
		const v = this.versions[sel.pos];
		if (!v) return;
		const store = this.plugin.store;
		const inst = this.instance;
		for (const [mode, btn] of this.modeButtons) btn.toggleClass("is-active", mode === this.mode);
		const prevScroll = this.scrollerEl.scrollTop;
		const multi = (this.history?.devices.length ?? 0) > 1;
		if (inst) {
			this.info = `${inst.exact ? "Exact moment, between saves" : "Saved version"} · ${whenLabel(inst.time).replace(/ at .*/, "")} at ${timeLabel(inst.time, true)}`;
		} else {
			const bits = [v.isLatest && this.noteFile() ? "Current version" : whenLabel(v.time), plural(v.words, "word")];
			if (v.name) bits.unshift(`“${v.name}”`);
			if (multi && v.device !== this.plugin.deviceId) bits.push(v.deviceName);
			this.info = bits.join(" · ");
		}

		let text: string;
		try {
			text = inst ? inst.text : await store.getContent(v);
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
			this.captionEl.addClass("is-preview");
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
		if (this.mode === "changes" && inst) {
			if (inst.base === null) {
				this.plain(text, null);
				return;
			}
			oldT = inst.base;
			newT = text;
			this.setCaption("changes since the moment before this session");
		} else if (this.mode === "changes") {
			const base = sel.basePos >= 0 ? this.versions[sel.basePos] : null;
			if (!base) {
				this.plain(text, "first saved version");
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
				this.setCaption(`restored from ${whenLabel(this.versions[v.parent].time)}; the versions after it are kept as a branch`);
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
			this.setCaption(cur === text ? null : "click a change to undo just that part");
		}
		// cuts made inside this stretch (written and cut before it ended) go where they were
		const extra = this.mode === "changes" && !inst ? await this.placeCuts(this.selVersions(sel), oldT, newT) : { cuts: [], placed: [] };
		if (token !== this.renderToken) return;
		if (oldT === newT && !extra.cuts.length) {
			this.injected = [];
			this.plain(newT, this.mode === "current" ? "same as the current note" : "no changes in this version");
			return;
		}
		const base = diffTexts(oldT, newT);
		const pieces = injectCuts(base, extra.placed);
		if (token !== this.renderToken) return;
		this.resetDoc();
		this.pieces = pieces;
		this.injected = extra.cuts;
		this.setStats(base);
		const els = renderDiff(this.docEl, pieces, { collapse: this.collapse, onChangeClick: (e, h) => this.onChangeClick(e, h, revertable) });
		this.setNav(els);
		const cutProbes = this.cutsIn(this.selVersions(sel).map((x) => x.pos)).map((c) => probeOf(c.text));
		const firstCut = this.revealCuts ? els.findIndex((el) => cutProbes.some((p) => p && el.textContent?.includes(p))) : -1;
		this.revealCuts = false;
		if (firstCut >= 0) {
			this.focusChange(firstCut, false);
			const top = els[firstCut].offsetTop - this.scrollerEl.clientHeight * 0.35;
			this.scrollerEl.scrollTop = Math.max(0, top);
		} else if (scrollToFirst && els.length) {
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
		} else if (hunk.del.trim() && this.noteFile() && this.sel && !this.instance) {
			// cut here: put it back into the note as it is now, where it used to be
			const sel = this.sel;
			const own = this.injected.find((c) => hunk.del.includes(probeOf(c.text)));
			if (own || sel.basePos >= 0) {
				menu.addItem((i) =>
					i
						.setTitle("Put back into the note")
						.setIcon("undo-2")
						.onClick(() => void this.putBack(own ?? { fromPos: sel.basePos, atPos: sel.pos, text: hunk.del.trim() }))
				);
			}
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
		const inst = this.instance;
		if (inst) {
			const label = `Restored the moment from ${whenLabel(inst.time).replace(/ at .*/, "")} at ${timeLabel(inst.time, true)}`;
			try {
				if (!this.noteFile()) {
					await this.plugin.tracker.recreate(path, inst.text, label, inst.fork);
				} else {
					const res = await this.plugin.tracker.restoreContent(path, inst.text, label, inst.fork);
					if (!res.changed) {
						new Notice("The note already matches this moment.");
						return;
					}
					undoNotice(`${label}.`, () => this.plugin.tracker.restoreContent(path, res.before, "Undid a restore", res.beforeRef));
				}
				this.instance = null;
				this.followLatest = true;
				this.sel = null;
				await this.reload();
			} catch (e) {
				new Notice(`Couldn't restore: ${e instanceof Error ? e.message : e}`);
			}
			return;
		}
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
