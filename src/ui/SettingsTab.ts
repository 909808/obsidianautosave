import { App, Notice, PluginSettingTab, Setting, normalizePath } from "obsidian";
import type VersionHistoryPlugin from "../main";
import { ACTIVITY_DIR } from "../core/activity";
import { formatBytes, plural } from "../time";
import { DeletedNotesModal } from "./modals";

/**
 * Three groups: Saving, What's recorded, Display. Everything else is either
 * remembered from how you use the history view (Changes / Compare / Read,
 * hiding unchanged text) or a sensible fixed default.
 */
export class VHSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: VersionHistoryPlugin) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		const p = this.plugin;
		const s = p.settings;
		containerEl.empty();
		const save = () => p.saveSettings();

		// ─────────── Saving ───────────
		new Setting(containerEl).setName("Saving").setHeading();

		new Setting(containerEl)
			.setName("AutoSave")
			.setDesc("Save a version of your notes as you write.")
			.addToggle((t) => t.setValue(s.enabled).onChange((v) => void p.setEnabled(v)));

		new Setting(containerEl)
			.setName("While typing, save every")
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
			.setDesc("One per line. Nothing in them is saved or recorded.")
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

		new Setting(containerEl)
			.setName("Snapshot every note")
			.setDesc("Save a first version of every note that has none yet, so notes you haven't touched are covered too.")
			.addButton((b) =>
				b.setButtonText("Snapshot").onClick(async () => {
					b.setDisabled(true);
					await p.snapshotAll((done, total) => b.setButtonText(`${done} / ${total}`));
					b.setButtonText("Done");
				})
			);

		// ─────────── What's recorded ───────────
		new Setting(containerEl).setName("What's recorded").setHeading();

		new Setting(containerEl)
			.setName("Typing")
			.setDesc("Every keystroke, with timing, alongside each version, so text you typed and deleted before it was saved stays searchable. About 1–2 KB per minute of typing.")
			.addToggle((t) =>
				t.setValue(s.recordTyping).onChange(async (v) => {
					s.recordTyping = v;
					if (!v) p.typing?.clear();
					await save();
				})
			);

		new Setting(containerEl)
			.setName("Activity")
			.setDesc("A daily log of how you work in your notes: which note you're in, reading, stepping away, where new notes and pasted text came from, what you look up in history. Nothing outside Obsidian. A few KB a day.")
			.addToggle((t) =>
				t.setValue(s.recordActivity).onChange(async (v) => {
					s.recordActivity = v;
					await save();
				})
			);

		new Setting(containerEl)
			.setName("Every keystroke")
			.setDesc("Every key you press anywhere in Obsidian (notes, search, the command palette, renames, Canvas…), with timing, how long each key was held, and where you were. Password fields are never recorded, characters typed in Settings are hidden, and skipped folders stay skipped. About 0.3 MB per hour of typing.")
			.addToggle((t) =>
				t.setValue(s.recordKeys).onChange(async (v) => {
					s.recordKeys = v;
					if (!v) p.activity?.keys.flush();
					await save();
				})
			);

		new Setting(containerEl)
			.setName("Deleted notes")
			.setDesc("Deleted notes keep their history and can be brought back.")
			.addButton((b) => b.setButtonText("Browse").onClick(() => new DeletedNotesModal(p).open()));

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
						p.center.add({ kind: "done", title: `History moved to “${target}”` });
					} catch (e) {
						p.center.error(`Couldn't move the history folder: ${e instanceof Error ? e.message : e}`);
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

		// the device name only matters once a second computer shares this vault
		const deviceSlot = containerEl.createDiv();
		void this.otherDevices().then((others) => {
			if (!others) return;
			new Setting(deviceSlot)
				.setName("This computer's name")
				.setDesc("Shown on versions that came from it, on your other computers.")
				.addText((t) => t.setValue(p.deviceName).onChange((v) => p.setDeviceName(v.trim() || p.defaultDeviceName())));
		});

		// ─────────── Display ───────────
		new Setting(containerEl).setName("Display").setHeading();

		new Setting(containerEl)
			.setName("Status bar icon")
			.setDesc("Shows that your note is saved; click it for the notification center, History and Search.")
			.addToggle((t) =>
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

		new Setting(containerEl).setName("In right-click menus").addToggle((t) =>
			t.setValue(s.showMenuItems).onChange(async (v) => {
				s.showMenuItems = v;
				await save();
			})
		);
	}

	/** Has another computer written to this vault's history? (each one keeps its own activity folder) */
	private async otherDevices(): Promise<boolean> {
		try {
			const fs = this.app.vault.adapter;
			const dir = normalizePath(`${this.plugin.store.root}/${ACTIVITY_DIR}`);
			if (!(await fs.exists(dir))) return false;
			const l = await fs.list(dir);
			return l.folders.some((f) => !f.endsWith(`/${this.plugin.deviceId}`));
		} catch {
			return false;
		}
	}
}
