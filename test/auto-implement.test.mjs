// "Build issues automatically" (docs/modules/workspaces.md, *Building issues automatically*): never
// on for a public repo or one GitHub cannot vouch for, on by the person's tick alone, and asked
// again before a run. Real catalogue, secret store, settings, notifier and routes on a temp folder;
// GitHub's and the Discord webhook's answers are stood in for, and so is adding a repo to a chat.
import { test, mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-auto-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
process.env.OUTPOST_NOTIFY = path.join(tmp, 'no-old-webhook.json')
fs.mkdirSync(process.env.HOME)
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const realWorkspaces = await import('../server/workspaces/index.mjs')
mock.module('../server/workspaces/index.mjs', {
  namedExports: { ...realWorkspaces, addableChat: async () => ({}), addRepo: async (id, { repo }) => ({ ok: true, repo }), refreshEnvFor: async () => {} },
})

/** How GitHub sees every repo it is asked about: 'public', 'private', 'internal', or null for not answering. */
let seen = 'private'
let asked = []
let posts = []
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith('https://discord.com/')) {
    posts.push(JSON.parse(init.body).embeds[0])
    return new Response(null, { status: 204 })
  }
  asked.push(String(url))
  if (!seen) return new Response('{"message":"Server Error"}', { status: 502 })
  return new Response(JSON.stringify({ private: seen !== 'public', visibility: seen }), { status: 200 })
}

const c = await import('../server/workspaces/catalogue.mjs')
const { autoImplementBeforeRun, repoVisibility } = await import('../server/workspaces/auto-implement.mjs')
const { saveNotifySettings } = await import('../server/notify/index.mjs')
const { addToken } = await import('../server/secrets/index.mjs')
const { readSettings, writeSettings } = await import('../server/config.mjs')
const { apiMiddleware } = await import('../server/api.mjs')

await saveNotifySettings({ discordWebhook: 'https://discord.com/api/webhooks/1/x' })
await addToken('github', 'ghp_test_token_0123456789')
const settings = await readSettings()
await writeSettings({ ...settings, integrations: { ...settings.integrations, github: { secret: 'github' } } })

beforeEach(async () => {
  for (const r of await c.listRepos()) await c.deleteRepo(r.id)
  seen = 'private'
  asked = []
  posts = []
})

const URL_ = 'https://github.com/o/r.git'
const entry = (extra = {}) => ({ name: 'r', url: URL_, ...extra })
const saved = async () => (await c.repoById('r'))?.autoImplement

async function api(method, url, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  Object.assign(req, { method, url, headers: { host: '127.0.0.1:5274', origin: 'http://127.0.0.1:5274', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } })
  const res = { headersSent: false, on() {}, once() {}, setHeader() {}, writeHead(status) { this.status = status }, end(text) { this.body = text } }
  await apiMiddleware(req, res, null)
  return { status: res.status, json: JSON.parse(res.body) }
}

test('an entry that does not say is off, and saving it asks GitHub nothing', async () => {
  assert.equal((await c.saveRepo(entry())).autoImplement, false)
  assert.equal((await c.saveRepo(entry({ autoImplement: 'true' }))).autoImplement, false)
  assert.deepEqual(asked, [])
})

test('a private or internal repo can be turned on', async () => {
  for (const visibility of ['private', 'internal']) {
    seen = visibility
    await c.deleteRepo('r')
    assert.equal((await c.saveRepo(entry({ autoImplement: true }))).autoImplement, true)
  }
  assert.equal(asked[0], 'https://api.github.com/repos/o/r')
})

test('saveRepo refuses a public repo, in words, and keeps nothing', async () => {
  seen = 'public'
  await assert.rejects(c.saveRepo(entry({ autoImplement: true })), /off for a public repo: anyone can file an issue there/)
  assert.deepEqual(await c.listRepos(), [])
})

test('saveRepo refuses when GitHub cannot say', async () => {
  seen = null
  await assert.rejects(c.saveRepo(entry({ autoImplement: true })), /could not \(GitHub answered 502\)/)
  assert.deepEqual(await c.listRepos(), [])
})

test('saveRepo refuses a repo that is not on GitHub, asking nobody', async () => {
  for (const url of ['https://example.invalid/o/r.git', '/srv/git/r.git', 'git@mygithub.com:o/r.git']) {
    await assert.rejects(c.saveRepo(entry({ url, autoImplement: true })), /only for a repo on GitHub/, url)
  }
  assert.deepEqual(asked, [])
})

test('an address that would name another path on the API is not asked about', async () => {
  assert.equal((await repoVisibility('git@github.com:../r')).visibility, 'unreadable')
  assert.equal((await repoVisibility('git@github.com:o/r?x=1')).visibility, 'unreadable')
  assert.deepEqual(asked, [])
})

test('one already on is saved again without GitHub, and a new address is asked about', async () => {
  await c.saveRepo(entry({ autoImplement: true }))
  seen = null
  assert.equal((await c.saveRepo(entry({ autoImplement: true, setup: ['true'] }))).autoImplement, true)
  await assert.rejects(c.saveRepo(entry({ url: 'https://github.com/o/other.git', autoImplement: true })), /could not/)
  assert.equal((await c.repoById('r')).url, URL_)
})

test('the repo page: a save that says nothing keeps the tick, and a refusal is a 400 in words', async () => {
  await c.saveRepo(entry({ autoImplement: true }))
  assert.equal((await api('PUT', '/api/catalogue', entry({ id: 'r' }))).status, 200)
  assert.equal(await saved(), true)
  assert.equal((await api('PUT', '/api/catalogue', entry({ id: 'r', autoImplement: false }))).status, 200)
  assert.equal(await saved(), false)
  seen = 'public'
  const r = await api('PUT', '/api/catalogue', entry({ id: 'r', autoImplement: true }))
  assert.equal(r.status, 400)
  assert.match(r.json.error, /off for a public repo/)
  assert.equal(await saved(), false)
  assert.equal((await api('GET', `/api/catalogue/visibility?url=${encodeURIComponent(URL_)}`)).json.visibility, 'public')
})

test('Register never reads the tick off the entry: only the one sent beside it turns it on', async () => {
  const off = await api('POST', '/api/workspaces/deadbeef/register', { repo: entry({ autoImplement: true }), said: '' })
  assert.equal(off.status, 200, JSON.stringify(off.json))
  assert.equal(await saved(), false)
  await c.deleteRepo('r')
  assert.equal((await api('POST', '/api/workspaces/deadbeef/register', { repo: entry(), autoImplement: true })).status, 200)
  assert.equal(await saved(), true)
  await c.deleteRepo('r')
  seen = 'public'
  const refused = await api('POST', '/api/workspaces/deadbeef/register', { repo: entry(), autoImplement: true })
  assert.equal(refused.status, 400)
  assert.match(refused.json.error, /off for a public repo/)
  assert.deepEqual(await c.listRepos(), [])
})

test('a run starts for a private repo that is on, and not for one that is off', async () => {
  await c.saveRepo(entry())
  assert.equal((await autoImplementBeforeRun('r')).ok, false)
  await c.saveRepo(entry({ autoImplement: true }))
  assert.deepEqual(await autoImplementBeforeRun('r'), { ok: true })
  assert.equal((await autoImplementBeforeRun('nobody')).ok, false)
})

test('a run of a repo made public is stopped, the repo switched off and Discord told once', async () => {
  await c.saveRepo(entry({ autoImplement: true, setup: ['true'] }))
  seen = 'public'
  const run = await autoImplementBeforeRun('r')
  assert.equal(run.ok, false)
  assert.match(run.reason, /public repo/)
  assert.equal(await saved(), false)
  assert.deepEqual((await c.repoById('r')).setup, ['true'])
  assert.deepEqual(posts.map((p) => p.title), ['Automatic building off — r'])
  assert.equal((await autoImplementBeforeRun('r')).ok, false)
  assert.equal(posts.length, 1)
})

test('a run is stopped while GitHub cannot say, and the setting stays', async () => {
  await c.saveRepo(entry({ autoImplement: true }))
  seen = null
  const run = await autoImplementBeforeRun('r')
  assert.equal(run.ok, false)
  assert.match(run.reason, /could not/)
  assert.equal(await saved(), true)
  assert.deepEqual(posts, [])
})

test('an import saves a tick it cannot confirm as off, says so, and keeps one already on', async () => {
  const other = { id: 'p', name: 'p', url: 'https://github.com/o/p.git', autoImplement: true }
  await c.saveRepo(entry({ autoImplement: true }))
  seen = null
  const r = await api('POST', '/api/setup/import', { catalogue: { repos: [entry({ id: 'r', autoImplement: true }), other] } })
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.match(r.json.warning, /left off for p:/)
  assert.equal(await saved(), true)
  assert.equal((await c.repoById('p')).autoImplement, false)
})
