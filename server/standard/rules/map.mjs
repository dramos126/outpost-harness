/** L1: CLAUDE.md is a map — a routing table, and one-line non-negotiables each naming its doc. */
import { proseLines } from '../lib.mjs'

const FILE = 'CLAUDE.md'
const at = (line, text) => ({ path: FILE, line, text })

const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim().toLowerCase())

/**
 * How many rows the routing table has: the first table headed area, doc and when to load with at
 * least one row under it, or 0. The walk job counts with it too (state/walks.mjs).
 */
export function routingRows(lines) {
  const row = (line) => (line ?? '').trim().startsWith('|')
  for (const [i, line] of lines.entries()) {
    if (!row(line)) continue
    const head = cells(line)
    if (!head.includes('area') || !head.includes('doc') || !head.some((c) => /load|when/.test(c))) continue
    if (!/^[\s|:-]+$/.test(lines[i + 1] ?? '')) continue
    let n = 0
    while (row(lines[i + 2 + n])) n++
    if (n) return n
  }
  return 0
}

/** Each bullet under a "Non-negotiables" heading, with any lines it wraps onto. */
function nonNegotiables(lines) {
  const bullets = []
  let depth = 0 // the heading's level while inside its section
  let open = null
  lines.forEach((line, i) => {
    const heading = /^(#{1,6})\s+(.*)/.exec(line)
    if (heading) {
      open = null
      if (/non-negotiable/i.test(heading[2])) depth = heading[1].length
      else if (heading[1].length <= depth) depth = 0
    } else if (!depth) return
    else if (/^\s*[-*+]\s/.test(line)) bullets.push((open = { line: i + 1, parts: [line] }))
    else if (!line.trim()) open = null
    else open?.parts.push(line)
  })
  return bullets
}

export default {
  id: 'map',
  level: 1,
  async check({ read }) {
    const text = await read(FILE)
    if (text === null) return [at(null, `${FILE} is missing`)]
    const lines = proseLines(text)
    const findings = []
    if (!routingRows(lines)) findings.push(at(null, `${FILE} has no routing table (columns: Area, Doc, Load when)`))
    const bullets = nonNegotiables(lines)
    if (!bullets.length) findings.push(at(null, `${FILE} has no "Non-negotiables" list`))
    for (const b of bullets) {
      const name = b.parts[0].replace(/^\s*[-*+]\s+/, '').slice(0, 60)
      if (b.parts.length > 1) findings.push(at(b.line, `non-negotiable is more than one line: ${name}`))
      if (!/[\w-]\.md\b/.test(b.parts.join(' '))) findings.push(at(b.line, `non-negotiable names no owning doc: ${name}`))
    }
    return findings
  },
}
