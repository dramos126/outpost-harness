// The docs-only hold (docs/modules/lane.md, *The docs-only hold*): what a walk-fix branch may change,
// tried by every way round it. Real git on a mirror in a temp folder; how a run meets the refusal is
// lane-build.test.mjs's.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CONFIG, PASSING } from './standard/fixtures.mjs'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-docs-hold-')))
for (const k of ['DATA', 'CONFIG', 'MIRRORS', 'WORKSPACES']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
const { docsOnlyRefusal } = await import('../server/workspaces/docs-hold.mjs')
const { mirrorPath } = await import('../server/workspaces/git.mjs')

let n = 0
let dir
let base
const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always', ...args], { stdio: 'pipe' }).toString().trim()
/** Write files (null removes one) and commit. */
function commit(files = {}) {
  for (const [file, text] of Object.entries(files)) {
    if (text === null) fs.rmSync(path.join(dir, file), { recursive: true })
    else {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), text)
    }
  }
  git('add', '-A')
  git('commit', '-qm', 'x', '--allow-empty')
  return git('rev-parse', 'HEAD')
}
/** Why the branch as it stands may not go out, asked of the mirror as the server does. */
async function refused(tip = base) {
  git('push', '-qf', mirrorPath(`r${n}`), 'HEAD:refs/heads/work')
  return docsOnlyRefusal(mirrorPath(`r${n}`), git('rev-parse', 'HEAD'), tip, 'main')
}
function repo(more = {}, config = {}) {
  dir = path.join(tmp, `src${++n}`)
  fs.mkdirSync(dir, { recursive: true })
  git('init', '-q', '-b', 'main')
  base = commit({ ...PASSING, 'docs/run.sh': 'x\n', '.outpost/standard.json': JSON.stringify({ ...CONFIG, ...config }), ...more })
  fs.mkdirSync(process.env.OUTPOST_MIRRORS, { recursive: true })
  execFileSync('git', ['clone', '-q', '--bare', dir, mirrorPath(`r${n}`)])
  git('switch', '-qc', 'work')
}
beforeEach(() => repo())

test('the docs folder and CLAUDE.md: changed, added, moved within and deleted', async () => {
  commit({ 'docs/modules/app.md': 'new\n', 'CLAUDE.md': 'new\n', 'docs/deep/new.md': 'x\n', 'docs/punchlist.md': null })
  git('mv', 'docs/modules/README.md', 'docs/README.md')
  commit()
  assert.equal(await refused(), '')
})

test('where CLAUDE.md is a link on the base, the doc it links to is the map', async () => {
  repo({ 'AGENTS.md': PASSING['CLAUDE.md'] })
  git('switch', '-q', 'main')
  fs.rmSync(path.join(dir, 'CLAUDE.md'))
  fs.symlinkSync('AGENTS.md', path.join(dir, 'CLAUDE.md'))
  base = commit()
  git('switch', '-qC', 'work')
  commit({ 'AGENTS.md': 'new\n' })
  assert.equal(await refused(), '')
})

test('a file outside, changed, added or deleted, is named', async () => {
  commit({ 'docs/modules/app.md': 'new\n', 'server/app.mjs': 'x\n', 'server/new.mjs': 'x\n', '.github/ISSUE_TEMPLATE/job.md': null })
  assert.match(await refused(), /may change only files in docs\/ and CLAUDE\.md.*it also changes .*server\/app\.mjs/)
  for (const file of ['server/new.mjs', '.github/ISSUE_TEMPLATE/job.md']) assert.ok((await refused()).includes(file), file)
  assert.ok(!(await refused()).includes('docs/modules/app.md'))
})

test('a rename out of the docs folder and one into it', async () => {
  git('mv', 'docs/modules/README.md', 'server/README.md')
  commit()
  assert.match(await refused(), /also changes server\/README\.md\./)
  repo()
  git('mv', 'server/app.mjs', 'docs/app.mjs')
  commit()
  assert.match(await refused(), /also changes server\/app\.mjs\./)
})

test('a link, a submodule and a file mode in the docs folder, and CLAUDE.md made a link', async () => {
  fs.symlinkSync('../server/app.mjs', path.join(dir, 'docs/app.md'))
  commit()
  assert.match(await refused(), /docs\/app\.md \(a link\)/)
  repo()
  git('update-index', '--add', '--cacheinfo', `160000,${base},docs/sub`)
  git('commit', '-qm', 'sub')
  assert.match(await refused(), /docs\/sub \(a submodule\)/)
  repo()
  fs.chmodSync(path.join(dir, 'docs/run.sh'), 0o755)
  fs.writeFileSync(path.join(dir, 'docs/other.sh'), 'x', { mode: 0o755 })
  commit()
  assert.match(await refused(), /docs\/run\.sh \(its file mode\)/)
  assert.match(await refused(), /docs\/other\.sh \(its file mode\)/)
  repo()
  fs.rmSync(path.join(dir, 'CLAUDE.md'))
  fs.symlinkSync('docs/modules/app.md', path.join(dir, 'CLAUDE.md'))
  commit()
  assert.match(await refused(), /CLAUDE\.md \(a link\)/)
  repo()
  fs.rmSync(path.join(dir, 'docs'), { recursive: true })
  fs.symlinkSync('server', path.join(dir, 'docs'))
  commit()
  assert.match(await refused(), /also changes docs\./, 'the folder itself made a link')
})

test('changed in one commit and put back in a later one: refused, since the commits land too', async () => {
  const bad = commit({ 'server/app.mjs': 'export const key = "secret"\n' })
  commit({ 'server/app.mjs': PASSING['server/app.mjs'], 'docs/modules/app.md': 'new\n' })
  assert.match(await refused(), new RegExp(`its commit ${bad.slice(0, 7)} changes, though a later one puts it back, server/app\\.mjs`))
  // And the way out it names works.
  git('reset', '-q', '--soft', 'main')
  commit()
  assert.equal(await refused(), '')
})

test('a path that only starts like the docs folder, or differs in case', async () => {
  commit({ 'docs-old/a.md': 'x\n', 'docs.md': 'x\n', 'Docs/a.md': 'x\n', 'server/docs/a.md': 'x\n', 'server/CLAUDE.md': 'x\n' })
  const said = await refused()
  for (const file of ['docs-old/a.md', 'docs.md', 'Docs/a.md', 'server/docs/a.md', 'server/CLAUDE.md']) assert.ok(said.includes(file), file)
})

test('the config is never among them, wherever the docs folder is and whatever it links to', async () => {
  repo({}, { docs: '.outpost' })
  commit({ '.outpost/notes.md': 'x\n' })
  assert.equal(await refused(), '')
  commit({ '.outpost/standard.json': JSON.stringify({ ...CONFIG, docs: '.outpost', level: 0 }) })
  assert.match(await refused(), /also changes \.outpost\/standard\.json\./)

  repo({ 'docs/standard.json': JSON.stringify(CONFIG), '.outpost/standard.json': '{}' })
  git('switch', '-q', 'main')
  fs.rmSync(path.join(dir, '.outpost/standard.json'))
  fs.symlinkSync('../docs/standard.json', path.join(dir, '.outpost/standard.json'))
  base = commit()
  git('switch', '-qC', 'work')
  commit({ 'docs/standard.json': JSON.stringify({ ...CONFIG, level: 0 }) })
  assert.match(await refused(), /also changes docs\/standard\.json\./)
})

test('what it may change is read off the base: a branch cannot name another docs folder', async () => {
  commit({ '.outpost/standard.json': JSON.stringify({ ...CONFIG, docs: 'server' }), 'server/app.mjs': 'x\n' })
  const said = await refused()
  assert.match(said, /only files in docs\//)
  for (const file of ['server/app.mjs', '.outpost/standard.json']) assert.ok(said.includes(file), file)
})

test('a base that names no docs folder, or none that is one, allows nothing', async () => {
  for (const docs of ['.', '', '/', '..', 'docs/../server']) {
    repo({}, { docs })
    commit({ 'server/app.mjs': 'x\n' })
    assert.match(await refused(), /could not be read off main/, docs)
  }
  repo({ '.outpost/standard.json': 'not json' })
  commit({ 'docs/a.md': 'x\n' })
  assert.match(await refused(), /could not be read off main/)
})

test('what the base changed since is not the branch’s, once merged in; before that nothing goes out', async () => {
  commit({ 'docs/modules/app.md': 'new\n' })
  git('switch', '-q', 'main')
  const tip = commit({ 'server/app.mjs': 'moved on\n' })
  git('switch', '-q', 'work')
  assert.match(await refused(base), /^$/)
  git('push', '-q', mirrorPath(`r${n}`), 'main')
  assert.match(await refused(tip), /the latest main is not merged in/)
  git('merge', '-q', '--no-edit', 'main')
  assert.equal(await refused(tip), '')
  // A merge that quietly drops the base's side of a file.
  git('reset', '-q', '--hard', 'HEAD~1')
  git('merge', '-q', '--no-edit', '-s', 'ours', 'main')
  assert.match(await refused(tip), /also changes server\/app\.mjs/)
  commit({ 'server/app.mjs': 'moved on\n' })
  assert.match(await refused(tip), /a later one puts it back, server\/app\.mjs/)
})

test('another branch’s code merged in, and a history that is not off the base', async () => {
  git('switch', '-qc', 'theirs', 'main')
  commit({ 'server/theirs.mjs': 'x\n' })
  git('switch', '-q', 'work')
  commit({ 'docs/a.md': 'x\n' })
  git('merge', '-q', '--no-edit', 'theirs')
  assert.match(await refused(), /server\/theirs\.mjs/)
  git('switch', '-q', '--orphan', 'alone')
  commit({ 'docs/a.md': 'x\n' })
  assert.match(await refused(), /its history is not a branch off it/)
})
