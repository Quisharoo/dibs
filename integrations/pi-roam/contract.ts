import { arr, int, method, obj, Server, type Static, str } from "@earendil-works/pi-roam/v1";
import { dibsPlugin } from "./plugin.ts";
export const App = dibsPlugin.app("board");
const Task = obj({ id: str(), title: str(), status: str(), priority: int(), assignee: str(), description: str() });
export type Task = Static<typeof Task>;
export const Queue = dibsPlugin.remote("tasks", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: { list: method(obj({}), arr(Task)) },
});
