# AutoSave & Version History for Obsidian

Word-style AutoSave for your notes. Every change is saved as a version while you type. You can see exactly what changed, restore anything, and fly back through time with your typing replayed key by key.

![Time Travel](docs/time-travel.gif)

![Version history](docs/history-light.png)

## What it does

### History view
Open it from the clock button on any note, the **Saved** indicator in the status bar, or by right-clicking a note.

- **The version list:** your saves, grouped by day and by editing session ("9:12 – 9:41 AM · +312 words"). Expand a session to see every save in it.
- **Changes:** what changed in the selected version, word by word. Added text is shaded green and removed text is struck through.
- **Compare:** how an old version differs from your note now. **Click any single change to undo just that part.** For example, you can bring back one deleted paragraph and keep everything you wrote since.
- **Read:** the version as formatted text.
- **Restore:** saves your current text first, and comes with an **Undo** button.
- **The ⋯ menu** holds everything else:
  - name a version ("First draft")
  - copy its text
  - save it as a new note
  - hide unchanged text
  - show named versions only

### Time Travel
Press **Time Travel** (or `T`). Your versions become a stack of windows receding into the distance:

- Scroll, use ↑/↓, or click a window to travel through time. It glides with spring physics instead of jumping.
- The timeline on the right edge magnifies under your cursor, like the Dock.
- **Typing replay:** the front window plays back how that text was written, key by key and at your real speed, with a live words-per-minute readout. Long sessions are sped up a little so they don't drag on.
- `Space` pauses the replay, `Esc` (or **Done**) goes back, and **Restore** brings that version back.

The regular history view never animates. Replay only happens in Time Travel. You can set it to loop, play once, or not start on its own.

### Safety net
- **Big deletions:** if much of a note suddenly vanishes (a slip, or a sync overwriting it), you get a notice with a button to review it.
- **Outside changes:** changes from OneDrive, other apps or plugins are saved as their own versions.
- **Deleted notes** keep their history. Use **Recover deleted notes** to bring one back.

## Where the history lives

History is stored in a hidden folder in your vault, **`.version-history`**, so **OneDrive backs it up with everything else.**

- **Only text is stored.** Images, PDFs and videos are never copied.
- **Only changes are stored**, not whole copies, so it stays small.
- **Typing records** add about 1–2 KB per minute of typing. You can turn them off in settings.
- **Readable without the plugin.** The folder mirrors your vault, and each file is plain text (JSON lines).

## Why it can't lose your data

- **History is never overwritten.** History files are only ever added to.
- **No sync conflicts.** Each computer writes its own files, so OneDrive never has two devices writing the same file.
- **Damage is caught.** Every version carries a fingerprint of its exact text. A damaged file only affects the versions right next to the damage, and they're shown as damaged rather than as wrong text.
- **Failed saves retry on their own.** After a failed write, history starts a clean file instead of adding to the damaged one.
- **Typing records are checked.** They're stored in the same line as their version and verified before replay. A record that doesn't match exactly is skipped, never shown wrong.
- **It only edits your notes when you ask** (Restore, or undoing a change), and it saves your current text first.
- **Renames are followed.** Renaming or moving notes and folders moves their history with them.

## Installing

1. Download **`main.js`**, **`manifest.json`** and **`styles.css`** from this repository.
2. Put them in `<your vault>/.obsidian/plugins/autosave-version-history/`.
3. In Obsidian, go to **Settings → Community plugins**, refresh the list, and enable **AutoSave & Version History**.

To make sure notes you haven't edited yet are protected too, run **Snapshot every note** once from the command palette.

## Keyboard

| | History view | Time Travel |
|---|---|---|
| ↑ / ↓ | move through the list | back / forward in time |
| ← / → | step one save at a time | back / forward in time |
| `[` / `]` | previous / next change | |
| `T` | open Time Travel | |
| Space | | pause / play typing |
| Esc | | close |

## For developers

```bash
npm install
npm test        # 31 tests: storage, deltas, corruption, renames, restore, retries, typing replay
npm run build   # type-check and bundle main.js
```

The code is in `src/`:

- `core/`: the storage engine and the typing recorder/replay, with no Obsidian dependencies
- `tracker.ts`: decides when to save
- `typingCapture.ts`: the editor hook for typing
- `ui/`: the history view, Time Travel and replay
