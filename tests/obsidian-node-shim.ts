// Tiny Node stand-in for the parts of the Obsidian API the tracker uses.
export class Events {
	private h = new Map<string, ((...a: unknown[]) => unknown)[]>();
	on(name: string, cb: (...a: unknown[]) => unknown) {
		if (!this.h.has(name)) this.h.set(name, []);
		this.h.get(name)!.push(cb);
		return { name, cb };
	}
	trigger(name: string, ...a: unknown[]) {
		for (const cb of this.h.get(name) ?? []) cb(...a);
	}
}
export class TAbstractFile {
	path = "";
	name = "";
}
export class TFile extends TAbstractFile {
	basename = "";
	extension = "md";
	stat = { size: 0, mtime: 0, ctime: 0 };
}
export class TFolder extends TAbstractFile {}
export class MarkdownView {}
export const notices: string[] = [];
export class Notice {
	constructor(m: unknown) {
		notices.push(typeof m === "string" ? m : JSON.stringify(m));
	}
	setMessage() {}
	hide() {}
}
(globalThis as any).window = globalThis;
(globalThis as any).createFragment = (cb: (f: unknown) => void) => {
	const texts: string[] = [];
	const el: any = {
		createDiv: (o: any) => (texts.push(o?.text ?? ""), el),
		createEl: (_t: string, o: any) => (texts.push(o?.text ?? ""), { addEventListener() {} }),
	};
	cb(el);
	return texts.join(" | ");
};

export function debounce<T extends unknown[]>(fn: (...a: T) => unknown, wait: number) {
	let t: ReturnType<typeof setTimeout> | undefined;
	const d = (...a: T) => {
		if (t) clearTimeout(t);
		t = setTimeout(() => fn(...a), wait);
		return d;
	};
	return d;
}
