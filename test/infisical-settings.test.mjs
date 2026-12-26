// Settings › Integrations › Infisical through the API (docs/modules/integrations.md, *Infisical's
// login*): saving, testing and removing the login, its status while Infisical does not answer, and
// that no answer holds the client secret. A local server stands in for Infisical.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-infisical-settings-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS', 'UPLOADS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
process.env.OUTPOST_AUTH = path.join(tmp, 'auth.json')
fs.mkdirSync(process.env.HOME)
fs.mkdirSync(process.env.OUTPOST_DATA)

const SECRET = 'not-a-real-client-secret-first'
const SECOND = 'not-a-real-client-secret-second'

let up = true
let accepts = SECRET
const projects = [{ id: 'p1', name: 'outpost' }, { id: 'p2', name: 'shared' }]
let listing = 200
const infisical = http.createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    const send = (status, json) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(json))
    }
    if (!up) return send(503, { statusCode: 503 })
    if (req.url.endsWith('/login')) {
      // A refusal that says the secret back, as a service might.
      if (JSON.parse(body).clientSecret !== accepts) return send(401, { statusCode: 401, message: body })
      return send(200, { accessToken: 'access', expiresIn: 7200 })
    }
    send(listing, listing === 200 ? { projects } : { statusCode: listing })
  })
})
await new Promise((r) => infisical.listen(0, '127.0.0.1', r))
const URL_ = `http://127.0.0.1:${infisical.address().port}`
console.warn = () => {}

const { apiMiddleware } = await import('../server/api.mjs')
const { addRef, providerLogin, removeSecret } = await import('../server/secrets/index.mjs')
const { LOGIN } = await import('../server/secrets/infisical.mjs')
const { readSettings } = await import('../server/config.mjs')

after(() => {
  infisical.close()
  infisical.closeAllConnections()
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** Every body the server answered, to be searched for the secret. */
let answered = ''
async function api(method, url, body) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  Object.assign(req, { method, url, headers: { host: '127.0.0.1:5274', origin: 'http://127.0.0.1:5274', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } })
  const res = { headersSent: false, on() {}, once() {}, setHeader() {}, writeHead(status) { this.status = status }, end(text) { this.body = text } }
  await apiMiddleware(req, res, null)
  answered += res.body
  return { status: res.status, ...JSON.parse(res.body) }
}
const view = async () => (await api('GET', '/api/integrations')).integrations.infisical
const save = (body) => api('PUT', '/api/integrations', { which: 'infisical', ...body })
const runTest = () => api('POST', '/api/integrations/test', { which: 'infisical' })
const noSecretAnswered = () => {
  assert.doesNotMatch(answered, /not-a-real-client-secret/)
  assert.doesNotMatch(fs.readFileSync(path.join(process.env.OUTPOST_CONFIG, 'settings.json'), 'utf8'), /not-a-real-client-secret/)
}

test('with nothing set up it is unconfigured, Production chosen', async () => {
  assert.deepEqual(await view(), { url: '', environment: 'prod', clientId: '', secret: false, configured: false, keys: 0, health: { status: 'unconfigured', reason: '', at: 0 } })
})

test('a first save needs the address, the client ID and the secret, and keeps nothing without them', async () => {
  for (const [body, says] of [
    [{ url: 'infisical.lan', clientId: 'machine', clientSecret: SECRET }, /http/],
    [{ url: 'https://user:password@infisical.lan', clientId: 'machine', clientSecret: SECRET }, /http/],
    [{ url: URL_, clientId: ' ', clientSecret: SECRET }, /client ID/],
    [{ url: URL_, environment: 'a b', clientId: 'machine', clientSecret: SECRET }, /environment/],
    [{ url: URL_, clientId: 'machine' }, /Paste the client secret/],
  ]) {
    const r = await save(body)
    assert.equal(r.status, 400)
    assert.match(r.error, says)
  }
  assert.equal((await readSettings()).integrations.infisical.url, '')
  assert.equal(await providerLogin(LOGIN, URL_), '')
})

test('a save keeps the secret as a provider login for that address', async () => {
  const r = await save({ url: `${URL_}/`, environment: 'prod', clientId: 'machine', clientSecret: SECRET })
  assert.equal(r.status, 200)
  assert.equal(await providerLogin(LOGIN, URL_), SECRET)
  assert.deepEqual(await view(), { url: URL_, environment: 'prod', clientId: 'machine', secret: true, configured: true, keys: 0, health: { status: 'unchecked', reason: '', at: 0 } })
  // A save with the box left empty keeps the one saved.
  assert.equal((await save({ url: URL_, environment: 'staging', clientId: 'machine', clientSecret: '' })).status, 200)
  assert.equal((await view()).environment, 'staging')
  assert.equal(await providerLogin(LOGIN, URL_), SECRET)
  noSecretAnswered()
})

test('a changed address asks for the secret again', async () => {
  const r = await save({ url: 'https://elsewhere.example.com', clientId: 'machine' })
  assert.equal(r.status, 400)
  assert.match(r.error, /paste the client secret again/)
  assert.equal((await view()).url, URL_)
})

test('Test names the projects the login can see, and a refusal says nothing of the secret', async () => {
  const ok = await runTest()
  assert.deepEqual([ok.ok, ok.projects], [true, ['outpost', 'shared']])
  assert.equal((await view()).health.status, 'connected')
  accepts = SECOND
  const refused = await runTest()
  assert.equal(refused.ok, false)
  assert.match(refused.error, /refused the login/)
  const { health } = await view()
  assert.equal(health.status, 'failing')
  assert.equal(health.down, undefined)
  accepts = SECRET
  // Signed in, and then refused what was asked: a 401 is the login, a 403 one thing it may not do.
  for (const [code, says] of [[401, 'failing'], [403, 'connected']]) {
    listing = code
    assert.equal((await runTest()).ok, false)
    assert.equal((await view()).health.status, says, `${code}`)
  }
  // What is not Infisical's answer counts as none, whatever status it comes with.
  for (const code of [429, 500, 302]) {
    listing = code
    assert.equal((await runTest()).ok, false)
    assert.equal((await view()).health.down, true, `${code}`)
  }
  listing = 200
  const real = projects.splice(0)
  projects.toJSON = () => 'not a list'
  assert.equal((await runTest()).ok, false)
  assert.equal((await view()).health.down, true, 'a 200 that is not the list')
  delete projects.toJSON
  projects.push(...real)
  noSecretAnswered()
})

test('while Infisical is down the status says when it last answered, across a Save that changes nothing', async () => {
  const before = Date.now()
  await runTest()
  up = false
  assert.equal((await runTest()).ok, false)
  await save({ url: URL_, environment: 'prod', clientId: 'machine', clientSecret: '' })
  const { health } = await view()
  assert.equal(health.status, 'failing')
  assert.equal(health.down, true)
  assert.ok(health.answeredAt >= before && health.answeredAt <= health.at, `${health.answeredAt}`)
  up = true
  await runTest()
  assert.equal((await view()).health.down, undefined)
  noSecretAnswered()
})

test('Remove is refused while keys are read from Infisical, and names them', async () => {
  const REF = { provider: 'infisical', project: 'p1', environment: 'prod', path: '/', key: 'TOKEN' }
  await addRef('github', REF, { projectName: 'outpost' })
  await addRef('cloudflare', REF, { projectName: 'outpost' })
  assert.equal((await view()).keys, 2)

  const removed = await save({ clear: true })
  assert.equal(removed.status, 400)
  assert.match(removed.error, /keys are read from it: cloudflare, github\./)
  // Under Keys and tokens too: the same login.
  const deleted = await api('DELETE', '/api/secrets', { name: LOGIN })
  assert.equal(deleted.status, 400)
  assert.match(deleted.error, /cloudflare, github/)
  // Nor is a token written over it.
  const written = await api('POST', '/api/secrets', { action: 'token', name: LOGIN, value: 'x' })
  assert.equal(written.status, 400)
  assert.match(written.error, /cloudflare, github/)
  assert.equal(await providerLogin(LOGIN, URL_), SECRET)
  assert.equal((await view()).configured, true)

  await removeSecret('github')
  await removeSecret('cloudflare')
  const r = await save({ clear: true })
  assert.equal(r.status, 200)
  assert.equal(await providerLogin(LOGIN, URL_), '')
  assert.deepEqual(await view(), { url: '', environment: 'prod', clientId: '', secret: false, configured: false, keys: 0, health: { status: 'unconfigured', reason: '', at: 0 } })
  noSecretAnswered()
})

test('the old whole-object PUT keeps what is saved', async () => {
  await save({ url: URL_, clientId: 'machine', clientSecret: SECRET })
  assert.equal((await api('PUT', '/api/integrations', { github: { secret: '' } })).status, 200)
  assert.deepEqual((await readSettings()).integrations.infisical, { url: URL_, environment: 'prod', clientId: 'machine' })
  noSecretAnswered()
})

test('an import without Infisical’s settings keeps this machine’s, and one with them replaces them', async () => {
  const mine = { url: URL_, environment: 'staging', clientId: 'machine' }
  assert.equal((await save({ ...mine, clientSecret: SECRET })).status, 200)
  const settings = await readSettings()
  const { infisical: _, githubApps, ...integrations } = settings.integrations
  const imported = (integrations) => api('POST', '/api/setup/import', { settings: { ...settings, integrations } })
  // With the GitHub Apps in the export and without: neither says anything of the other.
  for (const sent of [{ ...integrations, githubApps }, integrations]) {
    assert.equal((await imported(sent)).status, 200)
    assert.deepEqual((await readSettings()).integrations.infisical, mine)
  }
  const theirs = { url: 'https://elsewhere.example.com', environment: 'dev', clientId: 'other' }
  assert.equal((await imported({ ...integrations, githubApps, infisical: theirs })).status, 200)
  assert.deepEqual((await readSettings()).integrations.infisical, theirs)
  noSecretAnswered()
})
