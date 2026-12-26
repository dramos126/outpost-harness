// Every secret variable has a store slot of its own, and what was saved under the old, cut names
// is moved there (docs/modules/workspaces-data.md, *Environment*). The catalogue and the store are
// written as the old code left them, before anything here reads either.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-env-slots-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS', 'UPLOADS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
process.env.OUTPOST_AUTH = path.join(tmp, 'auth.json')
process.env.OUTPOST_TOKEN = 'env-slots-test-token'
fs.mkdirSync(process.env.HOME)
fs.mkdirSync(process.env.OUTPOST_DATA)
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
console.warn = () => {}

const { setPassword } = await import('../server/credentials.mjs')
const { apiMiddleware } = await import('../server/api.mjs')
const { addToken, listRefs, moveSecrets, secretKind, tokenValue, validName } = await import('../server/secrets/index.mjs')
const { envSecretName, listRepos, oldEnvSecretName, oldEnvSlots } = await import('../server/workspaces/catalogue.mjs')
const { envVars, envView } = await import('../server/workspaces/environment.mjs')

const BACK = 'acme-platform-services-backend'
const FRONT = 'acme-platform-services-frontend'
const LONG = 'A_VERY_LONG_VARIABLE_NAME'
const secret = (name, more) => ({ name, value: '', secret: true, locked: false, ...more })
const repo = (name, env) => ({ id: name, name, url: `https://example.invalid/owner/${name}.git`, env })

// As the old code left them: the two repos' API_KEY in one slot, the two long names in another.
await setPassword('owner', 'correct horse')
fs.mkdirSync(process.env.OUTPOST_CONFIG, { recursive: true })
fs.writeFileSync(
  path.join(process.env.OUTPOST_CONFIG, 'catalogue.json'),
  JSON.stringify({
    version: 1,
    repos: [repo(BACK, [secret('API_KEY', { locked: true }), secret('BACK_ONLY')]), repo(FRONT, [secret('API_KEY')]), repo('solo', [secret(`${LONG}_ONE`), secret(`${LONG}_TWO`)])],
  })
)
await addToken(oldEnvSecretName(BACK, 'API_KEY'), 'not-a-real-shared')
await addToken(oldEnvSecretName(BACK, 'BACK_ONLY'), 'not-a-real-back-only')
await addToken(oldEnvSecretName('solo', `${LONG}_ONE`), 'not-a-real-long')

async function api(method, url, body) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  const headers = { host: '127.0.0.1:5274', origin: 'http://127.0.0.1:5274', 'content-type': 'application/json', authorization: `Bearer ${process.env.OUTPOST_TOKEN}` }
  Object.assign(req, { method, url, headers, socket: { remoteAddress: '127.0.0.1' } })
  const res = { headersSent: false, on() {}, once() {}, setHeader() {}, writeHead(status) { this.status = status }, end(text) { this.body = text } }
  await apiMiddleware(req, res, null)
  return { status: res.status, ...JSON.parse(res.body) }
}
const save = (name, env, extra) => api('PUT', '/api/catalogue', { ...repo(name, env), ...extra })
const repoNamed = async (id) => (await listRepos()).find((r) => r.id === id)
const varsOf = async (id) => envVars(await repoNamed(id))
const valueOf = (id, name) => tokenValue(envSecretName(id, name))

test('names and repos that agree at the start get slots of their own, within the store’s rule', () => {
  const slots = [
    envSecretName(BACK, 'API_KEY'),
    envSecretName(FRONT, 'API_KEY'),
    envSecretName(BACK, 'api_key'),
    envSecretName('solo', `${LONG}_ONE`),
    envSecretName('solo', `${LONG}_TWO`),
    envSecretName('r'.repeat(60), 'N'.repeat(64)),
  ]
  assert.equal(new Set(slots).size, slots.length)
  for (const slot of slots) assert.ok(validName(slot), slot)
})

test('a value saved under an old name is still read, and one two variables shared goes to neither', async () => {
  // Both reads wait for the move, the second as well.
  const [first, second] = await Promise.all([varsOf(BACK), varsOf(BACK)])
  assert.deepEqual(first, { BACK_ONLY: 'not-a-real-back-only' })
  assert.deepEqual(second, first)
  assert.equal(await secretKind(oldEnvSecretName(BACK, 'BACK_ONLY')), '')
  assert.deepEqual(await varsOf(FRONT), {})
  assert.deepEqual(await varsOf('solo'), {})
  assert.deepEqual((await envView(await repoNamed(FRONT))).map((e) => e.hint), [''])
  // Kept where it was, for its owner to remove.
  assert.equal(await tokenValue(oldEnvSecretName(BACK, 'API_KEY')), 'not-a-real-shared')
})

test('saving, removing or deleting one leaves the other’s value alone, a locked one’s too', async () => {
  const password = 'correct horse'
  assert.equal((await save(BACK, [secret('API_KEY', { locked: true, value: 'back-value' }), secret('BACK_ONLY')], { password })).status, 200)
  // The other repo's same name is saved and removed with no password, and the locked one stays.
  assert.equal((await save(FRONT, [secret('API_KEY', { value: 'front-value' })])).status, 200)
  assert.equal(await valueOf(BACK, 'API_KEY'), 'back-value')
  assert.equal(await valueOf(FRONT, 'API_KEY'), 'front-value')
  assert.equal((await save(FRONT, [])).status, 200)
  assert.equal(await valueOf(BACK, 'API_KEY'), 'back-value')

  // Two long names in one repo, and one that differs in case only.
  const both = [secret(`${LONG}_ONE`, { value: 'one' }), secret(`${LONG}_TWO`, { value: 'two' }), secret(`${LONG}_two`, { value: 'cased' })]
  assert.equal((await save('solo', both)).status, 200)
  assert.deepEqual(await varsOf('solo'), { [`${LONG}_ONE`]: 'one', [`${LONG}_TWO`]: 'two', [`${LONG}_two`]: 'cased' })
  assert.equal((await save('solo', [secret(`${LONG}_TWO`)])).status, 200)
  assert.deepEqual(await varsOf('solo'), { [`${LONG}_TWO`]: 'two' })

  assert.equal((await save(FRONT, [secret('API_KEY', { value: 'front-again' })])).status, 200)
  assert.equal((await api('DELETE', '/api/catalogue', { id: FRONT })).status, 200)
  assert.equal(await valueOf(FRONT, 'API_KEY'), '')
  assert.equal(await valueOf(BACK, 'API_KEY'), 'back-value')
})

test('a shared value is not handed to the one left when the other has gone', async () => {
  // As the next start of Outpost does it, with one variable left that used the old name.
  await moveSecrets(oldEnvSlots([repo(FRONT, [secret('API_KEY')])]))
  assert.equal(await valueOf(FRONT, 'API_KEY'), '')
  assert.equal(await tokenValue(oldEnvSecretName(BACK, 'API_KEY')), 'not-a-real-shared')
})

test('a locked entry’s old name asks for the password too', async () => {
  const name = oldEnvSecretName(BACK, 'API_KEY')
  assert.equal((await api('POST', '/api/secrets', { action: 'token', name, value: 'planted' })).status, 403)
  assert.equal((await api('DELETE', '/api/secrets', { name })).status, 403)
})

test('an export made before: each reference goes to its variable’s slot, a shared one to none', async () => {
  const ref = (key) => ({ provider: 'infisical', project: 'p1', environment: 'prod', path: '/', key })
  const named = (name, key) => ({ name, ref: ref(key), projectName: 'outpost' })
  const repos = [repo(BACK, [secret('API_KEY', { locked: true }), secret('BACK_ONLY')]), repo(FRONT, [secret('API_KEY')]), repo('solo', [secret(`${LONG}_TWO`)])]
  const file = { catalogue: { repos }, references: [named(oldEnvSecretName(BACK, 'API_KEY'), 'SHARED'), named(oldEnvSecretName('solo', `${LONG}_TWO`), 'LONG')] }
  const res = await api('POST', '/api/setup/import', file)
  assert.equal(res.status, 200, res.error)
  assert.match(res.warning, new RegExp(`two variables having been stored as one: ${oldEnvSecretName(BACK, 'API_KEY')}\\.`))
  assert.deepEqual((await listRefs()).map((r) => [r.name, r.ref.key]), [[envSecretName('solo', `${LONG}_TWO`), 'LONG']])
  // The locked variable keeps the value typed for it.
  assert.equal(await valueOf(BACK, 'API_KEY'), 'back-value')

  // An old name that would point a locked variable elsewhere asks first.
  const moved = { catalogue: { repos: [repos[0]] }, references: [named(oldEnvSecretName(BACK, 'API_KEY'), 'ELSEWHERE')] }
  const refused = await api('POST', '/api/setup/import', moved)
  assert.equal(refused.status, 403)
  assert.match(refused.error, /locked variable \(API_KEY\)/)
  assert.equal(await valueOf(BACK, 'API_KEY'), 'back-value')
})
