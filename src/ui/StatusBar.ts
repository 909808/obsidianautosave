import { icon as setIconSafe } from "./icons";
import type VersionHistoryPlugin from "../main";
import { whenLabel } from "../time";

/** The little save indicator at the bottom of the window: just an icon, so nothing shifts. The words are in its tooltip. */
export class StatusBar {
	private iconEl: HTMLElement;
	private lastIcon = "";

	constructor(private plugin: VersionHistoryPlugin, private el: HTMLElement) {
		el.addClass("vh-status", "mod-clickable");
		this.iconEl = el.createSpan({ cls: "vh-status-icon" });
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
			this.el.setAttr("aria-label", "AutoSave is off. Click to turn it on.");
			return;
		}
		const s = tracker.getStatus(file.path);
		this.el.addClass(`is-state-${s.state}`);
		switch (s.state) {
			case "pending":
			case "saving":
				this.icon("loader");
				this.el.setAttr("aria-label", "Saving…");
				break;
			case "error":
				this.icon("alert-triangle");
				this.el.setAttr("aria-label", `Not saved: ${s.error ?? "unknown error"}. Retrying; your note itself is safe.`);
				break;
			default:
				if (s.lastSaved) {
					this.icon("check");
					this.el.setAttr("aria-label", `Saved ${whenLabel(s.lastSaved)}`);
				} else {
					this.icon("history");
					this.el.setAttr("aria-label", "AutoSave on");
				}
		}
	}
}
