# What's recorded, and how to read it

Everything is plain text in the hidden **`.version-history`** folder of your vault (you can change the folder in settings). Each file is JSON lines: one JSON object per line. Skip blank lines and any line that doesn't parse. Files are only ever added to, and each computer writes its own files.

Times (`t`) are milliseconds since 1970 (UTC). Paths (`p`) are paths inside your vault. Only notes AutoSave tracks are ever named: your chosen file types, minus your skipped folders. Nothing outside Obsidian is recorded.

## 1. Versions: `.version-history/<note path>/<date>_<time>_<device>.jsonl`

A note's history, split into segments.

| field | meaning |
|---|---|
| `k` | `"head"` (first line), `"full"` (the whole text in `c`), `"delta"` (changes from the line before, in `d`), or `"label"` (a name given to an earlier version) |
| `t` | when the version was saved |
| `h` | fingerprint of the version's exact text |
| `w` | word count |
| `s` | why it was saved: `edit`, `external` (sync or another app), `baseline` (the note before the first tracked change), `restore`, `manual` |
| `n` | a name given to the version by an older version of the plugin (no longer used) |
| `m` | a short note (*Restored the version from …*) |
| `f` | `[time, fingerprint]` of the version this one was restored from |
| `r` | the typing that led to this version (below) |
| `c` | full text (`full` lines) |
| `d` | delta (`delta` lines): a positive number keeps that many characters, a negative number deletes that many, a string inserts it |
| `p`, `dev`, `dn` | head line only: the note's path when the file was started, and the device id and name |

To rebuild a version's text, start from the nearest `full` line before it and apply each `delta` in order.

### Typing: the `r` field

| field | meaning |
|---|---|
| `b` | fingerprint of the text the typing starts from (the previous version) |
| `s` | time of the first keystroke |
| `e` | entries: `[ms since the previous entry, position, characters deleted, text inserted, gaps?]` |
| `k` | `[entry index, kind]` for edits that weren't typing: `paste`, `cut`, `undo`, `redo`, `drop`, `complete` |

An entry with `gaps` is a run typed key by key (or a run of backspaces). `gaps[i]` is the pause before key `i + 1`, in 10 ms units. An entry without `gaps` happened at once: a paste, an autocomplete, a multi-line edit. Replaying the entries in order onto the previous version gives this version exactly.

## 2. Activity: `.version-history/.activity/<device>/<YYYY-MM-DD>.jsonl`

How you work, day by day. Each line is `{"t": time, "e": event, ...}`.

| `e` | fields | meaning |
|---|---|---|
| `start` | `device`, `version` | Obsidian (or the plugin) started |
| `open` | `p`, `mode` · or `view` (+ `p`) | you moved to a note, or to another kind of view (`view: "untracked"` for a note that isn't tracked) |
| `mode` | `p`, `mode` | you switched how you're viewing the note: `read` (reading view), `live` (live preview), `source` |
| `scroll` | `p`, `s`, `n`, `mode` | where you are in the note: `s` is the line at the top of the screen, `n` the note's length in lines; sampled every 2 s when it moves a line or more |
| `sel` | `p`, `at`, `l` · or `p`, `a`, `h`, `l`, `len` | the cursor jumped somewhere without typing (to line `l`), or you selected text from `a` to `h`; logged once it settles |
| `layout` | `vis` | the notes on screen together |
| `blur` / `focus` | | Obsidian went to the background / came back |
| `idle` / `back` | `since` | no mouse, keyboard or scrolling for 3 minutes while Obsidian was in front / you're back |
| `create` | `p`, `bytes`, `from`, `link`, `ctx` | a new note; `from` is the note you were in (only when you were at the computer), `link` and `ctx` give the line in it that links to the new note |
| `rename` | `p`, `from` | a note was renamed or moved |
| `delete` | `p` | a note was deleted |
| `copy` / `cut` | `p`, `at`, `len`, `h`, `from`, `v` | text copied from a note (`at` = position), or from its history (`from: "history"`, `v` = version) |
| `paste` | `p`, `at`, `len`, `h`, `src` | text pasted; `src` is where it was copied from (`{p, at, t, from}`) or `"outside"` (from outside Obsidian); `h` matches the copy's `h` |
| `hsearch` | `q`, `scope`, `p`, `n` | a history search (`scope`: `note` or `all`) and how many results it found |
| `hopen` | `p`, `v`, `q`, `scope`, `typed` | you opened a search result (`typed`: text deleted before it was ever saved) |
| `hview` | `p`, `v`, `mode` | you looked at a version in the history view (`changes`, `current` = compare, `preview` = read) |
| `putback` | `p`, `v`, `len`, `h` | you put a cut passage back into the note |
| `restore` / `revert` | `p`, `v` | you restored a version / undid one change |
| `dropped` | `n` | events that couldn't be written in time and were lost |
| `keys` | `ctx`, `p`, `k` | a burst of keystrokes in one place (see below); `t` is when the burst began |

### Every keystroke: the `keys` event

Every key pressed anywhere in Obsidian, in the main window and pop-out windows, when **Every keystroke** is on. A burst ends after 1.5 s without a key, when you move somewhere else, or at 300 keys.

`ctx` is where the keys went:

| `ctx` | where |
|---|---|
| `note` | a note's text (`p` = the note) |
| `title` | a note's title at the top of the page (`p` = the note) |
| `search` | the search panel |
| `prompt` | the command palette, quick switcher and other pick-from-a-list prompts |
| `history` | this plugin's history view or Search history |
| `settings` | Settings: every character is shown as `•` (named keys like `Enter` still show) |
| `modal` | any other dialog |
| `files` / `rename` | the file list / renaming a file in it |
| `canvas` | a Canvas (`p` = the file) |
| other view types | as Obsidian names them (`graph`, `outline`…), with `p` if the view has a file |
| `other` | anywhere else |

Password fields are never recorded, and nothing is recorded in a note in a skipped folder or of a type AutoSave doesn't track.

`k` is a list of keys, each `[dt, key, held, mods]` or `[dt, key, held, mods, 1]`:

| | meaning |
|---|---|
| `dt` | ms since the previous key in the burst (`0` for the first) |
| `key` | the key as the browser names it: `"a"`, `"A"`, `" "`, `"Enter"`, `"Backspace"`, `"ArrowLeft"`, `"Process"` (while an input method is composing)… |
| `held` | ms between pressing and releasing it; `-1` if the release wasn't seen |
| `mods` | modifiers held, added together: `1` Shift, `2` Ctrl, `4` Alt/Option, `8` Cmd/Win |
| `1` (fifth) | the key was held down and auto-repeated |

The times of each key are `t` plus the running sum of `dt`.

## 3. Search indexes: `.version-history/.index/<device>/<note path>.json`

Made from the two above, to make search fast; safe to delete (they're rebuilt). Each holds a note's whole text history: `runs` is every piece of text the note ever had, in place, as `[text, written by edit, deleted by edit (0 = still there)]`, and `ev` maps each edit to the version it happened in.

`v` is a version id: `<segment file path>#<n>`, the version's position in that file. Version ids, fingerprints (`h`) and times let you join them up.
