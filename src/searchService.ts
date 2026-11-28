import { normalizePath, TAbstractFile } from "obsidian";
import type VersionHistoryPlugin from "./main";
import { LifeHit, LifeIndex } from "./core/lifeindex";
import { historyVersions, TimelineVersion } from "./core/timeline";
import { joinPath, parentPath } from "./core/fs";

/** Where search indexes live, inside the history folder (one folder per computer). */
export const INDEX_DIR = ".index";

export interface NoteResult {
	path: string;
	versions: TimelineVersion[];
	hits: LifeHit[];
}

/**
 * Search over every note's whole life. Each note has an index (its trace: all
 * its text ever, with when it was written and cut), kept in memory while
 * you're using it and saved next to the history, so the next search, even
 * after a restart, only has to read the saves made since.
 */
export class SearchService {
	private cache = new Map<string, LifeIndex>();
	private building = new Map<string, Promise<NoteResult["versions"] | null>>();
	private saveTimers = new Map<string, number>();

	constructor(private plugin: VersionHistoryPlugin) {}

	private fileFor(path: string): string {
		return normalizePath(joinPath(this.plugin.store.root, INDEX_DIR, this.plugin.deviceId, `${path}.json`));
	}

	/** A note moved or went away: its index goes with it (rebuilt when next needed). */
	forget(path: string): void {
		for (const p of [...this.cache.keys()]) if (p === path || p.startsWith(path + "/")) this.cache.delete(p);
		void this.plugin.app.vault.adapter.remove(this.fileFor(path)).catch(() => undefined);
	}

	onRename(_f: TAbstractFile, old: string): void {
		this.forget(old);
	}

	private async load(path: string): Promise<LifeIndex | null> {
		try {
			const raw = await this.plugin.app.vault.adapter.read(this.fileFor(path));
			return LifeIndex.fromJSON(JSON.parse(raw));
		} catch {
			return null;
		}
	}

	private scheduleSave(path: string): void {
		window.clearTimeout(this.saveTimers.get(path));
		this.saveTimers.set(
			path,
			window.setTimeout(() => {
				this.saveTimers.delete(path);
				void this.save(path);
			}, 3000)
		);
	}

	private async save(path: string): Promise<void> {
		const idx = this.cache.get(path);
		if (!idx) return;
		const fs = this.plugin.app.vault.adapter;
		const file = this.fileFor(path);
		try {
			const dir = parentPath(file);
			let cur = "";
			for (const part of dir.split("/")) {
				cur = cur ? `${cur}/${part}` : part;
				if (!(await fs.exists(cur))) await fs.mkdir(cur).catch(() => undefined);
			}
			await fs.write(file, JSON.stringify(idx.toJSON()));
		} catch (e) {
			console.warn("[Version history] couldn't save the search index for", path, e);
		}
	}

	/** Write out anything waiting (plugin unloading). */
	async flush(): Promise<void> {
		const paths = [...this.saveTimers.keys()];
		for (const p of paths) window.clearTimeout(this.saveTimers.get(p));
		this.saveTimers.clear();
		await Promise.all(paths.map((p) => this.save(p)));
	}

	/**
	 * A note's index, brought up to date with its history. `versions` (the
	 * history view's list) saves loading the history again. Null if stopped.
	 */
	async index(path: string, versions?: TimelineVersion[], pause?: () => Promise<boolean>): Promise<{ index: LifeIndex; versions: TimelineVersion[] } | null> {
		const store = this.plugin.store;
		const vs = versions ?? historyVersions((await store.loadHistory(path)).versions);
		const prev = this.cache.get(path) ?? (await this.load(path));
		const res = await LifeIndex.update(
			prev,
			{
				count: vs.length,
				id: (p) => vs[p].id,
				text: async (p) => {
					try {
						return await store.getContent(vs[p]);
					} catch {
						return null;
					}
				},
				typing: (p) => (vs[p].typing ? store.getTyping(vs[p]) : Promise.resolve(null)),
			},
			pause
		);
		if (!res) return null;
		this.cache.set(path, res.index);
		// keep the most recently used few in memory
		if (this.cache.size > 30) this.cache.delete(this.cache.keys().next().value as string);
		if (res.changed) this.scheduleSave(path);
		return { index: res.index, versions: vs };
	}

	/** Search one note's whole life. */
	async searchNote(path: string, query: string, versions?: TimelineVersion[], pause?: () => Promise<boolean>): Promise<NoteResult | null> {
		const r = await this.index(path, versions, pause);
		if (!r) return null;
		return { path, versions: r.versions, hits: r.index.search(query) };
	}

	/**
	 * Search every note (recently changed first), reporting each note with
	 * results as it's done. `progress(done, total)`; `keepGoing()` false stops.
	 */
	async searchAll(query: string, found: (r: NoteResult) => void, progress: (done: number, total: number) => void, keepGoing: () => boolean): Promise<void> {
		const notes = (await this.plugin.store.listNotes()).sort((a, b) => b.lastModified - a.lastModified);
		const pause = async () => {
			await new Promise((r) => window.setTimeout(r, 0));
			return keepGoing();
		};
		for (let i = 0; i < notes.length; i++) {
			if (!keepGoing()) return;
			progress(i, notes.length);
			try {
				const r = await this.searchNote(notes[i].path, query, undefined, pause);
				if (!r) return;
				if (r.hits.length) found(r);
			} catch {
				/* an unreadable history: skip it */
			}
			if (i % 5 === 4) await new Promise((r) => window.setTimeout(r, 0));
		}
		progress(notes.length, notes.length);
	}
}
