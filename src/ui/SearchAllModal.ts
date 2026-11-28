import { App, Modal, TFile, debounce } from "obsidian";
import type VersionHistoryPlugin from "../main";
import type { StoredNote } from "../core/store";
import { buildVersions, TimelineVersion } from "../core/timeline";
import { searchHistory, SearchHit } from "../core/search";
import { icon as setIcon } from "./icons";
import { whenLabel } from "../time";

const PER_NOTE = 3;

/** Search every version of every note, and what was typed and deleted between saves. */
export class SearchAllModal extends Modal {
	private input!: HTMLInputElement;
	private statusEl!: HTMLElement;
	private listEl!: HTMLElement;
	private token = 0;
	private notes: StoredNote[] | null = null;
	private schedule = debounce(() => void this.run(), 300, true);

	constructor(app: App, private plugin: VersionHistoryPlugin) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass("vh-search-modal");
		const { contentEl } = this;
		const box = contentEl.createDiv({ cls: "vh-search" });
		setIcon(box.createDiv({ cls: "vh-search-icon" }), "search");
		this.input = box.createEl("input", { type: "search", attr: { placeholder: "Search all history", spellcheck: "false" } });
		this.statusEl = contentEl.createDiv({ cls: "vh-search-status" });
		this.listEl = contentEl.createDiv({ cls: "vh-search-results" });
		this.input.addEventListener("input", () => this.schedule());
		this.input.addEventListener("keydown", (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				(this.listEl.querySelector(".vh-search-row") as HTMLElement | null)?.click();
			}
		});
		window.setTimeout(() => this.input.focus(), 0);
	}

	onClose(): void {
		this.token++;
		this.contentEl.empty();
	}

	private async run(): Promise<void> {
		const token = ++this.token;
		const q = this.input.value.trim();
		this.listEl.empty();
		this.statusEl.empty();
		if (q.length < 2) return;
		const store = this.plugin.store;
		this.notes ??= (await store.listNotes()).sort((a, b) => b.lastModified - a.lastModified);
		const notes = this.notes;
		let found = 0;
		const pause = async () => {
			await new Promise((r) => window.setTimeout(r, 0));
			return token === this.token;
		};
		for (let i = 0; i < notes.length; i++) {
			if (token !== this.token) return;
			this.statusEl.setText(`Searching… ${i + 1} of ${notes.length}`);
			const note = notes[i];
			let versions: TimelineVersion[];
			try {
				versions = buildVersions((await store.loadHistory(note.path)).versions, { linear: true }).versions;
			} catch {
				continue;
			}
			const hits = await searchHistory(
				{
					count: versions.length,
					text: async (p) => {
						try {
							return await store.getContent(versions[p]);
						} catch {
							return null;
						}
					},
					hasTyping: (p) => !!versions[p].typing,
					typing: (p) => store.getTyping(versions[p]),
				},
				q,
				{ pause, limit: 50 }
			);
			if (token !== this.token) return;
			if (!hits.length) continue;
			found++;
			this.renderNote(note.path, versions, hits, q);
		}
		if (token !== this.token) return;
		this.statusEl.setText(found ? "" : "Nothing found");
		this.plugin.activity?.searched(q, "all", null, found);
	}

	private renderNote(path: string, versions: TimelineVersion[], hits: SearchHit[], q: string): void {
		const group = this.listEl.createDiv({ cls: "vh-search-group" });
		const head = group.createDiv({ cls: "vh-search-note" });
		const name = (path.split("/").pop() ?? path).replace(/\.md$/i, "");
		head.createSpan({ text: name });
		const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
		if (folder) head.createSpan({ cls: "vh-search-folder", text: folder });
		if (!(this.app.vault.getAbstractFileByPath(path) instanceof TFile)) head.createSpan({ cls: "vh-hit-tag", text: "note deleted" });
		const open = (version?: string) => {
			this.plugin.activity?.emit("hopen", { p: path, ...(version ? { v: version } : {}), q, scope: "all" });
			this.close();
			void this.plugin.openHistory(path, { query: q, version });
		};
		for (const h of hits.slice(0, PER_NOTE)) {
			const row = group.createDiv({ cls: "vh-search-row", attr: { role: "button", tabindex: "0" } });
			const top = row.createDiv({ cls: "vh-search-when", text: whenLabel(versions[h.pos].time) });
			if (h.typed || !h.current) top.createSpan({ cls: "vh-hit-tag", text: h.typed ? "deleted before saving" : "deleted" });
			const snip = row.createDiv({ cls: "vh-hit-snippet" });
			snip.appendText(h.snippet.before);
			snip.createEl("mark", { text: h.snippet.match });
			snip.appendText(h.snippet.after);
			row.addEventListener("click", () => open(versions[h.pos].id));
		}
		if (hits.length > PER_NOTE) {
			const more = group.createDiv({ cls: "vh-search-more", text: `${hits.length - PER_NOTE} more`, attr: { role: "button" } });
			more.addEventListener("click", () => open());
		}
	}
}
