// The media apps' addresses and keys (docs/modules/integrations-media.md): each app is saved
// apart, no answer holds a key, and an export carries a picked key's reference but never wipes
// what it says nothing of. A local server stands in for Infisical.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-media-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS', 'UPLOADS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
process.env.OUTPOST_AUTH = path.join(tmp, 'auth.json')
process.env.OUTPOST_NOTIFY = path.join(tmp, 'no-notify.json')
process.env.OUTPOST_TOKEN = 'media-test-token'
fs.mkdirSync(process.env.HOME)

const PICKED = 'not-a-real-picked-key'
const TYPED = { sonarr: 'not-a-real-sonarr-key', radarr: 'not-a-real-radarr-key' }
const infisical = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    const url = new URL(req.url, 'http://x')
    const json = (body) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname.endsWith('/login')) return json({ accessToken: 'access', expiresIn: 7200 })
    if (url.pathname === '/api/v1/projects') return json({ projects: [{ id: 'p1', name: 'shared' }] })
    json({ secrets: [{ secretKey: 'MEDIA_KEY', secretValue: PICKED }] })
  })
})
await new Promise((r) => infisical.listen(0, '127.0.0.1', r))
const URL_ = `http://127.0.0.1:${infisical.address().port}`
console.warn = () => {}

const { setPassword } = await import('../server/credentials.mjs')
const { apiMiddleware } = await import('../server/api.mjs')
const { listRefs, listSecrets, tokenValue } = await import('../server/secrets/index.mjs')
const { PLACES } = await import('../server/secrets/references.mjs')
const { readSettings, writeSettings } = await import('../server/config.mjs')
const { clearedAt } = await import('../server/integration-health.mjs')
const { MEDIA_APPS } = await import('../server/media/apps.ts')

after(() => {
  infisical.close()
  infisical.closeAllConnections()
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** Every answer the API gave, to be searched for a key afterwards. */
const answers = []
async function api(method, url, body) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  const headers = { host: '127.0.0.1:5274', origin: 'http://127.0.0.1:5274', 'content-type': 'application/json', authorization: `Bearer ${process.env.OUTPOST_TOKEN}` }
  Object.assign(req, { method, url, headers, socket: { remoteAddress: '127.0.0.1' } })
  const res = { headersSent: false, on() {}, once() {}, setHeader() {}, writeHead(status) { this.status = status }, end(text) { this.body = text } }
  await apiMiddleware(req, res, null)
  answers.push(res.body)
  return { status: res.status, ...JSON.parse(res.body) }
}
const save = (app, fields) => api('PUT', '/api/integrations', { which: 'media', app, ...fields })
const view = async () => (await api('GET', '/api/integrations')).integrations.media
const saved = async () => (await readSettings()).integrations.media
const exported = async () => {
  const { status, ...body } = await api('GET', '/api/setup/export')
  assert.equal(status, 200)
  return body
}
const imported = (body) => api('POST', '/api/setup/import', body)
const newMachine = () => {
  for (const k of ['SECRETS', 'CONFIG', 'DATA']) fs.rmSync(process.env[`OUTPOST_${k}`], { recursive: true, force: true })
}
const login = () => api('PUT', '/api/integrations', { which: 'infisical', url: URL_, clientId: 'machine', clientSecret: 'not-a-real-client-secret' })
const noKey = () => {
  for (const key of [PICKED, ...Object.values(TYPED)]) assert.ok(!answers.some((a) => a.includes(key)), `an answer holds ${key}`)
}

const SONARR = 'http://sonarr.example.invalid:8989'
const RADARR = 'https://media.example.invalid/radarr'

await setPassword('owner', 'correct horse')

test('every app of the table is answered, unconfigured, and has a place its key is entered', async () => {
  const media = await view()
  assert.deepEqual(Object.keys(media), MEDIA_APPS.map((a) => a.id))
  for (const { id, label } of MEDIA_APPS) {
    assert.deepEqual(media[id], { label, url: '', secret: '', configured: false, hint: '' })
    assert.equal(PLACES[`media-${id}`].what, `${label}'s API key`)
  }
  assert.deepEqual(await saved(), {})
})

test('saving one app leaves another’s address and key', async () => {
  assert.equal((await save('sonarr', { url: `${SONARR}/`, token: TYPED.sonarr })).status, 200)
  assert.equal((await save('radarr', { url: RADARR, token: TYPED.radarr })).status, 200)
  assert.deepEqual(await saved(), { sonarr: { url: SONARR, secret: 'media-sonarr' }, radarr: { url: RADARR, secret: 'media-radarr' } })
  assert.equal(await tokenValue('media-sonarr'), TYPED.sonarr)
  assert.equal(await tokenValue('media-radarr'), TYPED.radarr)
  const media = await view()
  assert.deepEqual(media.sonarr, { label: 'Sonarr', url: SONARR, secret: 'media-sonarr', configured: true, hint: '…-key' })

  // Only the address, then only the key removed: what is not given stays.
  assert.equal((await save('radarr', { url: SONARR })).status, 200)
  assert.equal(await tokenValue('media-radarr'), TYPED.radarr)
  assert.equal((await save('radarr', { clear: true })).status, 200)
  assert.deepEqual((await saved()).radarr, { url: SONARR, secret: '' })
  assert.equal(await tokenValue('media-radarr'), '')
  assert.equal(await tokenValue('media-sonarr'), TYPED.sonarr)
  assert.equal((await save('radarr', { url: RADARR, token: TYPED.radarr })).status, 200)
})

test('an app not in the table, or an address that is not http, saves nothing', async () => {
  const before = JSON.stringify([await saved(), await listSecrets()])
  const unknown = await save('other', { url: SONARR, token: 'not-a-real-other-key' })
  assert.equal(unknown.status, 400)
  assert.match(unknown.error, /A media app is one of sonarr, radarr/)
  for (const url of ['ftp://sonarr.example.invalid', 'sonarr.example.invalid', 'http://user:pass@sonarr.example.invalid', `${SONARR}/?apikey=abc`]) {
    const res = await save('prowlarr', { url, token: 'not-a-real-prowlarr-key' })
    assert.equal(res.status, 400, url)
    assert.match(res.error, /Give Prowlarr’s address as http/)
  }
  assert.equal(JSON.stringify([await saved(), await listSecrets()]), before)
})

test('on read, an app not in the table is dropped, and so is a secret that is not the app’s own', async () => {
  const s = await readSettings()
  const before = s.integrations.media
  await writeSettings({
    ...s,
    integrations: { ...s.integrations, media: { ...before, other: { url: SONARR, secret: 'media-other' }, seerr: { url: 'https://seerr.example.invalid/', secret: 'github' }, bazarr: { url: 'nonsense', secret: 'a-pasted-key' } } },
  })
  assert.deepEqual(await saved(), { sonarr: before.sonarr, radarr: before.radarr, seerr: { url: 'https://seerr.example.invalid', secret: '' } })
  await writeSettings(s)
})

test('the whole-object PUT leaves the apps as they are', async () => {
  const before = await saved()
  const res = await api('PUT', '/api/integrations', { github: { secret: '' }, jenkins: { url: '', user: '', secret: '' } })
  assert.equal(res.status, 200)
  assert.deepEqual(await saved(), before)
})

test('a key removed under Keys and tokens starts its app’s health over, and is listed as missing', async () => {
  const was = clearedAt('media:radarr')
  await new Promise((r) => setTimeout(r, 5))
  assert.equal((await api('DELETE', '/api/secrets', { name: 'media-sonarr' })).status, 200)
  assert.equal(clearedAt('media:radarr'), was)
  assert.ok(clearedAt('media:sonarr') > was)
  const { missing } = await api('GET', '/api/machine')
  assert.ok(missing.some((m) => m.what === "Sonarr's API key" && m.where === 'Integrations › Media'))
  assert.ok(!missing.some((m) => m.what === "Radarr's API key"))
  assert.equal((await save('sonarr', { token: TYPED.sonarr })).status, 200)
})

test('a picked reference survives an export and import', async () => {
  assert.equal((await login()).status, 200)
  const ref = { provider: 'infisical', project: 'p1', path: '/', key: 'MEDIA_KEY' }
  assert.equal((await save('qbittorrent', { url: 'http://qbittorrent.example.invalid:8080', ref })).status, 200)
  const picked = { ...ref, environment: 'prod' }
  assert.deepEqual((await view()).qbittorrent.ref, picked)
  const file = await exported()
  assert.deepEqual(file.references, [{ name: 'media-qbittorrent', ref: picked, projectName: 'shared' }])
  const before = await saved()

  newMachine()
  const res = await imported(file)
  assert.equal(res.status, 200, res.error)
  assert.equal(res.warning, undefined)
  assert.deepEqual(await saved(), before)
  assert.deepEqual(await listRefs(), file.references)
  // The typed keys are entered by hand; the picked one needs only Infisical's login.
  const listed = res.missing.map((m) => m.what)
  assert.deepEqual(listed, ["Sonarr's API key", "Radarr's API key", "Infisical's login: the client secret"])
  assert.equal((await login()).status, 200)
  assert.equal(await tokenValue('media-qbittorrent'), PICKED)
})

test('an export made before the media apps does not wipe saved ones', async () => {
  const file = await exported()
  delete file.settings.integrations.media
  const before = await saved()
  assert.ok(Object.keys(before).length)
  const res = await imported({ ...file, references: undefined })
  assert.equal(res.status, 200, res.error)
  assert.deepEqual(await saved(), before)
  assert.equal(await tokenValue('media-qbittorrent'), PICKED)
})

test('no answer of the API holds a key', async () => {
  await api('GET', '/api/secrets')
  await api('GET', '/api/integrations')
  await api('GET', '/api/machine')
  await exported()
  noKey()
})
