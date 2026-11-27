/** The subset of Obsidian's DataAdapter the history store needs (easy to fake in tests). */
export interface FsAdapter {
	exists(path: string): Promise<boolean>;
	mkdir(path: string): Promise<void>;
	list(path: string): Promise<{ files: string[]; folders: string[] }>;
	read(path: string): Promise<string>;
	write(path: string, data: string): Promise<void>;
	append(path: string, data: string): Promise<void>;
	remove(path: string): Promise<void>;
	rename(from: string, to: string): Promise<void>;
	rmdir(path: string, recursive: boolean): Promise<void>;
	stat(path: string): Promise<{ type: "file" | "folder"; mtime: number; size: number } | null>;
}

export function joinPath(...parts: string[]): string {
	return parts
		.filter((p) => p !== "")
		.join("/")
		.replace(/\/+/g, "/")
		.replace(/\/$/, "");
}

export function parentPath(path: string): string {
	const i = path.lastIndexOf("/");
	return i === -1 ? "" : path.slice(0, i);
}

export function baseName(path: string): string {
	const i = path.lastIndexOf("/");
	return i === -1 ? path : path.slice(i + 1);
}
