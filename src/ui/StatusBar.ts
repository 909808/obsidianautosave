import { icon as setIconSafe } from "./icons";
import type VersionHistoryPlugin from "../main";
import { whenLabel } from "../time";

/**
 * The save indicator at the bottom of the window: just an icon, so nothing
 * shifts, with a dot when there's something new. Click it for the
 * notification center (save status, recent events, History, Search).
 */
export class StatusBar {
	private iconEl: HTMLElement;
	private dotEl: HTMLElement;
	private lastIcon = "";
	private pulseTimer = 0;

	constructor(private plugin: VersionHistoryPlugin, private el: HTMLElement) {
		el.addClass("vh-status", "mod-clickable");
		this.iconEl = el.createSpan({ cls: "vh-status-icon" });
		this.dotEl = el.createSpan({ cls: "vh-status-dot" });
		el.setAttr("data-tooltip-position", "top");
		el.addEventListener("click", () => this.plugin.center.toggle(this.el));
	}

	private icon(name: string): void {
		if (name === this.lastIcon) return;
		this.lastIcon = name;
		setIconSafe(this.iconEl, name);
	}

	/** `pulse`: something just happened (a soft blink instead of a pop-up). */
	update(pulse = false): void {
		const { settings, tracker, center } = this.plugin;
		if (!settings.showStatusBar) {
			this.el.addClass("is-hidden");
			return;
		}
		this.el.removeClass("is-hidden");
		this.el.className = this.el.className.replace(/\bis-state-\S+/g, "").trim();
		const n = center.unread;
		this.dotEl.toggleClass("is-on", n > 0 && !center.isOpen);
		this.dotEl.toggleClass("is-urgent", center.urgent);
		this.el.toggleClass("is-open", center.isOpen);
		if (pulse) {
			this.el.removeClass("is-pulse");
			void this.el.offsetWidth;
			this.el.addClass("is-pulse");
			window.clearTimeout(this.pulseTimer);
			this.pulseTimer = window.setTimeout(() => this.el.removeClass("is-pulse"), 1200);
		}
		const news = n ? ` · ${n} new` : "";
		if (!settings.enabled) {
			this.el.addClass("is-state-off");
			this.icon("pause-circle");
			this.el.setAttr("aria-label", `AutoSave is off${news}`);
			return;
		}
		const file = this.plugin.app.workspace.getActiveFile();
		if (!file || !tracker.isTracked(file)) {
			this.icon("history");
			this.el.addClass("is-state-idle");
			this.el.setAttr("aria-label", `Version history${news}`);
			return;
		}
		const s = tracker.getStatus(file.path);
		this.el.addClass(`is-state-${s.state}`);
		switch (s.state) {
			case "pending":
			case "saving":
				this.icon("loader");
				this.el.setAttr("aria-label", `Saving…${news}`);
				break;
			case "error":
				this.icon("alert-triangle");
				this.el.setAttr("aria-label", `Not saved: ${s.error ?? "unknown error"}. Retrying; your note itself is safe.${news}`);
				break;
			default:
				this.icon(s.lastSaved ? "check" : "history");
				this.el.setAttr("aria-label", `${s.lastSaved ? `Saved ${whenLabel(s.lastSaved)}` : "AutoSave on"}${news}`);
		}
	}
}
