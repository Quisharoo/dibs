import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { scopedCommand } from "../caller.ts";

const read = (session: string, agent: string, env: Record<string, string> = {}) =>
	execFileSync(
		"/bin/bash",
		["-c", scopedCommand('dibs(){ echo "$BEADS_CALLER:$BEADS_CALLER_SESSION"; }; dibs show fixture', session, agent)],
		{ encoding: "utf8", env },
	).trim();
test("new shells keep one job but never share it with another conversation or session", () => {
	const job = read("one", "1");
	assert.match(job, /^pi:roam-[a-f0-9]{32}$/);
	assert.equal(job, read("one", "1"));
	assert.notEqual(job, read("one", "2"));
	assert.notEqual(job, read("two", "1"));
});
test("leave configured callers and unrelated commands alone", () => {
	assert.equal(read("one", "1", { BEADS_CALLER: "ci", BEADS_CALLER_SESSION: "explicit" }), "ci:explicit");
	assert.equal(scopedCommand("cd roam-dibs; ls", "a", "1"), "cd roam-dibs; ls");
});
