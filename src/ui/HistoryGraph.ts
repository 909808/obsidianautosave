import { layoutTree, TreeLayout, type GraphDot } from "../core/graph";

/** What the tree needs from the history view. */
export interface GraphHost {
	/** what a dot is, for the line at the top */
	label(dot: GraphDot): { day: string; time: string; meta: string; name?: string };
	/** a dot was chosen: show its text */
	open(dot: GraphDot): void;
	/** right-click on a dot */
	menu(e: MouseEvent, dot: GraphDot): void;
	/** leave the tree (Esc or G) */
	close(): void;
}

const PAD = 64;
const SVG = "http://www.w3.org/2000/svg";

function svg<K extends keyof SVGElementTagNameMap>(parent: Element, tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
	const el = document.createElementNS(SVG, tag);
	for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
	parent.appendChild(el);
	return el;
}

/**
 * The version tree as a whole panel: dots and lines, the first version at the
 * top. Every time you went back and wrote on, the tree splits there; branches
 * split again. The branch you're on now is lit; the rest stay grey. Hover a
 * dot to see what it is, click it to open it. The tree keeps its place.
 */
export class HistoryGraph {
	readonly el: HTMLElement;
	private scroller: HTMLElement;
	private canvas: HTMLElement;
	private info: HTMLElement;
	private dots: GraphDot[] = [];
	private layout: TreeLayout | null = null;
	private marks: SVGGElement | null = null;
	private selected = -1;
	private focus = -1;
	private open = false;
	private drag: { x: number; y: number; left: number; top: number; moved: boolean } | null = null;
	/** spacing between columns and rows: as roomy as the panel allows, never cramped */
	private col = 40;
	private row = 52;
	private resize: ResizeObserver;

	constructor(parent: HTMLElement, private host: GraphHost) {
		this.el = parent.createDiv({ cls: "vh-graph", attr: { tabindex: "-1", role: "tree", "aria-label": "Version tree" } });
		this.scroller = this.el.createDiv({ cls: "vh-graph-scroll" });
		this.canvas = this.scroller.createDiv({ cls: "vh-graph-canvas" });
		this.info = this.el.createDiv({ cls: "vh-graph-info" });
		this.el.addEventListener("keydown", (e) => this.onKey(e));
		this.bindPan();
		let last = "";
		this.resize = new ResizeObserver(() => {
			const size = `${this.scroller.clientWidth}x${this.scroller.clientHeight}`;
			if (this.open && size !== last && this.dots.length) this.render(this.dots, this.selected);
			last = size;
		});
		this.resize.observe(this.el);
	}

	destroy(): void {
		this.resize.disconnect();
	}

	get isOpen(): boolean {
		return this.open;
	}

	private px(i: number): number {
		return PAD + (this.layout?.x[i] ?? 0) * this.col;
	}

	private py(i: number): number {
		return PAD + (this.layout?.depth[i] ?? 0) * this.row;
	}

	/** Draw the tree (keeps where you were scrolled to). `selected`: the dot you're looking at. */
	render(dots: GraphDot[], selected: number): void {
		this.dots = dots;
		this.selected = selected;
		if (this.focus < 0 || this.focus >= dots.length) this.focus = selected;
		const l = (this.layout = layoutTree(dots));
		const keep = { left: this.scroller.scrollLeft, top: this.scroller.scrollTop };
		// a small tree fills the panel; a big one keeps a comfortable spacing and scrolls
		const W = this.scroller.clientWidth || 900;
		const H = this.scroller.clientHeight || 600;
		this.col = Math.max(40, Math.min(110, (W - PAD * 2) / Math.max(1, l.width - 1)));
		this.row = Math.max(52, Math.min(96, (H - PAD * 2) / Math.max(1, l.height)));
		const c = this.canvas;
		c.empty();
		const width = PAD * 2 + (l.width - 1) * this.col;
		const height = PAD * 2 + l.height * this.row;
		c.style.width = `${width}px`;
		c.style.height = `${height}px`;

		// the branch you're looking at (from the first dot to the selected one), when it isn't the one you're on
		const seen = new Set<number>();
		for (let k = selected; k >= 0 && !seen.has(k); k = dots[k].parent) seen.add(k);
		const s = svg(c, "svg", { class: "vh-graph-svg", width, height });
		const lines = svg(s, "g", {});
		const nodes = svg(s, "g", {});
		// the lit branches go on top of the grey ones
		const weight = (i: number) => (dots[i].onLine ? 2 : seen.has(i) ? 1 : 0);
		const order = dots.map((_, i) => i).sort((a, b) => weight(a) - weight(b));
		for (const i of order) {
			const d = dots[i];
			if (d.parent < 0) continue;
			const on = d.onLine && dots[d.parent].onLine;
			const looking = !on && seen.has(i) && seen.has(d.parent);
			svg(lines, "line", {
				x1: this.px(d.parent),
				y1: this.py(d.parent),
				x2: this.px(i),
				y2: this.py(i),
				class: `vh-graph-edge${on ? " is-line" : looking ? " is-looking" : ""}`,
			});
		}
		for (const i of order) {
			const d = dots[i];
			const named = d.versions.some((v) => v.name);
			// a solid backing, so lines never show through a dot
			svg(nodes, "circle", { cx: this.px(i), cy: this.py(i), r: (d.isNow ? 8 : 6) + 2, class: "vh-graph-under" });
			svg(nodes, "circle", {
				cx: this.px(i),
				cy: this.py(i),
				r: d.isNow ? 8 : 6,
				class: `vh-graph-dot${d.onLine ? " is-line" : seen.has(i) ? " is-looking" : ""}${d.isNow ? " is-now" : ""}${named ? " is-named" : ""}`,
			});
			if (d.isNow) {
				const t = svg(nodes, "text", { x: this.px(i) + 15, y: this.py(i) + 4, class: "vh-graph-nowtext" });
				t.textContent = "now";
			}
		}
		this.marks = svg(s, "g", {});
		// generous, invisible targets for the pointer
		const hits = svg(s, "g", { class: "vh-graph-hits" });
		dots.forEach((d, i) => {
			const h = svg(hits, "circle", { cx: this.px(i), cy: this.py(i), r: 14, "data-index": i });
			h.addEventListener("mouseenter", () => this.setFocus(i, false));
			h.addEventListener("click", (e) => {
				e.stopPropagation();
				if (!this.drag?.moved) this.host.open(d);
			});
			h.addEventListener("contextmenu", (e) => {
				e.preventDefault();
				this.host.menu(e, d);
			});
		});
		this.drawMarks();
		this.scroller.scrollLeft = keep.left;
		this.scroller.scrollTop = keep.top;
	}

	/** Rings for the dot you're looking at and the one under the pointer or keyboard; the line at the top says what it is. */
	private drawMarks(): void {
		const g = this.marks;
		if (!g) return;
		while (g.firstChild) g.removeChild(g.firstChild);
		const ring = (i: number, cls: string, r: number) => {
			if (this.dots[i]) svg(g, "circle", { cx: this.px(i), cy: this.py(i), r, class: cls });
		};
		ring(this.selected, "vh-graph-sel", 13);
		if (this.focus !== this.selected) ring(this.focus, "vh-graph-focus", 12);
		const d = this.dots[this.focus] ?? this.dots[this.selected];
		this.info.empty();
		if (!d) return;
		const l = this.host.label(d);
		if (l.name) this.info.createSpan({ cls: "vh-graph-name", text: l.name });
		this.info.createSpan({ cls: "vh-graph-time", text: `${l.day}, ${l.time}` });
		if (l.meta) this.info.createSpan({ cls: "vh-graph-meta", text: l.meta });
		if (d.isNow) this.info.createSpan({ cls: "vh-graph-now", text: "now" });
	}

	private setFocus(i: number, scroll: boolean): void {
		if (i < 0 || i >= this.dots.length) return;
		this.focus = i;
		this.drawMarks();
		if (scroll) this.reveal(i, false);
	}

	/** Bring a dot into view (only if it isn't; `center`: put it in the middle). */
	private reveal(i: number, center: boolean): void {
		const sc = this.scroller;
		const x = this.px(i);
		const y = this.py(i);
		const w = sc.clientWidth;
		const h = sc.clientHeight;
		if (!w || !h) return;
		// the canvas is centred when it's narrower than the panel
		const offX = Math.max(0, (w - this.canvas.offsetWidth) / 2);
		const vx = x + offX;
		const m = 60;
		const outX = vx < sc.scrollLeft + m || vx > sc.scrollLeft + w - m;
		const outY = y < sc.scrollTop + m || y > sc.scrollTop + h - m;
		if (center) {
			if (outX) sc.scrollLeft = Math.max(0, vx - w / 2);
			if (outY) sc.scrollTop = Math.max(0, y - h / 2);
			return;
		}
		if (vx < sc.scrollLeft + m) sc.scrollLeft = Math.max(0, vx - m * 2);
		else if (vx > sc.scrollLeft + w - m) sc.scrollLeft = vx - w + m * 2;
		if (y < sc.scrollTop + m) sc.scrollTop = Math.max(0, y - m * 2);
		else if (y > sc.scrollTop + h - m) sc.scrollTop = y - h + m * 2;
	}

	/** Show the tree at the dot you're looking at (where you left it, if that's still in view). */
	show(dots: GraphDot[], selected: number): void {
		this.open = true;
		this.el.addClass("is-open");
		this.focus = selected;
		this.render(dots, selected);
		this.reveal(selected, true);
		this.el.focus({ preventScroll: true });
	}

	hide(): void {
		this.open = false;
		this.el.removeClass("is-open");
	}

	/** Drag the empty space to move around. */
	private bindPan(): void {
		const sc = this.scroller;
		sc.addEventListener("pointerdown", (e) => {
			if (e.button !== 0) return;
			this.drag = { x: e.clientX, y: e.clientY, left: sc.scrollLeft, top: sc.scrollTop, moved: false };
		});
		sc.addEventListener("pointermove", (e) => {
			const d = this.drag;
			if (!d) return;
			const dx = e.clientX - d.x;
			const dy = e.clientY - d.y;
			if (!d.moved && Math.hypot(dx, dy) < 5) return;
			if (!d.moved) {
				d.moved = true;
				sc.setPointerCapture(e.pointerId);
				this.el.addClass("is-panning");
			}
			sc.scrollLeft = d.left - dx;
			sc.scrollTop = d.top - dy;
		});
		const end = () => {
			this.el.removeClass("is-panning");
			// let the click that ends a drag see that it was a drag, then forget it
			window.setTimeout(() => (this.drag = null), 0);
		};
		sc.addEventListener("pointerup", end);
		sc.addEventListener("pointercancel", end);
	}

	private onKey(e: KeyboardEvent): void {
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		const l = this.layout;
		const d = this.dots[this.focus];
		if (!l || !d) return;
		if (e.key === "ArrowUp") {
			if (d.parent >= 0) this.setFocus(d.parent, true);
		} else if (e.key === "ArrowDown") {
			// down the branch you're on if it goes this way, otherwise the newest branch
			const kids = l.children[this.focus];
			const next = kids.find((k) => this.dots[k].onLine) ?? kids[kids.length - 1];
			if (next !== undefined) this.setFocus(next, true);
		} else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
			// the nearest dot at the same depth, that way
			const dir = e.key === "ArrowLeft" ? -1 : 1;
			let best = -1;
			this.dots.forEach((_, i) => {
				if (l.depth[i] !== l.depth[this.focus] || (l.x[i] - l.x[this.focus]) * dir <= 0) return;
				if (best < 0 || Math.abs(l.x[i] - l.x[this.focus]) < Math.abs(l.x[best] - l.x[this.focus])) best = i;
			});
			if (best >= 0) this.setFocus(best, true);
		} else if (e.key === "Enter" || e.key === " ") {
			this.host.open(d);
		} else if (e.key === "Escape" || e.key === "g" || e.key === "G") {
			this.host.close();
		} else return;
		e.preventDefault();
		e.stopPropagation();
	}
}
