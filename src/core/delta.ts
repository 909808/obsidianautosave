import DiffMatchPatch from "diff-match-patch";

/**
 * A compact, exact edit script that turns one text into another.
 *   positive number  -> keep that many characters
 *   negative number  -> skip (delete) that many characters
 *   string           -> insert this text
 * The script always covers the whole base text, so applying it to the wrong
 * base is detected instead of silently producing garbage.
 */
export type DeltaOp = number | string;

const dmp = new DiffMatchPatch();
// A timeout only makes the diff less minimal, never wrong.
dmp.Diff_Timeout = 0.5;

export function makeDelta(from: string, to: string): DeltaOp[] {
	const diffs = dmp.diff_main(from, to, false);
	const ops: DeltaOp[] = [];
	const push = (op: DeltaOp) => {
		const last = ops[ops.length - 1];
		if (ops.length && typeof op === "string" && typeof last === "string") {
			ops[ops.length - 1] = last + op;
		} else if (ops.length && typeof op === "number" && typeof last === "number" && Math.sign(op) === Math.sign(last)) {
			ops[ops.length - 1] = last + op;
		} else {
			ops.push(op);
		}
	};
	for (const [kind, text] of diffs) {
		if (!text) continue;
		if (kind === 0) push(text.length);
		else if (kind === -1) push(-text.length);
		else push(text);
	}
	return ops;
}

export class DeltaError extends Error {}

export function applyDelta(base: string, ops: DeltaOp[]): string {
	let pos = 0;
	const out: string[] = [];
	for (const op of ops) {
		if (typeof op === "string") {
			out.push(op);
		} else if (typeof op === "number" && Number.isInteger(op)) {
			if (op > 0) {
				if (pos + op > base.length) throw new DeltaError("Delta runs past the end of its base text");
				out.push(base.slice(pos, pos + op));
				pos += op;
			} else {
				pos -= op;
				if (pos > base.length) throw new DeltaError("Delta deletes past the end of its base text");
			}
		} else {
			throw new DeltaError("Malformed delta operation");
		}
	}
	if (pos !== base.length) throw new DeltaError("Delta does not match its base text");
	return out.join("");
}

/** Approximate on-disk size of a delta, used to decide when a full copy is cheaper. */
export function deltaCost(ops: DeltaOp[]): number {
	let n = 2;
	for (const op of ops) n += typeof op === "string" ? op.length + 3 : 8;
	return n;
}
