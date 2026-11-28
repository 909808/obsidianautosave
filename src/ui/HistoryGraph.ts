import type { GraphDot } from "../core/graph";

/** What the tree needs from the history view. */
export interface GraphHost {
	/** what a dot's row says */
	label(dot: GraphDot): { day: string; time: string; meta: string; name?: string };
	/** a dot was chosen: show its text */
	open(dot: GraphDot): void;
	/** right-click on a dot */
	menu(e: MouseEvent, dot: GraphDot): void;
	/** leave the tree (Esc or G) */
	close(): void;
}

const ROW = 34;
const COL = 22;
const TOP = 32;
const DAYS = 104;
const SVG = "http://www.w3.org/2000/svg";

function svg<K extends keyof SVGElementTagNameMap>(parent: Element, tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
	const el = document.createElementNS(SVG, tag);
	for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
	parent.appendChild(el);
	return el;
}

/**
 * The version tree as a whole panel: dots and lines, oldest at the top.
 * Each dot is a stretch of writing; a branch leaves the dot it grew from.
 * The line you're on now is the first column. Click a dot (or its row) to
 * open it; the tree keeps its place for next time.
 */
export class HistoryGraph {
	readonly el: HTMLElement;
	private scroller: HTMLElement;
	private canvas: HTMLElement;
	private dots: GraphDot[] = [];
	private rows: HTMLElement[] = [];
	private marks: SVGGElement | null = null;
	private selected = -1;
	private focus = -1;
	private open = false;

	constructor(parent: HTMLElement, private host: GraphHost) {
		this.el = parent.createDiv({ cls: "vh-graph", attr: { tabindex: "-1", role: "tree", "aria-label": "Version tree" } });
		this.scroller = this.el.createDiv({ cls: "vh-graph-scroll" });
		this.canvas = this.scroller.createDiv({ cls: "vh-graph-canvas" });
		this.el.addEventListener("keydown", (e) => this.onKey(e));
	}

	get isOpen(): boolean {
		return this.open;
	}

	private x(lane: number): number {
		return DAYS + 16 + lane * COL;
	}

	private y(row: number): number {
		return TOP + row * ROW;
	}

	/** Draw the tree (keeps where you were scrolled to). `selected`: the dot you're looking at. */
	render(dots: GraphDot[], selected: number): void {
		this.dots = dots;
		this.selected = selected;
		if (this.focus < 0 || this.focus >= dots.length) this.focus = selected;
		const keep = this.scroller.scrollTop;
		const c = this.canvas;
		c.empty();
		this.rows = [];
		const lanes = dots.reduce((m, d) => Math.max(m, d.lane), 0) + 1;
		const labelX = this.x(lanes - 1) + 26;
		const width = labelX + 380;
		const height = TOP * 2 + Math.max(0, dots.length - 1) * ROW;
		c.style.width = `${width}px`;
		c.style.height = `${height}px`;
		c.style.setProperty("--vh-label-x", `${labelX}px`);

		// rows first (behind the drawing): the whole row is a target, with its words beside the tree
		let day = "";
		dots.forEach((d, i) => {
			const l = this.host.label(d);
			const row = c.createDiv({ cls: "vh-graph-row", attr: { "data-index": String(i), role: "treeitem" } });
			row.style.top = `${this.y(i) - ROW / 2}px`;
			if (l.day !== day) {
				day = l.day;
				row.addClass("is-day");
				row.createDiv({ cls: "vh-graph-day", text: day });
			}
			const text = row.createDiv({ cls: "vh-graph-label" });
			if (l.name) text.createSpan({ cls: "vh-graph-name", text: l.name });
			text.createSpan({ cls: "vh-graph-time", text: l.time });
			if (l.meta) text.createSpan({ cls: "vh-graph-meta", text: l.meta });
			if (d.isNow) text.createSpan({ cls: "vh-graph-now", text: "now" });
			row.toggleClass("is-line", d.onLine);
			row.addEventListener("click", () => this.host.open(d));
			row.addEventListener("contextmenu", (e) => {
				e.preventDefault();
				this.host.menu(e, d);
			});
			row.addEventListener("mouseenter", () => this.setFocus(i, false));
			this.rows.push(row);
		});

		const s = svg(c, "svg", { class: "vh-graph-svg", width, height });
		const lines = svg(s, "g", {});
		const nodes = svg(s, "g", {});
		dots.forEach((d, i) => {
			const x = this.x(d.lane);
			const y = this.y(i);
			const p = d.parent;
			if (p >= 0) {
				const px = this.x(dots[p].lane);
				const py = this.y(p);
				const cls = `vh-graph-edge${d.onLine && dots[p].onLine ? " is-line" : ""}`;
				if (px === x) svg(lines, "path", { d: `M ${x} ${py} V ${y}`, class: cls });
				else {
					// leave the dot it grew from, curve over to its own column, then down
					const bend = Math.min(y, py + ROW);
					svg(lines, "path", { d: `M ${px} ${py} C ${px} ${py + ROW * 0.6} ${x} ${bend - ROW * 0.6} ${x} ${bend} V ${y}`, class: cls });
				}
			}
			const named = !!d.versions.some((v) => v.name);
			svg(nodes, "circle", {
				cx: x,
				cy: y,
				r: d.isNow ? 6.5 : 5,
				class: `vh-graph-dot${d.onLine ? " is-line" : ""}${d.isNow ? " is-now" : ""}${named ? " is-named" : ""}`,
			});
		});
		this.marks = svg(s, "g", {});
		this.drawMarks();
		this.scroller.scrollTop = keep;
	}

	/** Rings for the dot you're looking at and the one under the keyboard. */
	private drawMarks(): void {
		const g = this.marks;
		if (!g) return;
		while (g.firstChild) g.removeChild(g.firstChild);
		const ring = (i: number, cls: string, r: number) => {
			const d = this.dots[i];
			if (d) svg(g, "circle", { cx: this.x(d.lane), cy: this.y(i), r, class: cls });
		};
		ring(this.selected, "vh-graph-sel", 10);
		if (this.focus !== this.selected) ring(this.focus, "vh-graph-focus", 9);
		this.rows.forEach((r, i) => {
			r.toggleClass("is-selected", i === this.selected);
			r.toggleClass("is-focus", i === this.focus);
		});
	}

	private setFocus(i: number, scroll: boolean): void {
		if (i < 0 || i >= this.dots.length) return;
		this.focus = i;
		this.drawMarks();
		if (scroll) this.reveal(i, false);
	}

	/** Bring a row into view (only if it isn't already; `center`: put it in the middle). */
	private reveal(i: number, center: boolean): void {
		const sc = this.scroller;
		const y = this.y(i);
		const top = sc.scrollTop;
		const h = sc.clientHeight;
		if (!h) return;
		if (center) {
			if (y < top + ROW || y > top + h - ROW) sc.scrollTop = Math.max(0, y - h / 2);
		} else if (y < top + ROW) sc.scrollTop = Math.max(0, y - ROW * 2);
		else if (y > top + h - ROW) sc.scrollTop = y - h + ROW * 2;
	}

	/** Show the tree at the dot you're looking at (where you left it, if that's still in view). */
	show(selected: number): void {
		this.open = true;
		this.el.addClass("is-open");
		this.selected = selected;
		this.focus = selected;
		this.drawMarks();
		this.reveal(selected, true);
		this.el.focus({ preventScroll: true });
	}

	hide(): void {
		this.open = false;
		this.el.removeClass("is-open");
	}

	private onKey(e: KeyboardEvent): void {
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		const d = this.dots[this.focus];
		if (e.key === "ArrowUp" || e.key === "ArrowDown") {
			this.setFocus(Math.max(0, Math.min(this.dots.length - 1, this.focus + (e.key === "ArrowUp" ? -1 : 1))), true);
		} else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && d) {
			// the nearest dot in the next column over
			const lane = d.lane + (e.key === "ArrowLeft" ? -1 : 1);
			let best = -1;
			this.dots.forEach((x, i) => {
				if (x.lane === lane && (best < 0 || Math.abs(i - this.focus) < Math.abs(best - this.focus))) best = i;
			});
			if (best >= 0) this.setFocus(best, true);
		} else if ((e.key === "Enter" || e.key === " ") && d) {
			this.host.open(d);
		} else if (e.key === "Escape" || e.key === "g" || e.key === "G") {
			this.host.close();
		} else return;
		e.preventDefault();
		e.stopPropagation();
	}
}
