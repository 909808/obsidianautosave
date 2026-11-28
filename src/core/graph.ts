import { localDayKey } from "./store";
import type { TimelineVersion } from "./timeline";

/**
 * The version tree: every stretch of writing is a dot, and each dot hangs off
 * the one it grew from. Restoring an old version and writing on starts a new
 * branch from that dot; the line you left stays where it was.
 *
 * Built from versions whose `parent` follows restores (buildVersions without
 * `linear`). The line you're on now (from the first version to the newest)
 * is lane 0; every other line gets its own lane.
 */

export interface GraphDot {
	/** id of its first version */
	key: string;
	/** oldest → newest; one unbroken stretch of one line */
	versions: TimelineVersion[];
	/** index of the dot it grew from, or -1 */
	parent: number;
	lane: number;
	/** holds the newest version: where the note is now */
	isNow: boolean;
	/** on the line from the first version to now */
	onLine: boolean;
}

const standalone = (v: TimelineVersion) => v.source === "restore" || v.source === "external" || v.source === "baseline";

/** Dots in time order (oldest first), grouped the way the version list groups sessions, and split wherever a branch leaves. */
export function buildGraph(tree: TimelineVersion[], sessionGapMs: number): GraphDot[] {
	// versions something else branched from: a dot has to end there, so the branch leaves from the right place
	const branchedFrom = new Set<number>();
	for (const v of tree) if (v.parent >= 0 && v.parent !== v.pos - 1) branchedFrom.add(v.parent);

	const dots: GraphDot[] = [];
	const dotOf = new Map<number, number>();
	for (const v of tree) {
		const cur = dots[dots.length - 1];
		const last = cur?.versions[cur.versions.length - 1];
		const breaks =
			!cur ||
			!last ||
			v.parent !== last.pos ||
			v.branch !== last.branch ||
			branchedFrom.has(last.pos) ||
			!!v.name ||
			!!last.name ||
			standalone(v) ||
			standalone(last) ||
			v.device !== last.device ||
			v.time - last.time > sessionGapMs ||
			localDayKey(v.time) !== localDayKey(last.time);
		if (breaks) {
			dots.push({ key: v.id, versions: [v], parent: v.parent >= 0 ? dotOf.get(v.parent) ?? -1 : -1, lane: v.lane, isNow: false, onLine: false });
		} else {
			cur.versions.push(v);
		}
		dotOf.set(v.pos, dots.length - 1);
	}
	const now = dotOf.get(tree.length - 1);
	if (now !== undefined) {
		dots[now].isNow = true;
		for (let d = now; d >= 0 && !dots[d].onLine; d = dots[d].parent) dots[d].onLine = true;
	}
	return dots;
}

/** The dot holding version `pos`. */
export function dotOfVersion(dots: GraphDot[], pos: number): number {
	return dots.findIndex((d) => d.versions[0].pos <= pos && d.versions[d.versions.length - 1].pos >= pos && d.versions.some((v) => v.pos === pos));
}
