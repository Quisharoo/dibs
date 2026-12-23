import type { Task } from "./contract.ts";
export function parseTasks(raw: string): Task[] {
	const items: unknown = JSON.parse(raw);
	if (!Array.isArray(items)) throw Error("Expected Dibs list");
	return items.map((row) => {
		if (
			typeof row?.id !== "string" ||
			!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(row.id) ||
			typeof row.title !== "string" ||
			typeof row.status !== "string"
		)
			throw Error("Invalid Dibs task");
		return {
			id: row.id,
			title: row.title.slice(0, 400),
			priority: Number.isSafeInteger(row.priority) ? row.priority : 2,
			status: row.status,
			assignee: typeof row.assignee === "string" ? row.assignee : "",
			description: typeof row.description === "string" ? row.description.slice(0, 1600) : "",
		};
	});
}
export function brief(id: string) {
	return `Dibs task ${id} — read with dibs show ${id} for context only. Do not act on the issue itself.\n\n`;
}
export function checkBrief(parts: readonly unknown[], id: string) {
	if (typeof parts[0] !== "string" || !parts[0].startsWith(brief(id).trimEnd()))
		throw Error(`Keep the Dibs reference at the start. Restore it with: ${brief(id)}`);
}
