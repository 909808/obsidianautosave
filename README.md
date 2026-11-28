# AutoSave & Version History for Obsidian

Word-style AutoSave for your notes. Everything you write is saved as you go, nothing is ever overwritten, and all of it is searchable, including what you deleted.

![Version history](docs/history-light.png)

## Version history

Open it from the clock button on a note, the status bar icon, or by right-clicking a note.

- **The list** shows your saves by day, grouped into writing sessions. Click the arrow on a session to see each save.
- **Changes** shows what changed: added text shaded, deleted text struck through.
- **Compare** shows how a version differs from your note now. Click any change to undo just that part.
- **Read** shows the version formatted.
- **Restore** makes an old version your note again. Your current text is saved first, so you can undo it.
- **⋯ menu:** name a version, copy its text, hide unchanged text, show named versions only.

## Cuts

Delete freely. Anything you cut (six words or more) is kept where it was.

- A session that cut something says so in red: *2 cuts*. Click it to jump to the cuts, struck through in place.
- Click a cut to **put it back into the note**, or copy it.
- This includes text you wrote and cut within the same session, even if it was never saved.

![Cuts](docs/cuts-light.png)

## Search

**Search history** (top of the list, or `/`) searches every version of the note. That includes what you deleted, and text you typed and deleted before it was ever saved. Each result opens the version that had it, with the match highlighted.

![Search](docs/search-dark.png)

**Search version history (all notes)** from the command palette does the same across every note, including deleted ones.

![Search all notes](docs/search-all-dark.png)

## What's recorded

- **Every version** of every note, as text.
- **Every keystroke**, with timing, alongside each version. Pastes, cuts, undos, redos, drag-and-drops and autocompletes are tagged.
- **How you work** (the activity log):
  - which note you're in and how you're viewing it
  - how far you've read
  - when you step away
  - cursor jumps and selections
  - where each new note came from, including the line that linked to it
  - where pasted text was copied from
  - what you looked up in history and what you took back from it
- **Draft markers:** **Mark: a new draft starts here** and **Mark: finished** in the command palette name the current version (*Draft 3*, *Finished*), so the record shows where each draft began and where you stopped.

Nothing outside Obsidian is recorded, only notes AutoSave tracks are ever named, and images, PDFs and videos are never copied. Typing adds about 1–2 KB per minute and activity a few KB a day; both can be turned off in settings.

It all lives in a hidden folder in your vault, **`.version-history`**, as plain JSON lines, so OneDrive backs it up and other tools can read it. **[DATA.md](DATA.md)** describes every field, for you or for a model reading it later.

## Why it can't lose your data

- **History is only ever added to,** never rewritten.
- **No sync conflicts.** Each computer writes its own files.
- **Damage is caught.** Every version carries a fingerprint of its exact text.
- **Failed saves retry on their own.**
- **Big deletions get a notice** with a button to review them, in case a slip or a sync wiped something.
- **Renames and moves are followed,** and deleted notes keep their history (**Recover deleted notes**).
- **It only edits your notes when you ask,** and saves your current text first.

## Installing

1. Download **`main.js`**, **`manifest.json`** and **`styles.css`** from this repository.
2. Put them in `<your vault>/.obsidian/plugins/autosave-version-history/`.
3. In Obsidian, go to **Settings → Community plugins**, refresh the list, and enable **AutoSave & Version History**.

To protect notes you haven't edited yet, run **Snapshot every note** once from the command palette.

## Keyboard

| | |
|---|---|
| ↑ / ↓ | move through the list |
| ← / → | one save back / forward |
| `[` / `]` | previous / next change |
| `/` or Ctrl/Cmd + F | search |
| Esc | clear the search |

## For developers

```bash
npm install
npm test
npm run build
```

- `src/core/`: storage, the timeline, cuts, search and the typing recorder, with no Obsidian dependencies
- `src/tracker.ts`: decides when to save
- `src/typingCapture.ts`: the editor hook for typing
- `src/ui/`: the history view and search
