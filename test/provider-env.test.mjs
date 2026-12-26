// A repo's secret variable read from a provider (docs/modules/workspaces-data.md, *Environment*):
// the `ref` is kept in the store and not the catalogue, a chat's `.env.local` gets the value, and a
// locked one is pointed somewhere else only with the password. A local server stands in for
// Infisical.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-provider-env-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS', 'UPLOADS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
process.env.OUTPOST_AUTH = path.join(tmp, 'auth.json')
process.env.OUTPOST_TOKEN = 'provider-env-test-token'
fs.mkdirSync(process.env.HOME)
fs.mkdirSync(process.env.OUTPOST_DATA)

const FIRST = 'not-a-real-value-first'
const OTHER = 'not-a-real-value-other'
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
    json({ secrets: Object.entries({ APP_KEY: FIRST, OTHER_KEY: OTHER }).map(([secretKey, secretValue]) => ({ secretKey, secretValue })) })
  })
})
await new Promise((r) => infisical.listen(0, '127.0.0.1', r))
const URL_ = `http://127.0.0.1:${infisical.address().port}`
console.warn = () => {}

const { setPassword } = await import('../server/credentials.mjs')
const { apiMiddleware } = await import('../server/api.mjs')
const { addProviderLogin, listSecrets, tokenValue } = await import('../server/secrets/index.mjs')
const { LOGIN } = await import('../server/secrets/infisical.mjs')
const { readSettings, writeSettings } = await import('../server/config.mjs')
const { envSecretName, listRepos } = await import('../server/workspaces/catalogue.mjs')

after(() => {
  infisical.close()
  infisical.closeAllConnections()
  fs.rmSync(tmp, { recursive: true, force: true })
})

await setPassword('owner', 'correct horse')
await addProviderLogin(LOGIN, 'not-a-real-client-secret', URL_)
{
  const s = await readSettings()
  await writeSettings({ ...s, integrations: { ...s.integrations, infisical: { url: URL_, environment: 'prod', clientId: 'machine' } } })
}

// A ready chat with a checkout of the repo, on disk before the roster is first read.
const checkout = path.join(process.env.OUTPOST_WORKSPACES, 'bbbb0001', 'app')
fs.mkdirSync(checkout, { recursive: true })
fs.writeFileSync(path.join(checkout, '..', 'workspace.json'), JSON.stringify({ id: 'bbbb0001', name: 'chat', status: 'ready', repos: [{ id: 'app', name: 'app', path: checkout }], primary: checkout }))
const envLocal = () => fs.readFileSync(path.join(checkout, '.env.local'), 'utf8')

/** Every body the server answered, to be searched for a value. */
let answered = ''
async function api(method, url, body) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  const headers = { host: '127.0.0.1:5274', origin: 'http://127.0.0.1:5274', 'content-type': 'application/json', authorization: `Bearer ${process.env.OUTPOST_TOKEN}` }
  Object.assign(req, { method, url, headers, socket: { remoteAddress: '127.0.0.1' } })
  const res = { headersSent: false, on() {}, once() {}, setHeader() {}, writeHead(status) { this.status = status }, end(text) { this.body = text } }
  await apiMiddleware(req, res, null)
  answered += res.body
  return { status: res.status, ...JSON.parse(res.body) }
}

const REPO = { name: 'app', url: 'https://example.invalid/owner/app.git' }
const save = (env, extra) => api('PUT', '/api/catalogue', { ...REPO, env, ...extra })
const pick = (key) => ({ provider: 'infisical', project: 'p1', path: '/', key })
const STORE = envSecretName('app', 'APP_KEY')
const entry = async () => (await listSecrets()).find((s) => s.name === STORE)
const row = (more) => ({ name: 'APP_KEY', secret: true, locked: false, ...more })

test('a variable picked from the provider reaches a chat’s .env.local, the reference kept in the store alone', async () => {
  const saved = await save([row({ ref: pick('APP_KEY') })])
  assert.equal(saved.status, 200)
  assert.match(envLocal(), new RegExp(`^APP_KEY=${FIRST}$`, 'm'))
  assert.deepEqual((await entry()).ref, { ...pick('APP_KEY'), environment: 'prod' })
  assert.deepEqual((await listRepos())[0].env, [{ name: 'APP_KEY', value: '', secret: true, locked: false }])
  const [drawn] = saved.repo.env
  assert.deepEqual([drawn.ref.key, drawn.hint, drawn.value], ['APP_KEY', 'outpost › APP_KEY', ''])
  // A Save that sends neither a value nor a reference keeps it.
  assert.equal((await save([row()])).status, 200)
  assert.equal((await entry()).ref.key, 'APP_KEY')
  assert.doesNotMatch(answered, /not-a-real/)
})

test('a key that cannot be read saves nothing, the typed values beside it too', async () => {
  const res = await save([{ name: 'TYPED', value: 'typed-in', secret: true }, row({ ref: pick('MISSING') })])
  assert.equal(res.status, 400)
  assert.match(res.error, /^APP_KEY: Infisical has no MISSING/)
  assert.equal(await tokenValue(envSecretName('app', 'TYPED')), '')
  assert.equal((await entry()).ref.key, 'APP_KEY')
})

test('a locked variable is pointed somewhere else, or typed over, only with the password', async () => {
  // Locking it asks nothing.
  assert.equal((await save([row({ locked: true })])).status, 200)
  const before = JSON.stringify([await listRepos(), await entry(), envLocal()])
  const changes = [row({ locked: true, ref: pick('OTHER_KEY') }), row({ locked: true, value: 'typed-over' })]
  for (const change of changes) {
    for (const password of [undefined, 'wrong horse']) {
      assert.equal((await save([change], { password })).status, 403)
    }
    const imported = await api('POST', '/api/setup/import', { catalogue: { repos: [{ ...REPO, id: 'app', env: [change] }] } })
    assert.equal(imported.status, 403)
  }
  assert.equal(JSON.stringify([await listRepos(), await entry(), envLocal()]), before)

  assert.equal((await save([changes[0]], { password: 'correct horse' })).status, 200)
  assert.equal((await entry()).ref.key, 'OTHER_KEY')
  assert.match(envLocal(), new RegExp(`^APP_KEY=${OTHER}$`, 'm'))
  assert.equal((await save([changes[1]], { password: 'correct horse' })).status, 200)
  assert.equal((await entry()).ref, undefined)
  assert.equal(await tokenValue(STORE), 'typed-over')
})

test('removing the variable removes its reference', async () => {
  assert.equal((await save([row({ locked: true, ref: pick('APP_KEY') })], { password: 'correct horse' })).status, 200)
  assert.equal((await save([])).status, 403)
  assert.equal((await entry()).ref.key, 'APP_KEY')
  assert.equal((await save([], { password: 'correct horse' })).status, 200)
  assert.equal(await entry(), undefined)
  assert.doesNotMatch(envLocal(), /APP_KEY/)
})

// ── the page ──────────────────────────────────────────────────────────────────────────

const { methods } = await import('../src/ui/settings/catalogue.js')
const { providerChoice } = await import('../src/ui/settings/provider.js')

const SET_UP = { infisical: { configured: true, environment: 'prod' } }

/** A secret variable's row as drawn from `drawn`, as far as the Save and the re-read need one. */
function drawnRow(drawn, { name = drawn.name, typed = '', environment = 'prod' } = {}) {
  const listeners = {}
  const box = { innerHTML: '', addEventListener: (type, fn) => (listeners[type] = fn) }
  const inputs = { envName: { value: name }, envSecret: { checked: true }, envValue: { value: typed }, envLocked: { checked: drawn.locked } }
  const row = { envDrawn: drawn, inputs, querySelector: (sel) => inputs[sel.match(/name=(\w+)/)[1]] }
  row.envChoice = providerChoice(box, inputs.envValue)
  row.envChoice.draw({ providers: [{ id: 'infisical', name: 'Infisical', environment }], saved: drawn.ref ? { ref: drawn.ref, hint: drawn.hint } : {} })
  row.press = (provider) => listeners.click({ target: { closest: () => ({ dataset: { provider } }) } })
  row.choose = (pick, value) => listeners.change({ target: { dataset: { pick }, value } })
  return row
}
const view = (rows, extra) => ({ ...methods, el: { querySelectorAll: () => rows }, integrations: SET_UP, ...extra })
const read = (row) => view([row]).readEnvRows()[0]

test('a renamed variable keeps the key it reads from the provider', async () => {
  const [drawn] = (await save([row({ ref: pick('APP_KEY') })])).repo.env
  assert.equal(read(drawnRow(drawn)).ref, undefined)

  const sent = read(drawnRow(drawn, { name: 'NEW_NAME' }))
  assert.deepEqual(sent.ref, pick('APP_KEY'))
  assert.equal((await save([sent])).status, 200)
  assert.match(envLocal(), new RegExp(`^NEW_NAME=${FIRST}$`, 'm'))
  assert.doesNotMatch(envLocal(), /APP_KEY/)
  assert.equal(await entry(), undefined)
  assert.equal((await save([row({ ref: pick('APP_KEY') })])).status, 200)
})

test('a rename in case only moves the key to the new name’s slot, as any rename does', async () => {
  const [drawn] = (await save([row()])).repo.env
  const sent = read(drawnRow(drawn, { name: 'app_key' }))
  assert.equal((await save([sent])).status, 200)
  assert.equal(await entry(), undefined)
  assert.match(envLocal(), new RegExp(`^app_key=${FIRST}$`, 'm'))
  assert.equal((await save([row({ ref: pick('APP_KEY') })])).status, 200)
})

test('a rename that would lose the key, or move its environment, stops the Save', async () => {
  const [drawn] = (await save([row()])).repo.env
  assert.throws(() => read(drawnRow(drawn, { name: 'NEW_NAME', environment: 'staging' })), /^Error: NEW_NAME: The key saved is read from prod.*staging/)
  const entered = drawnRow(drawn, { name: 'NEW_NAME' })
  entered.press('')
  assert.throws(() => read(entered), /^Error: NEW_NAME: Renaming it would drop the key/)
  // Under its own name an empty box keeps it, as ever.
  const kept = drawnRow(drawn, { environment: 'staging' })
  assert.deepEqual(read(kept), { name: 'APP_KEY', secret: true, locked: false })
})

test('Repos opened again draws what Keys and tokens left, and the same key can be picked', async (t) => {
  const [drawn] = (await save([row()])).repo.env
  const open = drawnRow(drawn)
  open.inputs.envValue.placeholder = 'read from a provider — type to replace'
  assert.equal((await api('DELETE', '/api/secrets', { name: STORE })).status, 200)
  const { repos } = await api('GET', '/api/catalogue')
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url === '/api/catalogue') return Response.json({ repos })
    throw new Error('no lists here')
  })
  const page = view([open], { editing: 'app', catalogue: [], onCatalogue: (r) => (page.catalogue = r) })
  await page.refreshEnvSaved()
  assert.deepEqual([open.envDrawn.ref, open.envDrawn.hint], [undefined, ''])
  assert.equal(open.inputs.envValue.placeholder, 'not set yet — left out of .env.local until it is')
  assert.equal(open.inputs.envValue.hidden, false)

  open.press('infisical')
  open.choose('project', 'p1')
  open.choose('key', JSON.stringify(['/', 'APP_KEY']))
  assert.deepEqual(read(open).ref, pick('APP_KEY'))
})

const typedStore = (name) => tokenValue(envSecretName('app', name))
const names = async () => (await listRepos())[0].env.map((e) => e.name)
const STOPS = /^Error: NEW_NAME: Renaming it would leave it without a value — type the value again$/

test('a rename of a typed secret with the box left empty is refused, and the old name keeps its value', async () => {
  const [drawn] = (await save([row({ value: 'typed-in' })])).repo.env
  // On the page, with a provider set up and with none.
  for (const providers of [SET_UP, {}]) {
    const renamed = drawnRow(drawn, { name: 'NEW_NAME' })
    if (providers !== SET_UP) renamed.envChoice.draw({ providers: [], saved: {} })
    assert.throws(() => view([renamed], { editing: 'app' }).readEnvRows(), STOPS)
  }
  // And on the server, for any other caller, with nothing written: the value beside it too.
  const res = await save([{ name: 'BESIDE', value: 'beside', secret: true }, { name: 'NEW_NAME', secret: true, locked: false }])
  assert.equal(res.status, 400)
  assert.match(res.error, /^NEW_NAME: a secret with nothing saved needs a value/)
  assert.deepEqual(await names(), ['APP_KEY'])
  assert.equal(await typedStore('APP_KEY'), 'typed-in')
  assert.equal(await typedStore('BESIDE'), '')
  assert.equal((await save([row({ name: 'NEW_NAME', value: '' })])).status, 400)
})

test('a rename with the value typed moves it, a case-only one too, and removing it removes it', async () => {
  const [drawn] = (await save([row()])).repo.env
  assert.throws(() => view([drawnRow(drawn, { name: 'app_key' })], { editing: 'app' }).readEnvRows(), /^Error: app_key: Renaming it would leave it without a value/)

  const sent = view([drawnRow(drawn, { name: 'NEW_NAME', typed: 'typed-again' })], { editing: 'app' }).readEnvRows()
  assert.equal((await save(sent)).status, 200)
  assert.equal(await typedStore('NEW_NAME'), 'typed-again')
  assert.equal(await typedStore('APP_KEY'), '')

  assert.equal((await save([])).status, 200)
  assert.equal(await typedStore('NEW_NAME'), '')
})

test('long names that differ only at the end are two values, so a rename between them is one', async () => {
  const long = 'A_VERY_LONG_VARIABLE_NAME'
  const [drawn] = (await save([row({ name: `${long}_ONE`, value: 'typed-long' })])).repo.env
  assert.throws(() => view([drawnRow(drawn, { name: `${long}_TWO` })], { editing: 'app' }).readEnvRows(), /Renaming it would leave it without a value/)
  assert.equal((await save([{ name: `${long}_TWO`, secret: true, locked: false }])).status, 400)
  assert.equal(await typedStore(`${long}_ONE`), 'typed-long')
  assert.equal((await save([])).status, 200)
})

test('a locked secret is renamed with the password, and not with an empty box even then', async () => {
  assert.equal((await save([row({ value: 'typed-in', locked: true })])).status, 200)
  const moved = [row({ name: 'NEW_NAME', value: 'typed-again', locked: true })]
  assert.equal((await save(moved)).status, 403)
  assert.equal((await save([row({ name: 'NEW_NAME', locked: true })], { password: 'correct horse' })).status, 400)
  assert.equal(await typedStore('APP_KEY'), 'typed-in')
  assert.equal((await save(moved, { password: 'correct horse' })).status, 200)
  assert.equal(await typedStore('NEW_NAME'), 'typed-again')
  assert.equal((await save([], { password: 'correct horse' })).status, 200)
})

test('a secret renamed onto a plain variable’s name with no value is refused, and keeps its value', async () => {
  assert.equal((await save([row({ name: 'A', value: 'typed-a' }), { name: 'B', value: 'plain', secret: false }])).status, 200)
  const res = await save([{ name: 'B', secret: true, locked: false }])
  assert.equal(res.status, 400)
  assert.match(res.error, /^B: a secret with nothing saved needs a value/)
  assert.deepEqual(await names(), ['A', 'B'])
  assert.equal(await typedStore('A'), 'typed-a')
  assert.equal((await save([])).status, 200)
})

test('names saved for values to come still go in: an import, a rescan, a new repo, and its draft’s row renamed', async () => {
  const empty = (name) => ({ name, value: '', secret: true, locked: false })
  const imported = await api('POST', '/api/setup/import', { catalogue: { repos: [{ ...REPO, id: 'app', env: [empty('FROM_IMPORT')] }] } })
  assert.equal(imported.status, 200)
  assert.deepEqual(await names(), ['FROM_IMPORT'])
  // Saved again as it is, it is not new.
  assert.equal((await save([empty('FROM_IMPORT')])).status, 200)

  assert.equal((await api('POST', '/api/catalogue/rescan/apply', { id: 'app', envAdd: ['FROM_RESCAN'] })).status, 200)
  assert.deepEqual(await names(), ['FROM_IMPORT', 'FROM_RESCAN'])

  const draft = view([drawnRow(empty('FROM_EXAMPLE'), { name: 'RENAMED' })], { editing: '' }).readEnvRows()
  const saved = await api('PUT', '/api/catalogue', { name: 'drafted', url: 'https://example.invalid/owner/drafted.git', env: draft })
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.repo.env.map((e) => e.name), ['RENAMED'])
})
