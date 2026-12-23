import { createHash } from "node:crypto";

// Dibs documents these per-job variables for separate shells. Never use a
// shared worker PID, expose a raw Roam ID, or replace a configured caller.
export function scopedCommand(command: string, session: string, conversation: string) {
	if (!/(?:^|[\s;|&(/"'])(?:dibs|bdh)(?=$|[\s;|&)"'])/.test(command)) return command;
	const job = createHash("sha256")
		.update(JSON.stringify([session, conversation]))
		.digest("hex")
		.slice(0, 32);
	return `if [ -z "\${BEADS_CALLER:-}\${BEADS_CALLER_SESSION:-}" ]; then export BEADS_CALLER=pi BEADS_CALLER_SESSION=roam-${job}; fi\n${command}`;
}
