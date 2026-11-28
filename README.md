# AutoSave & Version History for Obsidian

Word-style AutoSave for your notes. Every change is saved as a version while you type, and nothing is ever overwritten. When you restore an old version, the edits you'd moved past are kept as a branch you can go back to. You can also travel through your note's history in 3D and watch your writing replay key by key.

![Time Travel](docs/time-travel.gif)

![Time Travel, light](docs/time-travel-light.png)

## History view

Open it from the clock button on any note, the **Saved** indicator in the status bar, or by right-clicking a note.

![Version history](docs/history-light.png)

- **The version list** groups your saves by day and by editing session. When branches exist, they show up as lanes next to the main line.
- **Changes** shows what changed in the selected version, word by word. Added text is shaded green and removed text is struck through.
- **Compare** shows how an old version differs from your note now. **Click any single change to undo just that part.**
- **Read** shows the version as formatted text.
- **Restore** never overwrites anything. Your current text is saved first, the old version becomes the current one, and everything after it stays intact as a **branch**. Undoing a restore makes that branch current again.
- **Removed passages:** anything you wrote and later deleted (a paragraph, or six words or more) shows up under the moment it disappeared. That includes text removed gradually while holding backspace, and text typed and deleted before it was ever saved, recovered from the typing record. Click one to see it on its own and **Put back** into your note, copy it, or restore the version that had it.

![A removed passage](docs/removed-passage.png)
- **The ⋯ menu** lets you:
  - name a version
  - copy its text
  - save it as a new note
  - hide unchanged text
  - show named versions only

## Time Travel

Press **Time Travel** (or `T`). Every moment in the note's life is a card lying on one plane, along a diagonal line. The line is green in light mode and purple in dark mode. Branches run on parallel lines and bend off where they began, and a quiet strip crosses the lines at **now**.

- **Flat** is for *using* a moment. You're head-on above the card: it's full size and readable, and its typing replays live, key by key, in real time. The rest of the line runs off to the corners, half-faded.
- **3D** is for seeing *where you are*. The camera steps back and tilts over the same plane, so you see the line, its branches and removed passages around you.
- **Moving between moments passes through 3D.**
  - The camera lifts off the plane, travels along the line and comes back down head-on on the next card.
  - A longer jump (several moments back, or onto a branch) lifts higher and sweeps further.
  - Switching between Flat and 3D (`V`) is the same camera moving, not a different screen.
- **Ways to move:** drag the plane (it keeps your momentum), scroll, use the arrow keys, click a card, or click or drag along the **Timeline** on the right.
- **Playback:** the gear on the card opens speeds (1× to 8×) and *Skip long pauses*. `Space` pauses, and **Restore** brings that moment back.

The regular history view never animates. Replay only happens in Time Travel.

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

| | History view | Time Travel |
|---|---|---|
| ↑ / ↓ | move through the list | back / forward in time |
| ← / → | step one save at a time | back / forward in time |
| `[` / `]` | previous / next change | |
| `T` | open Time Travel | |
| Space | | pause / play typing |
| Drag / scroll | | move through time |
| `V` | | switch Flat / 3D |
| Esc | | back to history |

## For developers

```bash
npm install
npm test        # storage, deltas, corruption, renames, restore, retries, typing replay, branches
npm run build   # type-check and bundle main.js
```

The code is in `src/`:

- `core/`: storage, the branch timeline, and the typing recorder/replay, with no Obsidian dependencies
- `tracker.ts`: decides when to save
- `typingCapture.ts`: the editor hook for typing
- `ui/`: the history view, Time Travel and replay
