import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseTasks } from "./tasks.ts";
export async function list() {
	const home = homedir();
	const bin = join(home, ".local", "bin");
	try {
		const { stdout } = await promisify(execFile)(join(bin, "dibs"), ["list", "--json"], {
			cwd: home,
			env: { ...process.env, PATH: `${bin}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH}` },
			maxBuffer: 16777216,
			timeout: 25000,
		});
		return parseTasks(stdout);
	} catch {
		throw Error("Cannot read the queue. Check dibs list --json on This device.");
	}
}
