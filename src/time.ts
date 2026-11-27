import { moment } from "obsidian";

export function dayLabel(dayKey: string): string {
	const d = moment(dayKey, "YYYY-MM-DD");
	const today = moment().startOf("day");
	const diff = today.diff(d, "days");
	if (diff === 0) return "Today";
	if (diff === 1) return "Yesterday";
	if (diff > 1 && diff < 7) return d.format("dddd");
	if (d.year() === today.year()) return d.format("dddd, MMMM D");
	return d.format("MMMM D, YYYY");
}

export function timeLabel(t: number, withSeconds = false): string {
	return moment(t).format(withSeconds ? "LTS" : "LT");
}

/** "Today at 10:42 AM", "Yesterday at 9:03 PM", "Mon, Nov 24 at 4:15 PM", "Nov 24, 2025 at 4:15 PM" */
export function whenLabel(t: number): string {
	const m = moment(t);
	const today = moment().startOf("day");
	const diff = today.diff(moment(t).startOf("day"), "days");
	let day: string;
	if (diff === 0) day = "Today";
	else if (diff === 1) day = "Yesterday";
	else if (m.year() === today.year()) day = m.format("ddd, MMM D");
	else day = m.format("MMM D, YYYY");
	return `${day} at ${m.format("LT")}`;
}

export function fromNow(t: number): string {
	return moment(t).fromNow();
}

export function formatCount(n: number): string {
	return n.toLocaleString();
}

export function plural(n: number, one: string, many = one + "s"): string {
	return `${formatCount(n)} ${n === 1 ? one : many}`;
}

export function formatBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
	return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function fileStamp(t: number): string {
	return moment(t).format("YYYY-MM-DD HHmm");
}
