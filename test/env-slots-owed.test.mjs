// A move of secret variables to their new slots that fails is owed, not done: nothing is read as
// having no value and nothing in the catalogue changes until it is made
// (docs/modules/workspaces-data.md, *Slots*). The store's write fails here because a folder
// stands where its temporary file goes.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-env-slots-owed-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS', 'UPLOADS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
process.env.OUTPOST_AUTH = path.join(tmp, 'auth.json')
process.env.OUTPOST_TOKEN = 'env-slots-owed-test-token'
fs.mkdirSync(process.env.HOME)
fs.mkdirSync(process.env.OUTPOST_DATA)
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
console.warn = () => {}

const { apiMiddleware } = await import('../server/api.mjs')
const { addToken, secretKind, tokenValue } = await import('../server/secrets/index.mjs')
const { deleteRepo, envSecretName, listRepos, oldEnvSecretName } = await import('../server/workspaces/catalogue.mjs')
const { startEnvRetry, refreshEnvFor } = await import('../server/workspaces/index.mjs')

const BACK = 'acme-platform-services-backend'
const FRONT = 'acme-platform-services-frontend'
const secret = (name) => ({ name, value: '', secret: true, locked: false })
const repo = (name, env) => ({ id: name, name, url: `https://example.invalid/owner/${name}.git`, env })

fs.mkdirSync(process.env.OUTPOST_CONFIG, { recursive: true })
const catalogue = path.join(process.env.OUTPOST_CONFIG, 'catalogue.json')
fs.writeFileSync(catalogue, JSON.stringify({ version: 1, repos: [repo(BACK, [secret('API_KEY'), secret('BACK_ONLY')]), repo(FRONT, [secret('API_KEY')])] }))
await addToken(oldEnvSecretName(BACK, 'API_KEY'), 'not-a-real-shared')
await addToken(oldEnvSecretName(BACK, 'BACK_ONLY'), 'not-a-real-back-only')

// A ready chat whose `.env.local` was written by the old code.
const checkout = path.join(process.env.OUTPOST_WORKSPACES, 'cccc0001', BACK)
fs.mkdirSync(checkout, { recursive: true })
const manifest = path.join(checkout, '..', 'workspace.json')
fs.writeFileSync(manifest, JSON.stringify({ id: 'cccc0001', name: 'chat', status: 'ready', repos: [{ id: BACK, name: BACK, path: checkout }], primary: checkout }))
const envFile = path.join(checkout, '.env.local')
const BEFORE = 'OWN=1\nBACK_ONLY=not-a-real-back-only\n'
fs.writeFileSync(envFile, BEFORE)

const blocked = path.join(process.env.OUTPOST_SECRETS, 'index.json.tmp')

async function api(method, url, body) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  const headers = { host: '127.0.0.1:5274', origin: 'http://127.0.0.1:5274', 'content-type': 'application/json', authorization: `Bearer ${process.env.OUTPOST_TOKEN}` }
  Object.assign(req, { method, url, headers, socket: { remoteAddress: '127.0.0.1' } })
  const res = { headersSent: false, on() {}, once() {}, setHeader() {}, writeHead(status) { this.status = status }, end(text) { this.body = text } }
  await apiMiddleware(req, res, null)
  return { status: res.status, ...JSON.parse(res.body) }
}

test('while the store cannot be written, .env.local is left alone and nothing in the catalogue changes', async () => {
  fs.mkdirSync(blocked)
  // Plain reads go on.
  assert.equal((await listRepos()).length, 2)

  await refreshEnvFor(BACK)
  assert.equal(fs.readFileSync(envFile, 'utf8'), BEFORE)
  const { envOwed, envUnread } = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  assert.deepEqual(envOwed, { [BACK]: { down: true } })
  assert.match(envUnread[BACK], /API_KEY, BACK_ONLY could not be read: its value could not be moved .*\(EISDIR\)/)

  const was = fs.readFileSync(catalogue, 'utf8')
  const why = /until the secret variables saved under old names are moved/
  // The other sharer cannot be removed, which would leave the shared value looking like one's own.
  const removed = await api('DELETE', '/api/catalogue', { id: FRONT })
  assert.equal(removed.status, 503)
  assert.match(removed.error, why)
  await assert.rejects(deleteRepo(FRONT), why)
  const saved = await api('PUT', '/api/catalogue', repo(FRONT, [{ ...secret('API_KEY'), value: 'typed' }]))
  assert.equal(saved.status, 503)
  assert.match(saved.error, why)
  const imported = await api('POST', '/api/setup/import', { catalogue: { repos: [repo(BACK, [])] } })
  assert.equal(imported.status, 503)
  assert.match(imported.error, why)

  assert.equal(fs.readFileSync(catalogue, 'utf8'), was)
  assert.equal(await tokenValue(envSecretName(FRONT, 'API_KEY')), '')
  assert.equal(await tokenValue(oldEnvSecretName(BACK, 'BACK_ONLY')), 'not-a-real-back-only')
})

test('the next try moves the values, and the file owed is written by itself', async () => {
  fs.rmdirSync(blocked)
  const stop = startEnvRetry(20)
  try {
    // Until the block's last line is there: the file is emptied first, and a read can fall between.
    for (const end = performance.now() + 10_000; !fs.readFileSync(envFile, 'utf8').includes('# <<< outpost'); await new Promise((r) => setTimeout(r, 10))) assert.ok(performance.now() < end, 'never written')
  } finally {
    stop()
  }
  assert.match(fs.readFileSync(envFile, 'utf8'), /^BACK_ONLY=not-a-real-back-only$/m)
  assert.doesNotMatch(fs.readFileSync(envFile, 'utf8'), /API_KEY/)
  assert.equal(await secretKind(oldEnvSecretName(BACK, 'BACK_ONLY')), '')
  assert.equal(await tokenValue(envSecretName(BACK, 'BACK_ONLY')), 'not-a-real-back-only')
  assert.equal((await api('DELETE', '/api/catalogue', { id: FRONT })).status, 200)
  // The shared value stays where it was, given to neither.
  assert.equal(await tokenValue(envSecretName(BACK, 'API_KEY')), '')
  assert.equal(await tokenValue(oldEnvSecretName(BACK, 'API_KEY')), 'not-a-real-shared')
})
