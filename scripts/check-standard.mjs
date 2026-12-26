#!/usr/bin/env node
/**
 * The repo standard, against a working tree (checks.md, *The standard's checker*).
 *
 *   node scripts/check-standard.mjs                  # report; exit 0 regardless
 *   node scripts/check-standard.mjs --strict         # exit 1 on a failing rule
 *   node scripts/check-standard.mjs --root <dir>     # another checkout
 *   node scripts/check-standard.mjs --paths a,b      # only what bears on these paths
 */
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { checkRepo, CONFIG_PATH, fails, readConfig, workingTreeReader } from '../server/standard/index.mjs'

const args = process.argv.slice(2)
const STRICT = args.includes('--strict')

async function main() {
  let root = process.cwd()
  let paths
  for (let i = 0; i < args.length; i++) {
    const [flag, value] = [args[i], args[i + 1]]
    if (flag === '--strict') continue
    if (!['--root', '--paths'].includes(flag) || value === undefined || value.startsWith('--')) {
      throw new Error('usage: check-standard.mjs [--strict] [--root <dir>] [--paths a,b]')
    }
    if (flag === '--root') root = path.resolve(value)
    else paths = value.split(',').filter(Boolean)
    i++
  }

  const read = workingTreeReader(root)
  const config = await readConfig(read)
  if (!config) {
    console.log(`check-standard: no ${CONFIG_PATH} — level 0, nothing checked`)
    return 0
  }
  // `-z`, or git quotes a path with a non-ASCII byte in it; no fsmonitor, which is a command the
  // checkout names.
  const files = execFileSync('git', ['-c', 'core.fsmonitor=false', 'ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 })
    .split('\0')
    .filter(Boolean)
  const { level, claimed, results } = await checkRepo(root, { files, read, config, paths })

  // The allow list, the walk's verdict and GitHub's answer are Outpost's, so a rule that needs one
  // holds the level down here for no fault: "level 2, claims 3" read as a failure.
  const unseen = results.filter((r) => r.unknown && !r.waived)
  const failures = results.filter((r) => fails(r, claimed)).length
  const held = !failures && level < claimed
  console.log(`check-standard: ${held ? `claims level ${claimed}, and every rule for it that can be checked from here passes` : `level ${level}, claims ${claimed}`}`)
  if (unseen.length) console.log(`  Not checked from here: ${unseen.map((r) => r.rule).join(', ')}. Outpost's scan checks them.`)
  console.log()
  for (const r of results) {
    if (unseen.includes(r)) continue
    const mark = r.waived && !r.ok ? 'waived' : fails(r, claimed) ? 'FAIL' : r.ok ? 'note' : 'above'
    for (const f of r.findings) console.log(`  ${mark.padEnd(7)} ${r.rule}: ${f.text}${f.line ? ` (${f.path}:${f.line})` : ''}`)
  }
  console.log(`\n${failures ? `${failures} failing rule(s)` : 'ok'}`)
  return failures ? 1 : 0
}

// A config it cannot read, or a fault of its own, is a report too: without --strict, exit 0.
const code = await main().catch((err) => {
  console.log(`check-standard: ${err.message}`)
  return 1
})
process.exitCode = STRICT ? code : 0
