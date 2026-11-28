import { applyDelta, deltaCost, makeDelta } from "./delta";
import {
	FORMAT_VERSION,
	FullRecord,
	DeltaRecord,
	HistoryRecord,
	LabelRecord,
	ParsedRecord,
	VersionSource,
	isVersionRecord,
	parseSegment,
	serializeRecord,
} from "./format";
import { FsAdapter, baseName, joinPath, parentPath } from "./fs";
import { hashText } from "./hash";
import { countWords } from "./words";
import type { TypingRecording } from "./typing";

export interface StoreOptions {
	/** vault-relative folder that holds all history, e.g. ".version-history" */
	root: string;
	deviceId: string;
	deviceName: string;
	now?: () => number;
	/** max deltas in a row before writing another full copy */
	maxChain?: number;
	/** start a new segment file once the current one is this big (characters) */
	maxSegmentSize?: number;
}

export interface VersionMeta {
	/** unique within a loaded history: segment path + line index */
	id: string;
	time: number;
	hash: string;
	words: number;
	source: VersionSource;
	name?: string;
	message?: string;
	device: string;
	deviceName: string;
	seg: string;
	idx: number;
	/** true if this version sits behind a damaged line and cannot be rebuilt */
	damaged?: boolean;
	/** a key-by-key typing record is stored with this version */
	typing?: boolean;
	/** restored from this earlier version (a fork point) */
	forkOf?: { time: number; hash: string };
}

export interface NoteHistory {
	path: string;
	versions: VersionMeta[];
	damagedLines: number;
	devices: string[];
}

export interface StoredNote {
	path: string;
	lastModified: number;
	segments: number;
	bytes: number;
}

export class DamagedVersionError extends Error {
	constructor(message = "This version is damaged and can't be rebuilt.") {
		super(message);
	}
}

interface ActiveSegment {
	file: string;
	day: string;
	lastContent: string;
	records: number;
	chainLen: number;
	chainCost: number;
	size: number;
}

interface ParsedSegment {
	file: string;
	mtime: number;
	size: number;
	records: ParsedRecord[];
	device: string;
	deviceName: string;
	cursor?: { idx: number; content: string };
}

const SEGMENT_EXT = ".jsonl";

function pad(n: number, w = 2): string {
	return String(n).padStart(w, "0");
}

export function localDayKey(t: number): string {
	const d = new Date(t);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function segmentStem(t: number, deviceId: string): string {
	const d = new Date(t);
	return `${localDayKey(t)}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}_${deviceId}`;
}

export class HistoryStore {
	private active = new Map<string, ActiveSegment>();
	private segCache = new Map<string, ParsedSegment>();
	private segCacheSize = 0;
	private contentCache = new Map<string, string>();
	private writeQueue: Promise<unknown> = Promise.resolve();
	private readonly maxChain: number;
	private readonly maxSegmentSize: number;

	constructor(private fs: FsAdapter, private opts: StoreOptions) {
		this.maxChain = opts.maxChain ?? 200;
		this.maxSegmentSize = opts.maxSegmentSize ?? 256 * 1024;
	}

	get root(): string {
		return this.opts.root;
	}

	get deviceId(): string {
		return this.opts.deviceId;
	}

	setRoot(root: string): void {
		this.opts.root = root;
		this.resetCaches();
	}

	setDeviceName(name: string): void {
		this.opts.deviceName = name;
		this.active.clear();
	}

	private now(): number {
		return this.opts.now ? this.opts.now() : Date.now();
	}

	noteDir(notePath: string): string {
		return joinPath(this.root, notePath);
	}

	resetCaches(): void {
		this.active.clear();
		this.segCache.clear();
		this.segCacheSize = 0;
		this.contentCache.clear();
	}

	/** Forget the open segment for a note so the next version starts a fresh file. */
	closeActive(notePath: string): void {
		this.active.delete(notePath);
	}

	/** All writes go through one queue, so two writes can never interleave. */
	private serial<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.writeQueue.then(fn, fn);
		this.writeQueue = run.catch(() => undefined);
		return run;
	}

	private async ensureDir(dir: string): Promise<void> {
		if (!dir || (await this.fs.exists(dir))) return;
		let cur = "";
		for (const part of dir.split("/")) {
			cur = cur ? `${cur}/${part}` : part;
			if (await this.fs.exists(cur)) continue;
			try {
				await this.fs.mkdir(cur);
			} catch (e) {
				if (!(await this.fs.exists(cur))) throw e;
			}
		}
	}

	private async uniquePath(dir: string, stem: string, ext: string): Promise<string> {
		let candidate = `${dir}/${stem}${ext}`;
		for (let n = 2; await this.fs.exists(candidate); n++) candidate = `${dir}/${stem}_${n}${ext}`;
		return candidate;
	}

	// ───────────────────────────── writing ─────────────────────────────

	appendVersion(
		notePath: string,
		content: string,
		meta: {
			source: VersionSource;
			name?: string;
			message?: string;
			time?: number;
			typing?: TypingRecording | null;
			forkOf?: { time: number; hash: string } | null;
		}
	): Promise<VersionMeta> {
		return this.serial(() => this.appendVersionNow(notePath, content, meta));
	}

	private async appendVersionNow(
		notePath: string,
		content: string,
		meta: {
			source: VersionSource;
			name?: string;
			message?: string;
			time?: number;
			typing?: TypingRecording | null;
			forkOf?: { time: number; hash: string } | null;
		}
	): Promise<VersionMeta> {
		const t = meta.time ?? this.now();
		const day = localDayKey(t);
		const h = hashText(content);
		const w = countWords(content);
		const extra: { s: VersionSource; n?: string; m?: string; r?: TypingRecording; f?: [number, string] } = { s: meta.source };
		if (meta.forkOf) extra.f = [meta.forkOf.time, meta.forkOf.hash];
		if (meta.name) extra.n = meta.name;
		if (meta.message) extra.m = meta.message;
		if (meta.typing && meta.typing.e.length) extra.r = meta.typing;

		let seg = this.active.get(notePath);
		if (seg && (seg.day !== day || seg.size > Math.max(this.maxSegmentSize, seg.lastContent.length * 3))) {
			seg = undefined;
		}

		let rec: FullRecord | DeltaRecord = { k: "full", t, c: content, h, w, ...extra };
		let cost = 0;
		if (seg) {
			const ops = makeDelta(seg.lastContent, content);
			cost = deltaCost(ops);
			const fullIsCheaper = seg.chainCost + cost > Math.max(content.length, 4096);
			if (seg.chainLen < this.maxChain && !fullIsCheaper) {
				rec = { k: "delta", t, d: ops, h, w, ...extra };
			}
		}
		const line = serializeRecord(rec);

		let idx: number;
		try {
			if (!seg) {
				const dir = this.noteDir(notePath);
				await this.ensureDir(dir);
				const file = await this.uniquePath(dir, segmentStem(t, this.deviceId), SEGMENT_EXT);
				const head = serializeRecord({
					k: "head",
					v: FORMAT_VERSION,
					t,
					p: notePath,
					dev: this.deviceId,
					dn: this.opts.deviceName,
				});
				await this.fs.write(file, head + line);
				seg = { file, day, lastContent: content, records: 1, chainLen: 0, chainCost: 0, size: head.length };
				this.active.set(notePath, seg);
			} else {
				await this.fs.append(seg.file, line);
			}
		} catch (e) {
			// Never append to a file after a failed write: the next version starts a clean segment.
			this.active.delete(notePath);
			throw e;
		}

		idx = seg.records;
		seg.records++;
		seg.size += line.length;
		seg.lastContent = content;
		if (rec.k === "full") {
			seg.chainLen = 0;
			seg.chainCost = 0;
		} else {
			seg.chainLen++;
			seg.chainCost += cost;
		}

		const id = `${seg.file}#${idx}`;
		this.contentCache.set(id, content);
		this.trimContentCache();
		return {
			id,
			time: t,
			hash: h,
			words: w,
			source: meta.source,
			name: meta.name,
			message: meta.message,
			device: this.deviceId,
			deviceName: this.opts.deviceName,
			seg: seg.file,
			idx,
			typing: !!extra.r || undefined,
			forkOf: meta.forkOf ?? undefined,
		};
	}

	/** Give a version a name (or remove it with null). */
	setLabel(notePath: string, version: VersionMeta, name: string | null): Promise<void> {
		return this.serial(async () => {
			const rec: LabelRecord = { k: "label", t: this.now(), ref: version.time, rh: version.hash, n: name };
			const line = serializeRecord(rec);
			const seg = this.active.get(notePath);
			if (seg) {
				try {
					await this.fs.append(seg.file, line);
					seg.records++;
					seg.size += line.length;
					return;
				} catch (e) {
					this.active.delete(notePath);
					throw e;
				}
			}
			const dir = this.noteDir(notePath);
			await this.ensureDir(dir);
			const file = await this.uniquePath(dir, segmentStem(rec.t, this.deviceId), SEGMENT_EXT);
			const head = serializeRecord({
				k: "head",
				v: FORMAT_VERSION,
				t: rec.t,
				p: notePath,
				dev: this.deviceId,
				dn: this.opts.deviceName,
			});
			await this.fs.write(file, head + line);
		});
	}

	// ───────────────────────────── reading ─────────────────────────────

	private async segmentFiles(notePath: string): Promise<string[]> {
		const dir = this.noteDir(notePath);
		if (!(await this.fs.exists(dir))) return [];
		const listing = await this.fs.list(dir);
		return listing.files.filter((f) => f.endsWith(SEGMENT_EXT)).sort();
	}

	private async getSegment(file: string): Promise<ParsedSegment> {
		const stat = await this.fs.stat(file);
		const cached = this.segCache.get(file);
		if (cached && stat && cached.mtime === stat.mtime && cached.size === stat.size) {
			// refresh LRU position
			this.segCache.delete(file);
			this.segCache.set(file, cached);
			return cached;
		}
		const text = await this.fs.read(file);
		const records = parseSegment(text);
		const head = records.find((r) => r && r !== "skip" && r.k === "head") as
			| Extract<HistoryRecord, { k: "head" }>
			| undefined;
		const fromName = baseName(file).replace(SEGMENT_EXT, "").split("_")[2] ?? "unknown";
		const seg: ParsedSegment = {
			file,
			mtime: stat?.mtime ?? 0,
			size: stat?.size ?? text.length,
			records,
			device: head?.dev ?? fromName,
			deviceName: head?.dn ?? head?.dev ?? fromName,
		};
		if (cached) this.segCacheSize -= cached.size;
		this.segCache.delete(file);
		this.segCache.set(file, seg);
		this.segCacheSize += seg.size;
		// keep roughly 48 MB of parsed history in memory at most
		while (this.segCacheSize > 48 * 1024 * 1024 && this.segCache.size > 1) {
			const oldest = this.segCache.keys().next().value as string;
			this.segCacheSize -= this.segCache.get(oldest)?.size ?? 0;
			this.segCache.delete(oldest);
		}
		return seg;
	}

	private versionsOf(seg: ParsedSegment): { versions: VersionMeta[]; labels: LabelRecord[]; damaged: number } {
		const versions: VersionMeta[] = [];
		const labels: LabelRecord[] = [];
		let damaged = 0;
		let broken = false;
		seg.records.forEach((r, idx) => {
			if (r === "skip") return;
			if (r === null) {
				damaged++;
				broken = true;
				return;
			}
			if (r.k === "label") labels.push(r);
			if (!isVersionRecord(r)) return;
			if (r.k === "full") broken = false;
			versions.push({
				id: `${seg.file}#${idx}`,
				time: r.t,
				hash: r.h,
				words: typeof r.w === "number" ? r.w : 0,
				source: r.s ?? "edit",
				name: r.n,
				message: r.m,
				device: seg.device,
				deviceName: seg.deviceName,
				seg: seg.file,
				idx,
				damaged: broken || undefined,
				typing: !!r.r || undefined,
				forkOf:
					Array.isArray(r.f) && typeof r.f[0] === "number" && typeof r.f[1] === "string"
						? { time: r.f[0], hash: r.f[1] }
						: undefined,
			});
		});
		return { versions, labels, damaged };
	}

	async loadHistory(notePath: string): Promise<NoteHistory> {
		const files = await this.segmentFiles(notePath);
		const versions: VersionMeta[] = [];
		const labels: LabelRecord[] = [];
		const devices = new Set<string>();
		let damagedLines = 0;
		for (const file of files) {
			let seg: ParsedSegment;
			try {
				seg = await this.getSegment(file);
			} catch {
				damagedLines++;
				continue;
			}
			const r = this.versionsOf(seg);
			versions.push(...r.versions);
			labels.push(...r.labels);
			damagedLines += r.damaged;
			if (r.versions.length) devices.add(seg.device);
		}
		versions.sort((a, b) => a.time - b.time || a.seg.localeCompare(b.seg) || a.idx - b.idx);
		labels.sort((a, b) => a.t - b.t);
		for (const label of labels) {
			const target = versions.find((v) => v.time === label.ref && v.hash === label.rh);
			if (target) target.name = label.n ?? undefined;
		}
		return { path: notePath, versions, damagedLines, devices: [...devices] };
	}

	/** The newest version of a note (from any device), without rebuilding its text. */
	async getLatestMeta(notePath: string): Promise<VersionMeta | null> {
		const files = await this.segmentFiles(notePath);
		if (!files.length) return null;
		const stats = await Promise.all(files.map(async (f) => ({ f, s: await this.fs.stat(f) })));
		stats.sort((a, b) => (b.s?.mtime ?? 0) - (a.s?.mtime ?? 0));
		let best: VersionMeta | null = null;
		for (const { f } of stats.slice(0, 3)) {
			try {
				const { versions } = this.versionsOf(await this.getSegment(f));
				const last = versions[versions.length - 1];
				if (last && (!best || last.time > best.time)) best = last;
			} catch {
				// unreadable segment: ignore here, loadHistory reports it
			}
		}
		return best;
	}

	/** Rebuild the exact text of a version, verifying its fingerprint. */
	async getContent(v: VersionMeta): Promise<string> {
		const hit = this.contentCache.get(v.id);
		if (hit !== undefined) return hit;
		const seg = await this.getSegment(v.seg);
		const target = seg.records[v.idx];
		if (!isVersionRecord(target) || target.h !== v.hash) throw new DamagedVersionError();

		let start = v.idx;
		while (start >= 0 && !(isVersionRecord(seg.records[start]) && (seg.records[start] as FullRecord).k === "full")) {
			if (seg.records[start] === null) throw new DamagedVersionError();
			start--;
		}
		if (start < 0) throw new DamagedVersionError();

		let i: number;
		let content: string;
		if (seg.cursor && seg.cursor.idx <= v.idx && seg.cursor.idx >= start) {
			i = seg.cursor.idx + 1;
			content = seg.cursor.content;
		} else {
			content = (seg.records[start] as FullRecord).c;
			i = start + 1;
		}
		try {
			for (; i <= v.idx; i++) {
				const r = seg.records[i];
				if (r === null) throw new DamagedVersionError();
				if (r === "skip" || r === undefined) continue;
				if (r.k === "delta") content = applyDelta(content, r.d);
				else if (r.k === "full") content = r.c;
			}
		} catch (e) {
			throw e instanceof DamagedVersionError ? e : new DamagedVersionError();
		}
		if (hashText(content) !== v.hash) throw new DamagedVersionError();
		seg.cursor = { idx: v.idx, content };
		this.contentCache.set(v.id, content);
		this.trimContentCache();
		return content;
	}

	/** The typing record saved with a version, if any. */
	async getTyping(v: VersionMeta): Promise<TypingRecording | null> {
		if (!v.typing) return null;
		try {
			const r = (await this.getSegment(v.seg)).records[v.idx];
			return isVersionRecord(r) && r.h === v.hash && r.r && Array.isArray(r.r.e) ? r.r : null;
		} catch {
			return null;
		}
	}

	private trimContentCache(): void {
		while (this.contentCache.size > 40) {
			this.contentCache.delete(this.contentCache.keys().next().value as string);
		}
	}

	// ─────────────────────── renames, listing, stats ───────────────────────

	/** Move the history of a note or a whole folder. Safe to call twice; merges if needed. */
	moveHistory(oldVaultPath: string, newVaultPath: string): Promise<boolean> {
		return this.serial(async () => {
			const src = this.noteDir(oldVaultPath);
			const dst = this.noteDir(newVaultPath);
			if (src === dst || !oldVaultPath || !newVaultPath) return false;
			const moved = await this.moveTree(src, dst);
			this.resetCaches();
			return moved;
		});
	}

	private async moveTree(src: string, dst: string): Promise<boolean> {
		if (!(await this.fs.exists(src))) return false;
		if (src.toLowerCase() === dst.toLowerCase()) {
			// case-only rename on a case-insensitive disk: go through a temporary name
			const tmp = `${src}.moving-${Math.random().toString(36).slice(2, 8)}`;
			await this.fs.rename(src, tmp);
			src = tmp;
		}
		if (!(await this.fs.exists(dst))) {
			await this.ensureDir(parentPath(dst));
			await this.fs.rename(src, dst);
		} else {
			const listing = await this.fs.list(src);
			for (const f of listing.files) {
				const name = baseName(f);
				let target = `${dst}/${name}`;
				if (await this.fs.exists(target)) {
					const dot = name.lastIndexOf(".");
					const stem = dot > 0 ? name.slice(0, dot) : name;
					const ext = dot > 0 ? name.slice(dot) : "";
					target = await this.uniquePath(dst, stem, ext);
				}
				await this.fs.rename(f, target);
			}
			for (const d of listing.folders) await this.moveTree(d, `${dst}/${baseName(d)}`);
			await this.removeIfEmpty(src);
		}
		await this.pruneEmptyParents(parentPath(src));
		return true;
	}

	private async removeIfEmpty(dir: string): Promise<boolean> {
		if (!dir || dir === this.root || !dir.startsWith(this.root + "/")) return false;
		try {
			const l = await this.fs.list(dir);
			if (l.files.length || l.folders.length) return false;
			await this.fs.rmdir(dir, false);
			return true;
		} catch {
			return false;
		}
	}

	private async pruneEmptyParents(dir: string): Promise<void> {
		while (dir && dir !== this.root && dir.startsWith(this.root + "/")) {
			if (!(await this.removeIfEmpty(dir))) return;
			dir = parentPath(dir);
		}
	}

	/** Every note that has history, including notes that no longer exist. */
	async listNotes(): Promise<StoredNote[]> {
		const out: StoredNote[] = [];
		if (!(await this.fs.exists(this.root))) return out;
		const walk = async (dir: string) => {
			const l = await this.fs.list(dir);
			const segs = l.files.filter((f) => f.endsWith(SEGMENT_EXT));
			if (segs.length) {
				let lastModified = 0;
				let bytes = 0;
				for (const f of segs) {
					const s = await this.fs.stat(f);
					if (s) {
						lastModified = Math.max(lastModified, s.mtime);
						bytes += s.size;
					}
				}
				out.push({ path: dir.slice(this.root.length + 1), lastModified, segments: segs.length, bytes });
			}
			// the activity log and search indexes live in dot-folders at the top: they aren't notes
			for (const d of l.folders) if (!(dir === this.root && baseName(d).startsWith("."))) await walk(d);
		};
		await walk(this.root);
		return out;
	}

	/** Move the entire history folder somewhere else (settings change). */
	moveRoot(newRoot: string): Promise<void> {
		return this.serial(async () => {
			const old = this.root;
			if (old === newRoot) return;
			if (await this.fs.exists(newRoot)) throw new Error(`"${newRoot}" already exists`);
			if (await this.fs.exists(old)) {
				await this.ensureDir(parentPath(newRoot));
				await this.fs.rename(old, newRoot);
			}
			this.opts.root = newRoot;
			this.resetCaches();
		});
	}
}
