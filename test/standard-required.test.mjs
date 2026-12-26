// What GitHub requires on the base branch, as every reading of a repo is given it (docs/modules/
// workspaces.md, *The repo standard*): required, not required, not on this plan, or not read.
// Real git on disk; GitHub is a stubbed fetch.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CONFIG, PASSING } from './standard/fixtures.mjs'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-required-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
fs.mkdirSync(path.join(tmp, 'mirrors'))
fs.mkdirSync(process.env.HOME)
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const { saveIntegration } = await import('../server/integrations.mjs')
const { standardHtml } = await import('../src/ui/settings/catalogue.js')
const { fullReport, judge, standardAt, statusSummary } = await import('../server/workspaces/standard.mjs')
await saveIntegration('github', { token: 'github_pat_test' })

const REFUSED = [403, { message: 'Resource not accessible by personal access token' }]
const PLAN = [403, { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' }]
const LIMITED = [403, { message: 'You have exceeded a secondary rate limit' }]
const requires = (...contexts) => [200, [{ type: 'required_status_checks', parameters: { required_status_checks: contexts.map((context) => ({ context })) } }]]
const classic = (...contexts) => [200, contexts.length ? { protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: 'non_admins', contexts } } } : { protected: false }]

/** What GitHub answers each repo's two sources with, by repo name. */
let answers = {}
let asked = []
beforeEach(() => (asked = []))
globalThis.fetch = async (url) => {
  const [, repo, kind, branch] = /repos\/o\/([^/]+)\/(rules\/branches|branches)\/([^?]+)/.exec(String(url))
  asked.push(`${repo} ${kind} ${decodeURIComponent(branch)}`)
  const answer = answers[repo][kind === 'branches' ? 1 : 0]
  if (answer instanceof Error) throw answer
  return new Response(JSON.stringify(answer[1]), { status: answer[0] })
}

const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' }).toString().trim()
const src = path.join(tmp, 'src')
fs.mkdirSync(src)
git(src, 'init', '-q', '-b', 'main')
for (const [file, text] of Object.entries({ ...PASSING, '.outpost/standard.json': JSON.stringify(CONFIG) })) {
  fs.mkdirSync(path.dirname(path.join(src, file)), { recursive: true })
  fs.writeFileSync(path.join(src, file), text)
}
git(src, 'add', '-A')
git(src, 'commit', '-qm', 'x')
// A chat's checkout as Outpost makes one: a worktree of a mirror, on a work branch.
const mirror = path.join(process.env.OUTPOST_MIRRORS, 'app.git')
git(tmp, 'clone', '-q', '--bare', src, mirror)
git(mirror, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
git(mirror, 'fetch', '-q')
const checkout = path.join(tmp, 'checkout')
git(mirror, 'worktree', 'add', '-q', '-b', 'outpost/work', checkout, 'origin/main')

/** An entry that meets every other rule of L3. */
const recipe = (repo, extra = {}) => ({ url: `https://github.com/o/${repo}.git`, baseBranch: 'main', allow: ['Bash(node run.mjs *)'], standard: { walk: { verdict: 'pass', at: '2099-01-01T00:00:00Z' } }, ...extra })
const judged = (repo, rules, protection, extra) => {
  answers[repo] = [rules, protection]
  return judge(checkout, 'HEAD', recipe(repo, extra))
}

test('required by a ruleset, or by classic protection alone: the rule passes', async () => {
  for (const [repo, rules, protection] of [
    ['ruled', requires('jenkins', 'outpost/standard'), classic()],
    ['guarded', requires(), classic('outpost/standard')],
    ['old-plan', PLAN, classic('outpost/standard')],
    ['half', requires('outpost/standard'), REFUSED],
  ]) {
    const v = await judged(repo, rules, protection)
    assert.deepEqual([v.ok, v.level, v.unknown, v.unavailable], [true, 3, [], undefined], repo)
  }
})

test('readable and not required: the rule fails, saying what to set and where', async () => {
  const v = await judged('bare', requires('jenkins'), classic())
  assert.deepEqual([v.ok, v.level], [false, 2])
  assert.equal(v.findings[0].rule, 'ruleset')
  assert.equal(v.findings[0].findings[0], '`main` does not require the `outpost/standard` status: on GitHub, Settings › Rules › Rulesets, add a branch ruleset for it with "Require status checks to pass" naming `outpost/standard`')
})

test('a plan with no rulesets holds no level back, and is never said as a clean pass', async () => {
  for (const [repo, protection] of [['free', classic()], ['freer', PLAN]]) {
    const v = await judged(repo, PLAN, protection)
    assert.deepEqual([v.ok, v.level, v.findings, v.unknown, v.unavailable], [true, 3, [], [], ['ruleset']], repo)
    assert.equal(statusSummary(v), 'Meets level 3 of the repo standard; not available on this GitHub plan: ruleset')
  }
  const text = await fullReport(checkout, recipe('free'), 'app')
  assert.match(text, /\nNot available on this GitHub plan, so not a pass and holding no level back: ruleset \(L3\)\. A merge made on GitHub's site is not blocked\./)
})

test('anything else that stops the read is not checked: no level for it, and no failure', async () => {
  for (const [repo, rules, protection] of [
    ['limited', LIMITED, classic()],
    ['denied', REFUSED, classic()],
    ['classic-denied', requires(), REFUSED],
    ['plan-denied', PLAN, REFUSED],
    ['missing', requires(), [404, { message: 'Branch not found' }]],
    ['down', new TypeError('fetch failed'), new TypeError('fetch failed')],
  ]) {
    const v = await judged(repo, rules, protection)
    assert.deepEqual([v.ok, v.level, v.unknown, v.unavailable], [true, 2, ['ruleset'], undefined], repo)
  }
})

test('an answer is kept for a minute, a failed one too, so one push asks once', async () => {
  await judged('kept', requires('outpost/standard'), classic())
  await judge(checkout, 'HEAD', recipe('kept'))
  await standardAt(checkout, 'HEAD', recipe('kept'))
  assert.equal(asked.length, 2)
  asked = []
  await judged('kept-down', LIMITED, LIMITED)
  await judge(checkout, 'HEAD', recipe('kept-down'))
  assert.equal(asked.length, 2)
})

/** The repo page's line for a reading of `dir`, as `GET /api/catalogue/<id>/standard` answers it. */
const page = async (dir, entry) => standardHtml({ ok: true, scanned: true, base: 'main', standard: await standardAt(dir, 'HEAD', entry, { detail: true }) })

test('the repo page says rulesets are not available, and that GitHub’s own merge is not blocked', async () => {
  answers.page = [PLAN, classic()]
  const html = await page(checkout, recipe('page'))
  assert.equal(
    html,
    '<span class="why">Standard: L3 of 3 — no findings, ruleset not available on this GitHub plan</span>' +
      '<div class="why">This repo’s GitHub plan has no rulesets, so a merge made on GitHub’s site is not blocked.</div>'
  )
})

test('a required status with no config: the rule fails, said plainly, though nothing else is checked', async () => {
  const plain = path.join(process.env.OUTPOST_MIRRORS, 'plain.git')
  const from = path.join(tmp, 'plain-src')
  fs.mkdirSync(from)
  git(from, 'init', '-q', '-b', 'main')
  fs.writeFileSync(path.join(from, 'README.md'), '# x\n')
  git(from, 'add', '-A')
  git(from, 'commit', '-qm', 'x')
  git(tmp, 'clone', '-q', '--bare', from, plain)
  git(plain, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
  git(plain, 'fetch', '-q')
  const dir = path.join(tmp, 'plain')
  git(plain, 'worktree', 'add', '-q', '-b', 'outpost/work', dir, 'origin/main')
  const said = 'Nothing can merge into main: GitHub requires the outpost/standard status there, and with no .outpost/standard.json Outpost posts none. Push that file to it through Outpost, or remove the requirement on GitHub.'

  answers.stuck = [requires('outpost/standard'), classic()]
  const s = await standardAt(dir, 'HEAD', recipe('stuck'), { detail: true })
  assert.deepEqual(s, { level: 0, claimed: 0, configured: false, waived: [], unknown: [], failing: [{ rule: 'ruleset', count: 1, level: 3, findings: [said] }] })
  assert.equal(await page(dir, recipe('stuck')), `<span class="why">Standard: L0 of 3 — ruleset fails</span><div class="state" data-state="err">${said}</div>`)
  assert.ok((await fullReport(dir, recipe('stuck'), 'plain')).endsWith(`\n${said}`))

  for (const [repo, rules] of [['open', requires('jenkins')], ['plan', PLAN], ['unread', LIMITED]]) {
    answers[repo] = [rules, classic()]
    assert.equal(await page(dir, recipe(repo)), '<span class="why">Standard: L0 of 3 — no .outpost/standard.json, so nothing is checked</span>', repo)
  }

  // The push gate judges nothing there, and asks GitHub nothing.
  asked = []
  assert.equal(await judge(dir, 'HEAD', recipe('gate')), null)
  assert.deepEqual(asked, [])
})

test('a GitHub that hangs is given up on after a few seconds, and refuses nobody', async (t) => {
  const real = globalThis.fetch
  t.after(() => (globalThis.fetch = real))
  globalThis.fetch = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  const began = Date.now()
  // A signal's own timer does not hold the process open, and the hung stub holds nothing either.
  const alive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(alive))
  const v = await judge(checkout, 'HEAD', recipe('hung'))
  assert.deepEqual([v.ok, v.unknown], [true, ['ruleset']])
  assert.ok(Date.now() - began < 10_000)
})

test('a remote that is not GitHub is asked nothing and stays not checked', async () => {
  const v = await judge(checkout, 'HEAD', recipe('x', { url: 'https://git.example/o/x.git' }))
  assert.deepEqual([v.level, v.unknown, asked], [2, ['ruleset'], []])
})

test('with no base branch named it is the mirror’s default, never a checkout’s work branch', async () => {
  answers.app = [requires('outpost/standard'), classic()]
  assert.equal((await judge(checkout, 'HEAD', recipe('app', { id: 'app', baseBranch: '' }))).level, 3)
  // Both are asked at once, so their order is not a promise.
  assert.deepEqual(asked.sort(), ['app branches main', 'app rules/branches main'])
})
