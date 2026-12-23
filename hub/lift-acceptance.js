// The bd client's bug and feature templates ask for an `## Acceptance Criteria`
// section in the description, while the hub's policy reads the
// acceptance_criteria field. Following the client's advice then met a hub
// refusal (hub-arpl2). The gateway reads the section as the field instead.
import { createdIssues } from './policy.js';

const HEADING = /^##[ \t]+Acceptance Criteria[ \t]*$/im;

/**
 * The text under the description's `## Acceptance Criteria` heading, up to
 * the next heading of level two or higher, or undefined when it is empty.
 *
 * @param {unknown} description
 * @returns {string | undefined}
 */
export function acceptanceSection(description) {
  if (typeof description !== 'string') return undefined;
  const match = HEADING.exec(description);
  if (!match) return undefined;
  const rest = description.slice(match.index + match[0].length);
  const end = rest.search(/^#{1,2}[ \t]/m);
  const text = (end === -1 ? rest : rest.slice(0, end)).trim();
  return text || undefined;
}

/**
 * Fill an empty acceptance_criteria from the description's section, in place.
 * A field the caller passed is always kept.
 *
 * @param {string} operation
 * @param {unknown} input
 */
export function liftAcceptance(operation, input) {
  for (const item of createdIssues(operation, input)) {
    const own = item.acceptance_criteria;
    if (typeof own === 'string' && own.trim()) continue;
    const section = acceptanceSection(item.description);
    if (section) item.acceptance_criteria = section;
  }
}
