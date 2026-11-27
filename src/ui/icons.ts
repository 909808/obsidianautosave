import { setIcon } from "obsidian";

// Lucide renamed a few icons over the years; try the new name, then the old one.
const ALIASES: Record<string, string[]> = {
	"alert-triangle": ["triangle-alert", "alert-triangle"],
	"check-circle": ["circle-check", "check-circle"],
	"check-circle-2": ["circle-check-big", "check-circle-2", "circle-check"],
	"pause-circle": ["circle-pause", "pause-circle"],
	"file-x-2": ["file-x-2", "file-x"],
	"file-plus-2": ["file-plus-2", "file-plus"],
	"more-horizontal": ["more-horizontal", "ellipsis"],
	"gallery-vertical-end": ["gallery-vertical-end", "layers"],
	loader: ["loader", "loader-2", "refresh-cw"],
};

export function icon(el: HTMLElement, name: string): void {
	const names = ALIASES[name] ?? [name];
	for (const n of names) {
		setIcon(el, n);
		if (el.querySelector("svg")) return;
	}
}
