# AutoSave & Version History for Obsidian

Word-style AutoSave for your notes. **Every change you make is saved as a version while you type.** Open a note's history to see a timeline, see exactly what was added (green) and deleted (red), scrub back through time, and restore anything with one click.

![Version history, light theme](docs/history-light.png)

![Comparing an old draft with the note as it is now, dark theme](docs/compare-dark.png)

## What it does

- **Saves as you type.** A new version every few seconds while you write, plus one whenever you pause. The status bar shows **Saving… → ✓ Saved**, like Word's title bar.
- **A readable timeline.** Hundreds of saves are grouped into editing sessions ("9:12 – 9:41 AM · 34 saves · +312 words"), by day. Expand a session to see every save inside it.
- **Track changes.** Pick any version to see what changed, word by word, with added text underlined in green and deleted text struck through in red. Use ↑/↓ to jump between changes.
- **Compare with now.** Shows how an old version differs from your note today. **Click any single change to undo just that part.** For example, bring back one deleted paragraph without losing anything you wrote since.
- **Read mode.** Read an old version as formatted text.
- **Time slider.** Drag the slider at the bottom to watch the note change over time. Arrow keys work too.
- **Named versions.** Bookmark a version as "First draft", "Sent to editor" and so on. Named versions get a ★ and a filter of their own.
- **Restore safely.** Restoring always saves your current text first, and the notice has an **Undo** button. If the note is open, Ctrl/Cmd+Z works too.
- **Recover deleted notes.** Deleted notes keep their history. Use *Recover deleted notes* to bring one back.
- **Safety net.** If a big part of a note suddenly disappears (a slip of the keyboard, or a sync glitch overwriting it), you get a warning with a **Review changes** button.
- **Changes from outside are caught.** If OneDrive, another app or another plugin changes a note, that change is saved as its own version and labelled "Outside change".

## Where the history lives

In your vault, in a hidden folder called **`.version-history`** (you can rename it in settings). Because it's inside the vault, **OneDrive backs it up along with everything else**. You don't need to set anything up for the cloud.

- **Only text is stored.** Images, PDFs, audio and video are never copied; in your notes they're just links. Only Markdown is tracked by default. You can add other text types such as `canvas` or `txt`.
- **It stays small.** Each save stores only what changed, not a whole new copy. The size is shown in settings.
- **It's readable without the plugin.** The folder mirrors your vault (`.version-history/Stories/The Lighthouse.md/…`), and each file is plain text (JSON lines), one file per day per device.

## Why it can't lose your data

- **It never overwrites history.** History files are only ever *added to*, never rewritten.
- **No sync conflicts.** Each computer writes its own history files, so two devices never write the same file and OneDrive has nothing to conflict over. History from all your devices shows up together, labelled with the device name.
- **Damage is caught.** Every version stores a fingerprint of its exact text, and when a version is rebuilt it's checked against it. If a file gets damaged (for example by an interrupted sync), only the few versions next to the damage are affected. They're marked as damaged instead of being shown as wrong text.
- **Interrupted saves are handled.** If a save fails (a file locked by OneDrive, a full disk), it is retried on its own. The plugin never adds to a file after a failed write; it starts a clean one instead.
- **It only touches your notes when you ask.** That means Restore, or undoing a change, and both save your current text first.
- **Renames are followed.** Renaming or moving a note or folder moves its history with it.
- **Pending saves are finished when Obsidian closes.**

## Installing

1. Download **`main.js`**, **`manifest.json`** and **`styles.css`** from this repository.
2. In your vault, create the folder `.obsidian/plugins/autosave-version-history/` and put the three files in it.
3. In Obsidian, go to **Settings → Community plugins**, turn on community plugins if needed, press the refresh button, and enable **AutoSave & Version History**.

## Using it

- **Open a note's history** with the clock button at the top-right of the note, the **Saved** indicator in the status bar, the ribbon icon, or by right-clicking a note → **Version history**.
- **Commands** (Ctrl/Cmd+P):
  - *Open version history for this note*
  - *Name the current version…*
  - *Save a version now*
  - *Recover deleted notes*
  - *Turn AutoSave on or off*
  - *Snapshot every note*: saves a first version of every note that doesn't have one yet, so even notes you haven't touched are protected.
- **Keyboard shortcuts in the history view:**
  - ↑/↓: move through the timeline
  - ←/→: step one save at a time
  - `[` / `]`: previous/next change

## Settings

- How often to save while typing (default: every 5 seconds, plus whenever you pause)
- This device's name
- File types to track and folders to skip
- Large-deletion warning on/off, and how much has to disappear to trigger it
- Whether to show the status bar indicator and the header button
- Which view opens first (Changes, Compare with now or Read)
- Whether to hide unchanged parts of long notes
- How saves are grouped into sessions
- Where the history folder lives (existing history is moved for you), and how much space it uses

## For developers

```bash
npm install
npm test        # 27 tests: storage, deltas, corruption, renames, restore, retry
npm run build   # type-check and bundle main.js
```

The code is in `src/`:

- `core/`: the storage engine, with no Obsidian dependencies
- `tracker.ts`: decides when to save
- `ui/`: the history view, modals, settings and status bar
