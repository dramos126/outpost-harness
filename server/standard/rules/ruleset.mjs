/**
 * L3: the GitHub ruleset on the base branch requires the `outpost/standard` status. Only GitHub
 * knows: `facts.requiredStatuses` is the names it requires on `facts.baseBranch`, and
 * `facts.rulesetsUnavailable` that it said the repo's plan has no rulesets and nothing else
 * there requires ours. That holds no level back, and is never said as a pass.
 */
import { CONFIG_PATH } from '../config.mjs'

export const STATUS = 'outpost/standard'

/**
 * What the rule says of a repo with no config, which is otherwise not checked: nothing posts it a
 * status, so a branch that requires one takes no merge. `''` when the status is not required.
 */
export function blocked({ requiredStatuses, baseBranch }) {
  if (!requiredStatuses?.includes(STATUS)) return ''
  return `Nothing can merge into ${baseBranch || 'the base branch'}: GitHub requires the ${STATUS} status there, and with no ${CONFIG_PATH} Outpost posts none. Push that file to it through Outpost, or remove the requirement on GitHub.`
}

export default {
  id: 'ruleset',
  level: 3,
  async check({ facts }) {
    const { requiredStatuses, rulesetsUnavailable, baseBranch } = facts
    if (requiredStatuses?.includes(STATUS)) return []
    if (rulesetsUnavailable) return { unavailable: `not available on this GitHub plan: it offers this repo no rulesets, so nothing there requires \`${STATUS}\` and a merge made on GitHub's site is not blocked` }
    if (!requiredStatuses) return { unknown: "the base branch's required statuses were not given" }
    const on = baseBranch ? `\`${baseBranch}\`` : 'the base branch'
    return [{ path: CONFIG_PATH, line: null, text: `${on} does not require the \`${STATUS}\` status: on GitHub, Settings › Rules › Rulesets, add a branch ruleset for it with "Require status checks to pass" naming \`${STATUS}\`` }]
  },
}
