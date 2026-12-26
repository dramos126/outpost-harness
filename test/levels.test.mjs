// The level each repo keeps (docs/modules/workspaces.md, *The repo standard*): the hourly look, the
// check on a settings save, and the one message for a drop below the claim and for the recovery.
// Real git, catalogue, checker and notifier on a temp folder; only GitHub's answer, the Discord
// webhook's and the plan usage are stood in for.
import { test, mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { CONFIG, PASSING } from './standard/fixtures.mjs'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-levels-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
process.env.OUTPOST_NOTIFY = path.join(tmp, 'no-old-webhook.json')
fs.mkdirSync(process.env.HOME)
fs.writeFileSync(path.join(process.env.HOME, '.gitconfig'), '[user]\n name = t\n email = t@t\n')
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

/** What GitHub says the base requires; null is GitHub not answering. */
let required = null
let fetches = 0
/** A GitHub address is served off disk; nothing calls GitHub. */
const onDisk = (url) => (url.startsWith('https://github.com/') ? path.join(tmp, 'src', url.split('/').pop()) : url)
const realIntegrations = await import('../server/integrations.mjs')
mock.module('../server/integrations.mjs', {
  namedExports: {
    ...realIntegrations,
    remoteFor: async (r) => (fetches++, { url: onDisk(r.url), env: {}, via: 'machine' }),
    githubRequiredChecks: async () => {
      if (!required) throw new Error('GitHub did not answer')
      return { rulesets: { read: true, checks: required }, classic: { read: true, checks: [] } }
    },
  },
})
const window = (id) => ({ id, label: id, percent: 99 })
mock.module('../server/usage.ts', { namedExports: { readUsage: async () => ({ ok: true, stale: false, limits: [window('five_hour'), window('seven_day')] }) } })
const realRoutines = await import('../server/state/routines.mjs')
mock.module('../server/state/routines.mjs', { namedExports: { ...realRoutines, runningWalk: async () => ({ walk: 'another' }) } })

/** Every message Discord took; `refusing` is a webhook that answers an error. */
let posts = []
let refusing = false
globalThis.fetch = async (url, init) => {
  assert.match(String(url), /discord\.com/)
  if (refusing) return new Response('no', { status: 500 })
  posts.push(JSON.parse(init.body).embeds[0])
  return new Response(null, { status: 204 })
}
/** The clock, moved on past what is kept for a minute or an hour. */
const realNow = Date.now
let skew = 0
Date.now = () => realNow() + skew
const anHour = () => (skew += 61 * 60 * 1000)

const c = await import('../server/workspaces/catalogue.mjs')
const { ensureMirror, mirrorPath } = await import('../server/workspaces/git.mjs')
const levels = await import('../server/workspaces/levels.mjs')
const { saveNotifySettings } = await import('../server/notify/index.mjs')
const walks = await import('../server/state/walks.mjs')
const { apiMiddleware } = await import('../server/api.mjs')
const w = await import('../server/workspaces/index.mjs')
const { standardHtml, walkLine } = await import('../src/ui/settings/catalogue.js')

const WEBHOOK = 'https://discord.com/api/webhooks/1/x'
await saveNotifySettings({ discordWebhook: WEBHOOK })

const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' }).toString().trim()
function commit(dir, files) {
  for (const [file, text] of Object.entries(files)) {
    if (text === null) fs.rmSync(path.join(dir, file))
    else {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), text)
    }
  }
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'x')
}

const ALLOW = ['Bash(node run.mjs *)']
const config = (level) => JSON.stringify({ ...CONFIG, level })
const OVER = `${PASSING['CLAUDE.md']}\n${'x'.repeat(700)}\n`

/** A repo claiming `level`, catalogued, mirrored and measured. `github` gives it that address. */
async function repo(name, { level = 3, allow = ALLOW, github = false } = {}) {
  const dir = path.join(tmp, 'src', name)
  fs.mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  commit(dir, { ...PASSING, '.outpost/standard.json': config(level) })
  const url = github ? `https://github.com/o/${name}` : dir
  const entry = await c.saveRepo({ name, url, allow })
  await ensureMirror(entry, () => {}, { url: dir })
  return { dir, entry }
}
const standardOf = async (id) => (await c.repoById(id)).standard
const titles = () => posts.map((p) => p.title)

/** `PUT /api/catalogue` as the repo's page sends it, waiting for the check it does not wait for. */
async function saveInSettings(id, changes) {
  const { standard, ...form } = await c.repoById(id)
  const req = Readable.from([Buffer.from(JSON.stringify({ ...form, ...changes }))])
  Object.assign(req, { method: 'PUT', url: '/api/catalogue', headers: { host: '127.0.0.1:5274', origin: 'http://127.0.0.1:5274', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } })
  const res = { headersSent: false, on() {}, once() {}, setHeader() {}, writeHead(status) { this.status = status }, end(body) { this.body = body } }
  await apiMiddleware(req, res, null)
  assert.equal(res.status, 200, res.body)
  // Queued behind the save's own check, so it is done when this is.
  await levels.keepLevel(id)
}

beforeEach(async () => {
  for (const r of await c.listRepos()) await c.deleteRepo(r.id)
  posts = []
  refusing = false
  required = null
  anHour()
})

test('a removed allow line saved in settings is said once, and putting it back once', async () => {
  await repo('saved')
  await levels.keepLevel('saved')
  assert.deepEqual(posts, [])
  await saveInSettings('saved', { allow: [] })
  assert.deepEqual(titles(), ['Below the repo standard — saved'])
  assert.match(posts[0].description, /reaches level 2 and claims 3\.\n> check-command: /)
  anHour()
  await levels.lookAll(Date.now())
  assert.equal(posts.length, 1)
  await saveInSettings('saved', { allow: ALLOW })
  assert.deepEqual(titles().slice(1), ['Meets the repo standard again — saved'])
  anHour()
  await levels.lookAll(Date.now())
  assert.equal(posts.length, 2)
  assert.equal((await standardOf('saved')).below, undefined)
})

test('a change pushed from outside is caught by the hourly look', async () => {
  const { dir } = await repo('outside')
  await levels.lookAll(Date.now())
  commit(dir, { 'CLAUDE.md': OVER })
  await levels.lookAll(Date.now())
  assert.deepEqual(posts, [], 'not before the hour')
  anHour()
  await levels.lookAll(Date.now())
  assert.deepEqual(titles(), ['Below the repo standard — outside'])
  assert.match(posts[0].description, /> claude-budget: /)
  assert.equal((await standardOf('outside')).level, 0)
})

test('GitHub not answering says nothing and takes no level away', async () => {
  await repo('hub', { github: true })
  required = ['outpost/standard']
  await c.setWalkVerdict('hub', { verdict: 'pass', at: new Date(Date.now() + 1000).toISOString() })
  await levels.keepLevel('hub')
  assert.equal((await standardOf('hub')).level, 3)
  required = null
  anHour()
  await levels.keepLevel('hub')
  assert.equal((await standardOf('hub')).level, 3)
  assert.deepEqual(posts, [])

  // Nor is it a recovery: the ruleset went, then GitHub stopped answering.
  required = []
  anHour()
  await levels.keepLevel('hub')
  assert.deepEqual(titles(), ['Below the repo standard — hub'])
  required = null
  anHour()
  await levels.keepLevel('hub')
  assert.equal(posts.length, 1)
  assert.equal((await standardOf('hub')).level, 2)
  required = ['outpost/standard']
  anHour()
  await levels.keepLevel('hub')
  assert.deepEqual(titles().slice(1), ['Meets the repo standard again — hub'])
})

/** A repo at level 3 whose walk of the version on main failed. */
async function failedWalk(name) {
  const made = await repo(name, { github: true })
  required = ['outpost/standard']
  await c.setWalkVerdict(name, { verdict: 'fail', at: new Date().toISOString(), commit: git(made.dir, 'rev-parse', 'HEAD') })
  return made
}

test('a failed walk keeps level 3, says nothing, and shows on the repo page as a warning', async () => {
  await failedWalk('walked')
  await levels.keepLevel('walked')
  anHour()
  await levels.lookAll(Date.now())
  const kept = await standardOf('walked')
  assert.deepEqual([kept.level, kept.claimed, kept.below], [3, 3, undefined])
  assert.deepEqual(posts, [])
  const html = standardHtml({ ok: true, ...(await w.repoStandard('walked')) })
  assert.match(html, /<summary>Standard: L3 of 3 — no findings, 1 warning<\/summary>/)
  assert.match(html, /<b>walk-test<\/b> \(L3\) — warning, not failing<ul><li>the walk test&#39;s last verdict is fail/)
})

test('a repo said to be below only for a failed walk is said to have recovered once, and never again', async () => {
  // As the entry stands where the drop was announced before a failed walk stopped failing the rule.
  for (const name of ['said-one', 'said-two']) {
    await failedWalk(name)
    await c.keepStandard(name, { level: 2, claimed: 3, at: 1, below: { claimed: 3, rules: ['walk-test'] } })
  }
  for (let i = 0; i < 3; i++) {
    await levels.lookAll(Date.now())
    anHour()
  }
  assert.deepEqual(titles().sort(), ['Meets the repo standard again — said-one', 'Meets the repo standard again — said-two'])
  for (const name of ['said-one', 'said-two']) assert.deepEqual([(await standardOf(name)).level, (await standardOf(name)).below], [3, undefined])
})

test('the walk line says a walk that gave no result ran, and what a failed one missed', () => {
  const at = new Date().toISOString()
  assert.equal(walkLine({ running: null }).text, 'Not run yet')
  assert.match(walkLine({ running: null, silent: 'again', at }).text, /^Ran without a result, .*; it is tried again by itself$/)
  assert.match(walkLine({ running: null, silent: 'stuck', at }).text, /^Ran without a result, .*: press Run check$/)
  assert.equal(walkLine({ running: null, verdict: 'pass', at }).missed, undefined)
  const failed = walkLine({ running: null, verdict: 'fail', at, missed: [{ task: 'mend <b>', doc: 'docs/a.md', expected: 'the store', found: '', reads: 4 }] })
  assert.match(failed.text, /^Last result: fail, /)
  assert.match(walkLine({ running: null, verdict: 'fail', at, fix: 12 }).text, /^Last result: fail, .*; its fix is open as issue #12$/)
  assert.deepEqual(failed.missed, ['Missed twice: mend <b> — reached docs/a.md; expected the store; found nothing (4 reads)'])
})

test('a mirror that cannot be read changes nothing', async () => {
  await repo('faulty')
  await levels.keepLevel('faulty')
  const before = await standardOf('faulty')
  git(mirrorPath('faulty'), 'update-ref', '-d', 'refs/remotes/origin/main')
  await levels.keepLevel('faulty')
  assert.deepEqual(await standardOf('faulty'), before)
  assert.deepEqual(posts, [])
})

test('what was said is read back from disk after a restart', async () => {
  await repo('again', { allow: [] })
  await levels.keepLevel('again')
  assert.equal(posts.length, 1)
  const restarted = await import('../server/workspaces/levels.mjs?restarted')
  anHour()
  await restarted.lookAll(Date.now())
  assert.equal(posts.length, 1)
})

test('a post that failed is tried again, and with no webhook nothing is owed', async () => {
  await repo('flaky', { allow: [] })
  refusing = true
  await levels.keepLevel('flaky')
  assert.equal((await standardOf('flaky')).below, undefined)
  refusing = false
  await levels.keepLevel('flaky')
  await levels.keepLevel('flaky')
  assert.equal(posts.length, 1)

  await saveNotifySettings({ discordWebhook: '' })
  await repo('quiet', { allow: [] })
  await levels.keepLevel('quiet')
  await saveNotifySettings({ discordWebhook: WEBHOOK })
  await levels.keepLevel('quiet')
  assert.equal(posts.length, 1)
})

test('a lowered claim says nothing', async () => {
  const { dir } = await repo('lowered', { allow: [] })
  await levels.keepLevel('lowered')
  commit(dir, { '.outpost/standard.json': config(2) })
  anHour()
  await levels.lookAll(Date.now())
  assert.equal(posts.length, 1)
  assert.equal((await standardOf('lowered')).below, undefined)
})

test('a config that is removed, or cannot be taken, is said once', async () => {
  const gone = await repo('gone')
  const broken = await repo('broken')
  await levels.lookAll(Date.now())
  commit(gone.dir, { '.outpost/standard.json': null })
  commit(broken.dir, { '.outpost/standard.json': '{' })
  for (let i = 0; i < 3; i++) {
    anHour()
    await levels.lookAll(Date.now())
  }
  assert.deepEqual(titles().sort(), ['Below the repo standard — broken', 'Below the repo standard — gone'])
  assert.match(posts.map((p) => p.description).join(), /standard\.json is gone/)
  assert.equal((await standardOf('broken')).level, 2, 'the level kept stands')
  commit(gone.dir, { '.outpost/standard.json': config(3) })
  anHour()
  await levels.lookAll(Date.now())
  assert.equal(titles().at(-1), 'Meets the repo standard again — gone')
})

test('a running walk and a full plan window hold the look back from nothing, and one fetch serves both jobs', async () => {
  const { dir } = await repo('held')
  await levels.lookAll(Date.now())
  commit(dir, { 'CLAUDE.md': OVER })
  anHour()
  await walks.tick()
  await walks.walkDue(await c.repoById('held'), {}, Date.now())
  const before = fetches
  await levels.lookAll(Date.now())
  assert.equal(fetches, before, 'the walk job had just fetched')
  assert.deepEqual(titles(), ['Below the repo standard — held'])
})

test('a save beside a re-check loses neither, and two checks say a drop once', async () => {
  const { entry } = await repo('race', { allow: [] })
  const checks = [levels.keepLevel('race'), levels.keepLevel('race')]
  const saves = [c.saveRepo({ ...entry, setup: ['true'] }), c.setWalkVerdict('race', { verdict: 'pass', at: new Date().toISOString() })]
  await Promise.all([...checks, ...saves, levels.keepLevel('race')])
  const after = await c.repoById('race')
  assert.deepEqual(after.setup, ['true'])
  assert.equal(after.standard.walk.verdict, 'pass')
  assert.equal(after.standard.claimed, 3)
  assert.deepEqual(after.standard.below.rules, ['check-command'])
  assert.equal(posts.length, 1)

  // A writer holding the entry as it was before puts nothing old back, and a new branch starts over.
  await c.saveRepo({ ...entry, standard: { level: 0, claimed: 0, at: 1 } })
  assert.deepEqual((await standardOf('race')).below, after.standard.below)
  await c.saveRepo({ ...entry, baseBranch: 'other' })
  assert.equal(await standardOf('race'), undefined)
})
