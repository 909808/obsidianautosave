import type { FsAdapter } from "../src/core/fs";

/** In-memory stand-in for Obsidian's vault adapter. */
export class MemFs implements FsAdapter {
	files = new Map<string, { data: string; mtime: number }>();
	dirs = new Set<string>([""]);
	clock = 1;
	caseInsensitive = false;
	failNextAppend = false;

	private key(p: string) {
		return this.caseInsensitive ? p.toLowerCase() : p;
	}
	private findFile(p: string) {
		for (const [k, v] of this.files) if (this.key(k) === this.key(p)) return [k, v] as const;
		return null;
	}
	private findDir(p: string) {
		for (const d of this.dirs) if (this.key(d) === this.key(p)) return d;
		return null;
	}
	private parent(p: string) {
		const i = p.lastIndexOf("/");
		return i === -1 ? "" : p.slice(0, i);
	}
	async exists(p: string) {
		return !!this.findFile(p) || this.findDir(p) !== null;
	}
	async mkdir(p: string) {
		if (this.findDir(this.parent(p)) === null) throw new Error("parent missing: " + p);
		this.dirs.add(p);
	}
	async list(p: string) {
		const dir = this.findDir(p);
		if (dir === null) throw new Error("no dir " + p);
		const files = [...this.files.keys()].filter((f) => this.parent(f) === dir);
		const folders = [...this.dirs].filter((d) => d !== "" && d !== dir && this.parent(d) === dir);
		return { files, folders };
	}
	async read(p: string) {
		const f = this.findFile(p);
		if (!f) throw new Error("no file " + p);
		return f[1].data;
	}
	async write(p: string, data: string) {
		if (this.findDir(this.parent(p)) === null) throw new Error("parent missing: " + p);
		const f = this.findFile(p);
		if (f) this.files.delete(f[0]);
		this.files.set(p, { data, mtime: this.clock++ });
	}
	async append(p: string, data: string) {
		if (this.failNextAppend) {
			this.failNextAppend = false;
			const f = this.findFile(p);
			// simulate a torn write: half a line lands on disk
			if (f) f[1].data += data.slice(0, Math.floor(data.length / 2));
			throw new Error("disk full");
		}
		const f = this.findFile(p);
		if (!f) return this.write(p, data);
		f[1].data += data;
		f[1].mtime = this.clock++;
	}
	async remove(p: string) {
		const f = this.findFile(p);
		if (f) this.files.delete(f[0]);
	}
	async rename(from: string, to: string) {
		const f = this.findFile(from);
		if (f) {
			if (this.findDir(this.parent(to)) === null) throw new Error("parent missing: " + to);
			this.files.delete(f[0]);
			this.files.set(to, f[1]);
			return;
		}
		const d = this.findDir(from);
		if (d === null) throw new Error("nothing at " + from);
		if (this.findDir(this.parent(to)) === null) throw new Error("parent missing: " + to);
		const re = (p: string) => to + p.slice(d.length);
		for (const [k, v] of [...this.files]) {
			if (k.startsWith(d + "/")) {
				this.files.delete(k);
				this.files.set(re(k), v);
			}
		}
		for (const dd of [...this.dirs]) {
			if (dd === d || dd.startsWith(d + "/")) {
				this.dirs.delete(dd);
				this.dirs.add(re(dd));
			}
		}
	}
	async rmdir(p: string, recursive: boolean) {
		const d = this.findDir(p);
		if (d === null) return;
		const l = await this.list(d);
		if (!recursive && (l.files.length || l.folders.length)) throw new Error("not empty");
		this.dirs.delete(d);
	}
	async stat(p: string) {
		const f = this.findFile(p);
		if (f) return { type: "file" as const, mtime: f[1].mtime, size: f[1].data.length };
		if (this.findDir(p) !== null) return { type: "folder" as const, mtime: 0, size: 0 };
		return null;
	}
}
