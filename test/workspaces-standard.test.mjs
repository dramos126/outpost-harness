// A repo's standing against the repo standard, read off its mirror (docs/modules/workspaces.md,
// *The repo standard*): what a register, a rescan and the repo page answer, what the catalogue
// keeps, and the page's line.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CONFIG, PASSING } from './standard/fixtures.mjs'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-standard-scan-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
fs.mkdirSync(process.env.HOME)
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const w = await import('../server/workspaces/index.mjs')
const c = await import('../server/workspaces/catalogue.mjs')
const { standardHtml } = await import('../src/ui/settings/catalogue.js')

/** A repository on main holding `files`, and `links` as symlinks, to be cloned by the scan. */
function source(name, files, links = {}) {
  const dir = path.join(tmp, 'src', name)
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' })
  fs.mkdirSync(dir, { recursive: true })
  git('init', '-q', '-b', 'main')
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  for (const [link, target] of Object.entries(links)) fs.symlinkSync(target, path.join(dir, link))
  git('add', '.')
  git('commit', '-q', '-m', 'x')
  return dir
}

const config = JSON.stringify(CONFIG)
const url = source('app', { ...PASSING, '.outpost/standard.json': config })

test('a register scan answers the standing, naming what keeps the repo from a level', async () => {
  const { standard } = await w.scanForRegister(url)
  assert.deepEqual(standard, {
    level: 2,
    claimed: 3,
    failing: [{ rule: 'check-command', count: 1 }],
    waived: [],
    unknown: ['walk-test', 'ruleset'],
  })
  assert.deepEqual(await c.listRepos(), [], 'a scan catalogues nothing')
})

test('a rescan asks the recipe’s allow list and keeps the level on the entry', async () => {
  await c.saveRepo({ name: 'app', url, allow: ['Bash(node run.mjs *)'] })
  const { standard, changes } = await w.scanForRescan('app')
  assert.deepEqual(standard.failing, [])
  assert.deepEqual(changes, {})
  const [entry] = await c.listRepos()
  assert.equal(entry.standard.level, 2)
  assert.equal(entry.standard.claimed, 3)
  assert.ok(entry.standard.at > 0)
})

test('a save keeps the measured level, unless what it was read from changed', async () => {
  const [entry] = await c.listRepos()
  const { standard, ...form } = entry
  assert.deepEqual((await c.saveRepo(form)).standard, standard)
  assert.equal((await c.saveRepo({ ...form, baseBranch: 'other' })).standard, undefined)
  assert.equal((await c.saveRepo({ ...form, standard: { level: 9, claimed: 1, at: 1 } })).standard, undefined)
})

test('the repo page’s read adds each rule’s findings and saves nothing', async () => {
  await c.saveRepo({ name: 'app', url })
  const res = await w.repoStandard('app')
  assert.equal(res.scanned, true)
  assert.equal(res.base, 'main')
  assert.equal(res.standard.failing[0].level, 3)
  assert.match(res.standard.failing[0].findings[0], /allow/)
  assert.equal((await c.listRepos())[0].standard, undefined)
  await w.refreshStandard('app')
  assert.equal((await c.listRepos())[0].standard.level, 2)
})

test('a rescan and a refresh keep the walk test’s verdict', async () => {
  const walk = { verdict: 'pass', at: '2026-12-21T08:00:00.000Z' }
  await c.setWalkVerdict('app', walk)
  for (const measure of [() => w.scanForRescan('app'), () => w.refreshStandard('app')]) {
    await measure()
    assert.deepEqual((await c.listRepos())[0].standard.walk, walk)
  }
})

test('the walk test’s verdict is dated against the map’s history; with none, the rule is unknown', async () => {
  const { 'CLAUDE.md': map, ...rest } = PASSING
  // Linked, so a change to the map is a change to what the link points at.
  const dir = source('walked', { ...rest, 'AGENTS.md': map, '.outpost/standard.json': config }, { 'CLAUDE.md': 'AGENTS.md' })
  await c.saveRepo({ name: 'walked', url: dir, allow: ['Bash(node run.mjs *)'] })
  const measure = async () => {
    await w.scanForRescan('walked')
    return (await w.repoStandard('walked')).standard
  }
  const walked = (verdict, ms) => c.setWalkVerdict('walked', { verdict, at: new Date(ms).toISOString() })
  const rules = (s) => s.failing.map((f) => f.rule)
  assert.ok((await measure()).unknown.includes('walk-test'))

  await walked('pass', Date.now() + 60_000)
  const passed = await measure()
  assert.ok(!passed.unknown.includes('walk-test') && !rules(passed).includes('walk-test'))

  await walked('fail', Date.now() + 60_000)
  const failed = await measure()
  assert.ok(!rules(failed).includes('walk-test'))
  assert.deepEqual(failed.warnings.map((f) => f.rule), ['walk-test'])

  // The map changes an hour after a pass: stale, so a warning too.
  await walked('pass', Date.now() + 60_000)
  const later = new Date(Date.now() + 3_600_000).toISOString()
  fs.appendFileSync(path.join(dir, 'AGENTS.md'), '\nmore\n')
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'map'], { env: { ...process.env, GIT_COMMITTER_DATE: later } })
  const stale = await measure()
  assert.ok(!rules(stale).includes('walk-test') && !stale.unknown.includes('walk-test'))
  assert.deepEqual(stale.warnings.map((f) => f.rule), ['walk-test'])
  assert.match(stale.warnings[0].findings[0], /stale: CLAUDE\.md changed/)
  assert.equal(stale.level, passed.level, 'a stale pass keeps the level')
})

test('what changed since a walk is asked of the history from the commit it walked', async () => {
  const dir = source('dated', { ...PASSING, '.outpost/standard.json': config })
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' }).toString().trim()
  await c.saveRepo({ name: 'dated', url: dir, allow: ['Bash(node run.mjs *)'] })
  const commit = (file) => {
    fs.appendFileSync(path.join(dir, file), '\nmore\n')
    git('commit', '-qam', file)
    return git('rev-parse', 'HEAD')
  }
  const measure = async () => {
    await w.scanForRescan('dated')
    return (await w.repoStandard('dated')).standard
  }
  // Dated long ago: only the commit says that nothing has changed.
  const walked = (verdict, sha) => c.setWalkVerdict('dated', { verdict, at: '2020-01-01T00:00:00.000Z', commit: sha })
  const answer = async () => {
    const s = await measure()
    return s.failing.some((f) => f.rule === 'walk-test') ? 'fail' : s.warnings?.some((f) => f.rule === 'walk-test') ? 'warn' : 'pass'
  }
  const first = git('rev-parse', 'HEAD')
  await walked('pass', first)
  assert.equal(await answer(), 'pass')
  commit('docs/modules/app.md')
  assert.equal(await answer(), 'pass', 'the docs do not age a pass')
  await walked('fail', first)
  assert.equal(await answer(), 'warn', 'and do age a fail')
  await walked('fail', git('rev-parse', 'HEAD'))
  assert.equal(await answer(), 'warn')
  assert.equal((await measure()).warnings.find((f) => f.rule === 'walk-test').count, 1)
  commit('CLAUDE.md')
  assert.equal(await answer(), 'warn')
  await walked('pass', first)
  assert.equal(await answer(), 'warn')

  const html = standardHtml({ ok: true, ...(await w.repoStandard('dated')) })
  assert.match(html, /<summary>Standard: L2 of 3 — no findings, 1 warning, 1 rule not checked<\/summary>/)
  assert.match(html, /warning, not failing/)
})

test('a linked CLAUDE.md is measured as what it points at', async () => {
  const { 'CLAUDE.md': map, ...rest } = PASSING
  const dir = source('linked', { ...rest, 'AGENTS.md': map, '.outpost/standard.json': config }, { 'CLAUDE.md': 'AGENTS.md' })
  const { standard } = await w.scanForRegister(dir)
  assert.deepEqual(standard.failing.map((f) => f.rule), ['check-command'])
})

test('a repo with no config, or a broken one, is answered rather than failing the scan', async () => {
  const bare = await w.scanForRegister(source('plain', { 'README.md': '# x\n' }))
  assert.equal(bare.standard.configured, false)
  assert.equal(bare.standard.level, 0)
  const broken = await w.scanForRegister(source('broken', { '.outpost/standard.json': '{' }))
  assert.match(broken.standard.error, /not JSON/)
})

test('the page’s line says the level and the count, and escapes what the repo wrote', () => {
  const standard = {
    level: 2,
    claimed: 2,
    failing: [{ rule: 'names', level: 2, count: 4, findings: ['<img> names no file'] }],
    waived: [],
    unknown: [],
  }
  const html = standardHtml({ ok: true, scanned: true, base: 'main', standard })
  assert.match(html, /<summary>Standard: L2 of 3 — 4 findings<\/summary>/)
  assert.match(html, /&lt;img&gt; names no file/)
  assert.match(html, /and 3 more/)
  assert.doesNotMatch(standardHtml({ ok: true, scanned: true, base: 'main', standard: { ...standard, level: 3, failing: [] } }), /<details/)
  assert.match(standardHtml({ ok: true, scanned: false }), /no clone/)
})
