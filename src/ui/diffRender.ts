import { Hunk, Piece, buildHunks } from "../core/textdiff";

export interface RenderDiffOptions {
	/** fold long unchanged stretches into a "··· 40 unchanged lines" bar */
	collapse: boolean;
	contextLines?: number;
	onChangeClick?: (evt: MouseEvent, hunk: Hunk) => void;
}

/** Index just after the n-th newline from the start, or -1. */
function afterNthNewline(text: string, n: number): number {
	let pos = -1;
	for (let i = 0; i < n; i++) {
		pos = text.indexOf("\n", pos + 1);
		if (pos === -1) return -1;
	}
	return pos + 1;
}

/** Index just after the n-th newline counting from the end, or -1. */
function afterNthNewlineFromEnd(text: string, n: number): number {
	let pos = text.length;
	for (let i = 0; i < n; i++) {
		pos = text.lastIndexOf("\n", pos - 1);
		if (pos === -1) return -1;
	}
	return pos + 1;
}

function countLines(text: string): number {
	let n = 0;
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
	return n;
}

function renderEqual(el: HTMLElement, text: string, collapse: boolean, isFirst: boolean, isLast: boolean, ctx: number) {
	if (!collapse) {
		el.appendText(text);
		return;
	}
	const headEnd = isFirst ? 0 : afterNthNewline(text, ctx + 1);
	const tailStart = isLast ? text.length : afterNthNewlineFromEnd(text, ctx + 1);
	if (headEnd === -1 || tailStart === -1 || headEnd >= tailStart) {
		el.appendText(text);
		return;
	}
	const middle = text.slice(headEnd, tailStart);
	const hidden = countLines(middle);
	if (hidden < 4) {
		el.appendText(text);
		return;
	}
	el.appendText(text.slice(0, headEnd));
	const fold = el.createEl("button", { cls: "vh-fold" });
	fold.setText(`${hidden.toLocaleString()} unchanged lines`);
	fold.setAttr("aria-label", "Show these lines");
	fold.addEventListener("click", (e) => {
		e.stopPropagation();
		fold.replaceWith(document.createTextNode(middle));
	});
	el.appendText(text.slice(tailStart));
}

function renderChange(parent: HTMLElement, type: "ins" | "del", text: string) {
	const cls = type === "ins" ? "vh-ins" : "vh-del";
	if (text.trim() === "") {
		// make invisible changes (line breaks, spaces) visible
		const lines = countLines(text);
		const span = parent.createSpan({ cls: `${cls} vh-ws` });
		span.setText(lines ? "¶".repeat(Math.min(lines, 3)) : "·".repeat(Math.min(text.length, 3)));
		span.setAttr(
			"aria-label",
			lines ? (type === "ins" ? "Line break added" : "Line break removed") : type === "ins" ? "Space added" : "Space removed"
		);
		if (type === "ins" && lines) parent.appendText("\n".repeat(lines));
		return;
	}
	// keep line breaks at the edges outside the highlight, so it hugs the words
	const lead = /^\n*/.exec(text)![0];
	const trail = /\n*$/.exec(text.slice(lead.length))![0];
	if (lead) parent.appendText(lead);
	parent.createEl(type, { cls, text: text.slice(lead.length, text.length - trail.length) });
	if (trail) parent.appendText(trail);
}

/** Render a comparison into el; returns one element per change, in order. */
export function renderDiff(el: HTMLElement, pieces: Piece[], opts: RenderDiffOptions): HTMLElement[] {
	el.empty();
	const hunks = buildHunks(pieces);
	const ctx = opts.contextLines ?? 3;
	const changeEls: HTMLElement[] = [];
	let h = 0;
	for (let i = 0; i < pieces.length; ) {
		const p = pieces[i];
		if (p.type === "eq") {
			renderEqual(el, p.text, opts.collapse && hunks.length > 0, i === 0, i === pieces.length - 1, ctx);
			i++;
			continue;
		}
		const hunk = hunks[h++];
		const wrap = el.createSpan({ cls: "vh-change" });
		wrap.dataset.hunk = String(hunk.index);
		if (hunk.del) renderChange(wrap, "del", hunk.del);
		if (hunk.ins) renderChange(wrap, "ins", hunk.ins);
		if (opts.onChangeClick) {
			const cb = opts.onChangeClick;
			wrap.addClass("is-clickable");
			wrap.addEventListener("click", (e) => cb(e, hunk));
		}
		changeEls.push(wrap);
		i = hunk.end;
	}
	return changeEls;
}
