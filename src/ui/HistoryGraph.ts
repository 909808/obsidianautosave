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

// the canvas, in its own units: one column per branch, one row per step down the tree
const COL = 56;
const ROW = 66;
/** one checkerboard square (big, so there are few of them) */
const SQUARE = 220;
const MIN_Z = 0.25;
const MAX_Z = 2.5;
const SVG = "http://www.w3.org/2000/svg";

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

function svg<K extends keyof SVGElementTagNameMap>(parent: Element, tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
	const el = document.createElementNS(SVG, tag);
	for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
	parent.appendChild(el);
	return el;
}

/**
 * The version tree on a canvas: dots and lines, the first version at the
 * top. Every time you went back and wrote on, the tree splits there; branches
 * split again. The branch you're on now is lit; the rest stay grey.
 *
 * Move around like any canvas: drag, or scroll with two fingers; pinch (or
 * Ctrl/⌘ + scroll) to zoom. Hover a dot to see what it is, click it to open
 * it. The canvas stays where you left it.
 */
export class HistoryGraph {
	readonly el: HTMLElement;
	private viewport: HTMLElement;
	private scene: HTMLElement;
	private info: HTMLElement;
	private dots: GraphDot[] = [];
	private layout: TreeLayout | null = null;
	private marks: SVGGElement | null = null;
	private selected = -1;
	private focus = -1;
	private open = false;
	/** screen = world × z + (x, y) */
	private cam = { x: 0, y: 0, z: 1 };
	private placed = false;
	private glide = 0;
	private drag: { x: number; y: number; cx: number; cy: number; moved: boolean } | null = null;
	private resize: ResizeObserver;

	constructor(parent: HTMLElement, private host: GraphHost) {
		this.el = parent.createDiv({ cls: "vh-graph", attr: { tabindex: "-1", role: "tree", "aria-label": "Version tree" } });
		this.viewport = this.el.createDiv({ cls: "vh-graph-viewport" });
		this.scene = this.viewport.createDiv({ cls: "vh-graph-scene" });
		this.info = this.el.createDiv({ cls: "vh-graph-info" });
		this.el.addEventListener("keydown", (e) => this.onKey(e));
		this.bindInput();
		let last = { w: 0, h: 0 };
		this.resize = new ResizeObserver(() => {
			// keep the middle of the view where it was
			const w = this.viewport.clientWidth;
			const h = this.viewport.clientHeight;
			if (last.w && w && h) {
				this.cam.x += (w - last.w) / 2;
				this.cam.y += (h - last.h) / 2;
				this.apply();
			}
			last = { w, h };
		});
		this.resize.observe(this.viewport);
	}

	destroy(): void {
		cancelAnimationFrame(this.glide);
		this.resize.disconnect();
	}

	get isOpen(): boolean {
		return this.open;
	}

	private px(i: number): number {
		return (this.layout?.x[i] ?? 0) * COL;
	}

	private py(i: number): number {
		return (this.layout?.depth[i] ?? 0) * ROW;
	}

	/** Move the canvas into place, the checkerboard with it. */
	private apply(): void {
		const { x, y, z } = this.cam;
		this.scene.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) scale(${z.toFixed(4)})`;
		// zoomed far out, the squares double up so there are only ever a few of them
		let square = SQUARE * z;
		while (square < 150) square *= 2;
		const tile = square * 2;
		this.viewport.style.backgroundSize = `${tile.toFixed(1)}px ${tile.toFixed(1)}px`;
		this.viewport.style.backgroundPosition = `${(x % tile).toFixed(1)}px ${(y % tile).toFixed(1)}px`;
	}

	/** Draw the tree. `selected`: the dot you're looking at. */
	render(dots: GraphDot[], selected: number): void {
		this.dots = dots;
		this.selected = selected;
		if (this.focus < 0 || this.focus >= dots.length) this.focus = selected;
		this.layout = layoutTree(dots);
		const sc = this.scene;
		sc.empty();
		// the branch you're looking at (from the first dot to the selected one), when it isn't the one you're on
		const seen = new Set<number>();
		for (let k = selected; k >= 0 && !seen.has(k); k = dots[k].parent) seen.add(k);
		const s = svg(sc, "svg", { class: "vh-graph-svg", width: 1, height: 1 });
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
			const r = d.isNow ? 8 : 6;
			// a solid backing, so lines never show through a dot
			svg(nodes, "circle", { cx: this.px(i), cy: this.py(i), r: r + 2, class: "vh-graph-under" });
			svg(nodes, "circle", {
				cx: this.px(i),
				cy: this.py(i),
				r,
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
			const h = svg(hits, "circle", { cx: this.px(i), cy: this.py(i), r: 16, "data-index": i });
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
		this.apply();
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

	private setFocus(i: number, follow: boolean): void {
		if (i < 0 || i >= this.dots.length) return;
		this.focus = i;
		this.drawMarks();
		if (follow) this.reveal(i, false);
	}

	/** Is this dot comfortably on screen? */
	private inView(i: number): boolean {
		const w = this.viewport.clientWidth;
		const h = this.viewport.clientHeight;
		const sx = this.px(i) * this.cam.z + this.cam.x;
		const sy = this.py(i) * this.cam.z + this.cam.y;
		return sx > 60 && sx < w - 60 && sy > 70 && sy < h - 50;
	}

	/** Bring a dot into view, gliding there (to the middle if `center`, otherwise just enough). */
	private reveal(i: number, center: boolean, instant = false): void {
		const w = this.viewport.clientWidth;
		const h = this.viewport.clientHeight;
		if (!w || !h || !this.dots[i] || this.inView(i)) return;
		const z = this.cam.z;
		let tx = w / 2 - this.px(i) * z;
		let ty = h / 2 - this.py(i) * z;
		if (!center) {
			// only as far as needed
			const sx = this.px(i) * z + this.cam.x;
			const sy = this.py(i) * z + this.cam.y;
			tx = sx < 60 || sx > w - 60 ? tx : this.cam.x;
			ty = sy < 70 || sy > h - 50 ? ty : this.cam.y;
		}
		this.glideTo(tx, ty, instant);
	}

	private glideTo(tx: number, ty: number, instant: boolean): void {
		cancelAnimationFrame(this.glide);
		const from = { x: this.cam.x, y: this.cam.y };
		if (instant || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
			this.cam.x = tx;
			this.cam.y = ty;
			this.apply();
			return;
		}
		const start = performance.now();
		const step = (now: number) => {
			const t = Math.min(1, (now - start) / 260);
			const e = 1 - Math.pow(1 - t, 3);
			this.cam.x = from.x + (tx - from.x) * e;
			this.cam.y = from.y + (ty - from.y) * e;
			this.apply();
			if (t < 1) this.glide = requestAnimationFrame(step);
		};
		this.glide = requestAnimationFrame(step);
	}

	/** First time: a zoom that suits the tree, centred on the whole tree if it fits, otherwise on the dot you're looking at. */
	private place(selected: number): void {
		const l = this.layout;
		const w = this.viewport.clientWidth;
		const h = this.viewport.clientHeight;
		if (!l || !w || !h) return;
		const tw = Math.max(1, (l.width - 1) * COL);
		const th = Math.max(1, l.height * ROW);
		const fit = Math.min((w - 160) / tw, (h - 180) / th);
		const z = clamp(fit, 0.6, 1.4);
		this.cam.z = z;
		if (tw * z <= w - 120 && th * z <= h - 140) {
			this.cam.x = (w - tw * z) / 2;
			this.cam.y = (h - th * z) / 2 + 20;
		} else {
			this.cam.x = w / 2 - this.px(selected) * z;
			this.cam.y = h / 2 - this.py(selected) * z;
		}
		this.placed = true;
		this.apply();
	}

	/** Show the tree at the dot you're looking at (the canvas stays where you left it, if that dot is still in view). */
	show(dots: GraphDot[], selected: number): void {
		this.open = true;
		this.el.addClass("is-open");
		this.focus = selected;
		this.render(dots, selected);
		if (!this.placed) this.place(selected);
		else this.reveal(selected, true, true);
		this.el.focus({ preventScroll: true });
	}

	hide(): void {
		this.open = false;
		this.el.removeClass("is-open");
	}

	private zoomAt(f: number, sx: number, sy: number): void {
		const z = clamp(this.cam.z * f, MIN_Z, MAX_Z);
		const k = z / this.cam.z;
		this.cam.x = sx - (sx - this.cam.x) * k;
		this.cam.y = sy - (sy - this.cam.y) * k;
		this.cam.z = z;
		this.apply();
	}

	/** Drag or two-finger scroll to move; pinch or Ctrl/⌘ + scroll to zoom. */
	private bindInput(): void {
		const vp = this.viewport;
		vp.addEventListener(
			"wheel",
			(e) => {
				e.preventDefault();
				cancelAnimationFrame(this.glide);
				const r = vp.getBoundingClientRect();
				if (e.ctrlKey || e.metaKey) {
					this.zoomAt(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
					return;
				}
				const unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? vp.clientHeight : 1;
				this.cam.x -= (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * unit;
				this.cam.y -= (e.shiftKey && !e.deltaX ? 0 : e.deltaY) * unit;
				this.apply();
			},
			{ passive: false }
		);
		vp.addEventListener("pointerdown", (e) => {
			if (e.button !== 0) return;
			cancelAnimationFrame(this.glide);
			this.drag = { x: e.clientX, y: e.clientY, cx: this.cam.x, cy: this.cam.y, moved: false };
		});
		vp.addEventListener("pointermove", (e) => {
			const d = this.drag;
			if (!d) return;
			const dx = e.clientX - d.x;
			const dy = e.clientY - d.y;
			if (!d.moved && Math.hypot(dx, dy) < 5) return;
			if (!d.moved) {
				d.moved = true;
				vp.setPointerCapture(e.pointerId);
				this.el.addClass("is-panning");
			}
			this.cam.x = d.cx + dx;
			this.cam.y = d.cy + dy;
			this.apply();
		});
		const end = () => {
			this.el.removeClass("is-panning");
			// let the click that ends a drag see that it was a drag, then forget it
			window.setTimeout(() => (this.drag = null), 0);
		};
		vp.addEventListener("pointerup", end);
		vp.addEventListener("pointercancel", end);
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
		} else if (e.key === "+" || e.key === "=" || e.key === "-") {
			this.zoomAt(e.key === "-" ? 1 / 1.25 : 1.25, this.viewport.clientWidth / 2, this.viewport.clientHeight / 2);
		} else if (e.key === "Enter" || e.key === " ") {
			this.host.open(d);
		} else if (e.key === "Escape" || e.key === "g" || e.key === "G") {
			this.host.close();
		} else return;
		e.preventDefault();
		e.stopPropagation();
	}
}
