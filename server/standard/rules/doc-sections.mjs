/** L2: every module doc has Hard rules, How it works and Decisions, in that order. */
import { moduleDocs, proseLines } from '../lib.mjs'

const SECTIONS = ['Hard rules', 'How it works', 'Decisions']

export default {
  id: 'doc-sections',
  level: 2,
  async check({ files, read, config }) {
    const findings = []
    for (const doc of moduleDocs(files, config)) {
      const text = await read(doc)
      if (text === null) continue
      const lines = proseLines(text).map((l) => l.trimEnd())
      const found = SECTIONS.map((s) => lines.indexOf(`## ${s}`))
      const missing = SECTIONS.filter((s, i) => found[i] < 0)
      for (const s of missing) findings.push({ path: doc, line: null, text: `${doc} has no "## ${s}" section` })
      const late = found.findIndex((n, i) => n >= 0 && found.slice(0, i).some((before) => before > n))
      if (late >= 0) {
        findings.push({ path: doc, line: found[late] + 1, text: `${doc}: "## ${SECTIONS[late]}" is out of order (${SECTIONS.join(', ')})` })
      }
    }
    return findings
  },
}
