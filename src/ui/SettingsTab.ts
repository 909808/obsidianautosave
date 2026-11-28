import { App, Notice, PluginSettingTab, Setting, normalizePath } from "obsidian";
import type VersionHistoryPlugin from "../main";
import type { ViewMode } from "../settings";
import { formatBytes, plural } from "../time";
import { DeletedNotesModal } from "./modals";

export class VHSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: VersionHistoryPlugin) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		const p = this.plugin;
		const s = p.settings;
		containerEl.empty();

		const save = async () => {
			await p.saveSettings();
		};

		new Setting(containerEl)
			.setName("AutoSave")
			.setDesc("Save a version of your notes automatically as you write.")
			.addToggle((t) => t.setValue(s.enabled).onChange((v) => void p.setEnabled(v)));

		new Setting(containerEl)
			.setName("Save while typing every")
			.setDesc("A version is also saved whenever you pause.")
			.addDropdown((d) =>
				d
					.addOptions({ "2": "2 seconds", "5": "5 seconds", "15": "15 seconds", "30": "30 seconds", "60": "1 minute", "300": "5 minutes" })
					.setValue(String(s.intervalSeconds))
					.onChange(async (v) => {
						s.intervalSeconds = Number(v);
						await save();
					})
			);

		new Setting(containerEl)
			.setName("Device name")
			.setDesc("Shown on versions synced from another computer.")
			.addText((t) => t.setValue(p.deviceName).onChange((v) => p.setDeviceName(v.trim() || p.defaultDeviceName())));

		new Setting(containerEl)
			.setName("Record typing")
			.setDesc("Keep every keystroke, with timing, alongside each version. Text you type and delete before it's saved stays searchable. About 1–2 KB per minute of typing.")
			.addToggle((t) =>
				t.setValue(s.recordTyping).onChange(async (v) => {
					s.recordTyping = v;
					if (!v) p.typing?.clear();
					await save();
				})
			);

		new Setting(containerEl)
			.setName("Record activity")
			.setDesc("Keep a daily log of how you work in your notes: which note you're in and how you're viewing it, scrolling while reading, stepping away, cursor jumps and selections, where new notes and pasted text came from, and what you look up in history. Nothing outside Obsidian. A few KB a day, in the history folder.")
			.addToggle((t) =>
				t.setValue(s.recordActivity).onChange(async (v) => {
					s.recordActivity = v;
					await save();
				})
			);

		new Setting(containerEl).setName("What's saved").setHeading();

		new Setting(containerEl)
			.setName("File types")
			.setDesc("Text files only, comma separated. Images, PDFs and videos are never copied.")
			.addText((t) =>
				t
					.setPlaceholder("md")
					.setValue(s.extensions)
					.onChange(async (v) => {
						s.extensions = v;
						await save();
						p.tracker.refreshFilters();
					})
			);

		new Setting(containerEl)
			.setName("Folders to skip")
			.setDesc("One per line.")
			.addTextArea((t) => {
				t.setPlaceholder("Templates")
					.setValue(s.excludedFolders)
					.onChange(async (v) => {
						s.excludedFolders = v;
						await save();
						p.tracker.refreshFilters();
					});
				t.inputEl.rows = 3;
			});

		new Setting(containerEl).setName("Skip files larger than").addDropdown((d) =>
			d
				.addOptions({ "1024": "1 MB", "5120": "5 MB", "20480": "20 MB" })
				.setValue(String(s.maxFileSizeKB))
				.onChange(async (v) => {
					s.maxFileSizeKB = Number(v);
					await save();
				})
		);

		new Setting(containerEl).setName("Safety").setHeading();

		new Setting(containerEl)
			.setName("Deleted notes")
			.setDesc("Deleted notes keep their history and can be brought back.")
			.addButton((b) => b.setButtonText("Browse").onClick(() => new DeletedNotesModal(p).open()));

		new Setting(containerEl)
			.setName("Snapshot every note")
			.setDesc("Save a first version of every note that has none yet, so untouched notes are protected too.")
			.addButton((b) => b.setButtonText("Snapshot").onClick(() => void p.snapshotAll()));

		new Setting(containerEl).setName("Display").setHeading();

		new Setting(containerEl).setName("Status bar indicator").addToggle((t) =>
			t.setValue(s.showStatusBar).onChange(async (v) => {
				s.showStatusBar = v;
				await save();
				p.statusBar?.update();
			})
		);

		new Setting(containerEl).setName("History button on notes").addToggle((t) =>
			t.setValue(s.showHeaderButton).onChange(async (v) => {
				s.showHeaderButton = v;
				await save();
				p.refreshHeaderButtons();
			})
		);

		new Setting(containerEl).setName("Sidebar icon").addToggle((t) =>
			t.setValue(s.showRibbonIcon).onChange(async (v) => {
				s.showRibbonIcon = v;
				await save();
				p.refreshRibbonIcon();
			})
		);

		new Setting(containerEl)
			.setName("Pop-ups after restoring")
			.setDesc("The pop-up (with Undo) after you restore a version, put text back or undo a change, and the one after copying. Errors still show. Without it, you can still go back from the history: nothing is ever lost.")
			.addToggle((t) =>
				t.setValue(s.actionNotices).onChange(async (v) => {
					s.actionNotices = v;
					await save();
				})
			);

		new Setting(containerEl)
			.setName("Notify when a lot is deleted at once")
			.setDesc("A pop-up when much of a note disappears in one go (a slip, or a sync overwriting it). Everything is still saved in history either way.")
			.addToggle((t) =>
				t.setValue(s.deletionGuard).onChange(async (v) => {
					s.deletionGuard = v;
					await save();
					this.display();
				})
			);

		if (s.deletionGuard) {
			new Setting(containerEl)
				.setName("How much counts as a lot")
				.setDesc("Share of the note that has to vanish at once.")
				.addSlider((sl) =>
					sl
						.setLimits(20, 90, 10)
						.setValue(s.deletionThreshold)
						.setDynamicTooltip()
						.onChange(async (v) => {
							s.deletionThreshold = v;
							await save();
						})
				);
		}

		new Setting(containerEl).setName("Open history in").addDropdown((d) =>
			d
				.addOptions({ changes: "Changes", current: "Compare", preview: "Read" })
				.setValue(s.defaultMode)
				.onChange(async (v) => {
					s.defaultMode = v as ViewMode;
					await save();
				})
		);

		new Setting(containerEl)
			.setName("Hide unchanged text")
			.setDesc("In long notes, show only the parts around each change.")
			.addToggle((t) =>
				t.setValue(s.collapseUnchanged).onChange(async (v) => {
					s.collapseUnchanged = v;
					await save();
				})
			);

		new Setting(containerEl)
			.setName("Group saves made within")
			.addDropdown((d) =>
				d
					.addOptions({ "5": "5 minutes", "15": "15 minutes", "30": "30 minutes", "60": "1 hour" })
					.setValue(String(s.sessionGapMinutes))
					.onChange(async (v) => {
						s.sessionGapMinutes = Number(v);
						await save();
					})
			);

		new Setting(containerEl).setName("Storage").setHeading();

		let folderValue = s.historyFolder;
		new Setting(containerEl)
			.setName("History folder")
			.setDesc("Inside your vault, so OneDrive backs it up. A leading dot keeps it hidden in Obsidian.")
			.addText((t) => t.setValue(s.historyFolder).onChange((v) => (folderValue = v)))
			.addButton((b) =>
				b.setButtonText("Move").onClick(async () => {
					const target = normalizePath(folderValue.trim());
					if (!target || target === "/" || target === s.historyFolder) return;
					if (target === this.app.vault.configDir || target.startsWith(this.app.vault.configDir + "/")) {
						new Notice("Choose a folder outside Obsidian's settings folder.");
						return;
					}
					try {
						await p.moveHistoryFolder(target);
						new Notice(`History moved to “${target}”.`);
					} catch (e) {
						new Notice(`Couldn't move the history folder: ${e instanceof Error ? e.message : e}`);
					}
					this.display();
				})
			);

		const usage = new Setting(containerEl).setName("Space used").setDesc("Calculating…");
		void p.store
			.listNotes()
			.then((notes) => {
				const bytes = notes.reduce((n, x) => n + x.bytes, 0);
				usage.setDesc(notes.length ? `${formatBytes(bytes)} across ${plural(notes.length, "note")}.` : "Nothing yet.");
			})
			.catch(() => usage.setDesc("Couldn't read the history folder."));
	}
}
