import type { DeltaOp } from "./delta";
import type { TypingRecording } from "./typing";

/**
 * On-disk format (one JSON object per line, ".jsonl").
 *
 * Every history file ("segment") belongs to exactly one note and is written by
 * exactly one device, and is only ever appended to. That is what makes the
 * history safe with OneDrive / Dropbox / iCloud: two computers never write the
 * same file, so sync can never produce a conflict or overwrite history.
 *
 * Line 1 is a header. Every segment then starts with a full copy of the note;
 * later lines are either another full copy or a small delta from the line
 * before. Each version carries a fingerprint of the exact text so damage is
 * detected rather than silently shown.
 */

export const FORMAT_VERSION = 1;

export type VersionSource =
	| "edit" // typed in Obsidian
	| "external" // changed by sync, another app, or another plugin
	| "baseline" // how the note looked before the first tracked change
	| "restore" // a version was restored / a change was reverted
	| "manual"; // saved on purpose by the user

export interface HeadRecord {
	k: "head";
	v: number;
	t: number;
	/** note path when this segment was created */
	p: string;
	/** device id + human name */
	dev: string;
	dn?: string;
}

interface VersionFields {
	t: number;
	/** fingerprint of the full text of this version */
	h: string;
	/** word count */
	w: number;
	s?: VersionSource;
	/** name given to this version ("Draft 2") */
	n?: string;
	/** short explanation ("Restored from Nov 3, 10:42") */
	m?: string;
	/** key-by-key typing that led to this version (for replay) */
	r?: TypingRecording;
	/** this version was restored from an earlier one: [time, fingerprint] — starts a new branch */
	f?: [number, string];
}

export interface FullRecord extends VersionFields {
	k: "full";
	c: string;
}

export interface DeltaRecord extends VersionFields {
	k: "delta";
	d: DeltaOp[];
}

/** Names / renames / un-names an existing version (identified by time + fingerprint). */
export interface LabelRecord {
	k: "label";
	t: number;
	ref: number;
	rh: string;
	n: string | null;
}

export type VersionRecord = FullRecord | DeltaRecord;
export type HistoryRecord = HeadRecord | FullRecord | DeltaRecord | LabelRecord;

/** null = a line that could not be read (damaged); "skip" = a record type from a newer version */
export type ParsedRecord = HistoryRecord | null | "skip";

export function serializeRecord(r: HistoryRecord): string {
	return JSON.stringify(r) + "\n";
}

function isNum(x: unknown): x is number {
	return typeof x === "number" && isFinite(x);
}

function validate(r: any): ParsedRecord {
	if (!r || typeof r !== "object" || typeof r.k !== "string") return null;
	switch (r.k) {
		case "head":
			return typeof r.p === "string" && typeof r.dev === "string" && isNum(r.t) ? r : null;
		case "full":
			return typeof r.c === "string" && typeof r.h === "string" && isNum(r.t) ? r : null;
		case "delta":
			return Array.isArray(r.d) && typeof r.h === "string" && isNum(r.t) ? r : null;
		case "label":
			return isNum(r.ref) && typeof r.rh === "string" && isNum(r.t) ? r : null;
		default:
			return "skip";
	}
}

export function parseSegment(text: string): ParsedRecord[] {
	const out: ParsedRecord[] = [];
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		try {
			out.push(validate(JSON.parse(line)));
		} catch {
			out.push(null);
		}
	}
	return out;
}

export function isVersionRecord(r: ParsedRecord | undefined): r is VersionRecord {
	return !!r && r !== "skip" && (r.k === "full" || r.k === "delta");
}

/** Text length is encoded at the end of the fingerprint. */
export function lengthFromHash(hash: string): number {
	const i = hash.lastIndexOf("-");
	const n = parseInt(hash.slice(i + 1), 36);
	return isFinite(n) ? n : 0;
}
