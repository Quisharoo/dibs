// `bd create --parent` asks core to copy the parent's labels. Copying `dispatch`
// hands the child to a worker nobody asked for (hub-39zd9.23), and core cannot
// tell a copied label from one the caller passed. The gateway copies the
// parent's other labels itself and leaves `dispatch` to an explicit request.
import { createdIssues } from './policy.js';

/** Labels a child gets only when its creator names them, beside the policy's
 * dispatch_labels: a copied one would skip the policy check on who adds them. */
export const NOT_INHERITED = ['dispatch'];

/** @param {Record<string, unknown>} item */
function parentOf(item) {
  if (typeof item.parent === 'string' && item.parent) return item.parent;
  const links = Array.isArray(item.dependencies) ? item.dependencies : [];
  for (const link of links) {
    if (!link || typeof link !== 'object') continue;
    if (link.type !== 'parent-child') continue;
    const target = link.target_id ?? link.depends_on_id;
    if (typeof target === 'string' && target) return target;
  }
  return undefined;
}

/**
 * Replace core's label inheritance with an explicit list that leaves out
 * NOT_INHERITED and `dispatchLabels`, in place. A label the caller passed is always kept.
 *
 * @param {string} operation
 * @param {Record<string, unknown>} input
 * @param {(id: string) => Promise<unknown>} read - Core's view of an issue.
 * @param {string[]} [dispatchLabels]
 */
export async function inheritLabels(
  operation,
  input,
  read,
  dispatchLabels = []
) {
  const explicit = [...NOT_INHERITED, ...dispatchLabels];
  for (const item of createdIssues(operation, input)) {
    if (item.inherit_labels_from_parent !== true) continue;
    const parent = parentOf(item);
    item.inherit_labels_from_parent = false;
    if (!parent) continue;
    const shown = /** @type {{labels?: unknown} | null} */ (await read(parent));
    const copied = (Array.isArray(shown?.labels) ? shown.labels : []).filter(
      (label) => typeof label === 'string' && !explicit.includes(label)
    );
    const own = Array.isArray(item.labels) ? item.labels : [];
    item.labels = [...new Set([...own, ...copied])];
  }
}
