// Discord's webhook and ntfy's token picked from Infisical (docs/modules/resilience.md, *Delivery*,
// *Notification settings*): a message goes out with both read there, each is held to an entered
// one's check before each use, ntfy's token goes to the server it was picked for, and no answer
// shows a part of either. A local server stands in for Infisical, another for ntfy, `fetch` for
// Discord; then the page's own wiring, over plain objects.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-provider-notify-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS', 'UPLOADS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
process.env.OUTPOST_AUTH = path.join(tmp, 'auth.json')
process.env.OUTPOST_NOTIFY = path.join(tmp, 'no-old-webhook.json')
fs.mkdirSync(process.env.HOME)
fs.mkdirSync(process.env.OUTPOST_DATA)

// No six characters of these in a row may be in any answer.
const HOOK_PART = 'Zq8xKw3mVb7nRt2y'
const WEBHOOK = `https://discord.com/api/webhooks/81237/${HOOK_PART}`
const BEARER = 'tk_Hj4pLs9dGf6cXn1a'
const NOT_HOOK = 'https://example.com/Ym5uQe7rTa3k'
const NOT_TOKEN = 'Pd2w Fh8s Jk4v'

const listen = async (handler) => {
  const server = http.createServer(handler)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  after(() => {
    server.close()
    server.closeAllConnections()
  })
  return `http://127.0.0.1:${server.address().port}`
}

let up = true
let folder = {}
const INFISICAL = await listen((req, res) => {
  req.resume()
  req.on('end', () => {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (!up) return send(503, { statusCode: 503 })
    const url = new URL(req.url, 'http://x')
    if (url.pathname.endsWith('/login')) return send(200, { accessToken: 'access', expiresIn: 7200 })
    if (url.pathname === '/api/v1/projects') return send(200, { projects: [{ id: 'p1', name: 'outpost' }] })
    send(200, { secrets: Object.entries(folder).map(([secretKey, secretValue]) => ({ secretKey, secretValue })) })
  })
})

let published = []
let refusing = false
const NTFY = await listen((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    published.push({ auth: req.headers.authorization, body: JSON.parse(body) })
    // A server that says back what it was sent.
    if (refusing) return res.writeHead(403).end(JSON.stringify({ error: `not for ${req.headers.authorization}` }))
    res.end(JSON.stringify({ id: 'x', event: 'message' }))
  })
})
const OTHER = NTFY.replace('127.0.0.1', 'localhost')

let posted = []
let discordUp = true
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const { hostname } = new URL(url)
  if (hostname === 'discord.com') {
    if (!discordUp) return new Response('{"message":"Unknown Webhook","code":10015}', { status: 404 })
    posted.push(String(url))
    return new Response(null, { status: 204 })
  }
  assert.ok(['127.0.0.1', 'localhost'].includes(hostname), 'a test reaches nothing off this machine')
  return realFetch(url, init)
}
let logged = ''
for (const k of ['log', 'warn', 'error']) console[k] = (...a) => (logged += `${a.join(' ')}\n`)

const { apiMiddleware } = await import('../server/api.mjs')
const { addProviderLogin, addToken, listSecrets, removeSecret, tokenValue } = await import('../server/secrets/index.mjs')
const { LOGIN } = await import('../server/secrets/infisical.mjs')
const { notify, saveNotifySettings } = await import('../server/notify/index.mjs')
const { looksLikeWebhook } = await import('../server/notify/discord.mjs')
const { readSettings, writeSettings } = await import('../server/config.mjs')

after(() => {
  globalThis.fetch = realFetch
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** Every body the server answered, and every message's result, to be searched for a value. */
let answered = ''
async function api(method, url, body) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  Object.assign(req, { method, url, headers: { host: '127.0.0.1:5274', origin: 'http://127.0.0.1:5274', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } })
  const res = { headersSent: false, on() {}, once() {}, setHeader() {}, writeHead(status) { this.status = status }, end(text) { this.body = String(text) } }
  await apiMiddleware(req, res, null)
  answered += res.body
  return { status: res.status, ...JSON.parse(res.body) }
}
const put = (body) => api('PUT', '/api/notify', body)
const send = async () => {
  const r = await notify({ event: 'chat-message', message: 'hello' })
  answered += JSON.stringify(r)
  return r
}
const ref = (key) => ({ provider: 'infisical', project: 'p1', path: '/', key })
const BOTH = { ntfy: { server: NTFY, topic: 'outpost', ref: ref('NTFY_TOKEN') }, discordRef: ref('WEBHOOK') }
const entry = async (name) => (await listSecrets()).find((s) => s.name === name)

/** Past the minute a folder read is held. */
const later = (t) => {
  const then = Date.now() + 120_000
  t.mock.method(Date, 'now', () => then)
}

function noValueShown() {
  const seen = answered + logged
  for (const value of [HOOK_PART, BEARER, NOT_HOOK.split('/').pop(), ...NOT_TOKEN.split(' ')]) {
    for (let i = 0; i + 4 <= value.length; i++) assert.ok(!seen.includes(value.slice(i, i + Math.min(6, value.length))), `part of a value in: ${seen}`)
  }
}

beforeEach(async () => {
  up = true
  refusing = false
  discordUp = true
  folder = { WEBHOOK, NTFY_TOKEN: BEARER, NOT_HOOK, NOT_TOKEN }
  const s = await readSettings()
  await writeSettings({ ...s, integrations: { ...s.integrations, infisical: { url: INFISICAL, environment: 'prod', clientId: 'machine' } } })
  // A new secret each time: nothing held from the last test is this one's.
  await addProviderLogin(LOGIN, `not-a-real-client-secret-${Math.random()}`, INFISICAL)
  assert.equal((await saveNotifySettings({ ntfy: null, discordWebhook: '' })).ok, true)
  published = []
  posted = []
  answered = ''
  logged = ''
})

test('a message goes out with the token and the webhook both read from Infisical', async () => {
  const saved = await put(BOTH)
  assert.equal(saved.status, 200, saved.error)
  assert.deepEqual(saved.ntfy, { configured: true, server: NTFY, topic: 'outpost', token: true, tokenMissing: false, ref: { ...ref('NTFY_TOKEN'), environment: 'prod' }, hint: 'outpost › NTFY_TOKEN' })
  assert.deepEqual(saved.discord, { configured: true, hint: 'outpost › WEBHOOK', ref: { ...ref('WEBHOOK'), environment: 'prod' } })
  assert.equal((await readSettings()).notify.ntfy.secret, 'ntfy-token')
  const index = fs.readFileSync(path.join(process.env.OUTPOST_SECRETS, 'index.json'), 'utf8')
  assert.ok(!index.includes(BEARER) && !index.includes(HOOK_PART))

  assert.deepEqual(await send(), { ok: true, via: 'ntfy' })
  assert.equal(published.at(-1).auth, `Bearer ${BEARER}`)
  refusing = true
  assert.equal((await send()).via, 'Discord')
  assert.deepEqual(posted, [WEBHOOK])

  // The page's test, and what else names the two entries.
  assert.match((await api('POST', '/api/notify/test')).error, /ntfy did not take the test: it answered 403/)
  discordUp = false
  assert.match((await send()).error, /Discord answered 404/)
  for (const url of ['/api/notify', '/api/secrets', '/api/integrations', '/api/setup/export']) assert.equal((await api('GET', url)).status, 200, url)
  noValueShown()
})

test('a value that is not a Discord webhook, or not a token, is refused and nothing is saved', async () => {
  await addToken('discord-webhook', WEBHOOK)
  const before = JSON.stringify([await listSecrets(), (await readSettings()).notify])

  const hook = await put({ ...BOTH, discordRef: ref('NOT_HOOK') })
  assert.deepEqual([hook.status, hook.error], [400, 'Could not save: That value is not a Discord webhook URL'])
  const token = await put({ ...BOTH, ntfy: { ...BOTH.ntfy, ref: ref('NOT_TOKEN') } })
  assert.deepEqual([token.status, token.error], [400, 'Could not save: That value is not an ntfy access token'])
  assert.match((await put({ ...BOTH, discordRef: ref('MISSING') })).error, /Infisical has no MISSING/)
  up = false
  assert.match((await put(BOTH)).error, /Infisical does not answer/)

  assert.equal(JSON.stringify([await listSecrets(), (await readSettings()).notify]), before)
  noValueShown()
})

test('a key changed in Infisical into something else is not used', async (t) => {
  assert.equal((await put(BOTH)).status, 200)
  folder = { WEBHOOK: NOT_HOOK, NTFY_TOKEN: NOT_TOKEN }
  later(t)

  const r = await send()
  assert.deepEqual([r.ok, r.via, r.error, r.missed], [false, 'Discord', 'That value is not a Discord webhook URL', 'That value is not an ntfy access token'])
  assert.deepEqual([published, posted], [[], []])
  const view = await api('GET', '/api/notify')
  assert.deepEqual([view.discord.configured, view.discord.hint, view.discord.error], [true, 'outpost › WEBHOOK', r.error])
  assert.deepEqual([view.ntfy.token, view.ntfy.hint, view.ntfy.error], [true, 'outpost › NTFY_TOKEN', r.missed])
  assert.equal((await api('POST', '/api/notify/test')).status, 400)
  noValueShown()
})

test('a user or password in a webhook’s address is refused: fetch quotes it back', () => {
  assert.ok(looksLikeWebhook(WEBHOOK))
  assert.ok(!looksLikeWebhook(WEBHOOK.replace('//', '//me:hunter2@')))
})

test('ntfy’s token stays with the server it was picked for', async () => {
  assert.equal((await put(BOTH)).status, 200)
  // A new address alone takes nothing with it.
  const refused = await put({ ntfy: { server: OTHER, topic: 'outpost' } })
  assert.equal(refused.status, 400)
  assert.match(refused.error, /not sent to another server/)

  // Changed by an import or by hand, the address gets no token, and the page is not told of the key as saved.
  const s = await readSettings()
  await writeSettings({ ...s, notify: { ...s.notify, ntfy: { ...s.notify.ntfy, server: OTHER } } })
  await send()
  assert.equal(published.at(-1).auth, undefined)
  const view = await api('GET', '/api/notify')
  assert.deepEqual([view.ntfy.tokenMissing, view.ntfy.token, view.ntfy.ref, view.ntfy.hint], [true, false, undefined, undefined])

  // Picked again, it is bound to the new one.
  assert.equal((await put({ ntfy: { server: OTHER, ref: ref('NTFY_TOKEN') } })).status, 200)
  await send()
  assert.equal(published.at(-1).auth, `Bearer ${BEARER}`)

  // Removed, it is gone from the store, and one typed replaces one picked.
  assert.equal((await put({ ntfy: { clearToken: true } })).status, 200)
  assert.equal(await entry('ntfy-token'), undefined)
  await put(BOTH)
  await put({ ntfy: { token: 'typed-token' }, discordWebhook: WEBHOOK })
  assert.deepEqual([(await entry('ntfy-token')).ref, (await entry('discord-webhook')).ref], [undefined, undefined])
  assert.equal(await tokenValue('ntfy-token'), 'typed-token')
  await removeSecret('discord-webhook')
})

// ── the page ──────────────────────────────────────────────────────────────────────────

const { methods } = await import('../src/ui/settings/notify.js')

// A DOM node, as far as the group's wiring needs one: whatever is asked for is there, and kept.
function node() {
  const kids = new Map()
  const fields = {}
  const listeners = {}
  const attrs = {}
  return {
    dataset: {},
    value: '',
    textContent: '',
    innerHTML: '',
    elements: new Proxy(fields, { get: (all, name) => (all[name] ||= node()) }),
    querySelector: (sel) => kids.get(sel) || kids.set(sel, node()).get(sel),
    addEventListener: (type, fn) => (listeners[type] = fn),
    fire: (type, event) => listeners[type](event),
    setAttribute: (k, v) => (attrs[k] = v),
    getAttribute: (k) => attrs[k],
  }
}

const PICKED = { provider: 'infisical', project: 'p1', environment: 'prod', path: '/', key: 'NTFY_TOKEN' }
const VIEW = {
  ntfy: { configured: true, server: 'https://ntfy.lan', topic: 'outpost', token: true, tokenMissing: false, ref: PICKED, hint: 'outpost › NTFY_TOKEN' },
  discord: { configured: true, hint: '…abcdef' },
  onRestart: false,
}

/** The Notifications group wired, its server answering `page.view`, every PUT kept in `sent`. */
async function opened(t, view, infisical = { configured: true, environment: 'prod' }) {
  const page = { view, sent: [] }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init?.method === 'PUT') page.sent.push(JSON.parse(init.body))
    if (url.includes('project=')) return Response.json({ ok: true, keys: [{ path: '/', key: 'NTFY_TOKEN' }, { path: '/', key: 'WEBHOOK' }] })
    if (url.startsWith('/api/providers/')) return Response.json({ ok: true, projects: [{ id: 'p1', name: 'outpost' }] })
    if (url === '/api/secrets') return Response.json({ secrets: [] })
    return Response.json({ ok: true, ...page.view })
  })
  const g = node()
  const v = { ...methods, $: () => g, integrations: { infisical }, onToast() {}, setSecrets() {} }
  page.settled = () => new Promise((r) => setTimeout(r, 10))
  v._wireNotify()
  await page.settled()
  const form = g.querySelector('[data-form=ntfy]')
  const hook = g.querySelector('.hook')
  const box = { ntfy: form.querySelector('.provider-choice'), discord: g.querySelector('[data-of-choice=discord]') }
  const row = { ntfy: form.querySelector('.secret-row'), discord: hook }
  const state = (of) => g.querySelector(`.state[data-of=${of}]`)
  const press = (of, provider) => box[of].fire('click', { target: { closest: () => ({ dataset: { provider } }) } })
  const pick = (of, key) => box[of].fire('change', { target: { dataset: { pick: 'key' }, value: JSON.stringify(['/', key]) } })
  const submit = () => form.fire('submit', { preventDefault() {} })
  const click = (notify) => g.fire('click', { target: { closest: () => ({ dataset: { notify } }) } })
  return Object.assign(page, { v, g, form, hook, box, row, state, press, pick, submit, click })
}

test('the page shows a reference’s own hint, and both offer the choice once a provider is set up', async (t) => {
  const page = await opened(t, VIEW)
  assert.equal(page.state('ntfy').textContent, 'Configured — https://ntfy.lan, topic outpost, token from Infisical — outpost › NTFY_TOKEN')
  assert.equal(page.state('discord').textContent, 'Configured — webhook ending …abcdef, as the backup')
  assert.equal(page.row.ntfy.hidden, true)
  assert.match(page.box.ntfy.innerHTML, />Provider<[\s\S]*selected>NTFY_TOKEN</)
  assert.equal(page.row.discord.hidden, false)
  assert.match(page.box.discord.innerHTML, /aria-checked="true" data-provider="">Enter</)

  page.view = { ...VIEW, discord: { configured: true, hint: 'outpost › WEBHOOK', ref: { ...PICKED, key: 'WEBHOOK' }, error: 'Infisical does not answer (HTTP 503)' } }
  await page.v.refreshNotify()
  await page.settled()
  assert.equal(page.state('discord').textContent, 'Configured — Infisical — outpost › WEBHOOK, as the backup. Infisical does not answer (HTTP 503)')
  assert.equal(page.state('discord').dataset.state, 'err')
  assert.equal(page.row.discord.hidden, true)
})

test('with no provider set up neither has a choice', async (t) => {
  const page = await opened(t, { ...VIEW, ntfy: { ...VIEW.ntfy, ref: undefined, hint: undefined } }, { configured: false })
  assert.deepEqual([page.box.ntfy.innerHTML, page.box.discord.innerHTML], ['', ''])
  assert.deepEqual([page.row.ntfy.hidden, page.row.discord.hidden], [false, false])
})

test('a Save sends the key picked, nothing for the one saved already, or what is typed', async (t) => {
  const page = await opened(t, VIEW)
  await page.submit()
  assert.deepEqual(page.sent.at(-1), { ntfy: { server: 'https://ntfy.lan', topic: 'outpost' } })

  page.press('discord', 'infisical')
  await page.settled()
  await page.click('save')
  assert.equal(page.state('discord').textContent, 'Choose a project and a key')
  assert.equal(page.sent.length, 1)
  page.pick('discord', 'WEBHOOK')
  await page.click('save')
  assert.deepEqual(page.sent.at(-1), { discordRef: { provider: 'infisical', project: 'p1', path: '/', key: 'WEBHOOK' } })

  page.pick('ntfy', 'WEBHOOK')
  await page.submit()
  assert.deepEqual(page.sent.at(-1).ntfy.ref, { provider: 'infisical', project: 'p1', path: '/', key: 'WEBHOOK' })

  page.press('discord', '')
  await page.click('save')
  assert.equal(page.state('discord').textContent, 'Paste a webhook URL first')
  page.hook.value = WEBHOOK
  await page.click('save')
  assert.deepEqual(page.sent.at(-1), { discordWebhook: WEBHOOK })
})

test('a re-read writes no field, and a removed key is not taken as saved still', async (t) => {
  const page = await opened(t, VIEW)
  const server = page.form.elements.server
  server.value = 'typed, not saved'
  page.hook.value = 'typed too'
  page.view = { ...VIEW, ntfy: { ...VIEW.ntfy, token: false, ref: undefined, hint: undefined } }
  await page.v.refreshNotify()
  assert.deepEqual([server.value, page.hook.value], ['typed, not saved', 'typed too'])
  assert.equal(page.row.ntfy.hidden, false)
  // The same key picked again is a key to save.
  page.press('ntfy', 'infisical')
  await page.settled()
  page.pick('ntfy', 'NTFY_TOKEN')
  await page.submit()
  assert.deepEqual(page.sent.at(-1).ntfy.ref, { provider: 'infisical', project: 'p1', path: '/', key: 'NTFY_TOKEN' })
})
