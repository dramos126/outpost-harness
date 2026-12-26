// A secret held by a provider (docs/modules/setup.md, *References*): an entry that says where in
// Infisical its value is, read at the moment of use, held for a minute, served while Infisical does
// not answer, after a restart from an encrypted copy on disk, and never once it says gone or
// refused. A local server stands in for Infisical.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-providers-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS', 'UPLOADS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
process.env.OUTPOST_AUTH = path.join(tmp, 'auth.json')
fs.mkdirSync(process.env.HOME)
fs.mkdirSync(process.env.OUTPOST_DATA)

// ── the fake Infisical ────────────────────────────────────────────────────────────────

const VALUE = 'not-a-real-value-first'
const CHANGED = 'not-a-real-value-second'

let asked = [] // every request that reached it
let folders = {} // `project path` → { secrets: { KEY: value }, imports: [{ … }] }
let clientSecret = ''
let tokens = new Set()
let answer = null // replaces the usual answer: (req, res) => {}
let made = 0

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}
const sorry = (res, status) => json(res, status, { statusCode: status, message: 'no', error: 'No' })
const rows = (secrets, hidden, unseen = []) =>
  Object.entries(secrets).map(([secretKey, v]) => {
    const kept = hidden || unseen.includes(secretKey)
    return { secretKey, secretValue: kept ? '<hidden-by-infisical>' : v, secretValueHidden: kept }
  })

const infisical = http.createServer((req, res) => {
  let body = ''
  req.setEncoding('utf8')
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    const url = new URL(req.url, 'http://x')
    const q = Object.fromEntries(url.searchParams)
    asked.push({ method: req.method, path: url.pathname, query: q, auth: req.headers.authorization || '', body })
    if (answer) return answer(req, res, url.pathname, body)
    if (url.pathname === '/api/v1/auth/universal-auth/login') {
      if (JSON.parse(body).clientSecret !== clientSecret) return sorry(res, 401)
      const accessToken = `access-token-${++made}`
      tokens.add(accessToken)
      return json(res, 200, { accessToken, expiresIn: 7200, tokenType: 'Bearer' })
    }
    if (!tokens.has((req.headers.authorization || '').replace('Bearer ', ''))) return sorry(res, 401)
    if (url.pathname === '/api/v1/projects') return json(res, 200, { projects: [{ id: 'p1', name: 'outpost' }, { id: 'p2', name: 'shared' }] })
    const folder = folders[`${q.projectId} ${q.secretPath}`]
    if (!folder) return sorry(res, 404)
    if (folder.refused) return sorry(res, 403)
    const hidden = q.viewSecretValue === 'false' || Boolean(folder.hidden)
    json(res, 200, { secrets: rows(folder.secrets, hidden, folder.unseen), imports: (folder.imports || []).map((s) => ({ secrets: rows(s, hidden) })) })
  })
})
await new Promise((r) => infisical.listen(0, '127.0.0.1', r))
const URL_ = `http://127.0.0.1:${infisical.address().port}`

/** Everything logged and thrown, for no value being in any of it. */
let said = ''
for (const k of ['log', 'warn', 'error']) console[k] = (...a) => (said += `${a.join(' ')}\n`)

const store = await import('../server/secrets/index.mjs')
const { ProviderError, addAppKey, addProviderLogin, addRef, addToken, gitEnvFor, listSecrets, providerLogin, removeSecret, secretKind, tokenFor, tokenValue } = store
const { LOGIN, keys, names, picked, projects, test: testInfisical } = await import('../server/secrets/infisical.mjs')
const { readSettings, writeSettings } = await import('../server/config.mjs')
const { apiMiddleware } = await import('../server/api.mjs')

after(() => {
  infisical.close()
  infisical.closeAllConnections()
  fs.rmSync(tmp, { recursive: true, force: true })
})

const settings = async (infisical) => {
  const s = await readSettings()
  await writeSettings({ ...s, integrations: { ...s.integrations, infisical } })
}
const REF = { provider: 'infisical', project: 'p1', environment: 'prod', path: '/', key: 'GITHUB_TOKEN' }

let round = 0
beforeEach(async () => {
  // A login of its own for each test: what was held under another is not this one's.
  clientSecret = `not-a-real-client-secret-${++round}`
  await settings({ url: URL_, clientId: 'machine' })
  await addProviderLogin(LOGIN, clientSecret, URL_)
  await addRef('github', REF, { projectName: 'outpost' })
  folders = { 'p1 /': { secrets: { GITHUB_TOKEN: VALUE } } }
  asked = []
  answer = null
  tokens = new Set()
})

/** Time that moves only when told to, for the minute a folder is held. */
const clock = (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  return () => t.mock.timers.tick(61_000)
}

const reads = () => asked.filter((r) => r.path === '/api/v4/secrets')
const logins = () => asked.filter((r) => r.path.endsWith('/login'))

const throws = async (work, reason) => {
  await assert.rejects(work, (err) => {
    said += `${err.message}\n${err.stack}\n${JSON.stringify(err)}\n${err.cause || ''}\n`
    assert.ok(err instanceof ProviderError, err.stack)
    assert.equal(err.reason, reason, err.message)
    return true
  })
}

/** Every way Infisical can fail to answer, a proxy's own 404 and 401 among them. */
const DOWN = {
  'a 503': (req, res) => sorry(res, 503),
  'a 500 that echoes what was sent': (req, res, at, body) => json(res, 500, { statusCode: 500, message: `${req.headers.authorization} ${body}` }),
  'a rate limit': (req, res) => sorry(res, 429),
  'a hung-up connection': (req) => req.socket.destroy(),
  'a proxy’s 404': (req, res) => (res.writeHead(404), res.end('404 page not found')),
  'a proxy’s 401': (req, res) => (res.writeHead(401), res.end('Unauthorized')),
  'a page that is not Infisical': (req, res) => (res.writeHead(200), res.end(`<html>Log in ${VALUE}</html>`)),
}

// ── reading ───────────────────────────────────────────────────────────────────────────

test('a reference is read, by every reader of a token, and nothing of the value is kept', async () => {
  assert.equal(await tokenValue('github'), VALUE)
  assert.equal((await gitEnvFor('github', 'https://github.com/a/b')).OUTPOST_GIT_TOKEN, VALUE)
  assert.equal(await secretKind('github'), 'token')
  const entry = (await listSecrets()).find((s) => s.name === 'github')
  assert.equal(entry.hint, 'outpost › GITHUB_TOKEN')
  assert.ok(!fs.readFileSync(path.join(process.env.OUTPOST_SECRETS, 'index.json'), 'utf8').includes(VALUE))
  const [login] = logins()
  assert.deepEqual(JSON.parse(login.body), { clientId: 'machine', clientSecret })
  assert.deepEqual(reads()[0].query, { projectId: 'p1', environment: 'prod', secretPath: '/', viewSecretValue: 'true', expandSecretReferences: 'true', includeImports: 'true' })
})

test('a reference bound to a server is read for that server only', async () => {
  await addRef('ha', REF, { projectName: 'outpost', server: 'https://ha.example.com' })
  assert.equal(await tokenFor('ha', 'https://elsewhere.example.com'), '')
  assert.equal(await tokenFor('ha', ''), '')
  assert.equal(asked.length, 0, 'nothing is asked for a server it was not saved for')
  assert.equal(await tokenFor('ha', 'https://ha.example.com'), VALUE)
})

test('a plain token is as before, and asks nobody', async () => {
  await addToken('plain', ' typed-in ', { server: 'https://x.example.com' })
  assert.equal(await tokenValue('plain'), 'typed-in')
  assert.equal(await tokenFor('plain', 'https://x.example.com'), 'typed-in')
  assert.equal(await tokenValue('nothing'), '')
  assert.equal((await listSecrets()).find((s) => s.name === 'plain').hint, '…d-in')
  assert.equal(asked.length, 0)
})

test('pasting over a reference replaces it, and a reference takes the place of nothing but a token', async () => {
  await addToken('github', 'typed-in')
  assert.equal(await tokenValue('github'), 'typed-in')
  await addAppKey('deploy', 'not-a-real-app-key')
  await assert.rejects(addRef('deploy', REF), /already exists/)
  await assert.rejects(addRef(LOGIN, REF), /already exists/)
  await assert.rejects(addRef('x', { ...REF, provider: 'constructor' }), /not a provider/)
  await assert.rejects(addRef('x', { ...REF, key: '' }), /needs a project/)
  await assert.rejects(addRef('x', { ...REF, path: 'a' }), /starts with/)
  await removeSecret('deploy')
})

test('a changed value is seen after a minute, on the same sign-in', async (t) => {
  const minute = clock(t)
  assert.equal(await tokenValue('github'), VALUE)
  folders['p1 /'].secrets.GITHUB_TOKEN = CHANGED
  assert.equal(await tokenValue('github'), VALUE)
  assert.equal(reads().length, 1)
  minute()
  assert.equal(await tokenValue('github'), CHANGED)
  assert.equal(logins().length, 1)
})

test('readers at once make one request, of the folder whole', async () => {
  folders['p1 /'].secrets.OTHER = 'not-a-real-value-other'
  await addRef('other', { ...REF, key: 'OTHER' })
  assert.deepEqual(await Promise.all([tokenValue('github'), tokenValue('github'), tokenValue('other')]), [VALUE, VALUE, 'not-a-real-value-other'])
  assert.deepEqual([logins().length, reads().length], [1, 1])
})

test('a key that comes by an import is read, the folder’s own winning over it', async () => {
  folders['p1 /'] = { secrets: { GITHUB_TOKEN: VALUE }, imports: [{ GITHUB_TOKEN: 'imported', SHARED: 'first' }, { SHARED: 'later' }] }
  await addRef('shared', { ...REF, key: 'SHARED' })
  assert.equal(await tokenValue('github'), VALUE)
  assert.equal(await tokenValue('shared'), 'later')
})

// ── when it does not answer ───────────────────────────────────────────────────────────

test('down serves the last value, and asks again a minute later', async (t) => {
  const minute = clock(t)
  assert.equal(await tokenValue('github'), VALUE)
  for (const [name, wrong] of Object.entries(DOWN)) {
    minute()
    answer = wrong
    asked = []
    assert.equal(await tokenValue('github'), VALUE, name)
    assert.ok(asked.length, name)
    const tried = asked.length
    assert.equal(await tokenValue('github'), VALUE, name)
    assert.equal(asked.length, tried, `${name}: an outage does not make every use wait`)
  }
  // A key that was not among them may have been added since: Infisical has not said it is gone.
  await addRef('new', { ...REF, key: 'NEW' })
  await throws(tokenValue('new'), 'down')
  answer = null
  folders['p1 /'].secrets.GITHUB_TOKEN = CHANGED
  minute()
  assert.equal(await tokenValue('github'), CHANGED)
})

test('down with nothing held throws, asks once a minute, and answers the same meanwhile', async (t) => {
  const minute = clock(t)
  for (const [name, wrong] of Object.entries(DOWN)) {
    minute()
    answer = wrong
    asked = []
    const first = await tokenValue('github').catch((e) => e)
    assert.equal(first.reason, 'down', name)
    const tried = asked.length
    assert.ok(tried, name)
    assert.equal(await tokenValue('github').catch((e) => e), first, name)
    assert.equal(asked.length, tried, `${name}: not asked twice in a minute`)
  }
  answer = null
  await throws(tokenValue('github'), 'down')
  minute()
  assert.equal(await tokenValue('github'), VALUE)
})

test('a failure remembered stops no Test, no pick in a form and no changed login or address', async () => {
  const fails = async () => {
    answer = DOWN['a 503']
    await throws(tokenValue('github'), 'down')
    answer = null
    asked = []
    await throws(tokenValue('github'), 'down')
    assert.equal(asked.length, 0)
  }
  await fails()
  assert.equal((await testInfisical()).ok, true)
  assert.ok(asked.length)

  asked = []
  await picked({ project: 'p1', key: 'GITHUB_TOKEN' })
  assert.equal(reads().length, 1)
  // What the form read is what is held now.
  assert.equal(await tokenValue('github'), VALUE)

  clientSecret = 'not-a-real-client-secret-changed'
  await addProviderLogin(LOGIN, clientSecret, URL_)
  await fails()
  clientSecret = 'not-a-real-client-secret-changed-again'
  await addProviderLogin(LOGIN, clientSecret, URL_)
  assert.equal(await tokenValue('github'), VALUE)

  await settings({ url: URL_, clientId: 'third' })
  await fails()
  const other = URL_.replace('127.0.0.1', 'localhost')
  await settings({ url: other, clientId: 'third' })
  await addProviderLogin(LOGIN, clientSecret, other)
  assert.equal(await tokenValue('github'), VALUE)
})

test('a redirect is not followed, so the login goes nowhere else', async () => {
  const heard = []
  const other = http.createServer((req, res) => (heard.push(req.url), res.end('{}')))
  await new Promise((r) => other.listen(0, '127.0.0.1', r))
  try {
    for (const status of [301, 302, 307, 308]) {
      answer = (req, res) => (res.writeHead(status, { Location: `http://127.0.0.1:${other.address().port}${req.url}` }), res.end())
      await throws(tokenValue('github'), 'down')
    }
    assert.deepEqual(heard, [])
  } finally {
    other.close()
    other.closeAllConnections()
  }
})

// ── gone and refused ──────────────────────────────────────────────────────────────────

/** After `gone` or `refused`, an outage has nothing left to serve. */
const served = async () => {
  answer = DOWN['a 503']
  await throws(tokenValue('github'), 'down')
}

test('a key that is gone throws and is served no more', async (t) => {
  const minute = clock(t)
  assert.equal(await tokenValue('github'), VALUE)
  delete folders['p1 /'].secrets.GITHUB_TOKEN
  minute()
  await throws(tokenValue('github'), 'gone')
  minute()
  await served()
})

test('a project or folder that is gone, and a key left empty, are gone', async (t) => {
  const minute = clock(t)
  assert.equal(await tokenValue('github'), VALUE)
  folders = {}
  minute()
  await throws(tokenValue('github'), 'gone')
  await served()
  answer = null
  folders = { 'p1 /': { secrets: { GITHUB_TOKEN: '  ' } } }
  minute()
  await throws(tokenValue('github'), 'gone')
})

test('a refused login throws and takes every folder held with it', async (t) => {
  const minute = clock(t)
  folders['p2 /'] = { secrets: { GITHUB_TOKEN: CHANGED } }
  await addRef('second', { ...REF, project: 'p2' })
  assert.equal(await tokenValue('second'), CHANGED)
  assert.equal(await tokenValue('github'), VALUE)
  // The client secret revoked, and the token it got with it.
  clientSecret = 'not-a-real-other-secret'
  tokens.clear()
  minute()
  await throws(tokenValue('github'), 'refused')
  await served()
  await throws(tokenValue('second'), 'down')
})

test('a folder the login may no longer read is refused and dropped', async (t) => {
  const minute = clock(t)
  assert.equal(await tokenValue('github'), VALUE)
  folders['p1 /'].refused = true
  minute()
  await assert.rejects(tokenValue('github'), /may not read that folder or project in Infisical \(HTTP 403\)/)
  await served()
})

test('a value the login may not see is refused, never the placeholder sent for it', async () => {
  folders['p1 /'].hidden = true
  await throws(tokenValue('github'), 'refused')
})

test('a token that ran out is signed in for again, once', async (t) => {
  const minute = clock(t)
  assert.equal(await tokenValue('github'), VALUE)
  tokens.clear()
  minute()
  asked = []
  assert.equal(await tokenValue('github'), VALUE)
  assert.deepEqual([logins().length, reads().length], [1, 2])
})

// ── the login ─────────────────────────────────────────────────────────────────────────

test('the login goes only to the address it was saved for', async (t) => {
  clock(t)
  assert.equal(await tokenValue('github'), VALUE)
  asked = []
  await settings({ url: URL_.replace('127.0.0.1', 'localhost'), clientId: 'machine' })
  await throws(tokenValue('github'), 'refused')
  assert.equal(asked.length, 0)
})

test('with the login removed, or nothing set, a reference throws and nothing held is served', async () => {
  assert.equal(await tokenValue('github'), VALUE)
  await removeSecret(LOGIN)
  await throws(tokenValue('github'), 'refused')
  await addProviderLogin(LOGIN, clientSecret, URL_)
  answer = DOWN['a 503']
  await throws(tokenValue('github'), 'down')
  await settings({})
  await throws(tokenValue('github'), 'refused')
})

test('nothing that reads a token or gives git one answers for the login', async () => {
  assert.equal(await secretKind(LOGIN), 'provider-login')
  assert.equal(await tokenValue(LOGIN), '')
  assert.equal(await tokenFor(LOGIN, URL_), '')
  await assert.rejects(gitEnvFor(LOGIN, 'https://github.com/a/b'), /No secret named/)
  assert.equal(await providerLogin(LOGIN, URL_), clientSecret)
  assert.equal(await providerLogin(LOGIN, 'https://elsewhere.example.com'), '')
  assert.equal(await providerLogin('github', URL_), '')
  assert.ok(!JSON.stringify(await listSecrets()).includes(clientSecret))
  await assert.rejects(addProviderLogin(LOGIN, 'x', ''), /address/)
})

test('a provider this Outpost does not know is a throw, not nothing saved', async () => {
  const file = path.join(process.env.OUTPOST_SECRETS, 'index.json')
  const index = JSON.parse(fs.readFileSync(file, 'utf8'))
  index.entries.github.ref.provider = 'openbao'
  fs.writeFileSync(file, JSON.stringify(index))
  await throws(tokenValue('github'), 'gone')
})

// ── what Settings asks ────────────────────────────────────────────────────────────────

test('projects and key names are listed, without a value', async () => {
  assert.deepEqual(await projects(), [{ id: 'p1', name: 'outpost' }, { id: 'p2', name: 'shared' }])
  folders['p1 /'] = { secrets: { B: VALUE, A: CHANGED }, imports: [{ C: VALUE }] }
  assert.deepEqual(await names({ project: 'p1' }), ['A', 'B', 'C'])
  assert.equal(reads().at(-1).query.viewSecretValue, 'false')
  assert.equal(reads().at(-1).query.environment, 'prod')
})

test('Test signs in again and names the projects, or says why not, and keeps what is held', async (t) => {
  const minute = clock(t)
  assert.equal(await tokenValue('github'), VALUE)
  assert.deepEqual(await testInfisical(), { ok: true, projects: ['outpost', 'shared'] })
  assert.equal(logins().length, 2)
  answer = DOWN['a 503']
  const failed = await testInfisical()
  said += failed.error
  assert.equal(failed.ok, false)
  assert.match(failed.error, /does not answer \(HTTP 503\)/)
  minute()
  assert.equal(await tokenValue('github'), VALUE)
})

test('the settings keep the address, environment and client id, `prod` by default', async () => {
  await settings({ url: ' https://infisical.example.com// ', clientId: ' machine ', clientSecret: 'never', other: 1 })
  assert.deepEqual((await readSettings()).integrations.infisical, { url: 'https://infisical.example.com', environment: 'prod', clientId: 'machine' })
  await settings({ url: URL_, clientId: 'machine', environment: 'staging' })
  assert.equal((await readSettings()).integrations.infisical.environment, 'staging')
  // The page's older whole-object save says nothing of Infisical, and leaves it.
  const req = Readable.from([Buffer.from(JSON.stringify({ github: { secret: '' } }))])
  Object.assign(req, { method: 'PUT', url: '/api/integrations', headers: { host: '127.0.0.1:5274', origin: 'http://127.0.0.1:5274', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } })
  const res = { headersSent: false, on() {}, once() {}, setHeader() {}, writeHead(status) { this.status = status }, end() {} }
  await apiMiddleware(req, res, null)
  assert.equal(res.status, 200)
  assert.equal((await readSettings()).integrations.infisical.environment, 'staging')
})

// ── the copy on disk ──────────────────────────────────────────────────────────────────

const COPY = path.join(process.env.OUTPOST_SECRETS, '.provider-cache.json')
const OTHER = 'not-a-real-value-other'
const ROOT = path.resolve(import.meta.dirname, '..')

/** `tokenValue` in a process of its own, as after a restart: nothing in memory. A throw is `!reason`. */
const restarted = async (...names) => {
  const code = `
    const { tokenValue } = await import('./server/secrets/index.mjs')
    const out = []
    for (const name of ${JSON.stringify(names.length ? names : ['github'])}) out.push(await tokenValue(name).catch((e) => '!' + (e.reason || e.message)))
    process.stdout.write(JSON.stringify(out))`
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, timeout: 30000 })
  said += stderr
  const out = JSON.parse(stdout)
  return names.length ? out : out[0]
}

/** A restart with Infisical down. */
const afterOutage = (...names) => {
  answer = DOWN['a 503']
  return restarted(...names)
}

/** `github` and `other`, the only refs there are, both read and so both in the copy; and a key none names. */
const two = async () => {
  for (const s of await listSecrets()) if (s.name !== LOGIN) await removeSecret(s.name)
  await addRef('github', REF, { projectName: 'outpost' })
  await addRef('other', { ...REF, key: 'OTHER' })
  folders = { 'p1 /': { secrets: { GITHUB_TOKEN: VALUE, OTHER, UNNAMED: 'not-a-real-value-unnamed' } } }
  assert.equal(await tokenValue('github'), VALUE)
}
const copied = () => (fs.existsSync(COPY) ? Object.keys(JSON.parse(fs.readFileSync(COPY, 'utf8')).values).map((id) => JSON.parse(id).at(-1)).sort() : [])

test('a restart while Infisical is down answers from the copy, and does not ask at every use', async () => {
  await two()
  asked = []
  assert.deepEqual(await afterOutage('github', 'other', 'github'), [VALUE, OTHER, VALUE])
  assert.equal(logins().length, 1)
  // A key the copy never had may well be there: Infisical has said nothing of it.
  await addRef('new', { ...REF, key: 'NEW' })
  assert.deepEqual(await restarted('new'), ['!down'])
})

test('the copy holds what entries name and no value in the clear, and is 0600', async () => {
  await two()
  assert.deepEqual(copied(), ['GITHUB_TOKEN', 'OTHER'])
  const text = fs.readFileSync(COPY, 'utf8')
  for (const secret of [VALUE, OTHER, 'not-a-real-value', clientSecret]) {
    for (const as of ['utf8', 'base64', 'hex']) assert.ok(!text.includes(Buffer.from(secret).toString(as).replace(/=+$/, '')), as)
  }
  assert.equal(fs.statSync(COPY).mode & 0o777, 0o600)
})

test('the copy is written only when a value changed, and with new nonces', async (t) => {
  const minute = clock(t)
  await two()
  const before = fs.readFileSync(COPY, 'utf8')
  fs.chmodSync(COPY, 0o644)
  minute()
  assert.equal(await tokenValue('github'), VALUE)
  assert.equal(fs.readFileSync(COPY, 'utf8'), before)
  folders['p1 /'].secrets.GITHUB_TOKEN = CHANGED
  minute()
  assert.equal(await tokenValue('github'), CHANGED)
  const nonces = (text) => Object.values(JSON.parse(text).values).map((v) => v.nonce)
  const after = fs.readFileSync(COPY, 'utf8')
  assert.equal(new Set([...nonces(before), ...nonces(after)]).size, 4)
  assert.equal(fs.statSync(COPY).mode & 0o777, 0o600)
  assert.equal(await afterOutage(), CHANGED)
})

test('two folders read at once are both in the copy', async () => {
  await two()
  await addRef('shared', { ...REF, project: 'p2' })
  folders['p2 /'] = { secrets: { GITHUB_TOKEN: CHANGED } }
  fs.rmSync(COPY)
  await Promise.all([tokenValue('github'), tokenValue('shared')])
  assert.deepEqual(await afterOutage('github', 'shared', 'other'), [VALUE, CHANGED, OTHER])
})

test('under another login the copy is no copy', async () => {
  await two()
  const held = clientSecret
  await addProviderLogin(LOGIN, 'not-a-real-other-secret', URL_)
  assert.equal(await afterOutage(), '!down')
  await addProviderLogin(LOGIN, held, URL_)
  await settings({ url: URL_, clientId: 'another-machine' })
  assert.equal(await restarted(), '!down')
  await settings({ url: URL_, clientId: 'machine' })
  assert.equal(await restarted(), VALUE)
})

test('a changed byte, a tag cut short, swapped values or a broken file are each no copy', async () => {
  await two()
  const good = fs.readFileSync(COPY, 'utf8')
  const changed = (change) => {
    const body = JSON.parse(good)
    const [a, b] = Object.keys(body.values).sort()
    change(body, body.values[a], a, b)
    return JSON.stringify(body)
  }
  const flip = (text) => {
    const bytes = Buffer.from(text, 'base64')
    bytes[0] ^= 1
    return bytes.toString('base64')
  }
  const broken = {
    'a byte of a value': changed((body, v) => (v.data = flip(v.data))),
    'a byte of a nonce': changed((body, v) => (v.nonce = flip(v.nonce))),
    'a byte of a tag': changed((body, v) => (v.tag = flip(v.tag))),
    'a byte of the salt': changed((body) => (body.salt = flip(body.salt))),
    'a tag cut short': changed((body, v) => (v.tag = Buffer.from(v.tag, 'base64').subarray(0, 4).toString('base64'))),
    'values swapped': changed((body, v, a, b) => ([body.values[a], body.values[b]] = [body.values[b], v])),
    'half a file': good.slice(0, good.length / 2),
    'not an object': 'null',
    'nothing in it': '{}',
  }
  answer = DOWN['a 503']
  for (const [name, text] of Object.entries(broken)) {
    fs.writeFileSync(COPY, text)
    assert.deepEqual(await restarted('github', 'other'), ['!down', '!down'], name)
  }
  fs.writeFileSync(COPY, good)
  assert.equal(await restarted(), VALUE)
  // And one that answers writes over it.
  fs.writeFileSync(COPY, broken['half a file'])
  answer = null
  assert.equal(await restarted(), VALUE)
  assert.equal(await afterOutage(), VALUE)
})

test('a copy that cannot be read or written stops nothing', async () => {
  await two()
  fs.rmSync(COPY)
  fs.mkdirSync(COPY)
  try {
    assert.equal(await restarted(), VALUE)
    assert.equal(await afterOutage(), '!down')
    await removeSecret('other')
  } finally {
    fs.rmSync(COPY, { recursive: true, force: true })
    fs.rmSync(`${COPY}.tmp`, { force: true })
  }
})

test('a key that is gone leaves the copy, read or not', async (t) => {
  const minute = clock(t)
  await two()
  delete folders['p1 /'].secrets.OTHER
  minute()
  assert.equal(await tokenValue('github'), VALUE)
  assert.deepEqual(copied(), ['GITHUB_TOKEN'])
  folders['p1 /'].secrets.GITHUB_TOKEN = ''
  minute()
  await throws(tokenValue('github'), 'gone')
  assert.ok(!fs.existsSync(COPY))
  folders['p1 /'].secrets.GITHUB_TOKEN = VALUE
  minute()
  assert.equal(await tokenValue('github'), VALUE)
  folders = {}
  minute()
  await throws(tokenValue('github'), 'gone')
  assert.equal(await afterOutage(), '!down')
})

test('an entry removed, typed over or pointed elsewhere leaves the copy', async () => {
  await two()
  await removeSecret('other')
  assert.deepEqual(copied(), ['GITHUB_TOKEN'])
  assert.equal(await afterOutage(), VALUE)
  answer = null
  await addRef('github', { ...REF, key: 'OTHER' })
  assert.ok(!fs.existsSync(COPY))
  await two()
  await addToken('other', 'typed-in')
  assert.deepEqual(copied(), ['GITHUB_TOKEN'])
  await addToken('github', 'typed-in')
  assert.ok(!fs.existsSync(COPY))
})

/** `github` and `other` in `/`, `shared` in another project's folder, all three in the copy. */
const twoFolders = async () => {
  await two()
  await addRef('shared', { ...REF, project: 'p2', key: 'SHARED' })
  folders['p2 /'] = { secrets: { SHARED: CHANGED } }
  assert.equal(await tokenValue('shared'), CHANGED)
  assert.deepEqual(copied(), ['GITHUB_TOKEN', 'OTHER', 'SHARED'])
}

test('a refused folder takes its own values from memory and the copy, and no other’s', async (t) => {
  const minute = clock(t)
  await twoFolders()
  folders['p1 /'].refused = true
  minute()
  await throws(tokenValue('github'), 'refused')
  assert.deepEqual(copied(), ['SHARED'])
  assert.deepEqual(await afterOutage('shared', 'github', 'other'), [CHANGED, '!down', '!down'])
  // Nor from memory, without a restart.
  await throws(tokenValue('other'), 'down')
})

test('a value the login may not see drops that one key', async (t) => {
  const minute = clock(t)
  await twoFolders()
  // As Infisical sends one: the row is there, its value not.
  folders['p1 /'].unseen = ['OTHER']
  minute()
  await throws(tokenValue('other'), 'refused')
  assert.deepEqual(copied(), ['GITHUB_TOKEN', 'SHARED'])
  assert.deepEqual(await afterOutage('github', 'shared', 'other'), [VALUE, CHANGED, '!down'])
})

test('a key picked in a form that is refused costs what a read of it would', async () => {
  await twoFolders()
  folders['p1 /'].unseen = ['OTHER']
  await throws(picked({ project: 'p1', key: 'OTHER' }), 'refused')
  assert.deepEqual(copied(), ['GITHUB_TOKEN', 'SHARED'])
  folders['p1 /'].refused = true
  await throws(picked({ project: 'p1', key: 'GITHUB_TOKEN' }), 'refused')
  assert.deepEqual(copied(), ['SHARED'])
})

test('a token signed in for and then not taken is the login refused, and leaves no copy', async (t) => {
  const minute = clock(t)
  await twoFolders()
  answer = (req, res, at) => (at.endsWith('/login') ? json(res, 200, { accessToken: 'another', expiresIn: 7200 }) : sorry(res, 401))
  minute()
  await assert.rejects(tokenValue('github'), /refused the login \(HTTP 401\)/)
  assert.ok(!fs.existsSync(COPY))
  answer = DOWN['a 503']
  await throws(tokenValue('shared'), 'down')
})

test('a folder the list of keys may not read is left out of it', async () => {
  answer = (req, res, at) => {
    if (at.endsWith('/login')) return json(res, 200, { accessToken: 'another', expiresIn: 7200 })
    if (at === '/api/v2/folders') return json(res, 200, { folders: [{ relativePath: '/kept' }] })
    return new URL(req.url, 'http://x').searchParams.get('secretPath') === '/' ? sorry(res, 403) : json(res, 200, { secrets: [{ secretKey: 'A' }] })
  }
  assert.deepEqual(await keys({ project: 'p1' }), [{ path: '/kept', key: 'A' }])
})

test('a refused login, nothing set up or the login removed deletes the copy', async (t) => {
  const minute = clock(t)
  const refusals = {
    'the client secret revoked': () => ((clientSecret = 'not-a-real-revoked-secret'), tokens.clear()),
    'nothing set up': () => settings({}),
  }
  for (const [name, refuse] of Object.entries(refusals)) {
    const held = clientSecret
    await two()
    assert.ok(fs.existsSync(COPY), name)
    await refuse()
    minute()
    await throws(tokenValue('github'), 'refused')
    assert.ok(!fs.existsSync(COPY), name)
    clientSecret = held
    answer = null
    await settings({ url: URL_, clientId: 'machine' })
    minute()
  }
  await two()
  await testInfisical()
  assert.ok(fs.existsSync(COPY))
  await removeSecret(LOGIN)
  assert.ok(!fs.existsSync(COPY), 'at once, before anything is read')
})

test('no error and no log holds a value, the client secret or an access token', () => {
  assert.match(said, /does not answer/)
  for (const secret of [VALUE, CHANGED, 'not-a-real-client-secret', 'access-token-', 'not-a-real-value']) assert.ok(!said.includes(secret), secret)
})
