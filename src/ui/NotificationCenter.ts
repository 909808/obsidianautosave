import { Notice, TFile } from "obsidian";
import type VersionHistoryPlugin from "../main";
import { icon as setIcon } from "./icons";
import { timeLabel, whenLabel } from "../time";

export type EventKind = "done" | "warn" | "error" | "info";

export interface CenterAction {
	label: string;
	run: () => unknown | Promise<unknown>;
}

interface CenterEvent {
	id: number;
	time: number;
	kind: EventKind;
	title: string;
	path?: string;
	actions: CenterAction[];
	/** what happened after an action was used ("Undone") */
	outcome?: string;
}

const ICONS: Record<EventKind, string> = { done: "check", warn: "alert-triangle", error: "x-circle", info: "info" };
const KEEP = 40;

/**
 * One quiet place for everything the plugin has to tell you: restores (with
 * Undo), big deletions (with Review), saves, errors. Nothing pops up except
 * errors; the status bar icon gets a dot instead, and clicking it opens this.
 */
export class NotificationCenter {
	private events: CenterEvent[] = [];
	private seen = 0;
	private next = 1;
	private panel: HTMLElement | null = null;
	private anchor: HTMLElement | null = null;
	private closeOnOutside = (e: PointerEvent) => {
		const t = e.target as Node;
		if (this.panel?.contains(t) || this.anchor?.contains(t)) return;
		this.close();
	};
	private closeOnEsc = (e: KeyboardEvent) => {
		if (e.key === "Escape") this.close();
	};

	constructor(private plugin: VersionHistoryPlugin) {}

	/** new since the panel was last opened */
	get unread(): number {
		return this.events.filter((e) => e.id > this.seen).length;
	}

	/** something new that needs a look (a warning or an error) */
	get urgent(): boolean {
		return this.events.some((e) => e.id > this.seen && (e.kind === "warn" || e.kind === "error"));
	}

	get isOpen(): boolean {
		return !!this.panel;
	}

	add(e: { kind: EventKind; title: string; path?: string; actions?: CenterAction[] }): void {
		this.events.unshift({ id: this.next++, time: Date.now(), actions: [], ...e });
		if (this.events.length > KEEP) this.events.length = KEEP;
		if (this.panel) {
			this.seen = this.events[0].id;
			this.render();
		}
		this.plugin.statusBar?.update(true);
	}

	/** Something went wrong: this one still pops up, and stays in the list. */
	error(title: string, path?: string): void {
		new Notice(title, 8000);
		this.add({ kind: "error", title, path });
	}

	toggle(anchor: HTMLElement): void {
		if (this.panel) this.close();
		else this.open(anchor);
	}

	open(anchor: HTMLElement): void {
		this.close();
		this.anchor = anchor;
		this.panel = document.body.createDiv({ cls: "vh-center" });
		this.seen = this.events[0]?.id ?? this.seen;
		this.render();
		this.place();
		document.addEventListener("pointerdown", this.closeOnOutside, true);
		document.addEventListener("keydown", this.closeOnEsc, true);
		this.plugin.statusBar?.update();
	}

	close(): void {
		if (!this.panel) return;
		this.panel.remove();
		this.panel = null;
		document.removeEventListener("pointerdown", this.closeOnOutside, true);
		document.removeEventListener("keydown", this.closeOnEsc, true);
		this.plugin.statusBar?.update();
	}

	/** Above the status bar icon, kept on screen. */
	private place(): void {
		const p = this.panel;
		const a = this.anchor;
		if (!p || !a) return;
		const r = a.getBoundingClientRect();
		const right = Math.max(8, window.innerWidth - r.right - 4);
		p.style.right = `${right}px`;
		p.style.bottom = `${Math.max(8, window.innerHeight - r.top + 6)}px`;
	}

	private ago(t: number): string {
		const s = (Date.now() - t) / 1000;
		if (s < 45) return "just now";
		if (s < 3600) return `${Math.round(s / 60)} min ago`;
		const d = new Date(t);
		return d.toDateString() === new Date().toDateString() ? timeLabel(t) : whenLabel(t);
	}

	private render(): void {
		const p = this.panel;
		if (!p) return;
		p.empty();
		const plugin = this.plugin;

		// where things stand with the note in front of you
		const head = p.createDiv({ cls: "vh-center-head" });
		const file = plugin.app.workspace.getActiveFile();
		const tracked = file && plugin.tracker.isTracked(file) ? file : null;
		const state = head.createDiv({ cls: "vh-center-state" });
		const stateIcon = state.createSpan({ cls: "vh-center-state-icon" });
		const stateText = state.createDiv({ cls: "vh-center-state-text" });
		if (!plugin.settings.enabled) {
			setIcon(stateIcon, "pause-circle");
			stateText.createDiv({ text: "AutoSave is off" });
		} else if (!tracked) {
			setIcon(stateIcon, "history");
			stateText.createDiv({ text: "AutoSave is on" });
		} else {
			const s = plugin.tracker.getStatus(tracked.path);
			const busy = s.state === "pending" || s.state === "saving";
			setIcon(stateIcon, s.state === "error" ? "alert-triangle" : busy ? "loader" : "check");
			stateText.createDiv({ text: s.state === "error" ? "Not saved yet" : busy ? "Saving…" : s.lastSaved ? `Saved ${this.ago(s.lastSaved)}` : "AutoSave is on" });
			stateText.createDiv({ cls: "vh-center-sub", text: tracked.basename });
		}
		const buttons = head.createDiv({ cls: "vh-center-buttons" });
		const button = (label: string, run: () => void, cta = false) => {
			const b = buttons.createEl("button", { text: label, cls: cta ? "mod-cta" : "" });
			b.addEventListener("click", () => {
				this.close();
				run();
			});
		};
		if (!plugin.settings.enabled) button("Turn on", () => void plugin.setEnabled(true), true);
		else if (tracked) button("History", () => void plugin.openHistory(tracked.path), true);
		button("Search", () => plugin.openSearch());

		// what happened
		const list = p.createDiv({ cls: "vh-center-list" });
		if (!this.events.length) {
			list.createDiv({ cls: "vh-center-empty", text: "Nothing new" });
			return;
		}
		for (const e of this.events) {
			const row = list.createDiv({ cls: `vh-center-row is-${e.kind}` });
			setIcon(row.createDiv({ cls: "vh-center-icon" }), ICONS[e.kind]);
			const body = row.createDiv({ cls: "vh-center-body" });
			body.createDiv({ cls: "vh-center-title", text: e.title });
			const meta = body.createDiv({ cls: "vh-center-meta" });
			const name = e.path ? (e.path.split("/").pop() ?? e.path).replace(/\.md$/i, "") : "";
			meta.setText([name, this.ago(e.time), e.outcome].filter(Boolean).join(" · "));
			if (e.actions.length && !e.outcome) {
				const acts = body.createDiv({ cls: "vh-center-actions" });
				for (const a of e.actions) {
					const b = acts.createEl("button", { text: a.label });
					b.addEventListener("click", async () => {
						b.disabled = true;
						try {
							await a.run();
							if (a.label === "Undo") e.outcome = "Undone";
							this.render();
						} catch (err) {
							b.disabled = false;
							this.error(`Couldn't ${a.label.toLowerCase()}: ${err instanceof Error ? err.message : err}`, e.path);
						}
					});
				}
			}
		}
		const foot = p.createDiv({ cls: "vh-center-foot" });
		const clear = foot.createEl("button", { cls: "vh-center-clear", text: "Clear" });
		clear.addEventListener("click", () => {
			this.events = [];
			this.render();
			plugin.statusBar?.update();
		});
	}

	/** An event's note, if it still exists (for "Open"). */
	static fileOf(plugin: VersionHistoryPlugin, path: string): TFile | null {
		const f = plugin.app.vault.getAbstractFileByPath(path);
		return f instanceof TFile ? f : null;
	}
}
