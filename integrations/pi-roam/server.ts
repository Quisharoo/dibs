import { defineFacet } from "@earendil-works/pi-roam/v1";
import { admitOwner } from "@earendil-works/pi-roam/v1/server";
import { Queue } from "./contract.ts";
import { list } from "./list.ts";
export default defineFacet((host) => {
	host.serve(Queue, () => ({ list }), { admit: admitOwner });
});
