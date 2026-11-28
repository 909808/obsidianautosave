import { moment } from "obsidian";
import { buildReplay, ReplayPart, TypingRecording } from "../core/typing";
import type { TimelineVersion } from "../core/timeline";
import { ReplayPlayer } from "./replay";
import { icon as setIcon } from "./icons";

/** One card on a lane: a single save, a named version, or an editing session. */
export interface LaneCard {
	key: string;
	/** versions in this card, oldest → newest (the card shows the last one) */
	versions: TimelineVersion[];
	/** the version this card grew from, or null */
	before: TimelineVersion | null;
	/** index of the card that contains `before`, or -1 */
	parentCard: number;
	/** "Yesterday, 4:21 PM – 4:31 PM" */
	title: string;
	/** "4:21 PM – 4:31 PM", for the tree */
	time: string;
	/** "Yesterday", for the tree's day headings */
	day: string;
	meta: string;
	lane: number;
	/** branch id (index into the branches list) */
	branch: number;
	isFork: boolean;
	isLatest: boolean;
	/** passages written and later cut in this card */
	cuts: number;
}

export interface LaneBranch {
	/** "Main", "Branch 2" */
	name: string;
	/** "the note as it is now", "grew from Yesterday at 4:31 PM" */
	detail: string;
	lane: number;
	isCurrent: boolean;
}

export interface LaneMoment {
	card: LaneCard;
	text: string;
	time: number;
	/** an exact instant from the typing replay, rather than a saved version */
	exact: boolean;
}

export interface LanesHost {
	getContent(v: TimelineVersion): Promise<string>;
	getTyping(v: TimelineVersion): Promise<TypingRecording | null>;
	replayMode(): "loop" | "once" | "off";
	speed(): number;
	setSpeed(n: number): void;
	skipPauses(): boolean;
	canRestore(card: LaneCard): boolean;
	onRestore(card: LaneCard): void;
	onOpenMoment(m: LaneMoment): void;
	/** the card's text with what was cut shown where it was */
	renderCuts(card: LaneCard, el: HTMLElement): Promise<void>;
}

// the plane: time runs left → right, each branch is its own lane
const CW = 400;
const CH = 270;
const SPACING = 500;
const LANE = 360;
const CORNER = 90;
const TREE_W = 280;
const TREE_EDGE = 12;
const NARROW = 720;
const SPEEDS = [1, 1.5, 2, 4, 8];
const SVG = "http://www.w3.org/2000/svg";

interface Pt {
	x: number;
	y: number;
}

interface Move {
	pts: Pt[];
	lens: number[];
	total: number;
	z0: number;
	z1: number;
	ox0: number;
	ox1: number;
	start: number;
	dur: number;
	then?: () => void;
}

interface CardEl {
	el: HTMLElement;
	body: HTMLElement;
	key: string;
}

const reduceMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const cardKey = (c: LaneCard) => c.versions[c.versions.length - 1].id;
const svg = <K extends keyof SVGElementTagNameMap>(parent: Element, tag: K, attrs: Record<string, string | number>) => {
	const el = document.createElementNS(SVG, tag);
	for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
	parent.appendChild(el);
	return el;
};

/** These containers must never scroll; a stray scroll would knock everything off-centre. */
function pin(el: HTMLElement): void {
	el.addEventListener("scroll", () => {
		if (el.scrollTop || el.scrollLeft) {
			el.scrollTop = 0;
			el.scrollLeft = 0;
		}
	});
}

/**
 * Lanes: the version history as a plane seen from above, with its branch
 * tree alongside. Move around it like a canvas; it settles on the nearest
 * moment. Click a moment to open it (its typing plays, with a slider); the X
 * closes it.
 */
export class Lanes {
	readonly el: HTMLElement;
	private viewport: HTMLElement;
	private scene: HTMLElement;
	private rails: SVGSVGElement;
	private labels: HTMLElement;
	private tree: HTMLElement;
	private treeHead: HTMLElement;
	private treeScroll: HTMLElement;
	private treeList: HTMLElement;
	private treeGraph: SVGSVGElement;
	private treeRows = new Map<number, HTMLElement>();
	private cards: LaneCard[] = [];
	private branches: LaneBranch[] = [];
	private els = new Map<number, CardEl>();
	private content = new Map<string, string>();
	private loading = new Set<string>();
	private cam = { x: 0, y: 0, zoom: 0.6, ox: 0 };
	private focus = 0;
	private expanded = false;
	private treeOpen = true;
	private move: Move | null = null;
	private raf = 0;
	private settleTimer = 0;
	private drag: { x: number; y: number; cx: number; cy: number; moved: boolean; t: number; vx: number; vy: number; card: number } | null = null;
	private planeFor = "";
	private player: ReplayPlayer | null = null;
	private replayToken = 0;
	private scrubbing = false;
	private resize: ResizeObserver;

	constructor(parent: HTMLElement, private host: LanesHost) {
		this.el = parent.createDiv({ cls: "vh-lanes-view", attr: { tabindex: "-1" } });
		this.viewport = this.el.createDiv({ cls: "vh-lanes-viewport" });
		this.scene = this.viewport.createDiv({ cls: "vh-lanes-scene" });
		this.rails = svg(this.scene, "svg", { class: "vh-lanes-rails", width: 1, height: 1 });
		this.labels = this.scene.createDiv({ cls: "vh-lanes-labels" });
		pin(this.el);
		pin(this.viewport);

		// the branch tree, on the plane
		this.tree = this.el.createDiv({ cls: "vh-tree" });
		this.treeHead = this.tree.createDiv({ cls: "vh-tree-head" });
		this.treeScroll = this.tree.createDiv({ cls: "vh-tree-scroll" });
		this.treeList = this.treeScroll.createDiv({ cls: "vh-tree-list" });
		this.treeGraph = svg(this.treeList, "svg", { class: "vh-tree-graph" });
		const show = this.el.createDiv({ cls: "clickable-icon vh-tree-show", attr: { role: "button", "aria-label": "Show the branch tree" } });
		setIcon(show, "git-fork");
		show.addEventListener("click", () => this.setTree(true));

		this.bindInput();
		this.resize = new ResizeObserver(() => this.onResize());
		this.resize.observe(this.el);
	}

	open(cards: LaneCard[], branches: LaneBranch[], index: number): void {
		this.cards = cards;
		this.branches = branches;
		this.focus = clamp(index, 0, cards.length - 1);
		this.treeOpen = this.viewport.clientWidth === 0 || this.viewport.clientWidth >= NARROW;
		const p = this.pos(this.focus);
		this.cam = { x: p.x, y: p.y, zoom: this.roam(), ox: this.targetOx() };
		this.el.focus({ preventScroll: true });
		this.buildTree();
		this.syncTree();
		this.layout();
	}

	update(cards: LaneCard[], branches: LaneBranch[]): void {
		const key = this.cards[this.focus]?.key;
		const followLatest = this.focus === this.cards.length - 1;
		this.cards = cards;
		this.branches = branches;
		for (const [k, ce] of this.els) {
			if (!cards[k] || ce.key !== cardKey(cards[k])) {
				if (k === this.focus && this.expanded) continue;
				ce.el.remove();
				this.els.delete(k);
			}
		}
		let idx = followLatest ? cards.length - 1 : cards.findIndex((c) => c.key === key);
		if (idx < 0) idx = Math.min(this.focus, cards.length - 1);
		if (!this.expanded) this.focus = idx;
		this.planeFor = "";
		this.buildTree();
		this.syncTree();
		this.layout();
	}

	destroy(): void {
		cancelAnimationFrame(this.raf);
		window.clearTimeout(this.settleTimer);
		this.stopReplay();
		this.resize.disconnect();
		this.el.remove();
	}

	// ─────────────────────────── geometry ───────────────────────────

	private pos(k: number): Pt {
		return { x: k * SPACING, y: -(this.cards[k]?.lane ?? 0) * LANE };
	}

	/** The tree sits on the left; moments are centred in the space beside it. */
	private targetOx(): number {
		const W = this.viewport.clientWidth;
		return this.treeOpen && !this.expanded && W >= NARROW ? (TREE_EDGE + TREE_W) / 2 : 0;
	}

	/** One fixed height to look down from: about two and a half moments across. */
	private roam(): number {
		const W = this.viewport.clientWidth || 1000;
		const free = W - 2 * this.targetOx();
		return clamp(free / (SPACING * 2.4), 0.42, 0.8);
	}

	private nearest(p: Pt): number {
		let best = 0;
		let bd = Infinity;
		this.cards.forEach((_, k) => {
			const q = this.pos(k);
			const d = Math.hypot(q.x - p.x, (q.y - p.y) * 1.3);
			if (d < bd) {
				bd = d;
				best = k;
			}
		});
		return best;
	}

	private chain(k: number): number[] {
		const out: number[] = [];
		for (let c = k; c >= 0 && out.length < 10_000; c = this.cards[c].parentCard) out.push(c);
		return out;
	}

	/** A route from one card to another that follows the lanes (never cuts across). */
	private route(a: number, b: number): Pt[] {
		const ca = this.chain(a);
		const cb = this.chain(b);
		const inB = new Set(cb);
		const lca = ca.find((k) => inB.has(k)) ?? 0;
		const up = (from: number[]) => {
			const pts: Pt[] = [];
			for (const k of from) {
				pts.push(this.pos(k));
				if (k === lca) break;
				const p = this.cards[k].parentCard;
				if (p >= 0 && this.cards[p].lane !== this.cards[k].lane) pts.push({ x: this.pos(p).x, y: this.pos(k).y });
			}
			return pts;
		};
		const pts = [...up(ca), ...up(cb).reverse().slice(1)];
		return pts.filter((p, i) => i === 0 || Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y) > 0.5);
	}

	// ─────────────────────────── moving ───────────────────────────

	private startMove(pts: Pt[], z1: number, o: { dur?: number; ox?: number; then?: () => void } = {}): void {
		const ox1 = o.ox ?? this.targetOx();
		const from = { x: this.cam.x, y: this.cam.y };
		const path = [from, ...pts];
		const lens = [0];
		for (let i = 1; i < path.length; i++) lens.push(lens[i - 1] + Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y));
		const total = lens[lens.length - 1];
		if (reduceMotion() || (total < 0.5 && Math.abs(z1 - this.cam.zoom) < 0.001 && Math.abs(ox1 - this.cam.ox) < 0.5)) {
			const end = path[path.length - 1];
			this.cam = { x: end.x, y: end.y, zoom: z1, ox: ox1 };
			this.move = null;
			this.layout();
			o.then?.();
			return;
		}
		const dist = total / SPACING;
		this.move = {
			pts: path,
			lens,
			total,
			z0: this.cam.zoom,
			z1,
			ox0: this.cam.ox,
			ox1,
			start: performance.now(),
			dur: o.dur ?? clamp(320 + dist * 120, 320, 1100),
			then: o.then,
		};
		this.kick();
	}

	/** Go to a moment along the lanes. */
	go(k: number, then?: () => void): void {
		k = clamp(k, 0, this.cards.length - 1);
		if (this.expanded && k !== this.focus) this.collapse(false);
		const from = this.nearest({ x: this.cam.x, y: this.cam.y });
		this.focus = k;
		this.markFocus();
		this.startMove(this.route(from, k), this.expanded ? 1 : this.roam(), { then });
	}

	/** Click a moment: go there and open it. */
	openCard(k: number, view: "text" | "cuts" = "text"): void {
		if (this.expanded && k === this.focus) {
			this.setCardView(view);
			return;
		}
		window.clearTimeout(this.settleTimer);
		this.go(k, () => this.expand(k, view));
	}

	/** After moving stops: settle on whichever moment is nearest. */
	private settle(): void {
		const k = this.nearest({ x: this.cam.x, y: this.cam.y });
		this.focus = k;
		this.markFocus();
		this.startMove([this.pos(k)], this.cam.zoom, { dur: 280 });
	}

	private kick(): void {
		if (!this.raf) this.raf = requestAnimationFrame((t) => this.frame(t));
	}

	private frame(now: number): void {
		this.raf = 0;
		const m = this.move;
		if (!m) return;
		const t = clamp((now - m.start) / m.dur, 0, 1);
		const e = easeInOut(t);
		const d = e * m.total;
		let i = 1;
		while (i < m.lens.length - 1 && m.lens[i] < d) i++;
		const seg = m.lens[i] - m.lens[i - 1] || 1;
		const f = clamp((d - m.lens[i - 1]) / seg, 0, 1);
		const a = m.pts[i - 1];
		const b = m.pts[i] ?? a;
		this.cam.x = a.x + (b.x - a.x) * f;
		this.cam.y = a.y + (b.y - a.y) * f;
		this.cam.zoom = m.z0 + (m.z1 - m.z0) * e;
		this.cam.ox = m.ox0 + (m.ox1 - m.ox0) * e;
		this.layout();
		if (t < 1) {
			this.kick();
			return;
		}
		this.move = null;
		m.then?.();
	}

	private onResize(): void {
		if (!this.move && !this.drag) {
			this.cam.ox = this.targetOx();
			this.cam.zoom = this.expanded ? 1 : this.roam();
		}
		this.el.toggleClass("is-narrow", this.viewport.clientWidth < NARROW);
		this.layout();
	}

	private setTree(open: boolean): void {
		this.treeOpen = open;
		this.syncTree();
		if (!this.expanded) {
			const p = this.pos(this.focus);
			this.startMove([p], this.roam(), { dur: 280 });
		}
	}

	// ─────────────────────────── open / close a moment ───────────────────────────

	/** Open a moment: it grows to reading size, and its typing plays. */
	expand(k: number, view: "text" | "cuts" = "text"): void {
		window.clearTimeout(this.settleTimer);
		this.focus = k;
		this.expanded = true;
		this.el.addClass("is-expanded");
		this.markFocus();
		this.syncTree();
		const ce = this.els.get(k) ?? this.makeCard(k);
		ce.el.addClass("is-open");
		this.sizeOpen(ce);
		this.fill(k, ce);
		this.buildOpen(ce, this.cards[k]);
		this.setCardView(view);
		this.startMove([this.pos(k)], 1, { dur: 340, ox: 0, then: () => void this.startReplay(k) });
	}

	/** Back to the plane. */
	collapse(animate: boolean): void {
		if (!this.expanded) return;
		this.expanded = false;
		this.stopReplay();
		this.el.removeClass("is-expanded");
		const ce = this.els.get(this.focus);
		if (ce) {
			ce.el.removeClass("is-open", "is-cuts");
			ce.el.style.width = `${CW}px`;
			ce.el.style.height = `${CH}px`;
			ce.el.querySelector(".vh-lanes-bar")?.remove();
			ce.el.querySelector(".vh-lanes-cuts")?.remove();
			ce.el.querySelector(".vh-lanes-cctl")?.empty();
			this.fill(this.focus, ce);
		}
		this.syncTree();
		// keep the keyboard here (whatever had it inside the card is gone)
		this.el.focus({ preventScroll: true });
		if (animate) this.startMove([this.pos(this.focus)], this.roam(), { dur: 300 });
	}

	private sizeOpen(ce: CardEl): void {
		const W = this.viewport.clientWidth;
		const H = this.viewport.clientHeight;
		ce.el.style.width = `${Math.max(CW, Math.min(780, W - 48))}px`;
		ce.el.style.height = `${Math.max(CH, H - 32)}px`;
	}

	// ─────────────────────────── drawing the plane ───────────────────────────

	private layout(): void {
		const W = this.viewport.clientWidth;
		const H = this.viewport.clientHeight;
		if (!W || !H || !this.cards.length) return;
		const z = this.cam.zoom;
		const cx = W / 2 + this.cam.ox;
		this.scene.style.transform = `translate(${cx.toFixed(1)}px, ${(H / 2).toFixed(1)}px) scale(${z.toFixed(4)}) translate(${(-this.cam.x).toFixed(1)}px, ${(-this.cam.y).toFixed(1)}px)`;
		const tile = 640 * z;
		this.viewport.style.backgroundPosition = `${((cx - this.cam.x * z) % tile).toFixed(1)}px ${((H / 2 - this.cam.y * z) % tile).toFixed(1)}px`;
		this.viewport.style.backgroundSize = `${tile.toFixed(1)}px ${tile.toFixed(1)}px`;
		this.drawPlane();
		const half = (W / 2 + Math.abs(this.cam.ox)) / z + CW;
		const lo = Math.max(0, Math.floor((this.cam.x - half) / SPACING));
		const hi = Math.min(this.cards.length - 1, Math.ceil((this.cam.x + half) / SPACING));
		for (const [k, ce] of this.els) {
			if ((k < lo || k > hi) && !(this.expanded && k === this.focus)) {
				ce.el.remove();
				this.els.delete(k);
			}
		}
		for (let k = lo; k <= hi; k++) if (!this.els.has(k)) this.makeCard(k);
		if (this.expanded) {
			const ce = this.els.get(this.focus);
			if (ce) this.sizeOpen(ce);
		}
	}

	/** The lanes as a git-style tree on the plane: one line per branch, curving off where it began, named at its start. */
	private drawPlane(): void {
		const sig = `${this.cards.map((c) => `${c.key}:${c.lane}:${c.parentCard}`).join()}|${this.branches.map((b) => b.name).join()}`;
		if (sig === this.planeFor) return;
		this.planeFor = sig;
		while (this.rails.firstChild) this.rails.removeChild(this.rails.firstChild);
		this.labels.empty();
		const spans = new Map<number, { a: number; z: number }>();
		this.cards.forEach((c, k) => {
			const s = spans.get(c.branch);
			if (!s) spans.set(c.branch, { a: k, z: k });
			else s.z = k;
		});
		for (const [id, { a, z }] of spans) {
			const b = this.branches[id];
			const first = this.cards[a];
			const y = -first.lane * LANE;
			const xEnd = z * SPACING + (b?.isCurrent ? SPACING * 0.35 : 0);
			let d: string;
			const p = first.parentCard;
			if (p >= 0 && this.cards[p].lane !== first.lane) {
				const xp = p * SPACING;
				const yp = -this.cards[p].lane * LANE;
				const s = Math.sign(y - yp);
				d = `M ${xp} ${yp} V ${y - s * CORNER} Q ${xp} ${y} ${xp + CORNER} ${y} H ${Math.max(xEnd, xp + CORNER)}`;
			} else {
				d = `M ${a * SPACING - (b?.isCurrent ? SPACING * 0.35 : 0)} ${y} H ${xEnd}`;
			}
			svg(this.rails, "path", { d, class: `vh-rail ${b?.isCurrent ? "is-main" : "is-branch"}`, "data-branch": id });
			if (b) {
				const label = this.labels.createDiv({ cls: `vh-lanes-label ${b.isCurrent ? "is-main" : "is-branch"}`, attr: { "data-branch": String(id) } });
				label.createSpan({ cls: "vh-lanes-label-name", text: b.name });
				label.createSpan({ cls: "vh-lanes-label-detail", text: b.detail });
				label.style.left = `${a * SPACING - CW / 2}px`;
				label.style.top = `${y - CH / 2 - 58}px`;
			}
		}
		this.markFocus();
	}

	private makeCard(k: number): CardEl {
		const card = this.cards[k];
		const p = this.pos(k);
		const el = this.scene.createDiv({ cls: "vh-lanes-card", attr: { "data-index": String(k) } });
		el.toggleClass("is-branch", card.isFork);
		el.toggleClass("is-focus", k === this.focus);
		el.style.left = `${p.x}px`;
		el.style.top = `${p.y}px`;
		el.style.width = `${CW}px`;
		el.style.height = `${CH}px`;
		const head = el.createDiv({ cls: "vh-lanes-chead" });
		head.createDiv({ cls: "vh-lanes-ctime", text: card.isLatest ? "Now" : card.title });
		const meta = head.createDiv({ cls: "vh-lanes-cmeta", text: card.meta });
		if (card.cuts) {
			const chip = meta.createSpan({ cls: "vh-cuts-link", text: `${card.cuts} ${card.cuts === 1 ? "cut" : "cuts"}`, attr: { role: "button", "aria-label": "See what was cut, where it was" } });
			chip.addEventListener("pointerdown", (e) => e.stopPropagation());
			chip.addEventListener("click", (e) => {
				e.stopPropagation();
				this.openCard(k, "cuts");
			});
		}
		head.createDiv({ cls: "vh-lanes-cctl" });
		const body = el.createDiv({ cls: "vh-lanes-cbody" });
		const ce: CardEl = { el, body, key: cardKey(card) };
		this.els.set(k, ce);
		this.fill(k, ce);
		return ce;
	}

	private versionText(card: LaneCard): string | undefined {
		return this.content.get(card.versions[card.versions.length - 1].id);
	}

	private fill(k: number, ce: CardEl): void {
		const card = this.cards[k];
		const v = card.versions[card.versions.length - 1];
		const text = this.content.get(v.id);
		if (text !== undefined) {
			ce.body.removeClass("is-loading");
			if (!ce.body.hasClass("is-replaying")) ce.body.setText(this.expanded && k === this.focus ? text : text.slice(0, 2400));
			return;
		}
		ce.body.addClass("is-loading");
		if (this.loading.has(v.id)) return;
		this.loading.add(v.id);
		this.host
			.getContent(v)
			.then((t) => this.content.set(v.id, t))
			.catch(() => this.content.set(v.id, "This version is damaged and can't be shown."))
			.finally(() => {
				this.loading.delete(v.id);
				const cur = this.els.get(k);
				if (cur && cur.key === ce.key) this.fill(k, cur);
			});
	}

	/** The branch you're on (and everything it grew from) stands out; the rest fades. */
	private onPath(): { cards: Set<number>; branches: Set<number> } {
		const cards = new Set<number>();
		const branches = new Set<number>();
		const f = this.cards[this.focus];
		if (!f) return { cards, branches };
		for (const k of this.chain(this.focus)) {
			cards.add(k);
			branches.add(this.cards[k].branch);
		}
		this.cards.forEach((c, k) => {
			if (c.branch === f.branch) cards.add(k);
		});
		return { cards, branches };
	}

	private markFocus(): void {
		const path = this.onPath();
		for (const [k, ce] of this.els) {
			ce.el.toggleClass("is-focus", k === this.focus);
			ce.el.toggleClass("is-off", !path.cards.has(k));
		}
		this.rails.querySelectorAll<SVGPathElement>(".vh-rail").forEach((r) => r.classList.toggle("is-off", !path.branches.has(Number(r.dataset.branch))));
		this.labels.querySelectorAll<HTMLElement>(".vh-lanes-label").forEach((l) => l.toggleClass("is-off", !path.branches.has(Number(l.dataset.branch))));
		this.syncTree();
	}

	// ─────────────────────────── the branch tree ───────────────────────────

	/** git-style: newest at the top, one column per lane, each branch curving into the one it grew from. */
	private buildTree(): void {
		this.treeRows.clear();
		for (const el of Array.from(this.treeList.children)) if (el !== this.treeGraph) el.remove();
		const maxLane = this.cards.reduce((m, c) => Math.max(m, c.lane), 0);
		const gutter = 16 + maxLane * 14 + 14;
		this.treeList.style.setProperty("--vh-gutter", `${gutter}px`);
		const tips = new Map<number, number>();
		this.cards.forEach((c, k) => tips.set(c.branch, k));
		let day = "";
		for (let k = this.cards.length - 1; k >= 0; k--) {
			const c = this.cards[k];
			if (c.day !== day) {
				day = c.day;
				this.treeList.createDiv({ cls: "vh-tree-day", text: day });
			}
			const row = this.treeList.createDiv({ cls: "vh-tree-row", attr: { "data-index": String(k), role: "button", tabindex: "-1" } });
			const top = row.createDiv({ cls: "vh-tree-top" });
			top.createSpan({ cls: "vh-tree-time", text: c.time });
			if (c.isLatest) top.createSpan({ cls: "vh-tree-tag is-now", text: "Now" });
			if (tips.get(c.branch) === k && !c.isLatest) top.createSpan({ cls: "vh-tree-tag", text: this.branches[c.branch]?.name ?? "Branch" });
			const meta = row.createDiv({ cls: "vh-tree-meta", text: c.meta });
			if (c.cuts) meta.createSpan({ cls: "vh-tree-cuts", text: `${c.cuts} ${c.cuts === 1 ? "cut" : "cuts"}` });
			row.addEventListener("click", () => this.go(k));
			row.addEventListener("dblclick", () => this.openCard(k));
			this.treeRows.set(k, row);
		}
		this.drawTreeGraph();
	}

	private drawTreeGraph(): void {
		const g = this.treeGraph;
		while (g.firstChild) g.removeChild(g.firstChild);
		const h = this.treeList.scrollHeight;
		if (!h) return;
		g.setAttribute("width", "100%");
		g.setAttribute("height", String(h));
		const col = (lane: number) => 16 + lane * 14;
		const ys = new Map<number, number>();
		for (const [k, row] of this.treeRows) ys.set(k, row.offsetTop + 15);
		const path = this.onPath();
		const lines = svg(g, "g", {});
		const dots = svg(g, "g", {});
		this.cards.forEach((c, k) => {
			const y = ys.get(k);
			if (y === undefined) return;
			const x = col(c.lane);
			const on = path.cards.has(k);
			const cls = `${this.branches[c.branch]?.isCurrent ? "is-main" : "is-branch"}${on ? " is-on" : ""}`;
			const p = c.parentCard;
			const yp = p >= 0 ? ys.get(p) : undefined;
			if (p >= 0 && yp !== undefined) {
				const xp = col(this.cards[p].lane);
				const d = xp === x ? `M ${x} ${y} V ${yp}` : `M ${x} ${y} V ${yp - 12} Q ${x} ${yp} ${xp + Math.sign(x - xp) * 10} ${yp}`;
				svg(lines, "path", { d, class: `vh-tree-line ${cls}${on && path.cards.has(p) ? "" : " is-faded"}` });
			}
			svg(dots, "circle", { cx: x, cy: y, r: k === this.focus ? 5.5 : 4, class: `vh-tree-dot ${cls}${k === this.focus ? " is-focus" : ""}` });
		});
	}

	private syncTree(): void {
		if (!this.tree) return;
		const show = this.treeOpen && !this.expanded;
		this.tree.toggleClass("is-away", !show);
		this.el.toggleClass("is-tree-closed", !this.treeOpen);
		const f = this.cards[this.focus];
		const b = f ? this.branches[f.branch] : undefined;
		this.treeHead.empty();
		const on = this.treeHead.createDiv({ cls: "vh-tree-on" });
		on.createDiv({ cls: "vh-tree-on-label", text: "You're on" });
		on.createDiv({ cls: `vh-tree-on-name${b?.isCurrent ? " is-main" : ""}`, text: b?.name ?? "Main" });
		if (b?.detail) on.createDiv({ cls: "vh-tree-on-detail", text: b.detail });
		const hide = this.treeHead.createDiv({ cls: "clickable-icon vh-tree-hide", attr: { role: "button", "aria-label": "Hide the branch tree" } });
		setIcon(hide, "panel-left-close");
		hide.addEventListener("click", () => this.setTree(false));
		const path = this.onPath();
		for (const [k, row] of this.treeRows) {
			row.toggleClass("is-focus", k === this.focus);
			row.toggleClass("is-off", !path.cards.has(k));
		}
		this.drawTreeGraph();
		// keep the row you're on in view (by hand: scrollIntoView would also move the panes around it)
		const row = this.treeRows.get(this.focus);
		const sc = this.treeScroll;
		if (row && sc.clientHeight) {
			const top = row.offsetTop;
			if (top < sc.scrollTop + 8) sc.scrollTop = Math.max(0, top - 40);
			else if (top + row.offsetHeight > sc.scrollTop + sc.clientHeight - 8) sc.scrollTop = top + row.offsetHeight - sc.clientHeight + 40;
		}
	}

	// ─────────────────────────── the open moment: replay, slider, cuts, restore ───────────────────────────

	private buildOpen(ce: CardEl, card: LaneCard): void {
		const ctl = ce.el.querySelector<HTMLElement>(".vh-lanes-cctl");
		if (ctl) {
			ctl.empty();
			if (card.before) {
				const seg = ctl.createDiv({ cls: "vh-lanes-seg" });
				const text = seg.createEl("button", { text: "Text", attr: { "data-view": "text" } });
				const cuts = seg.createEl("button", { attr: { "data-view": "cuts", "aria-label": "What was cut, shown where it was" } });
				cuts.appendText("Cuts");
				if (card.cuts) cuts.createSpan({ cls: "vh-lanes-count", text: String(card.cuts) });
				text.addEventListener("click", () => this.setCardView("text"));
				cuts.addEventListener("click", () => this.setCardView("cuts"));
			}
			if (this.host.canRestore(card)) {
				ctl.createEl("button", { cls: "vh-lanes-restore", text: "Restore" }).addEventListener("click", (e) => {
					e.stopPropagation();
					this.host.onRestore(card);
				});
			}
			const x = ctl.createDiv({ cls: "clickable-icon vh-lanes-close", attr: { role: "button", "aria-label": "Close  (Esc)" } });
			setIcon(x, "x");
			x.addEventListener("click", (e) => {
				e.stopPropagation();
				this.collapse(true);
			});
		}
		ce.el.querySelector(".vh-lanes-cuts")?.remove();
		ce.el.createDiv({ cls: "vh-lanes-cuts" });
		ce.el.querySelector(".vh-lanes-bar")?.remove();
		const bar = ce.el.createDiv({ cls: "vh-lanes-bar" });
		const open = bar.createEl("button", { cls: "vh-lanes-openbtn", text: "Open this moment" });
		open.addEventListener("click", (e) => {
			e.stopPropagation();
			const v = card.versions[card.versions.length - 1];
			if (this.player) this.host.onOpenMoment({ card, text: this.player.currentText, time: this.player.currentReal, exact: true });
			else this.host.onOpenMoment({ card, text: this.versionText(card) ?? "", time: v.time, exact: false });
		});
	}

	/** Text (with the typing replay) or Cuts (what was cut, where it was). */
	private setCardView(view: "text" | "cuts"): void {
		const ce = this.els.get(this.focus);
		const card = this.cards[this.focus];
		if (!ce || !card) return;
		const cuts = view === "cuts" && !!card.before;
		ce.el.toggleClass("is-cuts", cuts);
		ce.el.querySelectorAll<HTMLElement>(".vh-lanes-seg button").forEach((b) => b.toggleClass("is-active", b.dataset.view === (cuts ? "cuts" : "text")));
		const el = ce.el.querySelector<HTMLElement>(".vh-lanes-cuts");
		if (cuts && el) {
			this.player?.pause();
			el.empty();
			el.addClass("is-loading");
			void this.host
				.renderCuts(card, el)
				.catch(() => el.setText("Couldn't show the cuts for this moment."))
				.finally(() => el.removeClass("is-loading"));
		}
	}

	private async startReplay(k: number): Promise<void> {
		const card = this.cards[k];
		if (!this.expanded || this.focus !== k || this.player || !card.versions.some((v) => v.typing)) return;
		const token = ++this.replayToken;
		try {
			const start = card.before ? await this.host.getContent(card.before) : "";
			const parts: ReplayPart[] = [];
			for (const v of card.versions) parts.push({ rec: v.typing ? await this.host.getTyping(v) : null, text: await this.host.getContent(v), time: v.time });
			if (token !== this.replayToken || !this.expanded || this.focus !== k || this.player) return;
			const plan = buildReplay(start, parts, { maxPause: this.host.skipPauses() ? 1500 : 10 * 60_000 });
			const ce = this.els.get(k);
			const bar = ce?.el.querySelector<HTMLElement>(".vh-lanes-bar");
			if (!plan.typedKeys || !ce || !bar) return;
			const mode = this.host.replayMode();
			// play · slider · the exact time on screen · speed — and "Open this moment" stays at the end
			const openBtn = bar.querySelector(".vh-lanes-openbtn");
			const play = createDiv({ cls: "clickable-icon vh-lanes-play", attr: { role: "button", "aria-label": "Play / pause  (Space)" } });
			const range = createEl("input", { cls: "vh-lanes-range", type: "range", attr: { min: "0", max: String(Math.max(1, Math.round(plan.duration))), step: "1", "aria-label": "Move through the typing" } });
			const when = createDiv({ cls: "vh-lanes-when" });
			const speed = createDiv({ cls: "vh-lanes-speed", attr: { role: "button", "aria-label": "Playback speed" } });
			bar.insertBefore(play, openBtn);
			bar.insertBefore(range, openBtn);
			bar.insertBefore(when, openBtn);
			bar.insertBefore(speed, openBtn);
			speed.setText(`${this.host.speed()}×`);
			speed.addEventListener("click", (e) => {
				e.stopPropagation();
				const i = SPEEDS.indexOf(this.host.speed());
				const next = SPEEDS[(i + 1) % SPEEDS.length];
				this.host.setSpeed(next);
				this.player?.setSpeed(next);
				speed.setText(`${next}×`);
			});
			play.addEventListener("click", (e) => {
				e.stopPropagation();
				this.player?.toggle();
			});
			range.addEventListener("pointerdown", () => (this.scrubbing = true));
			range.addEventListener("pointerup", () => (this.scrubbing = false));
			range.addEventListener("input", () => this.player?.seek(Number(range.value)));
			let lastIcon = "";
			this.player = new ReplayPlayer(ce.body, plan, {
				loop: mode === "loop",
				speed: this.host.speed(),
				onUpdate: (s) => {
					const ic = s.playing ? "pause" : s.done ? "rotate-ccw" : "play";
					if (ic !== lastIcon) {
						lastIcon = ic;
						setIcon(play, ic);
					}
					if (!this.scrubbing) range.value = String(Math.round(s.at));
					range.style.setProperty("--vh-fill", `${(s.progress * 100).toFixed(2)}%`);
					when.setText(moment(s.real).format("LTS"));
				},
			});
			if (mode !== "off" && !ce.el.hasClass("is-cuts")) this.player.play();
			else this.player.seek(plan.duration);
		} catch {
			/* the text is already on the card */
		}
	}

	private stopReplay(): void {
		this.replayToken++;
		if (!this.player) return;
		this.player.destroy();
		this.player = null;
		const ce = this.els.get(this.focus);
		if (ce) {
			const t = this.versionText(this.cards[this.focus]);
			if (t !== undefined) ce.body.setText(t);
		}
	}

	// ─────────────────────────── input ───────────────────────────

	private bindInput(): void {
		const vp = this.viewport;

		vp.addEventListener(
			"wheel",
			(e) => {
				const t = e.target as HTMLElement;
				if (this.expanded) {
					// reading: scroll the text, never the plane
					if (!(e.ctrlKey || e.metaKey) && t.closest(".vh-lanes-card.is-open .vh-lanes-cbody, .vh-lanes-card.is-open .vh-lanes-cuts")) return;
					e.preventDefault();
					return;
				}
				e.preventDefault();
				if (e.ctrlKey || e.metaKey) return; // no zooming: the plane stays at one height
				this.move = null;
				// a trackpad pans in both directions; a mouse wheel moves along time
				const mouse = e.deltaMode === 1 || (Math.abs(e.deltaY) >= 100 && e.deltaX === 0 && Number.isInteger(e.deltaY));
				const z = this.cam.zoom;
				if (mouse) this.cam.x += (e.deltaY * (e.deltaMode === 1 ? 40 : 1)) / z;
				else {
					this.cam.x += e.deltaX / z;
					this.cam.y += e.deltaY / z;
				}
				this.clampCam();
				this.layout();
				window.clearTimeout(this.settleTimer);
				this.settleTimer = window.setTimeout(() => this.settle(), 160);
			},
			{ passive: false }
		);

		vp.addEventListener("pointerdown", (e) => {
			if (e.button !== 0) return;
			const t = e.target as HTMLElement;
			const hitEl = t.closest<HTMLElement>(".vh-lanes-card");
			const hit = hitEl?.dataset.index === undefined ? -1 : Number(hitEl.dataset.index);
			if (this.expanded) {
				// another (faded) moment behind the open one: switch to it
				if (hit >= 0 && hit !== this.focus) this.openCard(hit);
				return;
			}
			if (t.closest("button, input, .vh-lanes-play, .vh-lanes-speed, .vh-cuts-link")) return;
			this.move = null;
			this.drag = { x: e.clientX, y: e.clientY, cx: this.cam.x, cy: this.cam.y, moved: false, t: performance.now(), vx: 0, vy: 0, card: hit };
			vp.setPointerCapture(e.pointerId);
		});
		vp.addEventListener("pointermove", (e) => {
			const d = this.drag;
			if (!d) return;
			const dx = e.clientX - d.x;
			const dy = e.clientY - d.y;
			if (!d.moved && Math.hypot(dx, dy) > 4) {
				d.moved = true;
				this.el.addClass("is-panning");
			}
			if (!d.moved) return;
			const now = performance.now();
			const nx = d.cx - dx / this.cam.zoom;
			const ny = d.cy - dy / this.cam.zoom;
			const dt = Math.max(1, now - d.t);
			d.vx = 0.7 * d.vx + 0.3 * ((nx - this.cam.x) / dt) * 1000;
			d.vy = 0.7 * d.vy + 0.3 * ((ny - this.cam.y) / dt) * 1000;
			d.t = now;
			this.cam.x = nx;
			this.cam.y = ny;
			this.clampCam();
			this.layout();
		});
		const end = () => {
			const d = this.drag;
			if (!d) return;
			this.drag = null;
			this.el.removeClass("is-panning");
			if (!d.moved) {
				// a click: open that moment (the pointer is captured, so the card comes from where the press started)
				if (d.card >= 0) this.openCard(d.card);
				return;
			}
			// carry the throw a little, then settle on the nearest moment
			const k = this.nearest({ x: this.cam.x + clamp(d.vx, -4000, 4000) * 0.15, y: this.cam.y + clamp(d.vy, -4000, 4000) * 0.15 });
			this.focus = k;
			this.markFocus();
			this.startMove([this.pos(k)], this.cam.zoom, { dur: 340 });
		};
		vp.addEventListener("pointerup", end);
		vp.addEventListener("pointercancel", end);

		this.el.addEventListener("keydown", (e) => {
			const input = (e.target as HTMLElement).closest("input");
			// the slider keeps its own arrow keys; everything else still works after you scrub
			if (input && (input.type !== "range" || e.key.startsWith("Arrow"))) return;
			if (e.key === "Escape" && this.expanded) this.collapse(true);
			else if (e.key === "Escape") return; // the history view takes you back to the list
			else if (e.key === "Enter" && !this.expanded) this.openCard(this.focus);
			else if (e.key === " " && this.expanded) this.player?.toggle();
			else if (e.key === "ArrowLeft" && !this.expanded) this.go(this.focus - 1);
			else if (e.key === "ArrowRight" && !this.expanded) this.go(this.focus + 1);
			else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !this.expanded) {
				const lane = (this.cards[this.focus]?.lane ?? 0) + (e.key === "ArrowUp" ? 1 : -1);
				let best = -1;
				let bd = Infinity;
				this.cards.forEach((c, k) => {
					if (c.lane !== lane) return;
					const d = Math.abs(k - this.focus);
					if (d < bd) {
						bd = d;
						best = k;
					}
				});
				if (best >= 0) this.go(best);
			} else return;
			e.preventDefault();
		});
	}

	private clampCam(): void {
		const maxLane = this.cards.reduce((m, c) => Math.max(m, c.lane), 0);
		this.cam.x = clamp(this.cam.x, -SPACING, (this.cards.length - 1) * SPACING + SPACING);
		this.cam.y = clamp(this.cam.y, -maxLane * LANE - LANE, LANE);
	}
}
