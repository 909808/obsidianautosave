# AutoSave & Version History for Obsidian

Word-style AutoSave for your notes. Every change is saved as a version while you type, and nothing is ever overwritten. Restoring an old version keeps the edits you'd moved past as a branch you can go back to. Anything you delete stays in the history, at the spot where you deleted it.

![Lanes](docs/lanes.gif)

## History view

Open it from the clock button on any note, the **Saved** indicator in the status bar, or by right-clicking a note. It sits in a normal tab, with no extra header. Its buttons are in the tab's own header: **Lanes** and the **⋯** menu.

![Version history](docs/history-light.png)

- **The version list** groups your saves by day and by editing session. Branches show up as lanes next to the main line.
- **Changes** shows what changed in the selected version, word by word. Added text is shaded and removed text is struck through.
- **Compare** shows how an old version differs from your note now. **Click any single change to undo just that part.**
- **Read** shows the version as formatted text.
- **Restore** never overwrites anything. Your current text is saved first, then the old version becomes the current one, and everything after it stays intact as a **branch**. Undoing a restore makes that branch current again.
- **The ⋯ menu** lets you:
  - name a version
  - copy its text
  - save it as a new note
  - hide unchanged text
  - show named versions only

### Deleting freely

Delete whatever you like: it's still in the history, where it happened.

- A session that removed a passage says so in the list (*2 passages removed*).
- Open it in **Changes** and the deleted text is right there, struck through, in place.
- Click it and choose **Put back into the note**. It goes back where it was in your note as it is now, even if you've written more since.

This also catches text deleted gradually with backspace, and text typed and deleted between saves (from the typing record).

## Lanes

Press the **Lanes** button in the tab header (or `L`) to see the same history as a map.

![Lanes, zoomed out](docs/lanes-light.png)

- **Each card is a moment**, laid out left to right in time. The main line is a green lane in light mode and purple in dark mode. Each branch runs on its own grey lane above it, joined where it split off.
- **Move around it like a canvas.** Drag, or scroll with two fingers on a trackpad, and it settles on the nearest card when you stop. A mouse wheel moves along time. Clicking a card or using the arrow keys travels there *along the lanes*, never cutting across.
- **Zoom in to open a moment.** Pinch in (or press `+`, `Enter`, or double-click) and the card opens full size and replays how it was typed, key by key.
  - Pause it with `Space`, and drag the slider to any point.
  - The clock shows the exact time of what's on screen.
  - The speed chip cycles 1× to 8×.
- **Zoom out to roam again.** While a card is open, scrolling reads it and never moves the map. Pinch out (or press `−` or `Esc`) to close it.
- **Open this moment** takes the exact text on screen, even between two saves, back to the history view (*instance mode*). There you can see its changes, compare it with your note, or **Restore** it. A restored moment is saved as a new version, and nothing after it is lost.

![An open moment](docs/lanes-open-dark.png)

![The exact moment, in the history view](docs/moment-dark.png)

## Safety net

- **Big deletions:** if much of a note suddenly vanishes (a slip, or a sync overwriting it), you get a notice with a button to review it.
- **Outside changes:** changes from OneDrive, other apps or plugins are saved as their own versions.
- **Deleted notes** keep their history. Use **Recover deleted notes** to bring one back.

## Where the history lives

History is stored in a hidden folder in your vault, **`.version-history`**, so **OneDrive backs it up with everything else.**

- **Only text is stored.** Images, PDFs and videos are never copied.
- **Typing records** add about 1–2 KB per minute of typing. You can turn them off in settings.
- **Readable without the plugin.** The folder mirrors your vault, and each file is plain text (JSON lines).

## Why it can't lose your data

- **History is never overwritten.** History files are only ever added to. Restores and branches are just new entries that point back at older ones.
- **No sync conflicts.** Each computer writes its own files, so OneDrive never has two devices writing the same file.
- **Damage is caught.** Every version carries a fingerprint of its exact text. A damaged file only affects the versions right next to the damage, and they're shown as damaged rather than as wrong text.
- **Typing records are checked.** They're verified against their version before replay; one that doesn't match exactly is skipped.
- **Failed saves retry on their own.**
- **It only edits your notes when you ask**, and it saves your current text first.
- **Renames are followed.** Renaming or moving notes and folders moves their history with them.

## Installing

1. Download **`main.js`**, **`manifest.json`** and **`styles.css`** from this repository.
2. Put them in `<your vault>/.obsidian/plugins/autosave-version-history/`.
3. In Obsidian, go to **Settings → Community plugins**, refresh the list, and enable **AutoSave & Version History**.

To protect notes you haven't edited yet, run **Snapshot every note** once from the command palette.

## Keyboard

| | History view | Lanes |
|---|---|---|
| ↑ / ↓ | move through the list | switch lane |
| ← / → | step one save at a time | back / forward in time |
| `[` / `]` | previous / next change | |
| `L` | open Lanes | |
| `+` / `Enter` | | open the moment |
| `−` | | close it / zoom out |
| Space | | pause / play typing |
| Esc | | close the moment, then back to the list |

## For developers

```bash
npm install
npm test        # storage, deltas, corruption, renames, restore, retries, typing replay, branches, removed passages
npm run build   # type-check and bundle main.js
```

The code is in `src/`:

- `core/`: storage, the branch timeline, removed-passage tracking, and the typing recorder/replay, with no Obsidian dependencies
- `tracker.ts`: decides when to save
- `typingCapture.ts`: the editor hook for typing
- `ui/`: the history view, Lanes and replay
