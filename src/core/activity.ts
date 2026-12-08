import { FsAdapter, joinPath, parentPath } from "./fs";
import { hashText } from "./hash";

/**
 * The activity log: how you work in your notes, for a future model to learn
 * from. Which note you're in and how you look at it, scrolling while reading,
 * where new notes and pasted text came from, what you looked up in history,
 * and when you stepped away. Never anything outside Obsidian.
 *
 * One file per computer per day, only ever appended to:
 *   <history folder>/.activity/<device id>/<YYYY-MM-DD>.jsonl
 * Each line is one event: {"t": epoch ms, "e": kind, ...}. Blank or broken
 * lines can be skipped.
 */

export const ACTIVITY_DIR = ".activity";

export interface ActivityEvent {
	t: number;
	e: string;
	[k: string]: unknown;
}

function dayKey(t: number): string {
	const d = new Date(t);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Fingerprint of a piece of text, to match a paste to the copy it came from without storing the text twice. */
export function clipHash(text: string): string {
	return hashText(text.replace(/\r\n?/g, "\n").trim());
}

export class ActivityLog {
	private buf: ActivityEvent[] = [];
	private dropped = 0;
	private writing: Promise<void> | null = null;
	private readonly max: number;

	constructor(
		private fs: FsAdapter,
		private opts: { root: () => string; device: () => string; now?: () => number; max?: number }
	) {
		this.max = opts.max ?? 5000;
	}

	private now(): number {
		return this.opts.now ? this.opts.now() : Date.now();
	}

	/** `time`: when it happened, if not now (a burst of keys is stamped with when it began) */
	log(e: string, data: Record<string, unknown> = {}, time?: number): void {
		this.buf.push({ t: time ?? this.now(), e, ...data });
		if (this.buf.length > this.max) {
			const n = this.buf.length - this.max;
			this.buf.splice(0, n);
			this.dropped += n;
		}
	}

	get pending(): number {
		return this.buf.length;
	}

	/** Write what's waiting. Anything that fails to write stays queued for the next try. */
	flush(): Promise<void> {
		if (this.writing) return this.writing.then(() => (this.buf.length ? this.flush() : undefined));
		if (!this.buf.length && !this.dropped) return Promise.resolve();
		const batch = this.buf;
		this.buf = [];
		if (this.dropped) {
			batch.unshift({ t: batch[0]?.t ?? this.now(), e: "dropped", n: this.dropped });
			this.dropped = 0;
		}
		this.writing = this.write(batch).finally(() => {
			this.writing = null;
		});
		return this.writing;
	}

	private async write(batch: ActivityEvent[]): Promise<void> {
		const days = new Map<string, ActivityEvent[]>();
		for (const ev of batch) {
			const k = dayKey(ev.t);
			const list = days.get(k);
			if (list) list.push(ev);
			else days.set(k, [ev]);
		}
		const order = [...days.keys()];
		let done = 0;
		try {
			const dir = joinPath(this.opts.root(), ACTIVITY_DIR, this.opts.device());
			await this.ensureDir(dir);
			for (const day of order) {
				const file = joinPath(dir, `${day}.jsonl`);
				// start on a fresh line, so a write torn by a crash can't spoil the next one
				const data = "\n" + days.get(day)!.map((ev) => JSON.stringify(ev)).join("\n");
				if (await this.fs.exists(file)) await this.fs.append(file, data);
				else await this.fs.write(file, data);
				done++;
			}
		} catch (err) {
			const left = order.slice(done).flatMap((d) => days.get(d)!);
			this.buf = [...left, ...this.buf];
			if (this.buf.length > this.max) {
				const n = this.buf.length - this.max;
				this.buf.splice(0, n);
				this.dropped += n;
			}
			console.warn("[Version history] couldn't write the activity log; will retry", err);
		}
	}

	private async ensureDir(dir: string): Promise<void> {
		if (await this.fs.exists(dir)) return;
		await this.ensureDir(parentPath(dir));
		try {
			await this.fs.mkdir(dir);
		} catch (e) {
			if (!(await this.fs.exists(dir))) throw e;
		}
	}
}

/** Recent copies, so a paste can say where its text came from. */
export class ClipboardTrail {
	private recent: { h: string; t: number; p: string; at?: number; from?: string }[] = [];

	copied(text: string, src: { p: string; at?: number; from?: string; t: number }): string {
		const h = clipHash(text);
		this.recent.push({ h, ...src });
		if (this.recent.length > 100) this.recent.shift();
		return h;
	}

	/** Where this text was last copied from, if it was copied in Obsidian. */
	source(text: string): { p: string; at?: number; from?: string; t: number } | null {
		const h = clipHash(text);
		for (let i = this.recent.length - 1; i >= 0; i--) {
			const r = this.recent[i];
			if (r.h === h) return { p: r.p, t: r.t, ...(r.at !== undefined ? { at: r.at } : {}), ...(r.from ? { from: r.from } : {}) };
		}
		return null;
	}

	rename(from: string, to: string): void {
		for (const r of this.recent) if (r.p === from) r.p = to;
	}
}

/** The line a link to `name` sits on in `text`, if there is one ("…as in [[Gulls]], they left…"). */
export function linkContext(text: string, name: string, max = 240): string | null {
	const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`\\[\\[(?:[^\\]|#]*/)?${esc}(?:\\.md)?(?:[|#][^\\]]*)?\\]\\]`, "i");
	const m = re.exec(text);
	if (!m) return null;
	const start = text.lastIndexOf("\n", m.index) + 1;
	let end = text.indexOf("\n", m.index);
	if (end < 0) end = text.length;
	let line = text.slice(start, end).trim();
	if (line.length > max) {
		const at = m.index - start;
		const from = Math.max(0, Math.min(at - max / 2, line.length - max));
		line = (from > 0 ? "…" : "") + line.slice(from, from + max) + (from + max < line.length ? "…" : "");
	}
	return line;
}
