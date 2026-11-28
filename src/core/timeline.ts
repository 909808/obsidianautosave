import type { VersionMeta } from "./store";
import { localDayKey } from "./store";

/**
 * Turns saves into a readable timeline:
 *  - identical consecutive saves are dropped (unless named),
 *  - every version knows its parent; restoring an old version starts a new
 *    branch from it, and the edits you'd moved past stay on their own branch
 *    (a "fork") — nothing is ever overwritten,
 *  - saves close together on the same branch fold into one editing session.
 */

export interface TimelineVersion extends VersionMeta {
	/** position in the visible list (oldest → newest) */
	pos: number;
	/** visible position of the version this one grew from (-1 for the first) */
	parent: number;
	/** branch id (0 = the line that leads to the note as it is now) */
	branch: number;
	/** column to draw the branch in (0 = current line) */
	lane: number;
	/** word count change compared with its parent */
	wordDelta: number;
	/** same text as its parent (only happens for named snapshots) */
	unchanged: boolean;
	isLatest: boolean;
}

export interface Branch {
	id: number;
	lane: number;
	/** visible positions, oldest → newest */
	versions: number[];
	/** version this branch grew from, or -1 */
	from: number;
	isCurrent: boolean;
}

export interface SessionItem {
	kind: "session";
	key: string;
	versions: TimelineVersion[];
	start: number;
	end: number;
	wordDelta: number;
	/** the version this session's changes are measured against (-1: none) */
	basePos: number;
	branch: number;
	lane: number;
}

export interface NamedItem {
	kind: "named";
	key: string;
	version: TimelineVersion;
	branch: number;
	lane: number;
}

export type TimelineItem = SessionItem | NamedItem;

export interface DayGroup {
	day: string;
	/** newest first */
	items: TimelineItem[];
}

export interface Timeline {
	versions: TimelineVersion[];
	branches: Branch[];
}

/**
 * `linear`: history as a plain line in time (what the history view shows).
 * A restore is just the next version; nothing branches.
 */
export function buildVersions(all: VersionMeta[], opts: { linear?: boolean } = {}): Timeline {
	const out: TimelineVersion[] = [];
	for (const v of all) {
		const prev = out[out.length - 1];
		if (prev && prev.hash === v.hash && !v.name && !v.forkOf) continue;
		out.push({ ...v, pos: out.length, parent: out.length - 1, branch: 0, lane: 0, wordDelta: 0, unchanged: false, isLatest: false });
	}
	const n = out.length;
	if (!n) return { versions: out, branches: [] };

	// restores point back to the version they came from
	for (const v of out) {
		if (!v.forkOf || opts.linear) continue;
		let src = -1;
		for (let i = v.pos - 1; i >= 0; i--) {
			if (out[i].hash === v.forkOf.hash && out[i].time <= v.forkOf.time) {
				src = i;
				break;
			}
		}
		if (src === -1) {
			for (let i = v.pos - 1; i >= 0 && src === -1; i--) if (out[i].hash === v.forkOf.hash) src = i;
		}
		if (src >= 0) v.parent = src;
	}

	const children: number[][] = out.map(() => []);
	for (const v of out) if (v.parent >= 0) children[v.parent].push(v.pos);

	// the current line: from the newest version back to the first
	const assigned = new Array<number>(n).fill(-1);
	const branches: Branch[] = [];
	const main: Branch = { id: 0, lane: 0, versions: [], from: -1, isCurrent: true };
	for (let p = n - 1; p >= 0; p = out[p].parent) {
		assigned[p] = 0;
		main.versions.unshift(p);
	}
	branches.push(main);

	// every other end point is a fork; walk back until it meets a known branch
	const ends: number[] = [];
	for (let i = n - 1; i >= 0; i--) if (assigned[i] === -1 && !children[i].length) ends.push(i);
	const laneSpans: { lane: number; lo: number; hi: number }[] = [];
	for (const end of ends) {
		const id = branches.length;
		const b: Branch = { id, lane: 1, versions: [], from: -1, isCurrent: false };
		let p = end;
		while (p >= 0 && assigned[p] === -1) {
			assigned[p] = id;
			b.versions.unshift(p);
			p = out[p].parent;
		}
		b.from = p;
		const lo = b.from >= 0 ? b.from : b.versions[0];
		const hi = b.versions[b.versions.length - 1];
		let lane = 1;
		while (laneSpans.some((s) => s.lane === lane && !(hi < s.lo || lo > s.hi))) lane++;
		b.lane = lane;
		laneSpans.push({ lane, lo, hi });
		branches.push(b);
	}
	// anything left (cycles can't happen, but be safe) joins the current line
	for (let i = 0; i < n; i++) if (assigned[i] === -1) assigned[i] = 0;

	for (const v of out) {
		const b = branches[assigned[v.pos]];
		v.branch = b.id;
		v.lane = b.lane;
		const par = v.parent >= 0 ? out[v.parent] : null;
		v.wordDelta = par ? v.words - par.words : 0;
		v.unchanged = !!par && par.hash === v.hash;
	}
	out[n - 1].isLatest = true;
	return { versions: out, branches };
}

/**
 * The versions the history view shows: names given in older versions of the
 * plugin are ignored (a version is just its time), in time order, or
 * (`tree`) following restores.
 */
export function historyVersions(all: VersionMeta[], tree = false): TimelineVersion[] {
	return buildVersions(
		all.map((v) => (v.name ? { ...v, name: undefined } : v)),
		{ linear: !tree }
	).versions;
}

/** Back-compat helper used by tests: versions only. */
export function visibleVersions(all: VersionMeta[]): TimelineVersion[] {
	return buildVersions(all).versions;
}

const standalone = (v: TimelineVersion) => v.source === "restore" || v.source === "external" || v.source === "baseline";

export function buildTimeline(versions: TimelineVersion[], sessionGapMs: number): DayGroup[] {
	const days: DayGroup[] = [];
	let currentDay: DayGroup | null = null;
	let session: SessionItem | null = null;

	const closeSession = () => {
		if (session && currentDay) {
			const first = session.versions[0];
			const last = session.versions[session.versions.length - 1];
			const before = first.parent >= 0 ? versions[first.parent] : null;
			session.wordDelta = last.words - (before ? before.words : 0);
			session.basePos = first.parent;
			session.start = first.time;
			session.end = last.time;
			currentDay.items.push(session);
		}
		session = null;
	};

	for (const v of versions) {
		const day = localDayKey(v.time);
		if (!currentDay || currentDay.day !== day) {
			closeSession();
			currentDay = { day, items: [] };
			days.push(currentDay);
		}
		if (v.name) {
			closeSession();
			currentDay.items.push({ kind: "named", key: v.id, version: v, branch: v.branch, lane: v.lane });
			continue;
		}
		const s = session as SessionItem | null;
		const last = s ? s.versions[s.versions.length - 1] : null;
		const breaks =
			!s ||
			!last ||
			standalone(v) ||
			standalone(last) ||
			v.time - last.time > sessionGapMs ||
			v.device !== last.device ||
			v.branch !== last.branch ||
			v.parent !== last.pos;
		if (breaks) {
			closeSession();
			session = {
				kind: "session",
				key: v.id,
				versions: [v],
				start: v.time,
				end: v.time,
				wordDelta: 0,
				basePos: v.parent,
				branch: v.branch,
				lane: v.lane,
			};
		} else {
			s!.versions.push(v);
		}
	}
	closeSession();

	days.reverse();
	for (const d of days) d.items.reverse();
	return days;
}
