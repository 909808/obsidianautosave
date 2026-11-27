import type { VersionMeta } from "./store";
import { localDayKey } from "./store";

/**
 * Turns a long list of saves into something a person can scan: versions are
 * grouped by day, and saves made close together are folded into one
 * "editing session" (like Google Docs / Word version history).
 */

export interface TimelineVersion extends VersionMeta {
	/** position in the visible (de-duplicated, oldest → newest) list */
	pos: number;
	/** word count change compared with the version before it */
	wordDelta: number;
	/** same text as the version before it (only happens for named snapshots) */
	unchanged: boolean;
	isLatest: boolean;
}

export interface SessionItem {
	kind: "session";
	key: string;
	/** oldest → newest */
	versions: TimelineVersion[];
	start: number;
	end: number;
	wordDelta: number;
	/** visible position of the version just before this session (or -1) */
	basePos: number;
}

export interface NamedItem {
	kind: "named";
	key: string;
	version: TimelineVersion;
}

export type TimelineItem = SessionItem | NamedItem;

export interface DayGroup {
	day: string;
	/** newest first */
	items: TimelineItem[];
}

/** Drop consecutive saves with identical text (unless named), assign positions. */
export function visibleVersions(all: VersionMeta[]): TimelineVersion[] {
	const out: TimelineVersion[] = [];
	for (const v of all) {
		const prev = out[out.length - 1];
		// a save identical to the one before adds nothing — unless you named it
		if (prev && prev.hash === v.hash && !v.name) continue;
		out.push({
			...v,
			pos: out.length,
			wordDelta: prev ? v.words - prev.words : 0,
			unchanged: !!prev && prev.hash === v.hash,
			isLatest: false,
		});
	}
	if (out.length) out[out.length - 1].isLatest = true;
	return out;
}

export function buildTimeline(versions: TimelineVersion[], sessionGapMs: number): DayGroup[] {
	const days: DayGroup[] = [];
	let currentDay: DayGroup | null = null;
	let session: SessionItem | null = null;

	const closeSession = () => {
		if (session && currentDay) {
			const first = session.versions[0];
			const last = session.versions[session.versions.length - 1];
			const before = first.pos > 0 ? versions[first.pos - 1] : null;
			session.wordDelta = last.words - (before ? before.words : 0);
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
			currentDay.items.push({ kind: "named", key: v.id, version: v });
			continue;
		}
		// restores, outside changes (sync, other apps) and originals stand on their own
		const standalone = v.source === "restore" || v.source === "external" || v.source === "baseline";
		const s = session as SessionItem | null;
		const last = s ? s.versions[s.versions.length - 1] : null;
		const lastStandalone = !!last && (last.source === "restore" || last.source === "external" || last.source === "baseline");
		if (!s || !last || standalone || lastStandalone || v.time - last.time > sessionGapMs || v.device !== last.device) {
			closeSession();
			session = { kind: "session", key: v.id, versions: [v], start: v.time, end: v.time, wordDelta: 0, basePos: v.pos - 1 };
		} else {
			s.versions.push(v);
		}
	}
	closeSession();

	// newest first for display
	days.reverse();
	for (const d of days) d.items.reverse();
	return days;
}
