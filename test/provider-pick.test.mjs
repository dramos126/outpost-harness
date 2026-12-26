// A key picked from a provider in an integration's form (docs/modules/ui-settings.md, *The Provider
// choice*): the names its menus list, never a value, and the pick saved as a reference, read once
// first, which the integration's Test then uses. A local server stands in for Infisical, and
// GitHub's answers are made here.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-provider-pick-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS', 'UPLOADS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
process.env.OUTPOST_AUTH = path.join(tmp, 'auth.json')
fs.mkdirSync(process.env.HOME)
fs.mkdirSync(process.env.OUTPOST_DATA)

const VALUE = 'not-a-real-value-root'
const NESTED = 'not-a-real-value-nested'
const GOOGLE = 'not-a-real-value-google'

let up = true
let folders = {} // `path` → { KEY: value }, of project p1
let asked = []
const infisical = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    const url = new URL(req.url, 'http://x')
    const q = Object.fromEntries(url.searchParams)
    asked.push({ path: url.pathname, query: q })
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (!up) return json(503, { statusCode: 503 })
    if (url.pathname.endsWith('/login')) return json(200, { accessToken: 'access', expiresIn: 7200 })
    if (url.pathname === '/api/v1/projects') return json(200, { projects: [{ id: 'p1', name: 'outpost' }] })
    if (url.pathname === '/api/v2/folders') return json(200, { folders: Object.keys(folders).filter((p) => p !== '/').map((p) => ({ name: p.split('/').pop(), relativePath: p.slice(1) })) })
    const folder = folders[q.secretPath]
    if (!folder) return json(404, { statusCode: 404 })
    const hidden = q.viewSecretValue === 'false'
    json(200, { secrets: Object.entries(folder).map(([secretKey, v]) => ({ secretKey, secretValue: hidden ? '<hidden-by-infisical>' : v, secretValueHidden: hidden })) })
  })
})
await new Promise((r) => infisical.listen(0, '127.0.0.1', r))
const URL_ = `http://127.0.0.1:${infisical.address().port}`
console.warn = () => {}

/** What GitHub was called with; everything else goes where it was addressed. */
let githubAuth = []
const real = globalThis.fetch
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith('https://api.github.com')) return real(url, init)
  githubAuth.push(init.headers.Authorization)
  return String(url).endsWith('/user') ? Response.json({ login: 'owner' }) : Response.json({ message: 'no' }, { status: 404 })
}

const { apiMiddleware } = await import('../server/api.mjs')
const { addProviderLogin, addToken, COPY, listSecrets, tokenValue } = await import('../server/secrets/index.mjs')
const { LOGIN } = await import('../server/secrets/infisical.mjs')
const { readSettings, writeSettings } = await import('../server/config.mjs')

after(() => {
  globalThis.fetch = real
  infisical.close()
  infisical.closeAllConnections()
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** Every body the server answered, to be searched for a value. */
let answered = ''
async function api(method, url, body) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  Object.assign(req, { method, url, headers: { host: '127.0.0.1:5274', origin: 'http://127.0.0.1:5274', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } })
  const res = { headersSent: false, on() {}, once() {}, setHeader() {}, writeHead(status) { this.status = status }, end(text) { this.body = text } }
  await apiMiddleware(req, res, null)
  answered += res.body
  return { status: res.status, ...JSON.parse(res.body) }
}
const save = (which, body) => api('PUT', '/api/integrations', { which, ...body })
const REF = { provider: 'infisical', project: 'p1', path: '/', key: 'GITHUB_TOKEN' }
const entry = async (name) => (await listSecrets()).find((s) => s.name === name)

beforeEach(async () => {
  up = true
  folders = { '/': { GITHUB_TOKEN: VALUE, GOOGLE_SECRET: GOOGLE }, '/apps': {}, '/apps/ci': { TOKEN: NESTED } }
  const s = await readSettings()
  await writeSettings({ ...s, integrations: { ...s.integrations, infisical: { url: URL_, environment: 'prod', clientId: 'machine' } } })
  await addProviderLogin(LOGIN, 'not-a-real-client-secret', URL_)
  asked = []
})

test('the names endpoint lists projects, then keys with their folders, and holds no value', async () => {
  answered = ''
  assert.deepEqual((await api('GET', '/api/providers/keys?provider=infisical')).projects, [{ id: 'p1', name: 'outpost' }])
  assert.deepEqual((await api('GET', '/api/providers/keys?provider=infisical&project=p1')).keys, [
    { path: '/', key: 'GITHUB_TOKEN' },
    { path: '/', key: 'GOOGLE_SECRET' },
    { path: '/apps/ci', key: 'TOKEN' },
  ])
  const reads = asked.filter((r) => r.path === '/api/v4/secrets')
  assert.ok(reads.length && reads.every((r) => r.query.viewSecretValue === 'false' && r.query.environment === 'prod'))
  assert.doesNotMatch(answered, /not-a-real|hidden-by/)
  const unknown = await api('GET', '/api/providers/keys?provider=constructor')
  assert.equal(unknown.status, 400)
})

test('a picked key is saved as a reference, and the integration’s Test uses it', async () => {
  answered = ''
  const saved = await save('github', { ref: REF })
  assert.equal(saved.status, 200)
  assert.deepEqual((await entry('github')).ref, { ...REF, environment: 'prod' })
  assert.equal((await entry('github')).hint, 'outpost › GITHUB_TOKEN')
  assert.equal(saved.integrations.github.configured, true)
  assert.deepEqual(saved.integrations.github.ref, { ...REF, environment: 'prod' })
  assert.equal((await readSettings()).integrations.github.secret, 'github')
  assert.ok(!fs.readFileSync(path.join(process.env.OUTPOST_SECRETS, 'index.json'), 'utf8').includes(VALUE))
  // On disk already, for an outage before anything else reads it.
  assert.ok(fs.existsSync(COPY))
  githubAuth = []
  assert.equal((await api('POST', '/api/integrations/test', { which: 'github' })).login, 'owner')
  assert.equal(githubAuth[0], `Bearer ${VALUE}`)
  assert.doesNotMatch(answered, /not-a-real/)
})

test('a key made since its folder was last read can be picked, and is read at once', async () => {
  await save('github', { ref: REF })
  folders['/'].NEW = 'not-a-real-value-new'
  assert.equal((await save('cloudflare', { ref: { ...REF, key: 'NEW' } })).status, 200)
  assert.equal(await tokenValue('cloudflare'), 'not-a-real-value-new')
})

test('a key that cannot be read saves nothing, and says why', async () => {
  await addToken('jenkins', 'typed-before')
  const before = JSON.stringify([await listSecrets(), (await readSettings()).integrations])
  const jenkins = (ref) => save('jenkins', { url: 'http://jenkins.lan', user: 'outpost', ref })
  const gone = await jenkins({ ...REF, key: 'MISSING' })
  assert.deepEqual([gone.status, gone.error], [400, 'Infisical has no MISSING where it was picked'])
  assert.match((await jenkins({ ...REF, project: 'p9' })).error, /no such project/)
  up = false
  assert.match((await jenkins(REF)).error, /^Infisical does not answer/)
  assert.equal(JSON.stringify([await listSecrets(), (await readSettings()).integrations]), before)
})

test('Google’s client secret is picked the same way, and typing over it replaces it', async () => {
  const clientId = '1-abc.apps.googleusercontent.com'
  const saved = await save('google', { clientId, ref: { ...REF, key: 'GOOGLE_SECRET' } })
  assert.equal(saved.status, 200)
  assert.equal(saved.integrations.google.client, true)
  assert.equal(saved.integrations.google.secretHint, 'outpost › GOOGLE_SECRET')
  assert.equal(await tokenValue('google-client'), GOOGLE)
  // A Save that sends no secret keeps it.
  assert.equal((await save('google', { clientId })).integrations.google.secretRef.key, 'GOOGLE_SECRET')
  const typed = await save('google', { clientId, clientSecret: 'typed-in' })
  assert.equal(typed.integrations.google.secretRef, undefined)
  assert.equal(await tokenValue('google-client'), 'typed-in')
})
