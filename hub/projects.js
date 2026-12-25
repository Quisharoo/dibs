/** @typedef {Pick<import('./policy.js').Policy, 'project_repos' | 'retired_labels'>} ProjectPolicy */
/** @typedef {{label?: string[], label_any?: string[]}} LabelFilters */

const REPOSITORY = /^(?:repo:)?([a-z\d][\w.-]*\/[\w.-]+)$/i;

/** Why a repository names no single project here. The message names the fix. */
export class UnknownProject extends Error {}

/** @param {string} label */
const isRepoLabel = (label) => label.startsWith('repo:');

/**
 * The current name of a renamed project label. Only repo: labels are followed:
 * retired_labels may also retire labels that name no project.
 *
 * @param {ProjectPolicy | undefined} policy
 * @param {string} label
 */
function current(policy, label) {
  const retired = policy?.retired_labels ?? {};
  const seen = new Set();
  while (
    isRepoLabel(label) &&
    Object.hasOwn(retired, label) &&
    isRepoLabel(retired[label]) &&
    !seen.has(label)
  ) {
    seen.add(label);
    label = retired[label];
  }
  return label;
}

/**
 * The canonical label for one label input. A plain label passes through, or
 * becomes its replacement when the policy renamed it. A repository resolves
 * only through project_repos: guessing from its name alone could pick another
 * owner's project.
 *
 * @param {ProjectPolicy | undefined} policy - This space's policy, so a name
 * never resolves through, or reveals, another space.
 * @param {string} input
 */
export function resolveProject(policy, input) {
  const repository = input.match(REPOSITORY)?.[1];
  if (!repository) return current(policy, input);
  const wanted = repository.toLowerCase();
  const projects = Object.entries(policy?.project_repos ?? {});
  const found = [
    ...new Set(
      projects
        .filter(([, names]) =>
          names.some((name) => name.toLowerCase() === wanted)
        )
        .map(([label]) => current(policy, label))
    )
  ];
  if (found.length === 1) return found[0];
  if (found.length)
    throw new UnknownProject(
      `Repository ${repository} matches several projects: ${found.join(', ')}. Pass one of those labels.`
    );
  const name = wanted.split('/')[1];
  const labels = [
    ...new Set(projects.map(([label]) => current(policy, label)))
  ];
  const close = labels.filter(
    (label) => label.toLowerCase() === 'repo:' + name
  );
  throw new UnknownProject(
    `Repository ${repository} is not linked to a project in this space. ` +
      (close.length
        ? `Did you mean ${close[0]}? `
        : labels.length
          ? `Linked projects: ${labels.slice(0, 20).join(', ')}. `
          : '') +
      'Pass the project label itself, such as repo:myapp. The hub owner can link a repository with project_repos in the write policy.'
  );
}

/** @param {ProjectPolicy | undefined} policy
 * @param {string[]} labels */
export function resolveLabels(policy, labels) {
  return [...new Set(labels.map((label) => resolveProject(policy, label)))];
}

/**
 * Filters that find a project under its current and its former labels, so a
 * caller needs only one name for it.
 *
 * Core takes one any-of list. When a required project has former labels and the
 * caller also sent label_any, both cannot be expressed: the current label is
 * required and `unmatched` names the former ones left out.
 *
 * @template {LabelFilters} T
 * @param {ProjectPolicy | undefined} policy
 * @param {T} filters
 * @returns {{filters: T, unmatched: string[]}}
 */
export function resolveFilters(policy, filters) {
  /** @param {string} label */
  const names = (label) => [
    label,
    ...Object.keys(policy?.retired_labels ?? {}).filter(
      (old) => old !== label && current(policy, old) === label
    )
  ];
  const result = { ...filters };
  /** @type {string[]} */
  const unmatched = [];
  if (filters.label_any)
    result.label_any = [
      ...new Set(resolveLabels(policy, filters.label_any).flatMap(names))
    ];
  if (filters.label) {
    const required = [];
    for (const label of resolveLabels(policy, filters.label)) {
      const all = names(label);
      if (all.length === 1) required.push(label);
      else if (!result.label_any) result.label_any = all;
      else {
        required.push(label);
        unmatched.push(...all.slice(1));
      }
    }
    result.label = required.length ? required : undefined;
  }
  return { filters: result, unmatched };
}
