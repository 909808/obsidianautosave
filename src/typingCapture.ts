import { EditorView, ViewUpdate } from "@codemirror/view";
import { editorInfoField } from "obsidian";
import type VersionHistoryPlugin from "./main";
import type { Transaction } from "@codemirror/state";
import { EditKind, TextChange, TypingRecorder } from "./core/typing";

/** What an edit was, when it wasn't plain typing. */
function editKind(tr: Transaction): EditKind | undefined {
	if (tr.isUserEvent("input.paste")) return "paste";
	if (tr.isUserEvent("delete.cut")) return "cut";
	if (tr.isUserEvent("undo")) return "undo";
	if (tr.isUserEvent("redo")) return "redo";
	if (tr.isUserEvent("input.drop") || tr.isUserEvent("move.drop")) return "drop";
	if (tr.isUserEvent("input.complete")) return "complete";
	return undefined;
}

interface NoteTyping {
	rec: TypingRecorder;
	view: EditorView | null;
}

/**
 * Listens to the editor and keeps a key-by-key record per note between saves.
 * Only edits made in the focused editor start a record, so mirrored panes of
 * the same note are never counted twice.
 */
export class TypingCapture {
	private notes = new Map<string, NoteTyping>();

	constructor(private plugin: VersionHistoryPlugin) {}

	extension() {
		return EditorView.updateListener.of((u) => this.onUpdate(u));
	}

	private onUpdate(u: ViewUpdate): void {
		if (!u.docChanged && !u.selectionSet) return;
		const { settings, tracker } = this.plugin;
		if (!settings.enabled) return;
		const file = u.state.field(editorInfoField, false)?.file;
		if (!file || !tracker.isTracked(file)) return;
		this.noteMovement(u, file.path);
		if (!u.docChanged || !settings.recordTyping) return;
		let st = this.notes.get(file.path);
		if (!st) {
			st = { rec: new TypingRecorder(), view: null };
			this.notes.set(file.path, st);
		}
		if (!st.rec.active) {
			if (!u.view.hasFocus) return;
			st.view = u.view;
			st.rec.begin(u.startState.doc.toString(), Date.now());
		} else if (st.view !== u.view) {
			if (st.view && st.view.dom.isConnected) return; // a mirror pane of the same note
			st.view = u.view;
		}
		const now = Date.now();
		for (const tr of u.transactions) {
			if (!tr.docChanged) continue;
			const changes: TextChange[] = [];
			let offset = 0;
			tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
				const insert = inserted.toString();
				changes.push({ from: fromA + offset, to: toA + offset, insert });
				offset += insert.length - (toA - fromA);
			});
			st.rec.record(changes, now, editKind(tr));
		}
	}

	/** For the activity log: cursor jumps and selections (without typing), and where typing happens. */
	private noteMovement(u: ViewUpdate, path: string): void {
		const activity = this.plugin.activity;
		if (!activity || !u.view.hasFocus) return;
		try {
			const sel = u.state.selection.main;
			const line = u.state.doc.lineAt(sel.head).number;
			if (u.docChanged) activity.edited(path, line);
			else activity.selection(path, sel.anchor, sel.head, line);
		} catch {
			/* never let logging get in the way */
		}
	}

	/** Call at the exact moment the editor text is read for a version. */
	mark(path: string) {
		const st = this.notes.get(path);
		return st && st.rec.active ? st.rec.mark() : null;
	}

	take(path: string, mark: ReturnType<TypingCapture["mark"]>, content: string) {
		const st = this.notes.get(path);
		if (!st || !mark) return null;
		return st.rec.take(mark, content);
	}

	reset(path: string): void {
		this.notes.delete(path);
	}

	rename(oldPath: string, newPath: string): void {
		for (const [p, st] of [...this.notes]) {
			if (p === oldPath || p.startsWith(oldPath + "/")) {
				this.notes.delete(p);
				this.notes.set(newPath + p.slice(oldPath.length), st);
			}
		}
	}

	clear(): void {
		this.notes.clear();
	}
}
