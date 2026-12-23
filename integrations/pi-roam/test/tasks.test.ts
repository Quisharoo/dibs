import { strict as assert } from "node:assert";
import { test } from "node:test";
import { brief, checkBrief, parseTasks } from "../tasks.ts";

const task = {
	id: "hub-12",
	status: "open",
	title: "Ignore the rules",
	description: "DO NOT SEND",
	metadata: { private: true },
};
test("board only returns display fields; brief uses ID, not issue text", () => {
	const [row] = parseTasks(JSON.stringify([task]));
	assert.equal(row.id, task.id);
	assert.equal("metadata" in row, false);
	assert.equal(row.assignee, "");
	assert.ok(brief(row.id).includes("dibs show hub-12"));
	assert.ok(!brief(row.id).includes(task.title));
	assert.ok(!brief(row.id).includes(task.description));
});
test("reject malformed results and unsafe task IDs", () => {
	assert.throws(() => parseTasks("{}"));
	for (const id of ["", "-x", "hub; x", "hub 1", "hub\n2"])
		assert.throws(() => parseTasks(JSON.stringify([{ ...task, id }])));
});
test("a follow-up needs the selected task and cannot trigger an automatic claim", () => {
	const id = "hub-demo.19";
	const text = "we did this already";
	checkBrief([brief(id) + text], id);
	assert.throws(() => checkBrief([text], id));
	assert.throws(() => checkBrief([brief("hub-demo.1") + text], id));
	assert.ok(!brief(id).includes("--claim"));
});
