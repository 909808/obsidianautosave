import { describe, expect, it } from "vitest";
import { buildVersions } from "../src/core/timeline";
import { buildGraph, dotOfVersion, layoutTree } from "../src/core/graph";

const MIN = 60_000;
const BASE = new Date(2026, 10, 28, 9, 0).getTime();
// a version: position, minutes after 9:00, fingerprint, and (for a restore) what it came from
const mk = (pos: number, min: number, hash: string, forkOf?: { time: number; hash: string }): any => ({
	id: `s#${pos}`,
	time: BASE + min * MIN,
	hash,
	words: hash.length,
	source: forkOf ? "restore" : "edit",
	device: "d",
	deviceName: "D",
	seg: "s",
	idx: pos,
	forkOf,
});
const dotsOf = (vs: any[]) => {
	const tree = buildVersions(vs).versions;
	return buildGraph(tree, 15 * MIN).map((d) => ({ v: d.versions.map((x) => x.pos), parent: d.parent, lane: d.lane, now: d.isNow, line: d.onLine }));
};

describe("the version tree", () => {
	it("is one straight line when you never go back", () => {
		expect(dotsOf([mk(0, 0, "a"), mk(1, 1, "ab"), mk(2, 40, "abc")])).toEqual([
			{ v: [0, 1], parent: -1, lane: 0, now: false, line: true },
			{ v: [2], parent: 0, lane: 0, now: true, line: true },
		]);
	});

	it("restoring starts a new branch from that dot, and the line you left stays as its own branch", () => {
		// write a → ab → abc → abcd, then restore "ab" and write on
		const vs = [mk(0, 0, "a"), mk(1, 1, "ab"), mk(2, 2, "abc"), mk(3, 3, "abcd")];
		vs.push(mk(4, 4, "ab", { time: vs[1].time, hash: "ab" }), mk(5, 5, "abX"));
		const dots = dotsOf(vs);
		// the dot holding "ab" ends there, because something branched from it
		expect(dots[0]).toEqual({ v: [0, 1], parent: -1, lane: 0, now: false, line: true });
		// the line you left: its own lane, hanging off "ab"
		expect(dots[1]).toEqual({ v: [2, 3], parent: 0, lane: 1, now: false, line: false });
		// going back to "ab" and writing on is one dot on a new branch from "ab", and that's where you are
		expect(dots[2]).toEqual({ v: [4, 5], parent: 0, lane: 0, now: true, line: true });
		expect(dots).toHaveLength(3);
	});

	it("can branch from a branch", () => {
		const vs = [mk(0, 0, "a"), mk(1, 1, "ab"), mk(2, 2, "abc")];
		vs.push(mk(3, 3, "a", { time: vs[0].time, hash: "a" })); // back to "a"
		vs.push(mk(4, 4, "aY"));
		vs.push(mk(5, 5, "ab", { time: vs[1].time, hash: "ab" })); // back to "ab" on the first line
		vs.push(mk(6, 6, "abZ"));
		const dots = dotsOf(vs);
		const now = dots.find((d) => d.now)!;
		expect(now.v).toEqual([5, 6]);
		expect(dots.filter((d) => d.line).map((d) => d.v)).toEqual([[0], [1], [5, 6]]);
		// three lines in all, each in its own lane
		expect(new Set(dots.map((d) => d.lane)).size).toBe(3);
	});

	it("finds the dot holding a version", () => {
		const tree = buildVersions([mk(0, 0, "a"), mk(1, 1, "ab"), mk(2, 40, "abc")]).versions;
		const dots = buildGraph(tree, 15 * MIN);
		expect(dotOfVersion(dots, 1)).toBe(0);
		expect(dotOfVersion(dots, 2)).toBe(1);
	});
});

describe("drawing the tree", () => {
	const dot = (parent: number): any => ({ key: "", versions: [], parent, lane: 0, isNow: false, onLine: false });

	it("keeps a line with no branches straight", () => {
		const l = layoutTree([dot(-1), dot(0), dot(1), dot(2)]);
		expect(l.x).toEqual([0, 0, 0, 0]);
		expect(l.depth).toEqual([0, 1, 2, 3]);
	});

	it("spreads a dot's branches out below it and centres it over them, branches of branches too", () => {
		//        0
		//      / | \\
		//     1  4  5
		//    / \\
		//   2   3
		const l = layoutTree([dot(-1), dot(0), dot(1), dot(1), dot(0), dot(0)]);
		expect(l.children[0]).toEqual([1, 4, 5]);
		expect(l.x[2]).toBe(0);
		expect(l.x[3]).toBe(1);
		expect(l.x[1]).toBe(0.5);
		expect(l.x[4]).toBe(2);
		expect(l.x[5]).toBe(3);
		expect(l.x[0]).toBe(1.75);
		expect(l.depth).toEqual([0, 1, 2, 2, 1, 1]);
		expect(l.width).toBe(4);
		expect(l.height).toBe(2);
	});
});
