export type ViewMode = "changes" | "current" | "preview";

export interface VHSettings {
	/** the AutoSave switch */
	enabled: boolean;
	/** save a version at most this often while you type (seconds) */
	intervalSeconds: number;
	/** vault folder that holds all history; starts with "." so Obsidian hides it */
	historyFolder: string;
	/** file types to keep history for (text only — images, PDFs and videos are never copied) */
	extensions: string;
	/** folders to ignore, one per line */
	excludedFolders: string;
	/** skip files larger than this (KB) */
	maxFileSizeKB: number;
	/** warn when a big part of a note suddenly disappears */
	deletionGuard: boolean;
	/** percentage of a note that has to vanish at once to trigger the warning */
	deletionThreshold: number;
	/** saves closer together than this are shown as one editing session */
	sessionGapMinutes: number;
	showStatusBar: boolean;
	showHeaderButton: boolean;
	/** the history icon in Obsidian's left sidebar (ribbon) */
	showRibbonIcon: boolean;
	/** "Version history" in right-click menus */
	showMenuItems: boolean;
	/** bumped when defaults change in a way that should reach existing users once */
	settingsVersion: number;
	defaultMode: ViewMode;
	/** hide long unchanged stretches in the changes view */
	collapseUnchanged: boolean;
	/** keep a key-by-key record of typing (with timing) alongside each version */
	recordTyping: boolean;
	/** keep a daily log of how you work in your notes (see core/activity.ts) */
	recordActivity: boolean;
	/** every keystroke anywhere in Obsidian, into the activity log (see keylog.ts) */
	recordKeys: boolean;
}

export const DEFAULT_SETTINGS: VHSettings = {
	enabled: true,
	intervalSeconds: 5,
	historyFolder: ".version-history",
	extensions: "md",
	excludedFolders: "",
	maxFileSizeKB: 5120,
	deletionGuard: true,
	deletionThreshold: 50,
	sessionGapMinutes: 15,
	showStatusBar: true,
	showHeaderButton: false,
	showRibbonIcon: false,
	showMenuItems: false,
	settingsVersion: 2,
	defaultMode: "changes",
	collapseUnchanged: false,
	recordTyping: true,
	recordActivity: true,
	recordKeys: true,
};

export function parseExtensions(s: string): string[] {
	return s
		.split(/[\s,]+/)
		.map((e) => e.trim().replace(/^\./, "").toLowerCase())
		.filter(Boolean);
}

export function parseFolders(s: string): string[] {
	return s
		.split("\n")
		.map((f) => f.trim().replace(/^\/+|\/+$/g, ""))
		.filter(Boolean);
}
