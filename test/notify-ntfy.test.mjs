// Notifications on ntfy (docs/modules/resilience.md, *Delivery*, *On ntfy*): Discord's markdown as
// plain text, ntfy's byte limits, how loud each event is, Discord as the backup, the settings and
// the token that never comes back out or goes to another server, and `discord_send`. A local
// server stands in for ntfy, and `fetch` for Discord; nothing else may be reached.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-ntfy-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS', 'UPLOADS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
process.env.OUTPOST_NOTIFY = path.join(tmp, 'no-old-webhook.json')
process.env.OUTPOST_AUTH = path.join(tmp, 'auth.json')
fs.mkdirSync(process.env.HOME)
fs.mkdirSync(process.env.OUTPOST_DATA)

/** What reached ntfy, and what it answers: a function of the request, or the usual yes. */
let published = []
let answer = null
const ntfy = http.createServer((req, res) => {
  let body = ''
  req.setEncoding('utf8')
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    published.push({ method: req.method, url: req.url, auth: req.headers.authorization, bytes: Buffer.byteLength(body), body: JSON.parse(body) })
    if (answer) return answer(req, res)
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ id: 'x', event: 'message' }))
  })
})
await new Promise((r) => ntfy.listen(0, '127.0.0.1', r))
const SERVER = `http://127.0.0.1:${ntfy.address().port}`
const refuse = (status, body) => (req, res) => {
  res.statusCode = status
  res.end(body)
}

/** What reached Discord; `discordUp` false is a webhook that was deleted. */
let posts = []
let discordUp = true
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const { hostname } = new URL(url)
  if (hostname === 'discord.com') {
    if (!discordUp) return new Response('Unknown Webhook', { status: 404 })
    posts.push(JSON.parse(init.body).embeds[0])
    return new Response(null, { status: 204 })
  }
  assert.equal(hostname, '127.0.0.1', 'a test reaches nothing off this machine')
  return realFetch(url, init)
}

/** Everything logged, for the token never being in it. */
let logged = ''
for (const k of ['log', 'warn', 'error']) console[k] = (...a) => (logged += `${a.join(' ')}\n`)

const { cutBytes, ntfyAddress, ntfyBody, plainText, postNtfy, validTopic } = await import('../server/notify/ntfy.mjs')
const { notify, notifySettings, saveNotifySettings, testNotify } = await import('../server/notify/index.mjs')
const { readSettings, writeSettings } = await import('../server/config.mjs')
const { addToken, listSecrets, removeSecret, tokenValue } = await import('../server/secrets/index.mjs')
const { missingOnThisMachine } = await import('../server/machine.mjs')
const { configureMcp, handleMcp, mintMcpToken, discordSentSince } = await import('../server/mcp/index.mjs')
const { apiMiddleware } = await import('../server/api.mjs')

const TOKEN = 'not-a-real-token-just-a-test'
const WEBHOOK = 'https://discord.com/api/webhooks/1/abcdef'
const TOPIC = 'outpost'

const mcp = http.createServer(handleMcp)
await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
after(() => {
  mcp.close()
  ntfy.close()
  ntfy.closeAllConnections()
  fs.rmSync(tmp, { recursive: true, force: true })
})

const setup = async (s) => assert.equal((await saveNotifySettings(s)).ok, true)
beforeEach(async () => {
  await setup({ ntfy: null, discordWebhook: '', onRestart: false })
  published = []
  posts = []
  answer = null
  discordUp = true
  logged = ''
})

const NOW = Date.UTC(2026, 0, 10, 15, 30)
const at = (minutes) => Math.floor(NOW / 1000) + minutes * 60

// ── plain text ────────────────────────────────────────────────────────────────────────

test('markdown comes out as the words alone, and what only looks like it stays', () => {
  const says = (md, plain) => assert.equal(plainText(md, NOW), plain)
  says('**bold** and *slanted*, ***both***, _under_ and __line__, ~~gone~~', 'bold and slanted, both, under and line, gone')
  says('# Head\n### Third\n-# small', 'Head\nThird\nsmall')
  says('`npm run *x*` and ``a ` b``', 'npm run *x* and a ` b')
  says('snake_case_name, 2 * 3 * 4, __init__.py, a || b || c', 'snake_case_name, 2 * 3 * 4, __init__.py, a || b || c')
  says('`__init__` \\*as typed\\*', '__init__ *as typed*')
  says('> quoted **word**', '> quoted word')
  says('see [the pull request](https://example.com/a_(b)_c) and [the log](https://example.com/l), please', 'see the pull request and the log, please https://example.com/a_(b)_c https://example.com/l')
  says('**https://example.com/_a_/b** <https://example.com/c>', 'https://example.com/_a_/b https://example.com/c')
  says('', '')
})

test('a blank line goes between the items of a list, not into what is under one, nor into code', () => {
  assert.equal(plainText('Did:\n- one\n- two\n  - under two\n  still two\n* three\n\n- apart\nend'), 'Did:\n- one\n\n- two\n  - under two\n  still two\n\n- three\n\n- apart\nend')
  assert.equal(plainText('1. one\n2. two'), '1. one\n\n2. two')
  assert.equal(plainText('```yaml\n- a: **1**\n- b\n```\n**after**'), '- a: **1**\n- b\nafter')
})

test('a table is a list of rows', () => {
  assert.equal(plainText('| Repo | State |\n|---|---|\n| one | ok |\n| two | red |'), 'Repo: one\nState: ok\n\nRepo: two\nState: red')
})

test('a time is said in UTC, by name, and as how far off it is', () => {
  const says = (md, plain) => assert.equal(plainText(md, NOW), plain)
  says(`Restarting at **<t:${at(194)}:t>** — soon.`, 'Restarting at 18:44 UTC (in 3 h 14 min) — soon.')
  says(`<t:${at(-5)}:t>`, '15:25 UTC (5 min ago)')
  says(`<t:${at(0)}:T>`, '15:30 UTC (now)')
  says(`<t:${at(2880)}>`, 'Jan 12, 15:30 UTC (in 2 days)')
  says(`<t:${at(60)}:R>`, 'in 1 h')
  says(`<t:${at(0)}:D>`, 'Jan 10, 2026')
  says('<t:999999999999:t> `<t:1:t>`', '<t:999999999999:t> <t:1:t>')
})

// ── limits ────────────────────────────────────────────────────────────────────────────

test('a cut is by bytes and never through a character', () => {
  assert.equal(cutBytes('héllo', 6), 'héllo')
  for (let limit = 3; limit < 40; limit++) {
    const out = cutBytes('é😀漢'.repeat(9), limit)
    assert.ok(Buffer.byteLength(out) <= limit)
    assert.ok(!out.includes('\uFFFD'), out)
  }
})

test('a message stays inside both limits, says the rest is in the chat, and keeps its footer', () => {
  // Plain ASCII, characters of four bytes, and ones JSON writes in two and in six.
  for (const c of ['word ', '😀', '"', '\u0001']) {
    const body = ntfyBody(TOPIC, { title: 't', description: c.repeat(9000), footer: 'A chat · repo' })
    const m = JSON.parse(body)
    assert.ok(Buffer.byteLength(m.message) < 4096, `${JSON.stringify(c)}: message`)
    assert.ok(Buffer.byteLength(body) < 8192, `${JSON.stringify(c)}: body`)
    assert.ok(Math.max(Buffer.byteLength(m.message) / 4096, Buffer.byteLength(body) / 8192) > 0.9, `${JSON.stringify(c)}: cut no more than it had to`)
    assert.match(m.message, /the rest is in the chat in Outpost\)\n\n— A chat · repo$/)
    assert.ok(!m.message.includes('\uFFFD'))
  }
  const whole = JSON.parse(ntfyBody(TOPIC, { title: 'a\nb **c** '.repeat(60), description: 'x'.repeat(4095) }))
  assert.equal(whole.message, 'x'.repeat(4095))
  assert.match(JSON.parse(ntfyBody(TOPIC, { title: 't', description: 'x'.repeat(4096) })).message, /cut here/, 'an ntfy before 2.39.0 takes 4096 as over')
  assert.ok(Buffer.byteLength(whole.title) <= 250)
  assert.ok(!/[\n*]/.test(whole.title))
  // Half an emoji, and nothing to say but the title.
  assert.equal(JSON.parse(ntfyBody(TOPIC, { title: 't', description: 'x\ud83d' })).message, 'x\uFFFD')
  assert.equal(JSON.parse(ntfyBody(TOPIC, { title: 'only', description: '' })).message, 'only')
})

test('text made to be slow to convert is not: the whole server waits for it', () => {
  for (const part of ['[', '![', '[a](https://', '**a ', '__a ', '~~a ', '||a ', '*a ', '_a ', '`a ``b ', '<t:1', '\\\\', '|', '- ', ' ']) {
    const hostile = part.repeat(Math.ceil(20_000 / part.length))
    const started = performance.now()
    ntfyBody(TOPIC, { title: hostile, description: hostile, footer: hostile })
    ntfyBody(TOPIC, { title: 't', description: `https://x${hostile}y\n|a|\n${hostile}` })
    const took = performance.now() - started
    assert.ok(took < 400, `${part}: ${Math.round(took)} ms`)
  }
  assert.equal(plainText('[[a](https://example.com/a)]', NOW), '[a] https://example.com/a')
})

// ── events ────────────────────────────────────────────────────────────────────────────

const failure = { label: 'Rate limited', detail: 'slow *down*', class: 'account' }
const EVENTS = [
  [{ event: 'stalled', failure }, 3],
  [{ event: 'stalled', failure, nextAt: Date.now() + 3_600_000, why: 'then' }, 2],
  [{ event: 'broken', failure }, 3],
  [{ event: 'restarted', failure, attempt: 1, max: 5 }, 2],
  [{ event: 'exhausted', failure, attempts: 5 }, 3],
  [{ event: 'held', failure, context: 400_000 }, 3],
  [{ event: 'gave-up', failure, reason: 'gone' }, 3],
  [{ event: 'handoff-ready', trigger: 'away' }, 2],
  [{ event: 'routine-ended', label: 'Nightly', outcome: 'done', summary: 'ok' }, 2],
  [{ event: 'routine-ended', label: 'Nightly', outcome: 'needs-you', summary: 'which?' }, 3],
  [{ event: 'routine-ended', label: 'Nightly', outcome: 'failed', reason: 'stalled' }, 3],
  [{ event: 'routine-failed', label: 'Nightly', error: 'no disk' }, 3],
  [{ event: 'jenkins-lists', jobs: [{ job: 'app', moves: [{ name: 'app', on: true }] }] }, 2],
  [{ event: 'jenkins-lists-confirm', jobs: [{ job: 'app', moves: [{ name: 'app', on: true }] }] }, 3],
  [{ event: 'jenkins-confirm', jobs: [{ job: 'app', why: 'file', what: 'reads a page' }] }, 3],
  [{ event: 'jenkins-confirm', jobs: [{ job: 'app', why: 'changed', what: '' }, { job: 'b', why: 'file', what: '' }] }, 3],
  [{ event: 'jenkins-failure-chat', job: 'app', number: 4, label: 'app' }, 3],
  [{ event: 'jenkins-failure-chat', job: 'app', number: 4, label: 'app', again: true }, 3],
  [{ event: 'jenkins-failure-chat', job: 'app', number: 4, label: 'app', held: true }, 3],
  [{ event: 'chat-message', message: 'hello' }, 3],
  [{ event: 'auto-merge', label: 'app', pr: 3, title: 'x', url: 'https://gh/3', trunk: 'main', merged: [2, 3] }, 2],
  [{ event: 'auto-merge', label: 'app', pr: 3, title: 'x', url: 'https://gh/3', refused: 'no' }, 3],
  [{ event: 'auto-merge', label: 'app', stopped: ['app #4 FAILURE'], pulls: [{ number: 3, url: 'https://gh/3' }] }, 3],
  [{ event: 'level-dropped', label: 'app', level: 1, claimed: 2, failing: [{ rule: 'map', findings: ['none'] }] }, 2],
  [{ event: 'level-recovered', label: 'app', level: 2, claimed: 2 }, 2],
]

test('each event sounds or stays silent by whether it needs the person, and carries an icon', async () => {
  await setup({ ntfy: { server: SERVER, topic: TOPIC }, onRestart: true })
  for (const [event, priority] of EVENTS) {
    published = []
    assert.deepEqual(await notify({ cwd: '/x/repo', ...event }), { ok: true, via: 'ntfy' })
    const { method, url, auth, body } = published[0]
    assert.deepEqual([method, url, auth], ['POST', '/', undefined], 'no token, no header')
    assert.equal(body.topic, TOPIC)
    assert.equal(body.priority, priority, JSON.stringify(event))
    assert.match(body.tags[0], /^[a-z_]+$/)
    assert.ok(!('click' in body))
    assert.ok(!/\*\*|<t:/.test(body.title + body.message), body.message)
  }
})

test('a restart is still told only when asked for', async () => {
  await setup({ ntfy: { server: SERVER, topic: TOPIC } })
  assert.deepEqual(await notify({ event: 'restarted', failure, attempt: 1, max: 5 }), { ok: true, skipped: true })
  assert.equal(published.length, 0)
})

// ── where a message goes ──────────────────────────────────────────────────────────────

const hello = { event: 'chat-message', label: 'A chat', message: '**hi**' }

test('with no ntfy it is Discord as before, markdown and all; with neither it is unconfigured', async () => {
  assert.equal((await notify(hello)).unconfigured, true)
  await setup({ discordWebhook: WEBHOOK })
  assert.deepEqual(await notify(hello), { ok: true, via: 'Discord' })
  assert.deepEqual(posts, [{ title: 'From A chat', description: '**hi**', color: 0x4f9a63, footer: { text: 'A chat' } }])
  assert.equal(published.length, 0)
})

test('ntfy takes a message alone; Discord gets it when ntfy does not, whatever went wrong', async () => {
  await setup({ discordWebhook: WEBHOOK, ntfy: { server: SERVER, topic: TOPIC, token: TOKEN } })
  assert.deepEqual(await notify(hello), { ok: true, via: 'ntfy' })
  assert.equal(published[0].auth, `Bearer ${TOKEN}`)
  assert.equal(posts.length, 0)

  const wrongs = [
    [refuse(403, '{"code":40301,"http":403,"error":"forbidden"}'), /answered 403: forbidden/],
    [refuse(200, '<html>Log in</html>'), /not ntfy/],
    [refuse(200, '{"event":"open"}'), /not ntfy/],
    [refuse(200, 'null'), /not ntfy/],
    [(req, res) => (res.writeHead(302, { Location: '/login' }), res.end()), /redirect/],
    [(req) => req.socket.destroy(), /could not be reached/],
  ]
  for (const [wrong, why] of wrongs) {
    answer = wrong
    posts = []
    logged = ''
    const r = await notify(hello)
    assert.deepEqual([r.ok, r.via, posts.length], [true, 'Discord', 1])
    assert.match(r.missed, why)
    assert.match(logged, why)
  }
  // Nothing to fall back on, then nothing left: an answer, never a throw.
  discordUp = false
  assert.deepEqual([(await notify(hello)).ok, (await notify(hello)).via], [false, 'Discord'])
  await setup({ discordWebhook: '' })
  const alone = await notify(hello)
  assert.deepEqual([alone.ok, alone.via], [false, 'ntfy'])
})

test('an ntfy that never answers is given up on after ten seconds', async (t) => {
  await setup({ discordWebhook: WEBHOOK, ntfy: { server: SERVER, topic: TOPIC } })
  // Headers and then silence: the wait for the body is held to the same limit.
  const asked = new Promise((r) => (answer = (req, res) => (res.write('{'), r())))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sending = notify(hello)
  await asked
  t.mock.timers.tick(10_000)
  assert.match((await sending).missed, /did not answer in time/)
  assert.equal(posts.length, 1)
})

test('the test message says ntfy failed even though Discord would have caught it', async () => {
  assert.equal((await testNotify()).ok, false)
  await setup({ discordWebhook: WEBHOOK })
  assert.deepEqual(await testNotify(), { ok: true, via: 'Discord' })
  await setup({ ntfy: { server: SERVER, topic: TOPIC } })
  posts = []
  assert.deepEqual(await testNotify(), { ok: true, via: 'ntfy' })
  answer = refuse(401, '{"error":"unauthorized"}')
  const r = await testNotify()
  assert.equal(r.ok, false)
  assert.match(r.error, /^ntfy did not take the test: it answered 401: unauthorized\. .*go to Discord/)
  assert.equal(posts.length, 0)
})

// ── settings and the token ────────────────────────────────────────────────────────────

test('an address is an origin and nothing more; a topic is ntfy’s alphabet', () => {
  assert.equal(ntfyAddress(' https://ntfy.example.com/ '), 'https://ntfy.example.com')
  assert.equal(ntfyAddress('http://192.0.2.1:2586'), 'http://192.0.2.1:2586')
  for (const bad of ['', 'ntfy.example.com', 'ftp://ntfy.example.com', 'https://', 'https://me:pw@ntfy.example.com', 'https://me@ntfy.example.com', 'https://ntfy.example.com/topic', 'https://ntfy.example.com/?auth=x', 'https://ntfy.example.com/#x', null]) assert.equal(ntfyAddress(bad), '', String(bad))
  assert.ok(validTopic('My_topic-1') && validTopic('a'.repeat(64)))
  for (const bad of ['', 'a b', 'a/b', 'a'.repeat(65), 'é', 'a\n']) assert.ok(!validTopic(bad), JSON.stringify(bad))
})

test('one destination is saved, changed and cleared without disturbing the other', async () => {
  await setup({ discordWebhook: WEBHOOK, onRestart: true })
  await setup({ ntfy: { server: `${SERVER}/`, topic: TOPIC, token: TOKEN } })
  assert.deepEqual((await readSettings()).notify, { onRestart: true, ntfy: { server: SERVER, topic: TOPIC, secret: 'ntfy-token' } })
  assert.equal(await tokenValue('discord-webhook'), WEBHOOK)

  await setup({ discordWebhook: '' })
  assert.deepEqual((await notifySettings()).ntfy, { configured: true, server: SERVER, topic: TOPIC, token: true, tokenMissing: false })
  await setup({ discordWebhook: WEBHOOK })

  // A blank token is one the page could not show, not one taken away.
  await setup({ ntfy: { server: SERVER, topic: 'other', token: '' } })
  assert.equal(await tokenValue('ntfy-token'), TOKEN)
  await setup({ onRestart: false })
  assert.equal((await readSettings()).notify.ntfy.topic, 'other')
  await setup({ ntfy: { clearToken: true } })
  assert.equal(await tokenValue('ntfy-token'), '')
  assert.deepEqual((await readSettings()).notify.ntfy, { server: SERVER, topic: 'other', secret: '' })

  await setup({ ntfy: { token: TOKEN } })
  await setup({ ntfy: null })
  assert.equal(await tokenValue('ntfy-token'), '')
  assert.deepEqual(await notifySettings(), { configured: true, ntfy: { configured: false, server: '', topic: '', token: false, tokenMissing: false }, discord: { configured: true, hint: '…abcdef' }, onRestart: false })
})

test('a save with anything wrong in it writes nothing', async () => {
  await setup({ discordWebhook: WEBHOOK, ntfy: { server: SERVER, topic: TOPIC, token: TOKEN } })
  const before = [await notifySettings(), await tokenValue('ntfy-token'), await tokenValue('discord-webhook')]
  for (const bad of [
    { ntfy: { server: 'https://me:hunter2@ntfy.example.com', topic: TOPIC } },
    { ntfy: { server: SERVER, topic: 'a b', token: 'another' } },
    { ntfy: { server: '', topic: '' } },
    { ntfy: { server: SERVER, topic: TOPIC, token: 'two\nlines-hunter2' } },
    { ntfy: 'https://ntfy.example.com' },
    { discordWebhook: 'https://discord.com/api/webhooks/2/new', ntfy: { topic: '' } },
    { discordWebhook: 'https://example.com', ntfy: null, onRestart: true },
  ]) {
    const r = await saveNotifySettings(bad)
    assert.equal(r.ok, false, JSON.stringify(bad))
    assert.ok(!r.error.includes('hunter2'))
    assert.deepEqual([await notifySettings(), await tokenValue('ntfy-token'), await tokenValue('discord-webhook')], before)
  }
})

test('an imported file is held to the same rules, and a token it names but this machine lacks is said', async () => {
  const s = await readSettings()
  await writeSettings({ ...s, notify: { ntfy: { server: 'https://me:pw@ntfy.example.com', topic: 'a b', secret: '' } } })
  assert.deepEqual((await readSettings()).notify, { onRestart: false, ntfy: { server: '', topic: '', secret: '' } })
  await writeSettings({ ...s, notify: undefined })
  assert.equal((await notifySettings()).configured, false, 'an export from before ntfy')
  await writeSettings({ ...s, notify: { onRestart: true, ntfy: { server: SERVER, topic: TOPIC, secret: 'ntfy-token' } } })
  assert.equal((await notifySettings()).ntfy.tokenMissing, true)
  assert.deepEqual(await missingOnThisMachine(), [{ what: `ntfy's access token for ${SERVER}`, where: 'General › Notifications' }])
  await setup({ ntfy: null })
  assert.deepEqual(await missingOnThisMachine(), [{ what: 'The Discord webhook', where: 'General › Notifications' }])
})

/** A request to the page's API, answered as it would be sent. */
async function api(method, url, body) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  Object.assign(req, { method, url, headers: { host: '127.0.0.1:5274', origin: 'http://127.0.0.1:5274', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } })
  const res = { headersSent: false, on() {}, once() {}, setHeader() {}, writeHead(status) { this.status = status }, end(text) { this.text = String(text) } }
  await apiMiddleware(req, res, null)
  return res
}

test('the token is in no answer, no export, no list of secrets, no error and no log', async () => {
  let seen = (await api('PUT', '/api/notify', { ntfy: { server: SERVER, topic: TOPIC, token: TOKEN } })).text
  assert.equal(await tokenValue('ntfy-token'), TOKEN)
  for (const url of ['/api/notify', '/api/setup/export', '/api/secrets']) {
    const res = await api('GET', url)
    assert.equal(res.status, 200, url)
    seen += res.text
  }
  assert.equal((await listSecrets()).find((s) => s.name === 'ntfy-token').hint, 'an ntfy access token')
  // A server that says back what it was sent, the token across the place its words are cut.
  answer = (req, res) => refuse(400, JSON.stringify({ error: `${'x'.repeat(185)} ${req.headers.authorization}` }))(req, res)
  const failed = await api('POST', '/api/notify/test')
  assert.equal(failed.status, 400)
  assert.match(failed.text, /ntfy did not take the test/)
  seen += failed.text + JSON.stringify(await notify(hello))
  // One Node will not put in a header, saved under Keys and tokens, past this check.
  seen += JSON.stringify(await postNtfy({ server: SERVER, topic: TOPIC, token: `${TOKEN}\n${TOKEN}` }, { title: 't', description: 'd' }))
  answer = (req) => req.socket.destroy()
  seen += JSON.stringify(await testNotify())
  assert.ok(!(seen + logged).includes(TOKEN.slice(0, 8)), seen + logged)
  assert.ok(!fs.readFileSync(path.join(process.env.OUTPOST_CONFIG, 'settings.json'), 'utf8').includes(TOKEN))
})

test('the token never goes to another server: a new address needs it again, or none', async () => {
  const other = SERVER.replace('127.0.0.1', 'localhost')
  assert.notEqual(ntfyAddress(other), SERVER)
  await setup({ ntfy: { server: SERVER, topic: TOPIC, token: TOKEN } })
  // By the page and the API: refused, saying so, and nothing changed.
  const refused = await api('PUT', '/api/notify', { ntfy: { server: other, topic: TOPIC, token: '' } })
  assert.equal(refused.status, 400)
  assert.match(refused.text, /saved token is for http:.*not sent to another server/)
  assert.equal((await notifySettings()).ntfy.server, SERVER)
  assert.equal((await api('PUT', '/api/notify', { ntfy: { server: `${SERVER}/`, topic: 'other' } })).status, 200, 'a new topic is the same server')
  // By an import: taken, with the token left behind and named as missing.
  const { settings } = JSON.parse((await api('GET', '/api/setup/export')).text)
  settings.notify.ntfy.server = `http://127.0.0.2:${ntfy.address().port}`
  const imported = await api('POST', '/api/setup/import', { settings })
  assert.equal(imported.status, 200, imported.text)
  assert.match(imported.text, /ntfy's access token for http:\/\/127\.0\.0\.2/)
  assert.deepEqual((await notifySettings()).ntfy, { configured: true, server: settings.notify.ntfy.server, topic: 'other', token: false, tokenMissing: true })
  // And by the file itself, to a server that would hear it.
  const s = await readSettings()
  await writeSettings({ ...s, notify: { ntfy: { server: SERVER, topic: TOPIC, secret: '' } } })
  await notify(hello)
  assert.equal(published.at(-1).auth, undefined, 'a token the settings do not name is not sent')
  await addToken('ntfy-token', TOKEN, { server: 'https://ntfy.example.com' })
  await writeSettings({ ...s, notify: { ntfy: { server: SERVER, topic: TOPIC, secret: 'ntfy-token' } } })
  await notify(hello)
  assert.equal(published.at(-1).auth, undefined, 'nor one saved for another server')
  // Pasted again it is sent; removed, the address is free to change.
  await setup({ ntfy: { token: TOKEN } })
  await notify(hello)
  assert.equal(published.at(-1).auth, `Bearer ${TOKEN}`)
  await setup({ ntfy: { server: 'https://ntfy.example.com', clearToken: true } })
  assert.equal(await tokenValue('ntfy-token'), '')
})

test('an import that says nothing of ntfy leaves it as it is; one that does decides', async () => {
  await setup({ ntfy: { server: SERVER, topic: TOPIC, token: TOKEN } })
  const { settings } = JSON.parse((await api('GET', '/api/setup/export')).text)
  const { ntfy: kept, ...old } = settings.notify
  for (const notify of [{ ...old, onRestart: true }, undefined]) {
    assert.equal((await api('POST', '/api/setup/import', { settings: { ...settings, notify } })).status, 200)
    assert.deepEqual((await readSettings()).notify, { onRestart: Boolean(notify), ntfy: kept })
    assert.equal((await notifySettings()).ntfy.token, true)
  }
  assert.equal((await api('POST', '/api/setup/import', { settings: { ...settings, notify: { ntfy: { server: '', topic: '', secret: '' } } } })).status, 200)
  assert.equal((await notifySettings()).configured, false)
})

test('a token removed under Keys and tokens stops with the next message', async () => {
  await setup({ ntfy: { server: SERVER, topic: TOPIC, token: TOKEN } })
  await removeSecret('ntfy-token')
  await notify(hello)
  assert.equal(published[0].auth, undefined)
})

// ── the tool ──────────────────────────────────────────────────────────────────────────

configureMcp({ roster: async () => ({ threads: [{ title: 'Fix it', project: 'app', workspace: { id: 'ws1' } }] }) })
const grant = await mintMcpToken('ws1', ['work'])
async function rpc(method, params) {
  const r = await realFetch(`http://127.0.0.1:${mcp.address().port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${grant}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  return r.json()
}
const listed = async () => (await rpc('tools/list')).result.tools.filter((t) => /_send$/.test(t.name))
const call = async (name) => {
  const r = await rpc('tools/call', { name, arguments: { message: 'All **done**', title: 'Report' } })
  return r.error?.message || r.result.content[0].text
}

test('discord_send is offered with either destination, and its description names no service', async () => {
  assert.deepEqual(await listed(), [])
  assert.match(await call('discord_send'), /Unknown tool/)
  for (const s of [{ discordWebhook: WEBHOOK }, { discordWebhook: '', ntfy: { server: SERVER, topic: TOPIC } }]) {
    await setup(s)
    const tools = await listed()
    assert.deepEqual(tools.map((t) => t.name), ['discord_send'])
    assert.ok(!/discord|ntfy/i.test(JSON.stringify([tools[0].description, tools[0].inputSchema])))
  }
})

test('its answer says which service took the message', async () => {
  const before = Date.now()
  await setup({ discordWebhook: WEBHOOK })
  assert.equal(await call('discord_send'), 'Sent to Discord.')
  assert.equal(posts[0].description, 'All **done**')
  assert.ok(discordSentSince('ws1', before))
  await setup({ ntfy: { server: SERVER, topic: TOPIC } })
  assert.equal(await call('discord_send'), 'Sent to ntfy.')
  assert.deepEqual(published[0].body, { topic: TOPIC, title: 'Report', message: 'All done\n\n— Fix it · app', priority: 3, tags: ['speech_balloon'] })
  answer = refuse(507, '')
  assert.equal(await call('discord_send'), 'Sent to Discord, since ntfy did not take it: it answered 507.')
  discordUp = false
  assert.match(await call('discord_send'), /^Error: ntfy did not take it: it answered 507\. Nor did Discord: Discord answered 404/)
})
