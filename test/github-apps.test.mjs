// Outpost's GitHub Apps (docs/modules/integrations-ci.md, *GitHub Apps*): made by the manifest
// flow through the real routes, their keys in the real secret store on a temp folder, and who a
// `github` call goes out as. GitHub is a stubbed fetch; the key is made here, for this run only.
import { test, mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-apps-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
process.env.OUTPOST_NOTIFY = path.join(tmp, 'no-old-webhook.json')
process.env.OUTPOST_TOKEN = 'page-credential'
fs.mkdirSync(process.env.HOME)
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const rsa = () => generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
const { privateKey: PEM, publicKey } = rsa()
// Keys the owner makes later on an app's page, and one that is no app's here.
const DEV_NEW = rsa()
const REVIEWER_NEW = rsa()
const STRANGER = rsa()
/** The public halves GitHub holds for each app: it takes a JWT only for the app its `iss` names. */
const HELD = { 1: [publicKey, DEV_NEW.publicKey], 2: [publicKey, REVIEWER_NEW.publicKey] }
// Words with spaces: nothing for a secret scan to take for a real one.
const OWNER_TOKEN = 'the owner of this test'
const CLIENT_SECRET = 'a client value nobody keeps'
const HOOK_SECRET = 'a hook value nobody keeps'
const DEV_MAY = { contents: 'write', pull_requests: 'write', issues: 'write', checks: 'read', actions: 'read', statuses: 'read' }
const REVIEWER_MAY = { ...DEV_MAY, contents: 'read' }
const PERMS = { 1: DEV_MAY, 2: REVIEWER_MAY }

/** What GitHub says of each app and where it is installed; a test changes one and the calls follow. */
let gh
const reset = () => {
  gh = { installed: ['o/r'], suspended: false, permissions: {}, expires: 60 * 60 * 1000, made: 0, minted: [], asked: [], refuse: null }
}
reset()

const reply = (status, data) => new Response(JSON.stringify(data), { status })
/** The app a JWT speaks for, its signature and lifetime checked. */
function appOf(auth) {
  const [head, claims, sig] = String(auth).replace('Bearer ', '').split('.')
  if (!sig) return 0
  const c = JSON.parse(Buffer.from(claims, 'base64url'))
  const id = Number(c.iss.replace('client-', ''))
  if (!HELD[id].some((held) => verify('RSA-SHA256', Buffer.from(`${head}.${claims}`), held, Buffer.from(sig, 'base64url')))) return 0
  assert.ok(c.exp - c.iat <= 600, 'a JWT lasts ten minutes at most')
  return id
}

globalThis.fetch = async (url, { method = 'GET', headers = {}, body } = {}) => {
  const pathname = String(url).replace('https://api.github.com', '')
  const auth = headers.Authorization || ''
  gh.asked.push({ key: `${method} ${pathname}`, auth, body: body ? JSON.parse(body) : undefined })
  const conversion = /^\/app-manifests\/(\w+)\/conversions$/.exec(pathname)
  if (conversion) {
    const id = conversion[1] === 'reviewercode' ? 2 : 1
    if (conversion[1] === 'badcode') return reply(404, { message: 'Not Found' })
    gh.made++
    return reply(201, { id, client_id: `client-${id}`, slug: id === 1 ? 'outpost-dev-me' : 'outpost-reviewer', name: id === 1 ? 'outpost-dev-me' : 'outpost-reviewer', owner: { login: 'me' }, pem: PEM, client_secret: CLIENT_SECRET, webhook_secret: HOOK_SECRET })
  }
  if (pathname.startsWith('/users/')) return reply(200, { login: decodeURIComponent(pathname.slice(7)), id: 900 })
  if (pathname === '/user') return auth === `Bearer ${OWNER_TOKEN}` ? reply(200, { login: 'me' }) : reply(403, { message: 'Resource not accessible by integration' })
  const installation = /^\/repos\/(o\/\w+)\/installation$/.exec(pathname)
  if (installation) {
    const id = appOf(auth)
    if (!id) return reply(401, { message: 'A JSON web token could not be decoded' })
    if (!gh.installed.includes(installation[1])) return reply(404, { message: 'Not Found' })
    return reply(200, { id: id * 10, suspended_at: gh.suspended ? '2026-01-01T00:00:00Z' : null, permissions: { ...PERMS[id], metadata: 'read', ...gh.permissions } })
  }
  const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(pathname)
  if (mint) {
    assert.ok(appOf(auth), 'a token is asked for with the app’s JWT')
    const token = `ghs_${mint[1]}_${gh.minted.length}_installation`
    gh.minted.push({ token, body: JSON.parse(body) })
    return reply(201, { token, expires_at: new Date(Date.now() + gh.expires).toISOString() })
  }
  if (pathname === '/app' && gh.down) return reply(502, { message: 'Server Error' })
  if (pathname === '/app') return appOf(auth) ? reply(200, { slug: appOf(auth) === 1 ? 'outpost-dev-me' : 'outpost-reviewer', name: appOf(auth) === 1 ? 'outpost-dev-me' : 'outpost-reviewer', permissions: PERMS[appOf(auth)] }) : reply(401, { message: 'bad' })
  if (pathname.startsWith('/app/installations?')) return reply(200, gh.installed.length ? [{ id: appOf(auth) * 10, account: { login: 'o' }, suspended_at: null, permissions: { ...PERMS[appOf(auth)], ...gh.permissions } }] : [])
  if (pathname.startsWith('/installation/repositories')) return reply(200, { repositories: gh.installed.map((full_name) => ({ full_name })) })
  if (pathname.startsWith('/repos/o/r/pulls?')) return reply(200, [])
  const opened = { number: 1, html_url: 'https://github.com/o/r/pull/1', user: { login: 'outpost-dev-me[bot]' }, head: {}, base: {} }
  if (pathname === '/repos/o/r/pulls' && method === 'POST') return reply(201, opened)
  if (pathname === '/repos/o/r/pulls/1') return reply(200, opened)
  if (pathname.startsWith('/repos/o/r/issues?')) return reply(200, [{ number: 1, title: 't', labels: [{ name: 'agent:ready' }] }])
  if (/^\/repos\/o\/r\/pulls\/1\/reviews$/.test(pathname)) return gh.refuse ? reply(...gh.refuse) : reply(200, { html_url: 'https://github.com/o/r/pull/1#review' })
  return reply(404, { message: 'Not Found' })
}

const { addToken, gitEnvFor, listSecrets, tokenValue } = await import('../server/secrets/index.mjs')
const { readSettings, writeSettings } = await import('../server/config.mjs')
const apps = await import('../server/github-apps.mjs')
const { githubPullReview, issueQueue, integrationsView } = await import('../server/integrations.mjs')
const { saveRepo } = await import('../server/workspaces/catalogue.mjs')
const { missingOnThisMachine } = await import('../server/machine.mjs')
const { scrub } = await import('../server/search/index.mjs')
const { apiMiddleware } = await import('../server/api.mjs')
const { tryApps } = await import('../tools/github-apps-try.mjs')

await addToken('github', OWNER_TOKEN)
const settings = await readSettings()
await writeSettings({ ...settings, integrations: { ...settings.integrations, github: { secret: 'github' } } })

async function api(method, url, body, { auth = 'Bearer page-credential' } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  Object.assign(req, { method, url, headers: { host: '127.0.0.1:5274', origin: 'http://127.0.0.1:5274', 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, socket: { remoteAddress: '127.0.0.1' } })
  const res = { headersSent: false, on() {}, once() {}, setHeader() {}, writeHead(status) { this.status = status }, end(text) { this.body = text } }
  await apiMiddleware(req, res, null)
  return { status: res.status, text: res.body, json: JSON.parse(res.body) }
}
const step = (name, body, options) => api('POST', `/api/integrations/github-app/${name}`, body, options)
const ORIGIN = 'http://box.lan:5274'
const begin = async (app) => {
  const r = await step('manifest', { app, origin: ORIGIN })
  assert.equal(r.status, 200, r.text)
  return { ...r.json, manifest: JSON.parse(r.json.manifest), state: new URL(r.json.action).searchParams.get('state') }
}
const make = async (app) => {
  const { state } = await begin(app)
  const r = await step('convert', { code: `${app}code`, state })
  assert.equal(r.status, 200, r.text)
  return r
}
const remake = async (...which) => {
  for (const app of ['dev', 'reviewer']) await apps.removeGithubApp(app)
  for (const app of which) await make(app)
  reset()
}
const REPO = 'https://github.com/o/r.git'
const review = () => githubPullReview(REPO, 1, { verdict: 'approve', body: 'ok' })
const as = (who) => apps.githubAs(who, review)
const sentWith = (token) => gh.asked.filter((a) => a.auth === `Bearer ${token}`)

beforeEach(reset)

test('the manifest: private, least permissions, back to the page’s own origin, no webhook', async () => {
  // Read as text: importing serve.mjs starts a server.
  const [, formAction] = /'form-action ([^']+)'/.exec(fs.readFileSync(new URL('../server/serve.mjs', import.meta.url), 'utf8')) || []
  for (const [app, may] of [['dev', DEV_MAY], ['reviewer', REVIEWER_MAY]]) {
    const { action, manifest, state } = await begin(app)
    assert.ok(action.startsWith('https://github.com/settings/apps/new?state=outpost-app-'))
    assert.ok(state.length > 40)
    // The page's policy lets a form go to this address and no other: moved apart, Create does nothing.
    assert.equal(action.split('?')[0], formAction)
    assert.equal(manifest.name, `outpost-${app}`)
    assert.equal(manifest.public, false)
    assert.equal(manifest.redirect_url, `${ORIGIN}/`)
    assert.deepEqual(manifest.default_permissions, may)
    assert.ok(!('hook_attributes' in manifest) && !('default_events' in manifest))
  }
  for (const origin of [undefined, 'box.lan', 'javascript:alert(1)', `${ORIGIN}/x`]) assert.equal((await step('manifest', { app: 'dev', origin })).status, 400)
  assert.equal((await step('manifest', { app: 'outpost', origin: ORIGIN })).status, 400)
})

test('every step is behind the gate', async () => {
  for (const name of ['manifest', 'convert', 'test', 'remove']) assert.equal((await step(name, { app: 'dev', origin: ORIGIN }, { auth: '' })).status, 401, name)
  assert.equal(gh.asked.length, 0)
})

test('a state is the server’s own, used once, and an hour long', async () => {
  const refused = async (body) => {
    const r = await step('convert', body)
    assert.equal(r.status, 400)
    assert.match(r.json.error, /not waiting/)
  }
  await refused({ code: 'devcode', state: 'outpost-app-made-up' })
  const { state } = await begin('dev')
  assert.match((await step('convert', { code: 'badcode', state })).json.error, /GitHub 404: Not Found/)
  await refused({ code: 'devcode', state })
  const old = await begin('dev')
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 61 * 60 * 1000 })
  try {
    await refused({ code: 'devcode', state: old.state })
  } finally {
    mock.timers.reset()
  }
  assert.equal(gh.made, 0)
})

test('the return is traded for the app: the key in the store, the other secrets nowhere, nothing of them answered', async () => {
  const r = await make('dev')
  assert.equal(r.json.app, 'dev')
  const view = r.json.integrations.github.apps.find((a) => a.id === 'dev')
  assert.equal(view.made, true)
  assert.equal(view.keyHere, true)
  assert.equal(view.botLogin, 'outpost-dev-me[bot]')
  assert.equal(view.installUrl, 'https://github.com/apps/outpost-dev-me/installations/new')
  const files = fs.readdirSync(tmp, { recursive: true }).map((f) => path.join(tmp, String(f))).filter((f) => fs.statSync(f).isFile())
  const all = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n')
  assert.ok(!all.includes(CLIENT_SECRET) && !all.includes(HOOK_SECRET))
  const config = fs.readFileSync(path.join(tmp, 'config', 'settings.json'), 'utf8')
  assert.ok(!config.includes('PRIVATE KEY'))
  for (const answer of [r.text, (await api('GET', '/api/integrations')).text, (await api('GET', '/api/secrets')).text, (await api('GET', '/api/setup/export')).text])
    assert.ok(!answer.includes('PRIVATE KEY') && !answer.includes(CLIENT_SECRET) && !answer.includes(HOOK_SECRET))
  // No reader of a token answers for it, so no setting can send it anywhere.
  assert.equal(await tokenValue('github-app-dev'), '')
  await assert.rejects(gitEnvFor('github-app-dev', REPO))
  assert.equal((await listSecrets()).find((s) => s.name === 'github-app-dev').kind, 'app-key')
  assert.match((await step('manifest', { app: 'dev', origin: ORIGIN })).json.error, /already made/)
})

test('with no identity given it is the owner’s token, as before', async () => {
  await review()
  assert.deepEqual(gh.asked.map((a) => a.auth), [`Bearer ${OWNER_TOKEN}`])
})

test('as an app: a token for that one repo, kept until it is near its end', async () => {
  await remake('dev', 'reviewer')
  await as('reviewer')
  assert.deepEqual(gh.minted[0].body, { repositories: ['r'] })
  assert.equal(sentWith(gh.minted[0].token).length, 1)
  assert.equal(sentWith(OWNER_TOKEN).length, 0)
  await as('reviewer')
  assert.equal(gh.minted.length, 1)
  await as('dev')
  assert.equal(gh.minted.length, 2, 'another app has a token of its own')
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 56 * 60 * 1000 })
  try {
    await as('dev')
  } finally {
    mock.timers.reset()
  }
  assert.equal(gh.minted.length, 3, 'within five minutes of its end it is replaced')
  // Back to the owner as soon as the run's calls are done.
  await review()
  assert.equal(gh.asked.at(-1).auth, `Bearer ${OWNER_TOKEN}`)
})

test('an app that cannot act is a refusal in words, never the owner’s token', async () => {
  const refused = async (words) => {
    await assert.rejects(as('dev'), words)
    assert.equal(sentWith(OWNER_TOKEN).length, 0)
    assert.equal(gh.minted.length, 0)
    assert.ok(!gh.asked.some((a) => a.key.endsWith('/reviews')))
  }
  await remake()
  await refused(/outpost-dev has not been made/)
  await remake('dev')
  gh.installed = []
  await refused(/outpost-dev-me is not installed on o\/r.*Install or change repos/)
  reset()
  gh.suspended = true
  await refused(/outpost-dev-me is suspended on o\/r/)
  reset()
  gh.permissions = { contents: 'read', checks: undefined }
  await refused(/lacks Contents \(read and write\), Checks \(read\) on o\/r/)
  reset()
  await assert.rejects(apps.githubAs('dev', () => issueQueue('https://github.com/o/none.git')))
  assert.throws(() => apps.githubAs('outpost', review), /no GitHub App "outpost"/)
})

test('a kept token outlives an uninstall: GitHub’s 404 is answered with the reason', async () => {
  await remake('dev')
  await as('dev')
  gh.installed = []
  gh.refuse = [404, { message: 'Not Found' }]
  await assert.rejects(as('dev'), /is not installed on o\/r/)
  reset()
  await as('dev')
  assert.equal(gh.minted.length, 1, 'the dead token was dropped')
})

test('a refusal GitHub gives an app is not put down to the owner’s token', async () => {
  await remake('dev')
  gh.refuse = [403, { message: 'Resource not accessible by integration' }]
  await assert.rejects(as('dev'), (err) => {
    assert.match(err.message, /outpost-dev-me \(a GitHub App\) may not do this on o\/r/)
    assert.doesNotMatch(err.message, /token in Settings|ghs_/)
    return true
  })
})

test('the live check opens as dev and approves as the reviewer', async () => {
  await remake('dev', 'reviewer')
  const r = await tryApps('o/r', 'a-branch')
  assert.equal(r.openedBy, 'outpost-dev-me[bot]')
  assert.equal(r.approved, true)
  const sentBy = (key) => gh.minted.find((m) => gh.asked.find((a) => a.key === key).auth === `Bearer ${m.token}`).token.split('_')[1]
  assert.equal(sentBy('POST /repos/o/r/pulls'), '10', 'the dev app’s token')
  assert.equal(sentBy('POST /repos/o/r/pulls/1/reviews'), '20', 'the reviewer’s')
  assert.equal(sentWith(OWNER_TOKEN).length, 0)
})

test('who the owner is is asked with the owner’s token, whoever is calling', async () => {
  await remake('dev')
  await apps.githubAs('dev', () => issueQueue(REPO)).catch(() => {})
  assert.deepEqual(gh.asked.filter((a) => a.key === 'GET /user').map((a) => a.auth), [`Bearer ${OWNER_TOKEN}`])
})

test('Test says where it is installed and what it lacks', async () => {
  await remake('dev')
  await saveRepo({ name: 'r', url: REPO })
  await saveRepo({ name: 'x', url: 'https://github.com/o/x.git' })
  const passed = (await step('test', { app: 'dev' })).json
  assert.equal(passed.ok, true, JSON.stringify(passed))
  const texts = passed.lines.map((l) => l.text)
  assert.ok(texts.includes('Installed on: o/r'))
  assert.ok(texts.includes('Not installed on: o/x'))
  assert.deepEqual(gh.minted[0].body, { permissions: { metadata: 'read' } }, 'listing takes a token that can only list')
  gh.permissions = { pull_requests: 'read' }
  const short = (await step('test', { app: 'dev' })).json
  assert.equal(short.ok, false)
  assert.ok(short.lines.some((l) => l.ok === false && /Missing on o: Pull requests \(read and write\)/.test(l.text)))
  reset()
  gh.installed = []
  assert.match((await step('test', { app: 'dev' })).json.lines.at(-1).text, /Installed nowhere yet/)
  const none = (await step('test', { app: 'reviewer' })).json
  assert.equal(none.ok, false)
  assert.match(none.lines[0].text, /outpost-reviewer has not been made/)
})

test('a key that is not on this machine is said, and listed as missing', async () => {
  await remake('dev')
  await api('DELETE', '/api/secrets', { name: 'github-app-dev' })
  assert.equal((await integrationsView()).github.apps[0].keyHere, false)
  await assert.rejects(as('dev'), /private key of outpost-dev-me is not on this machine/)
  assert.ok((await missingOnThisMachine()).some((m) => /private key of outpost-dev-me/.test(m.what)))
  assert.equal((await step('manifest', { app: 'dev', origin: ORIGIN })).status, 200, 'and it may be made again')
})

const giveKey = (app, key) => step('key', { app, key })
/** No line of a private key, whole or in part. */
const holdsNoKey = (text, ...keys) => {
  assert.ok(!text.includes('PRIVATE KEY'), text)
  for (const key of keys) for (const line of key.split('\n').filter((l) => l.length > 30 && !l.startsWith('-'))) assert.ok(!text.includes(line))
}

test('a new machine takes a new key for an app it has the record of, and the app works', async () => {
  await remake('dev')
  await saveRepo({ name: 'r', url: REPO })
  await api('DELETE', '/api/secrets', { name: 'github-app-dev' })
  // As the .pem GitHub downloads may arrive from a Windows clipboard.
  const r = await giveKey('dev', `\r\n${DEV_NEW.privateKey.replaceAll('\n', '\r\n')}\r\n`)
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.name, 'outpost-dev-me')
  const view = r.json.integrations.github.apps.find((a) => a.id === 'dev')
  assert.equal(view.keyHere, true)
  assert.equal(view.settingsUrl, 'https://github.com/settings/apps/outpost-dev-me')
  await as('dev')
  assert.equal(sentWith(gh.minted[0].token).length, 1)
  assert.equal((await step('test', { app: 'dev' })).json.ok, true)
  assert.ok(!(await missingOnThisMachine()).some((m) => /private key of outpost-dev-me/.test(m.what)))
  for (const answer of [r, await api('GET', '/api/integrations'), await api('GET', '/api/secrets'), await api('GET', '/api/setup/export'), await api('GET', '/api/machine')]) holdsNoKey(answer.text, DEV_NEW.privateKey)
})

test('a key that is here can be replaced, and the token made with the old one is dropped', async () => {
  await remake('dev')
  await as('dev')
  assert.equal((await giveKey('dev', DEV_NEW.privateKey)).status, 200)
  await as('dev')
  assert.equal(gh.minted.length, 2)
})

test('what is not this app’s key is refused, said which, and nothing is saved', async () => {
  await remake('dev', 'reviewer')
  await api('DELETE', '/api/secrets', { name: 'github-app-dev' })
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256', privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }).privateKey
  const half = DEV_NEW.privateKey.slice(0, 600)
  const refused = async (key, words) => {
    const r = await giveKey('dev', key)
    assert.equal(r.status, 400, r.text)
    assert.match(r.json.error, words)
    assert.match(r.json.error, /Nothing was saved/)
    holdsNoKey(r.text, REVIEWER_NEW.privateKey, STRANGER.privateKey, DEV_NEW.privateKey, ec)
    assert.ok(!(await listSecrets()).some((x) => x.name === 'github-app-dev'))
  }
  for (const text of ['just some words', '', undefined, publicKey, ec, half]) await refused(text, /That is not a private key/)
  assert.equal(gh.asked.length, 0, 'nothing but a key is signed with')
  await refused(REVIEWER_NEW.privateKey, /That is the key of outpost-reviewer, not of outpost-dev-me/)
  await refused(STRANGER.privateKey, /GitHub 401: bad|GitHub does not take that key for outpost-dev-me/)
  gh.down = true
  await refused(DEV_NEW.privateKey, /GitHub 502: Server Error, asking whose key that is/)
  // A refused replacement leaves the key that works.
  reset()
  assert.equal((await giveKey('reviewer', STRANGER.privateKey)).status, 400)
  await as('reviewer')
})

test('only an app with a record takes a key, and only past the gate', async () => {
  await remake()
  assert.match((await giveKey('dev', DEV_NEW.privateKey)).json.error, /outpost-dev has not been made/)
  assert.equal((await step('key', { app: 'dev', key: DEV_NEW.privateKey }, { auth: '' })).status, 401)
  assert.equal(gh.asked.length, 0)
  assert.ok(!(await listSecrets()).some((x) => x.kind === 'app-key'))
})

test('an import from before the apps keeps this box’s', async () => {
  await remake('dev')
  const { json } = await api('GET', '/api/setup/export')
  assert.equal(json.settings.integrations.githubApps.dev.slug, 'outpost-dev-me')
  delete json.settings.integrations.githubApps
  assert.equal((await api('POST', '/api/setup/import', json)).status, 200)
  assert.equal((await readSettings()).integrations.githubApps.dev?.slug, 'outpost-dev-me')
  // The older shape of the integrations save keeps them too.
  await api('PUT', '/api/integrations', { github: { secret: 'github' }, jenkins: {} })
  assert.ok((await readSettings()).integrations.githubApps.dev)
})

test('Remove forgets the key, the record and the token, and says where the app is deleted', async () => {
  await remake('dev')
  await as('dev')
  const r = await step('remove', { app: 'dev' })
  assert.equal(r.json.deleteUrl, 'https://github.com/settings/apps/outpost-dev-me/advanced')
  assert.ok(!(await listSecrets()).some((s) => s.name === 'github-app-dev'))
  assert.equal((await readSettings()).integrations.githubApps.dev, undefined)
  await assert.rejects(as('dev'), /has not been made/)
})

test('the scrubber knows an installation token, old and new', () => {
  const old = `ghs_${'a1B2'.repeat(9)}`
  const stateless = `ghs_12345_eyJ${'hbGciOiJSUzI1NiJ9'}.${'eyJpc3MiOiIxIn0'.repeat(3)}.${'c2ln-_'.repeat(20)}`
  for (const token of [old, stateless]) {
    const out = scrub(`the remote said ${token} was refused`)
    assert.match(out, /^the remote said .*\[redacted\] was refused$/)
    for (const part of ['ghs_', 'eyJ', 'c2ln', token.slice(-12)]) assert.ok(!out.includes(part), part)
  }
})

// The page: what it takes from the address when GitHub sends the browser back, and each row.
let address = `${ORIGIN}/?code=devcode&state=outpost-app-abc#/settings`
globalThis.location = { href: address }
globalThis.history = { replaceState: (_, __, to) => (address = to) }
const { appReturn } = await import('../src/api.js')
const { appRow } = await import('../src/ui/settings/github-apps.js')

test('the page takes code and state out of the address at once', () => {
  assert.deepEqual(appReturn, { code: 'devcode', state: 'outpost-app-abc' })
  assert.equal(address, '/#/settings')
})

test('a row offers what can be done with its app', () => {
  const a = { id: 'dev', name: 'outpost-dev', does: 'Builds', may: [{ name: 'Contents', level: 'write', why: 'push' }], made: false, keyHere: false, botLogin: '', owner: '', installUrl: '' }
  const acts = (html) => [...html.matchAll(/data-app-act="(\w+)"/g)].map((m) => m[1])
  assert.deepEqual(acts(appRow(a)), ['create'])
  const made = appRow({ ...a, made: true, keyHere: true, botLogin: 'x[bot]', installUrl: 'https://github.com/apps/x/installations/new' }, [{ ok: false, text: '<lacks>' }])
  assert.deepEqual(acts(made), ['test', 'key', 'remove'])
  assert.match(made, /<summary>Replace its key</)
  assert.match(made, /href="https:\/\/github\.com\/apps\/x\/installations\/new"[^>]*>Install or change repos</)
  assert.match(made, /data-state="err">&lt;lacks&gt;</)
  const keyless = appRow({ ...a, made: true, settingsUrl: 'https://github.com/settings/apps/x' })
  assert.deepEqual(acts(keyless), ['key', 'remove'])
  assert.match(keyless, /href="https:\/\/github\.com\/settings\/apps\/x"/)
  assert.match(keyless, /<textarea[^>]*data-app-key/)
  assert.doesNotMatch(keyless, /Replace its key/)
  assert.doesNotMatch(appRow(a), /data-app-key/)
})
