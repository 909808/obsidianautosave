import { App, Modal, Notice, TFile } from "obsidian";
import { icon as setIcon } from "./icons";
import type VersionHistoryPlugin from "../main";
import { fromNow, plural } from "../time";

export class TextPromptModal extends Modal {
	constructor(
		app: App,
		private opts: {
			title: string;
			description?: string;
			placeholder?: string;
			value?: string;
			cta: string;
			onSubmit: (value: string) => void;
		}
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl, titleEl } = this;
		this.modalEl.addClass("vh-modal");
		titleEl.setText(this.opts.title);
		if (this.opts.description) contentEl.createEl("p", { cls: "vh-modal-desc", text: this.opts.description });
		const input = contentEl.createEl("input", {
			type: "text",
			cls: "vh-modal-input",
			attr: { placeholder: this.opts.placeholder ?? "" },
		});
		input.value = this.opts.value ?? "";
		const buttons = contentEl.createDiv({ cls: "modal-button-container" });
		const submit = () => {
			this.opts.onSubmit(input.value.trim());
			this.close();
		};
		buttons.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
		buttons.createEl("button", { cls: "mod-cta", text: this.opts.cta }).addEventListener("click", submit);
		input.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && !e.isComposing) {
				e.preventDefault();
				submit();
			}
		});
		window.setTimeout(() => input.select(), 10);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** Lists notes that were deleted but still have history, and brings them back. */
export class DeletedNotesModal extends Modal {
	private query = "";
	private notes: { path: string; lastModified: number }[] = [];
	private listEl!: HTMLElement;

	constructor(private plugin: VersionHistoryPlugin) {
		super(plugin.app);
	}

	async onOpen(): Promise<void> {
		const { contentEl, titleEl } = this;
		this.modalEl.addClass("vh-modal", "vh-deleted-modal");
		titleEl.setText("Recover deleted notes");
		contentEl.createEl("p", {
			cls: "vh-modal-desc",
			text: "Notes you deleted keep their full version history. Bring one back exactly as it was, or look through its history first.",
		});
		const search = contentEl.createEl("input", {
			type: "search",
			cls: "vh-modal-input",
			attr: { placeholder: "Search deleted notes…" },
		});
		search.addEventListener("input", () => {
			this.query = search.value.toLowerCase();
			this.renderList();
		});
		this.listEl = contentEl.createDiv({ cls: "vh-deleted-list" });
		this.listEl.createDiv({ cls: "vh-muted vh-pad", text: "Looking for deleted notes…" });
		try {
			const all = await this.plugin.store.listNotes();
			this.notes = all
				.filter((n) => !(this.app.vault.getAbstractFileByPath(n.path) instanceof TFile))
				.sort((a, b) => b.lastModified - a.lastModified);
		} catch (e) {
			this.listEl.empty();
			this.listEl.createDiv({ cls: "vh-muted vh-pad", text: "Couldn't read the history folder." });
			return;
		}
		this.renderList();
		search.focus();
	}

	private renderList(): void {
		this.listEl.empty();
		const shown = this.notes.filter((n) => n.path.toLowerCase().includes(this.query));
		if (!shown.length) {
			const empty = this.listEl.createDiv({ cls: "vh-deleted-empty" });
			setIcon(empty.createDiv({ cls: "vh-empty-icon" }), "party-popper");
			empty.createDiv({ text: this.notes.length ? "No deleted notes match your search." : "No deleted notes — nothing has been lost." });
			return;
		}
		this.listEl.createDiv({ cls: "vh-muted vh-small vh-pad-x", text: plural(shown.length, "deleted note") });
		for (const n of shown) {
			const row = this.listEl.createDiv({ cls: "vh-deleted-row" });
			setIcon(row.createDiv({ cls: "vh-deleted-icon" }), "file-x-2");
			const info = row.createDiv({ cls: "vh-deleted-info" });
			const name = n.path.split("/").pop() ?? n.path;
			info.createDiv({ cls: "vh-deleted-name", text: name.replace(/\.md$/i, "") });
			const folder = n.path.includes("/") ? n.path.slice(0, n.path.lastIndexOf("/")) : "Vault root";
			info.createDiv({ cls: "vh-deleted-meta", text: `${folder} · last saved ${fromNow(n.lastModified)}` });
			const actions = row.createDiv({ cls: "vh-deleted-actions" });
			actions.createEl("button", { text: "History" }).addEventListener("click", () => {
				this.close();
				void this.plugin.openHistory(n.path);
			});
			const restore = actions.createEl("button", { cls: "mod-cta", text: "Restore" });
			restore.addEventListener("click", async () => {
				restore.disabled = true;
				try {
					const file = await this.plugin.recoverDeleted(n.path);
					if (file) {
						this.notes = this.notes.filter((x) => x !== n);
						this.renderList();
					}
				} finally {
					restore.disabled = false;
				}
			});
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** A notice with an Undo button. */
export function undoNotice(message: string, undo: () => Promise<unknown>): void {
	const frag = createFragment((f) => {
		const box = f.createDiv({ cls: "vh-notice" });
		box.createDiv({ cls: "vh-notice-body", text: message });
		const btn = box.createEl("button", { text: "Undo" });
		btn.addEventListener("click", async () => {
			try {
				await undo();
				new Notice("Undone.");
			} catch (e) {
				new Notice(`Couldn't undo: ${e instanceof Error ? e.message : e}`);
			}
		});
	});
	new Notice(frag, 10000);
}
