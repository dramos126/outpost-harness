/** L1: CLAUDE.md, carried by every request of every session, is within its byte budget. */
import { budgetFaults, bytes } from '../lib.mjs'

const FILE = 'CLAUDE.md'

export default {
  id: 'claude-budget',
  level: 1,
  async check({ read, config }) {
    const text = await read(FILE)
    if (text === null) return [] // `map` says it is missing
    return budgetFaults(FILE, bytes(text), config.budgets[FILE]).map((t) => ({ path: FILE, line: null, text: t }))
  },
}
