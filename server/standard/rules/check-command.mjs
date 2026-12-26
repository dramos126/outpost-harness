/**
 * L3: the config names one `check` command, the definition of done, and the repo's recipe
 * allows it, so a `dontAsk` run can run it. The recipe is not in the checkout: `facts.allow`.
 */
import { CONFIG_PATH } from '../config.mjs'

const literal = (s) => s.replace(/[.+?^${}()|[\]\\*]/g, '\\$&')

/** Whether one of Claude Code's `Bash(...)` rules lets the command through unasked. */
function allows(rule, command) {
  if (rule === 'Bash') return true
  let body = /^Bash\((.*)\)$/.exec(rule)?.[1]
  if (body === undefined) return false
  if (body === command) return true
  // A wildcard does not carry a second command in behind the first.
  if (/[;&|\n]/.test(command)) return false
  // `x:*` and `x *` are the same rule: `x`, alone or followed by anything.
  body = body.replace(/:\*$/, ' *')
  const tail = body.endsWith(' *')
  const re = (tail ? body.slice(0, -2) : body).split('*').map(literal).join('.*')
  return new RegExp(`^${re}${tail ? '( .*)?' : ''}$`).test(command)
}

export default {
  id: 'check-command',
  level: 3,
  async check({ config, facts }) {
    const at = (text) => [{ path: CONFIG_PATH, line: null, text }]
    const command = typeof config.check === 'string' ? config.check.trim() : ''
    if (!command) return at('no `check` command named: it is the definition of done')
    if (!facts.allow) return { unknown: "the repo's recipe `allow` list was not given" }
    if (!facts.allow.some((rule) => allows(rule, command))) return at(`the recipe's \`allow\` list does not let \`${command}\` run`)
    return []
  },
}
