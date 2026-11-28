import { App, Modal, TFile, debounce } from "obsidian";
import type VersionHistoryPlugin from "../main";
import type { LifeHit } from "../core/lifeindex";
import type { NoteResult } from "../searchService";
import { icon as setIcon } from "./icons";
import { lifeLine, openPosOf } from "./lifeLine";

const PER_NOTE = 3;
type Filter = "all" | "cut" | "current";

/**
 * Search every note's whole life: what's in your notes now, what you cut, and
 * what you typed and deleted before it was ever saved. Each result says when
 * it was written and when it went.
 */
export class SearchAllModal extends Modal {
	private input!: HTMLInputElement;
	private chipsEl!: HTMLElement;
	private statusEl!: HTMLElement;
	private listEl!: HTMLElement;
	private token = 0;
	private results: NoteResult[] = [];
	private filter: Filter = "all";
	private query = "";
	private schedule = debounce(() => void this.run(), 280, true);

	constructor(app: App, private plugin: VersionHistoryPlugin) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass("vh-search-modal");
		const { contentEl } = this;
		const box = contentEl.createDiv({ cls: "vh-search" });
		setIcon(box.createDiv({ cls: "vh-search-icon" }), "search");
		this.input = box.createEl("input", { type: "search", attr: { placeholder: "Search everything you've written", spellcheck: "false" } });
		this.chipsEl = contentEl.createDiv({ cls: "vh-chips" });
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
		this.query = q;
		this.results = [];
		this.render();
		this.statusEl.empty();
		if (q.length < 2) return;
		await this.plugin.search.searchAll(
			q,
			(r) => {
				if (token !== this.token) return;
				this.results.push(r);
				this.render();
			},
			(done, total) => {
				if (token === this.token) this.statusEl.setText(done < total ? `Searching ${done + 1} of ${total} notes…` : "");
			},
			() => token === this.token
		);
		if (token !== this.token) return;
		this.statusEl.setText(this.results.length ? "" : "Nothing found");
		this.plugin.activity?.searched(q, "all", null, this.results.length);
	}

	private pick(hits: LifeHit[]): LifeHit[] {
		if (this.filter === "cut") return hits.filter((h) => h.state !== "current");
		if (this.filter === "current") return hits.filter((h) => h.state === "current");
		return hits;
	}

	private render(): void {
		// filters, with how many of each
		this.chipsEl.empty();
		const all = this.results.flatMap((r) => r.hits);
		if (all.length) {
			const chip = (f: Filter, label: string, n: number) => {
				const c = this.chipsEl.createEl("button", { cls: "vh-chip", text: `${label} ${n}` });
				c.toggleClass("is-active", this.filter === f);
				c.addEventListener("click", () => {
					this.filter = f;
					this.render();
				});
			};
			chip("all", "All", all.length);
			chip("cut", "Cut", all.filter((h) => h.state !== "current").length);
			chip("current", "In the note", all.filter((h) => h.state === "current").length);
		}
		this.listEl.empty();
		for (const r of this.results) {
			const hits = this.pick(r.hits);
			if (hits.length) this.renderNote(r, hits);
		}
	}

	private renderNote(r: NoteResult, hits: LifeHit[]): void {
		const { path, versions } = r;
		const group = this.listEl.createDiv({ cls: "vh-search-group" });
		const head = group.createDiv({ cls: "vh-search-note" });
		head.createSpan({ text: (path.split("/").pop() ?? path).replace(/\.md$/i, "") });
		const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
		if (folder) head.createSpan({ cls: "vh-search-folder", text: folder });
		if (!(this.app.vault.getAbstractFileByPath(path) instanceof TFile)) head.createSpan({ cls: "vh-hit-tag", text: "note deleted" });
		const open = (h?: LifeHit) => {
			const v = h ? versions[openPosOf(h, versions)] : undefined;
			this.plugin.activity?.emit("hopen", { p: path, ...(v ? { v: v.id } : {}), q: this.query, scope: "all", ...(h ? { state: h.state } : {}) });
			this.close();
			void this.plugin.openHistory(path, { query: this.query, version: v?.id, at: h?.at });
		};
		for (const h of hits.slice(0, PER_NOTE)) {
			const row = group.createDiv({ cls: `vh-search-row is-${h.state}`, attr: { role: "button", tabindex: "0" } });
			const snip = row.createDiv({ cls: "vh-hit-snippet" });
			snip.appendText(h.snippet.before);
			snip.createEl("mark", { text: h.snippet.match });
			snip.appendText(h.snippet.after);
			row.createDiv({ cls: "vh-hit-life", text: lifeLine(h, versions) });
			row.addEventListener("click", () => open(h));
		}
		if (hits.length > PER_NOTE) {
			const more = group.createDiv({ cls: "vh-search-more", text: `${hits.length - PER_NOTE} more in this note`, attr: { role: "button" } });
			more.addEventListener("click", () => open());
		}
	}
}
