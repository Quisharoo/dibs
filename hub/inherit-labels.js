// `bd create --parent` asks core to copy the parent's labels. Copying `dispatch`
// hands the child to a worker nobody asked for (hub-39zd9.23), and core cannot
// tell a copied label from one the caller passed. The gateway copies the
// parent's other labels itself and leaves `dispatch` to an explicit request.

/** Labels a child gets only when its creator names them. */
export const NOT_INHERITED = ['dispatch'];

/** @param {unknown} value */
const record = (value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : undefined;

/**
 * The create bodies in a core write envelope.
 *
 * @param {string} operation
 * @param {Record<string, unknown>} input
 * @returns {Record<string, unknown>[]}
 */
function creates(operation, input) {
  if (operation === 'issues.create') return [input];
  const items = Array.isArray(input.items) ? input.items : [];
  if (operation === 'issues.batchCreate')
    return items.map(record).filter((item) => item !== undefined);
  if (operation === 'issues.batchApply')
    return items
      .map((item) => record(record(item)?.create))
      .filter((item) => item !== undefined);
  return [];
}

/** @param {Record<string, unknown>} item */
function parentOf(item) {
  if (typeof item.parent === 'string' && item.parent) return item.parent;
  const links = Array.isArray(item.dependencies) ? item.dependencies : [];
  for (const link of links.map(record)) {
    if (link?.type !== 'parent-child') continue;
    const target = link.target_id ?? link.depends_on_id;
    if (typeof target === 'string' && target) return target;
  }
  return undefined;
}

/**
 * Replace core's label inheritance with an explicit list that leaves out
 * NOT_INHERITED, in place. A label the caller passed is always kept.
 *
 * @param {string} operation
 * @param {Record<string, unknown>} input
 * @param {(id: string) => Promise<unknown>} read - Core's view of an issue.
 */
export async function inheritLabels(operation, input, read) {
  for (const item of creates(operation, input)) {
    if (item.inherit_labels_from_parent !== true) continue;
    const parent = parentOf(item);
    item.inherit_labels_from_parent = false;
    if (!parent) continue;
    const shown = record(await read(parent));
    const copied = (Array.isArray(shown?.labels) ? shown.labels : []).filter(
      (label) => typeof label === 'string' && !NOT_INHERITED.includes(label)
    );
    const own = Array.isArray(item.labels) ? item.labels : [];
    item.labels = [...new Set([...own, ...copied])];
  }
}
