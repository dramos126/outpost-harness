// An export carries where each provider's key is, never the key or the provider's login, and a
// machine that imports it lacks only that login (docs/modules/setup.md, *Export and import*). A
// local server stands in for Infisical; the new machine is this one with its store and config gone.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-provider-export-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS', 'UPLOADS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
process.env.OUTPOST_AUTH = path.join(tmp, 'auth.json')
process.env.OUTPOST_NOTIFY = path.join(tmp, 'no-notify.json')
process.env.OUTPOST_TOKEN = 'provider-export-test-token'
fs.mkdirSync(process.env.HOME)

const KEYS = ['GITHUB', 'JENKINS', 'HA', 'CLOUDFLARE', 'GOOGLE', 'WEBHOOK', 'NTFY', 'APP']
const values = new Map(KEYS.map((k) => [k, `not-a-real-value-${k.toLowerCase()}`]))
const infisical = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    const url = new URL(req.url, 'http://x')
    const json = (body) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname.endsWith('/login')) return json({ accessToken: 'access', expiresIn: 7200 })
    if (url.pathname === '/api/v1/projects') return json({ projects: [{ id: 'p1', name: 'outpost' }] })
    json({ secrets: [...values].map(([secretKey, secretValue]) => ({ secretKey, secretValue })) })
  })
})
await new Promise((r) => infisical.listen(0, '127.0.0.1', r))
const URL_ = `http://127.0.0.1:${infisical.address().port}`
console.warn = () => {}

const { setPassword } = await import('../server/credentials.mjs')
const { apiMiddleware } = await import('../server/api.mjs')
const { addRef, addToken, listRefs, tokenFor, tokenValue } = await import('../server/secrets/index.mjs')
const { readSettings, writeSettings } = await import('../server/config.mjs')
const { envSecretName, listRepos, saveRepo } = await import('../server/workspaces/catalogue.mjs')
const { missingOnThisMachine } = await import('../server/machine.mjs')

after(() => {
  infisical.close()
  infisical.closeAllConnections()
  fs.rmSync(tmp, { recursive: true, force: true })
})

async function api(method, url, body) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  const headers = { host: '127.0.0.1:5274', origin: 'http://127.0.0.1:5274', 'content-type': 'application/json', authorization: `Bearer ${process.env.OUTPOST_TOKEN}` }
  Object.assign(req, { method, url, headers, socket: { remoteAddress: '127.0.0.1' } })
  const res = { headersSent: false, on() {}, once() {}, setHeader() {}, writeHead(status) { this.status = status }, end(text) { this.body = text } }
  await apiMiddleware(req, res, null)
  return { status: res.status, ...JSON.parse(res.body) }
}
const exported = async () => {
  const { status, ...body } = await api('GET', '/api/setup/export')
  assert.equal(status, 200)
  return body
}
const imported = (body) => api('POST', '/api/setup/import', body)
const newMachine = () => {
  for (const k of ['SECRETS', 'CONFIG', 'DATA']) fs.rmSync(process.env[`OUTPOST_${k}`], { recursive: true, force: true })
}
const login = (clientSecret) => api('PUT', '/api/integrations', { which: 'infisical', url: URL_, clientId: 'machine', clientSecret })
const what = async () => (await missingOnThisMachine()).map((m) => m.what)

const ref = (key) => ({ provider: 'infisical', project: 'p1', environment: 'prod', path: '/', key })
const APP = envSecretName('app', 'APP_KEY')
const NTFY = 'https://ntfy.example.invalid'
const NAMES = { github: 'GITHUB', jenkins: 'JENKINS', homeassistant: 'HA', cloudflare: 'CLOUDFLARE', 'google-client': 'GOOGLE', 'discord-webhook': 'WEBHOOK', 'ntfy-token': 'NTFY', [APP]: 'APP' }

await setPassword('owner', 'correct horse')
assert.equal((await login('not-a-real-client-secret')).status, 200)
for (const [name, key] of Object.entries(NAMES)) await addRef(name, ref(key), { projectName: 'outpost', ...(name === 'ntfy-token' ? { server: NTFY } : {}) })
{
  const s = await readSettings()
  const i = s.integrations
  await writeSettings({
    ...s,
    integrations: {
      ...i,
      github: { secret: 'github' },
      jenkins: { ...i.jenkins, url: 'https://jenkins.example.invalid', user: 'outpost', secret: 'jenkins' },
      homeassistant: { url: 'https://ha.example.invalid', secret: 'homeassistant' },
      cloudflare: { secret: 'cloudflare' },
      google: { ...i.google, clientId: 'x.apps.googleusercontent.com', clientSecret: 'google-client' },
    },
    notify: { onRestart: true, ntfy: { server: NTFY, topic: 'outpost', secret: 'ntfy-token' } },
  })
}
await saveRepo({ name: 'app', url: 'https://example.invalid/owner/app.git', env: [{ name: 'APP_KEY', value: '', secret: true, locked: true }] })

const file = await exported()

test('an export holds the references, no value and no login', () => {
  assert.deepEqual(file.references.map((r) => r.name), Object.keys(NAMES).sort())
  assert.deepEqual(file.references.find((r) => r.name === 'github'), { name: 'github', ref: ref('GITHUB'), projectName: 'outpost' })
  assert.equal(file.references.find((r) => r.name === 'ntfy-token').server, NTFY)
  assert.doesNotMatch(JSON.stringify(file), /not-a-real|infisical-login/)
})

test('imported on an empty store, only Infisical’s login is missing, and with it entered nothing is', async () => {
  newMachine()
  const res = await imported(file)
  assert.equal(res.status, 200, res.error)
  assert.equal(res.warning, undefined)
  assert.deepEqual(res.missing, [{ what: 'Infisical\'s login: the client secret', where: 'Integrations › Infisical' }])
  assert.deepEqual(await listRefs(), file.references)
  // A client secret of this machine's own, so nothing held from before answers for it.
  assert.equal((await login('not-a-real-second-secret')).status, 200)
  assert.deepEqual(await what(), [])
  assert.equal(await tokenValue(APP), values.get('APP'))
})

test('each key that cannot be read is named with why', async () => {
  // A project Infisical's folder no longer has the key in.
  const gone = [['homeassistant', 'NOT_THERE'], [APP, 'ALSO_GONE']]
  for (const [name, key] of gone) await addRef(name, ref(key), { projectName: 'outpost' })
  const missing = await missingOnThisMachine()
  assert.deepEqual(missing.map((m) => m.where), ['Repos › app › Environment', 'Integrations › Home Assistant'])
  assert.match(missing[0].what, /^app: APP_KEY — Infisical has no ALSO_GONE/)
  assert.match(missing[1].what, /^Home Assistant's token — Infisical has no NOT_THERE/)
  for (const [name] of gone) await addRef(name, ref(NAMES[name]), { projectName: 'outpost' })
})

test('a reference that would change a locked variable asks for the password first', async () => {
  // The owner's own export changes nothing, so asks nothing.
  assert.equal((await imported(file)).status, 200)
  const moved = structuredClone(file)
  moved.references.find((r) => r.name === APP).ref.key = 'GITHUB'
  moved.settings.lane.stackMax = 9
  const before = JSON.stringify([await listRefs(), await readSettings(), await listRepos()])
  for (const password of [undefined, 'wrong horse']) {
    const res = await imported({ ...moved, password })
    assert.equal(res.status, 403)
  }
  assert.match((await imported(moved)).error, /locked variable \(APP_KEY\)/)
  assert.equal(JSON.stringify([await listRefs(), await readSettings(), await listRepos()]), before)
  assert.equal((await imported({ ...moved, password: 'correct horse' })).status, 200)
  assert.equal(await tokenValue(APP), values.get('GITHUB'))
  assert.equal((await imported({ ...file, password: 'correct horse' })).status, 200)
})

test('a reference that replaces a typed key says so', async () => {
  await addToken('github', 'not-a-real-typed-key')
  await addToken(APP, 'not-a-real-typed-variable')
  assert.equal((await imported(file)).status, 403)
  assert.equal(await tokenValue('github'), 'not-a-real-typed-key')
  const res = await imported({ ...file, password: 'correct horse' })
  assert.match(res.warning, /key entered here was replaced by the file’s reference to Infisical: app: APP_KEY, The GitHub token$/)
  assert.equal(await tokenValue('github'), values.get('GITHUB'))
})

// From the review: the references were saved before the routines, so a refused routine answered
// 400 with a typed key already replaced, and no later import named it.
test('an import refused for a routine leaves a typed key as it is, and the corrected one says it replaced it', async () => {
  await addToken('github', 'not-a-real-typed-key')
  const refused = await imported({ ...file, routines: [{ name: 'Old walk', walkTest: true }] })
  assert.equal(refused.status, 400)
  assert.match(refused.error, /walkTest/)
  assert.equal(await tokenValue('github'), 'not-a-real-typed-key')
  const res = await imported(file)
  assert.match(res.warning, /replaced by the file’s reference to Infisical: The GitHub token$/)
})

test('an export without the list leaves the references here, and Infisical’s settings', async () => {
  const { references, ...old } = structuredClone(file)
  delete old.settings.integrations.infisical
  const res = await imported(old)
  assert.equal(res.status, 200, res.error)
  assert.equal(res.warning, undefined)
  assert.deepEqual(await listRefs(), references)
  assert.equal((await readSettings()).integrations.infisical.url, URL_)
  assert.deepEqual(res.missing, [])
})

test('an export without the list, on an empty store, lists every key as missing', async () => {
  newMachine()
  const res = await imported({ ...structuredClone(file), references: undefined })
  assert.equal(res.status, 200, res.error)
  const listed = res.missing.map((m) => m.what)
  for (const name of ['The GitHub token', "Jenkins's API token", "Home Assistant's token", "Cloudflare's API token", "Google's client secret", 'The GitHub token', `ntfy's access token for ${NTFY}`, 'app: APP_KEY', "Infisical's login: the client secret"])
    assert.ok(listed.includes(name), `${name} in ${listed.join('; ')}`)
})

test('a reference with a bad shape is left out and named, the rest saved', async () => {
  newMachine()
  const good = file.references.find((r) => r.name === 'github')
  const res = await imported({
    ...file,
    references: [
      good,
      { name: 'claude', ref: ref('GITHUB') },
      { name: 'jenkins-notify', ref: ref('GITHUB') },
      { name: 'infisical-login', ref: ref('GITHUB') },
      { name: 'jenkins', ref: { ...ref('JENKINS'), project: 7 } },
      { name: 'cloudflare', ref: { ...ref('CLOUDFLARE'), path: 'no-slash' } },
      { name: 'homeassistant', ref: { ...ref('HA'), provider: 'other' } },
      { name: 'ntfy-token', ref: ref('NTFY') },
      null,
    ],
  })
  assert.equal(res.status, 200, res.error)
  assert.equal(res.warning, 'References left out for a bad shape: claude, jenkins-notify, infisical-login, jenkins, cloudflare, homeassistant, ntfy-token, number 9')
  assert.deepEqual(await listRefs(), [good])
  const listless = await imported({ ...file, references: { github: good } })
  assert.equal(listless.warning, 'References left out for a bad shape: the whole list')
  assert.deepEqual(await listRefs(), [good])
})

// From the review: a file that moved both the setting and the reference had ntfy's token sent to
// the file's server, and the answer did not say so.
test('an import never moves ntfy’s token to another server than the one it is saved for', async () => {
  const OTHER = 'https://other.example.invalid'
  newMachine()
  assert.equal((await imported(file)).status, 200)
  assert.equal((await login('not-a-real-third-secret')).status, 200)
  const moved = structuredClone(file)
  moved.settings.notify.ntfy.server = OTHER
  moved.references.find((r) => r.name === 'ntfy-token').server = OTHER
  // The entry here a reference, then a typed key.
  for (const typed of [false, true]) {
    if (typed) await addToken('ntfy-token', 'not-a-real-typed-key', { server: NTFY })
    const res = await imported(moved)
    assert.equal(res.status, 200, res.error)
    assert.match(res.warning, /another server than the file names: ntfy's access token\./)
    assert.equal(await tokenFor('ntfy-token', OTHER), '')
    assert.equal(await tokenFor('ntfy-token', NTFY), typed ? 'not-a-real-typed-key' : values.get('NTFY'))
    assert.ok(res.missing.some((m) => m.what === `ntfy's access token for ${OTHER}`))
  }
  // One saved for no server, as Keys and tokens saves it, is not bound yet.
  await addToken('ntfy-token', 'not-a-real-unbound-key')
  assert.match((await imported(moved)).warning, /replaced by the file’s reference to Infisical: ntfy's access token$/)
  assert.equal(await tokenFor('ntfy-token', OTHER), values.get('NTFY'))
})
