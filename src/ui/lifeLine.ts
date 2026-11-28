import type { LifeHit } from "../core/lifeindex";
import type { TimelineVersion } from "../core/timeline";
import { whenLabel } from "../time";

/** A search result's life in one line: "Cut Nov 5, 4:31 PM · written Nov 3, 9:14 PM". */
export function lifeLine(h: LifeHit, versions: TimelineVersion[]): string {
	const t = (pos: number) => (versions[pos] ? whenLabel(versions[pos].time) : "");
	if (h.state === "current") return `In the note · written ${t(h.writtenPos)}`;
	if (h.state === "unsaved") return `Typed and deleted ${t(h.cutPos)} · never saved`;
	return `Cut ${t(h.cutPos)} · written ${t(h.writtenPos)}`;
}

/** The version a result opens: the note now, or the save where it was cut (where it shows, struck through). */
export function openPosOf(h: LifeHit, versions: TimelineVersion[]): number {
	return h.state === "current" ? versions.length - 1 : Math.max(0, h.cutPos);
}
