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
	defaultMode: ViewMode;
	/** hide long unchanged stretches in the changes view */
	collapseUnchanged: boolean;
	/** keep a key-by-key record of typing so Time Travel can replay it */
	recordTyping: boolean;
	/** how Time Travel plays typing back */
	replay: "loop" | "once" | "off";
	/** playback speed (1 = the real speed you typed at) */
	replaySpeed: number;
	/** shorten long pauses during playback */
	skipPauses: boolean;
	/** how Time Travel moves between moments (reading is always top-down) */
	travelMotion: "1d" | "2d" | "3d";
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
	showHeaderButton: true,
	defaultMode: "changes",
	collapseUnchanged: false,
	recordTyping: true,
	replay: "loop",
	replaySpeed: 1,
	skipPauses: true,
	travelMotion: "3d",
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
