/**
 * The one list of fixed loopback ports on a hub. A new listener takes its port
 * from here, so two can never be given the same one. Spaces take theirs from
 * 18200 through 18299 (spaces.js). ports.spec.js holds the unit files, the
 * ops receiver, the tunnel example and the docs to this list.
 */
export const PORTS = Object.freeze({
  dolt: 18130,
  core: 18131,
  public: 18132,
  gateway: 18133,
  enrollment: 18135,
  legacyItems: 18136,
  cloud_read: 18137,
  workflow_webhook: 18139
});
