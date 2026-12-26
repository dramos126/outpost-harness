/** L1: what every session reads before it does anything is within its byte budget. */
import { budgetFaults, bytes } from '../lib.mjs'

export default {
  id: 'start-budget',
  level: 1,
  async check({ read, config }) {
    let size = 0
    for (const file of config.startOfSession) size += bytes(await read(file))
    return budgetFaults('start of session', size, config.budgets.startOfSession).map((text) => ({
      path: config.startOfSession[0] ?? 'CLAUDE.md',
      line: null,
      text,
      bears: (p) => config.startOfSession.includes(p),
    }))
  },
}
