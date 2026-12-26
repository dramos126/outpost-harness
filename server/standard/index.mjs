/**
 * The repo standard's checker (docs/modules/checks.md, *The standard's checker*): rules over a
 * list of files and a way to read one, so the same code checks a working tree or a mirror at a
 * ref. It runs on the host, so nothing under this folder starts a process or runs anything the
 * tree ships.
 */
import path from 'node:path'
import { normalise } from './config.mjs'
import map from './rules/map.mjs'
import claudeBudget from './rules/claude-budget.mjs'
import startBudget from './rules/start-budget.mjs'
import descriptionsBudget from './rules/descriptions-budget.mjs'
import ownedPaths from './rules/owned-paths.mjs'
import docSections from './rules/doc-sections.mjs'
import docSize from './rules/doc-size.mjs'
import names from './rules/names.mjs'
import checkCommand from './rules/check-command.mjs'
import issueTemplate from './rules/issue-template.mjs'
import walkTest from './rules/walk-test.mjs'
import ruleset from './rules/ruleset.mjs'

export { CONFIG_PATH, readConfig } from './config.mjs'
export { workingTreeReader } from './tree.mjs'

export const RULES = [
  map,
  claudeBudget,
  startBudget,
  descriptionsBudget,
  ownedPaths,
  docSections,
  docSize,
  names,
  checkCommand,
  issueTemplate,
  walkTest,
  ruleset,
]

/** A repo's level is the highest whose every rule, and every rule below it, passes or is waived. */
function reached(results) {
  let level = 0
  for (const n of [1, 2, 3]) {
    if (!results.filter((r) => r.level === n).every((r) => r.ok || r.waived)) break
    level = n
  }
  return level
}

/** Whether a result fails the repo: broken, known to be, not waived, and within what it claims. */
export const fails = (result, claimed) => !result.ok && !result.unknown && !result.waived && result.level <= claimed

/**
 * @param root   the tree's folder, used only to take `paths` given inside it as relative
 * @param files  every tracked path, relative, with `/`
 * @param read   path → its text, or null when the tree has none; may answer with a promise
 * @param config `.outpost/standard.json` parsed, or null: level 0 and nothing checked
 * @param facts  what the files cannot say: `allow`, `walk`, `changedSinceWalk`,
 *               `requiredStatuses`, `rulesetsUnavailable`, `baseBranch`. A rule missing its
 *               fact is `unknown`: not ok, not failing.
 * @param paths  narrows the findings, and so `ok`, to what bears on these paths; `level` is
 *               still the whole repo's
 * A rule answering `{ warn: findings }` is `warn`: ok for the levels, and still said. One
 * answering `{ unavailable: why }`, what it asks for cannot be had there, is `unavailable`:
 * the same.
 */
export async function checkRepo(root, { files, read, config, facts = {}, paths }) {
  if (!config) return { level: 0, claimed: 0, results: [] }
  const settings = normalise(config)
  const ctx = { files, read: async (f) => (await read(f)) ?? null, config: settings, facts }

  const results = []
  for (const rule of RULES) {
    const out = await rule.check(ctx)
    const warn = Boolean(out.warn)
    const unavailable = Boolean(out.unavailable)
    const unknown = !warn && !unavailable && !Array.isArray(out)
    const said = (text) => [{ path: null, line: null, text }]
    const findings = unknown ? said(`not checked: ${out.unknown}`) : unavailable ? said(out.unavailable) : warn ? out.warn : out
    results.push({
      rule: rule.id,
      level: rule.level,
      ok: !unknown && (warn || unavailable || rule.advisory || !findings.length),
      waived: settings.waivers.some((w) => w?.rule === rule.id),
      ...(unknown && { unknown: true }),
      ...(warn && { warn: true }),
      ...(unavailable && { unavailable: true }),
      findings,
    })
  }
  const level = reached(results)

  const wanted = paths?.map((p) => path.posix.normalize(path.isAbsolute(p) ? path.relative(root, p) : p))
  for (const [i, result] of results.entries()) {
    if (wanted && !result.unknown && !result.unavailable) {
      result.findings = result.findings.filter((f) => wanted.some((p) => p === f.path || f.bears?.(p)))
      result.ok = RULES[i].advisory || Boolean(result.warn) || !result.findings.length
      if (result.warn && !result.findings.length) delete result.warn
    }
    result.findings = result.findings.map(({ path, line, text }) => ({ path, line, text }))
  }
  return { level, claimed: settings.level, results }
}
