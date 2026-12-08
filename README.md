# AutoSave & Version History for Obsidian

Word-style AutoSave for your notes. Everything you write is saved as you go, nothing is ever overwritten, and all of it is searchable, including what you deleted.

![Version history](docs/history-light.png)

## Version history

Click the **status bar icon** (bottom right) and choose **History**, or run **Open version history for this note** from the command palette.

- **The list** shows your saves by day, grouped into writing sessions. Click the arrow on a session to see each save.
- **Changes** shows what changed: added text shaded, deleted text struck through.
- **Compare** shows how a version differs from your note now. Click any change to undo just that part.
- **Read** shows the version formatted.
- **Restore** makes an old version your note again. Whatever you write next grows from there as a new branch, and the line you left stays in the tree. Your current text is saved first, so you can undo it.
- **⋯ menu:** copy a version's text, hide unchanged text.
- **Versions are just times,** like Word's. A note's name is its file name.

## The status bar icon

The icon at the bottom right shows that your note is saved. It never changes size, so nothing next to it shifts. Click it for the **notification center**:

- **Where things stand:** saved, saving or not saved, for the note in front of you, with **History** and **Search** buttons.
- **What happened:**
  - restores, put-backs and undone changes, each with **Undo**
  - big deletions, with **Review**
  - saves and errors
- **Nothing pops up** except errors. When there's something new, the icon gets a small dot instead (red for warnings and errors).

**Two commands:** **Open version history for this note** and **Search history**. There's no "save" command: everything is saved as you write.

**Settings** come in three groups:

- **Saving:** AutoSave on/off, how often, file types, folders to skip, snapshot.
- **What's recorded:** typing, activity, every keystroke, deleted notes, the history folder, space used.
- **Display:** the status bar icon, plus the history button on notes, the sidebar icon and right-click menu items (all three off by default).

The history view remembers whether you last used Changes, Compare or Read, and whether unchanged text was hidden.

## Version tree

The **branch button** in the tab header (or `G`) swaps the history for its tree: dots and lines, the first version at the top.

- **Each dot** is a stretch of writing. Every time you went back to a version and wrote on, the tree splits there, and branches split again.
- **The branch you're on** (from the first version to now) is lit in your accent color. When you look at a dot on another branch, that branch lights up softly. Everything else stays grey.
- **It opens at the version you're looking at,** ringed. Hover a dot to see when it was and what changed.
- **Click a dot** to open its text: what was written on that branch, from where it grew. Press the button again and the tree is right where you left it.
- **It's a canvas.** Drag or scroll with two fingers to move around, and pinch (or Ctrl/⌘ + scroll, or `+`/`−`) to zoom. A faint grey checkerboard moves with it. ↑/↓ go up and down a branch, ←/→ go across, and `Enter` opens a dot. Right-click a dot to restore it.

![Version tree](docs/tree-light.png)

![Looking at another branch](docs/tree-dark.png)

## Cuts

Delete freely. Whatever you delete stays in the history, struck through where it was.

- **Changes** shows everything deleted, wherever it was:
  - a word, a sentence or a whole paragraph
  - text that was there before the session
  - text you wrote and deleted within the same session, even before it was ever saved
- A save or session that cut three words or more says so in red: *2 cuts*. Click it to jump to the first one.
- Click any deleted text to **put it back into the note** where it was (even if you've written more since), or to copy it.
- Typos you fix as you go don't clutter it, and neither do half-typed words caught by a save.

![Cuts](docs/cuts-light.png)

## Search

Search reads everything a note has ever said, not just what's in it now. That includes text you cut, and text you typed and deleted before it was ever saved. Every result says what happened to it:

- *In the note · written Nov 3, 9:14 PM*
- *Cut Nov 5, 4:31 PM · written Nov 3, 9:14 PM*
- *Typed and deleted Nov 3, 9:14 PM · never saved*

Filter with **All**, **Cut** or **In the note**. Clicking a result opens the moment it's about: the note now, or the save where it was cut, struck through where it was and highlighted. From there you can put it back or copy it.

- **In one note:** the search box at the top of the version list (or `/`).
- **In every note:** **Search history** from the command palette, or **Search** in the notification center. Deleted notes are included.

Search is fast even across years of notes. Each note keeps a search index (its whole life, written once and updated a save at a time) in `.version-history/.index`. It's rebuilt automatically if it's ever missing, so it's safe to delete.

![Search](docs/search-dark.png)

![Search all notes](docs/search-all-dark.png)

## What's recorded

- **Every version** of every note, as text.
- **Your typing in each note**, keystroke by keystroke with timing, alongside each version. Pastes, cuts, undos, redos, drag-and-drops and autocompletes are tagged.
- **Every key you press anywhere in Obsidian**: notes, titles, search, the command palette, renames, Canvas, dialogs, in pop-out windows too. Each key comes with when it was pressed, how long it was held, the modifiers, and where you were.
- **How you work** (the activity log):
  - which note you're in and how you're viewing it
  - how far you've read
  - when you step away
  - cursor jumps and selections
  - where each new note came from, including the line that linked to it
  - where pasted text was copied from
  - what you looked up in history and what you took back from it

Nothing outside Obsidian is recorded, only notes AutoSave tracks are ever named, and images, PDFs and videos are never copied. Password fields are never recorded, and characters typed in Settings (where API keys go) are hidden. Typing adds about 1–2 KB per minute, every keystroke about 0.3 MB per hour of typing, and activity a few KB a day; each can be turned off in settings.

It all lives in a hidden folder in your vault, **`.version-history`**, as plain JSON lines, so OneDrive backs it up and other tools can read it. **[DATA.md](DATA.md)** describes every field, for you or for a model reading it later.

## Why it can't lose your data

- **History is only ever added to,** never rewritten.
- **No sync conflicts.** Each computer writes its own files.
- **Damage is caught.** Every version carries a fingerprint of its exact text.
- **Failed saves retry on their own.**
- **Big deletions are flagged** in the notification center, with a button to review them, in case a slip or a sync wiped something.
- **Renames and moves are followed,** and deleted notes keep their history (Settings → **Deleted notes**).
- **It only edits your notes when you ask,** and saves your current text first.

## Installing

1. Download **`main.js`**, **`manifest.json`** and **`styles.css`** from this repository.
2. Put them in `<your vault>/.obsidian/plugins/autosave-version-history/`.
3. In Obsidian, go to **Settings → Community plugins**, refresh the list, and enable **AutoSave & Version History**.

To protect notes you haven't edited yet, use **Snapshot every note** once in the plugin's settings.

## Keyboard

| | |
|---|---|
| ↑ / ↓ | move through the list |
| ← / → | one save back / forward |
| `[` / `]` | previous / next change |
| `/` or Ctrl/Cmd + F | search |
| `G` | the version tree (and back) |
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
