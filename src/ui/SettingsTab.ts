import { App, Notice, PluginSettingTab, Setting, normalizePath } from "obsidian";
import { icon as setIcon } from "./icons";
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
		containerEl.addClass("vh-settings");

		const intro = containerEl.createDiv({ cls: "vh-settings-intro" });
		setIcon(intro.createDiv({ cls: "vh-settings-intro-icon" }), "history");
		const introText = intro.createDiv();
		introText.createDiv({ cls: "vh-settings-intro-title", text: "AutoSave & Version History" });
		introText.createDiv({
			cls: "vh-settings-intro-body",
			text: "Every change you make is saved as a version, like Word's AutoSave. Open the history from the clock button at the top of a note, the status bar, or the right-click menu.",
		});

		new Setting(containerEl)
			.setName("AutoSave")
			.setDesc("Save versions of your notes automatically while you write.")
			.addToggle((t) => t.setValue(s.enabled).onChange((v) => void p.setEnabled(v)));

		new Setting(containerEl)
			.setName("Save a version every")
			.setDesc("While you're typing, a new version is saved at most this often — and always right after you pause. Shorter means more detail.")
			.addDropdown((d) =>
				d
					.addOptions({
						"2": "2 seconds",
						"5": "5 seconds (recommended)",
						"15": "15 seconds",
						"30": "30 seconds",
						"60": "1 minute",
						"300": "5 minutes",
					})
					.setValue(String(s.intervalSeconds))
					.onChange(async (v) => {
						s.intervalSeconds = Number(v);
						await p.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("This device's name")
			.setDesc("Shown next to versions so you can tell which computer made them — handy when your vault syncs between devices with OneDrive.")
			.addText((t) =>
				t.setValue(p.deviceName).onChange((v) => {
					p.setDeviceName(v.trim() || p.defaultDeviceName());
				})
			);

		new Setting(containerEl).setName("What gets saved").setHeading();

		new Setting(containerEl)
			.setName("File types")
			.setDesc("Text files only, separated by commas (for example: md, canvas, txt). Images, PDFs, audio and video are never copied — in your notes they're just links.")
			.addText((t) =>
				t
					.setPlaceholder("md")
					.setValue(s.extensions)
					.onChange(async (v) => {
						s.extensions = v;
						await p.saveSettings();
						p.tracker.refreshFilters();
					})
			);

		new Setting(containerEl)
			.setName("Folders to skip")
			.setDesc("One folder per line. Notes inside these folders won't get versions (for example a templates folder).")
			.addTextArea((t) => {
				t.setPlaceholder("Templates\nArchive/Old")
					.setValue(s.excludedFolders)
					.onChange(async (v) => {
						s.excludedFolders = v;
						await p.saveSettings();
						p.tracker.refreshFilters();
					});
				t.inputEl.rows = 3;
			});

		new Setting(containerEl)
			.setName("Skip files larger than")
			.setDesc("Very large files are left alone to keep things fast.")
			.addDropdown((d) =>
				d
					.addOptions({ "1024": "1 MB", "5120": "5 MB", "20480": "20 MB" })
					.setValue(String(s.maxFileSizeKB))
					.onChange(async (v) => {
						s.maxFileSizeKB = Number(v);
						await p.saveSettings();
					})
			);

		new Setting(containerEl).setName("Safety net").setHeading();

		new Setting(containerEl)
			.setName("Warn me about big deletions")
			.setDesc("If a large part of a note disappears at once — a slip of the keyboard, or a sync glitch overwriting it — you'll get a notice with a button to review and undo it.")
			.addToggle((t) =>
				t.setValue(s.deletionGuard).onChange(async (v) => {
					s.deletionGuard = v;
					await p.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("Warn when this much disappears at once")
			.addSlider((sl) =>
				sl
					.setLimits(20, 90, 10)
					.setValue(s.deletionThreshold)
					.setDynamicTooltip()
					.onChange(async (v) => {
						s.deletionThreshold = v;
						await p.saveSettings();
					})
			)
			.setDesc("Percentage of the note's text.");

		new Setting(containerEl)
			.setName("Recover deleted notes")
			.setDesc("Deleted notes keep their history. Browse them and bring any of them back.")
			.addButton((b) => b.setButtonText("Browse deleted notes").onClick(() => new DeletedNotesModal(p).open()));

		new Setting(containerEl)
			.setName("Snapshot every note now")
			.setDesc("Saves a first version of every note that doesn't have one yet, so even notes you haven't touched can be recovered if something (like a sync conflict) overwrites them.")
			.addButton((b) => b.setButtonText("Snapshot all notes").onClick(() => void p.snapshotAll()));

		new Setting(containerEl).setName("Display").setHeading();

		new Setting(containerEl)
			.setName("Show “Saved” in the status bar")
			.addToggle((t) =>
				t.setValue(s.showStatusBar).onChange(async (v) => {
					s.showStatusBar = v;
					await p.saveSettings();
					p.statusBar?.update();
				})
			);

		new Setting(containerEl)
			.setName("Show the history button at the top of notes")
			.addToggle((t) =>
				t.setValue(s.showHeaderButton).onChange(async (v) => {
					s.showHeaderButton = v;
					await p.saveSettings();
					p.refreshHeaderButtons();
				})
			);

		new Setting(containerEl)
			.setName("Open history showing")
			.addDropdown((d) =>
				d
					.addOptions({ changes: "What changed in each version", current: "Comparison with the note as it is now", preview: "The version as formatted text" })
					.setValue(s.defaultMode)
					.onChange(async (v) => {
						s.defaultMode = v as ViewMode;
						await p.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Hide unchanged parts of long notes")
			.setDesc("Only show the paragraphs around each change, with a bar you can click to show the rest.")
			.addToggle((t) =>
				t.setValue(s.collapseUnchanged).onChange(async (v) => {
					s.collapseUnchanged = v;
					await p.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("Group saves into one session when they're less than")
			.setDesc("Saves made close together are shown as one editing session you can expand.")
			.addDropdown((d) =>
				d
					.addOptions({ "5": "5 minutes apart", "15": "15 minutes apart", "30": "30 minutes apart", "60": "1 hour apart" })
					.setValue(String(s.sessionGapMinutes))
					.onChange(async (v) => {
						s.sessionGapMinutes = Number(v);
						await p.saveSettings();
					})
			);

		new Setting(containerEl).setName("Storage").setHeading();

		let folderValue = s.historyFolder;
		new Setting(containerEl)
			.setName("History folder")
			.setDesc("Where versions are kept, inside your vault (so OneDrive backs them up too). A name starting with a dot keeps it hidden from Obsidian's file list and search. Existing history is moved for you.")
			.addText((t) =>
				t.setValue(s.historyFolder).onChange((v) => {
					folderValue = v;
				})
			)
			.addButton((b) =>
				b.setButtonText("Move").onClick(async () => {
					const target = normalizePath(folderValue.trim());
					if (!target || target === "/" || target === s.historyFolder) return;
					if (target === this.app.vault.configDir || target.startsWith(this.app.vault.configDir + "/")) {
						new Notice("Please choose a folder outside Obsidian's settings folder.");
						return;
					}
					try {
						await p.moveHistoryFolder(target);
						new Notice(`History is now kept in “${target}”.`);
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
				usage.setDesc(
					notes.length
						? `${formatBytes(bytes)} for ${plural(notes.length, "note")}. Text is tiny, and only the changes are stored, so this grows slowly.`
						: "Nothing saved yet."
				);
			})
			.catch(() => usage.setDesc("Couldn't read the history folder."));

		const foot = containerEl.createDiv({ cls: "vh-settings-foot" });
		foot.setText(
			"How it stays safe: history files are only ever added to, never rewritten, and each computer writes its own files — so OneDrive can't create conflicts. Every version carries a fingerprint, and restoring always saves your current text first."
		);
	}
}
