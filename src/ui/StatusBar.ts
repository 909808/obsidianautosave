import { icon as setIconSafe } from "./icons";
import type VersionHistoryPlugin from "../main";
import { whenLabel } from "../time";

/** The little "✓ Saved" indicator at the bottom of the window, like Word's title bar. */
export class StatusBar {
	private iconEl: HTMLElement;
	private textEl: HTMLElement;
	private lastIcon = "";

	constructor(private plugin: VersionHistoryPlugin, private el: HTMLElement) {
		el.addClass("vh-status", "mod-clickable");
		this.iconEl = el.createSpan({ cls: "vh-status-icon" });
		this.textEl = el.createSpan({ cls: "vh-status-text" });
		el.setAttr("data-tooltip-position", "top");
		el.addEventListener("click", () => {
			if (!this.plugin.settings.enabled) {
				void this.plugin.setEnabled(true);
				return;
			}
			void this.plugin.openHistoryForActive();
		});
	}

	private icon(name: string): void {
		if (name === this.lastIcon) return;
		this.lastIcon = name;
		setIconSafe(this.iconEl, name);
	}

	update(): void {
		const { settings, tracker } = this.plugin;
		const file = this.plugin.app.workspace.getActiveFile();
		if (!settings.showStatusBar || !file || !tracker.isTracked(file)) {
			this.el.addClass("is-hidden");
			return;
		}
		this.el.removeClass("is-hidden");
		this.el.className = this.el.className.replace(/\bis-state-\S+/g, "").trim();
		if (!settings.enabled) {
			this.el.addClass("is-state-off");
			this.icon("pause-circle");
			this.textEl.setText("AutoSave off");
			this.el.setAttr("aria-label", "AutoSave is off — click to turn it on");
			return;
		}
		const s = tracker.getStatus(file.path);
		this.el.addClass(`is-state-${s.state}`);
		switch (s.state) {
			case "pending":
			case "saving":
				this.icon("refresh-cw");
				this.textEl.setText("Saving…");
				this.el.setAttr("aria-label", "Saving a new version…");
				break;
			case "error":
				this.icon("alert-triangle");
				this.textEl.setText("Not saved");
				this.el.setAttr("aria-label", `The last version couldn't be saved: ${s.error ?? "unknown error"}. Retrying automatically — your note itself is safe.`);
				break;
			default:
				if (s.lastSaved) {
					this.icon("check-circle-2");
					this.textEl.setText("Saved");
					this.el.setAttr("aria-label", `All changes saved · last version ${whenLabel(s.lastSaved)}\nClick to open version history`);
				} else {
					this.icon("history");
					this.textEl.setText("AutoSave on");
					this.el.setAttr("aria-label", "Every change to this note will be saved. Click to open version history.");
				}
		}
	}
}
