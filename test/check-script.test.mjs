// `node scripts/check.mjs` (docs/modules/checks.md): the vendored yarn, whatever its version,
// told to `check`, its exit code passed on. Run on a copy with a yarn that only says what it got.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-check-')))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
fs.mkdirSync(path.join(tmp, 'scripts'))
fs.copyFileSync(new URL('../scripts/check.mjs', import.meta.url), path.join(tmp, 'scripts', 'check.mjs'))

const run = (yarnrc, yarn) => {
  fs.writeFileSync(path.join(tmp, '.yarnrc.yml'), yarnrc)
  fs.writeFileSync(path.join(tmp, 'yarn-9.9.9.cjs'), yarn)
  return spawnSync(process.execPath, [path.join(tmp, 'scripts', 'check.mjs')], { cwd: os.tmpdir(), encoding: 'utf8' })
}

test('it runs the yarn .yarnrc.yml names, in the repo, and answers its exit code', () => {
  const says = 'console.log(process.cwd(), ...process.argv.slice(2)); process.exitCode = '
  for (const code of [0, 3]) {
    const r = run('nodeLinker: node-modules\nyarnPath: yarn-9.9.9.cjs\n', says + code)
    assert.deepEqual([r.stdout.trim(), r.status], [`${tmp} check`, code])
  }
})

test('a yarn that was killed, or none named, is never a pass', () => {
  assert.equal(run('yarnPath: yarn-9.9.9.cjs\n', "process.kill(process.pid, 'SIGKILL')").status, 1)
  assert.notEqual(run('nodeLinker: node-modules\n', '').status, 0)
})
