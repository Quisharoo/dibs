import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { defineExtension, hook, ToolTask, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { scopedCommand } from "./caller.ts";
import { dibsPlugin } from "./plugin.ts";
export default defineFacet((host) => {
	contribute(host, dibsPlugin.id("caller"), (part) => {
		const session = part.registry(WorkerRuntime).value.session;
		part.contribute(HarnessPlugins, [
			defineExtension({
				name: dibsPlugin.id("caller"),
				hooks: [
					hook(ToolTask, {
						beforeTool(call, api) {
							if (call.name !== "bash" || typeof call.arguments.command !== "string") return;
							const command = scopedCommand(call.arguments.command, session, String(api.conversationId));
							if (command !== call.arguments.command) return { arguments: { ...call.arguments, command } };
						},
					}),
				],
			}),
		]);
	});
});
