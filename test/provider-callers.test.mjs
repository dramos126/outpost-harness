// What uses a key, while Infisical does not answer (docs/modules/setup.md, *References*): nothing
// is deleted, written over or done with another login, and each says why. A local server stands
// in for Infisical, another for ntfy; `fetch` answers for Discord, and nothing else is reached.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-provider-callers-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS', 'UPLOADS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
process.env.OUTPOST_AUTH = path.join(tmp, 'auth.json')
process.env.OUTPOST_NOTIFY = path.join(tmp, 'old-webhook.json')
fs.mkdirSync(process.env.HOME)
// Deleting a chat asks podman for its containers; this one has none, and the real one is not asked.
const bin = path.join(tmp, 'bin')
fs.mkdirSync(bin)
fs.writeFileSync(path.join(bin, 'podman'), '#!/bin/sh\n', { mode: 0o755 })
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`
fs.mkdirSync(process.env.OUTPOST_DATA)
fs.writeFileSync(process.env.OUTPOST_NOTIFY, JSON.stringify({ discordWebhook: 'https://discord.com/api/webhooks/1/the-old-one' }))

const listen = async (handler) => {
  const server = http.createServer(handler)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  after(() => {
    server.close()
    server.closeAllConnections()
  })
  return `http://127.0.0.1:${server.address().port}`
}

/** Infisical: down until `up` is set; `asked` counts what reached it; `held`, when a list, keeps its answers back. */
let up = false
let held = null
let asked = 0
const INFISICAL = await listen((req, res) => {
  asked++
  const send = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  req.resume()
  req.on('end', () => {
    if (held) return held.push(() => send(503, { statusCode: 503 }))
    if (!up) return send(503, { statusCode: 503 })
    if (req.url.endsWith('/login')) return send(200, { accessToken: 'access', expiresIn: 7200 })
    send(200, { secrets: [{ secretKey: 'APP_TOKEN', secretValue: 'not-a-real-value-new' }] })
  })
})

let published = []
const NTFY = await listen((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    published.push(JSON.parse(body))
    res.end(JSON.stringify({ id: 'x', event: 'message' }))
  })
})

let posts = 0
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const { hostname } = new URL(url)
  if (hostname === 'discord.com') return posts++, new Response(null, { status: 204 })
  assert.equal(hostname, '127.0.0.1', 'a test reaches nothing off this machine')
  return realFetch(url, init)
}
for (const k of ['log', 'warn']) console[k] = () => {}

const { addProviderLogin, addRef, addToken } = await import('../server/secrets/index.mjs')
const { LOGIN } = await import('../server/secrets/infisical.mjs')
const { readSettings, writeSettings } = await import('../server/config.mjs')
const { remoteFor, usableTools } = await import('../server/integrations.mjs')
const { notify, notifySettings, saveNotifySettings, testNotify } = await import('../server/notify/index.mjs')
const { missingOnThisMachine } = await import('../server/machine.mjs')
const { haConfig } = await import('../server/homeassistant/client.mjs')
const { cfRequest } = await import('../server/cloudflare/client.mjs')
const { startGoogleSignIn } = await import('../server/google/client.mjs')
const { envSecretName, saveRepo } = await import('../server/workspaces/catalogue.mjs')
const { deleteWorkspace, refreshEnvFor } = await import('../server/workspaces/index.mjs')
const { recordResult, watchCommit } = await import('../server/jenkins-results.mjs')

after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const DOWN = /Infisical does not answer/
const ref = (name, server) => addRef(name, { provider: 'infisical', project: 'p1', environment: 'prod', path: '/', key: 'APP_TOKEN' }, { projectName: 'outpost', server })
const stored = (name) => JSON.parse(fs.readFileSync(path.join(process.env.OUTPOST_SECRETS, 'index.json'), 'utf8')).entries[name]

await addProviderLogin(LOGIN, 'not-a-real-client-secret', INFISICAL)
for (const name of ['discord-webhook', 'github', 'jenkins', 'homeassistant', 'cloudflare', 'google-client']) await ref(name)
{
  const s = await readSettings()
  await writeSettings({
    ...s,
    integrations: {
      ...s.integrations,
      infisical: { url: INFISICAL, environment: 'prod', clientId: 'id' },
      github: { secret: 'github' },
      jenkins: { ...s.integrations.jenkins, url: 'http://127.0.0.1:9', user: 'u', secret: 'jenkins' },
      homeassistant: { url: 'http://127.0.0.1:9', secret: 'homeassistant' },
      cloudflare: { secret: 'cloudflare' },
      google: { ...s.integrations.google, clientId: '1-a.apps.googleusercontent.com', clientSecret: 'google-client' },
    },
  })
}

test('usableTools still answers, and asks the provider nothing', async () => {
  const names = ['github_pulls', 'jenkins_build', 'ha_states', 'cloudflare_get', 'discord_send', 'ask']
  assert.deepEqual(await usableTools(names), names)
  assert.equal(asked, 0)
})

test('the old webhook file does not write over an entry that cannot be read', async () => {
  const s = await notifySettings()
  assert.ok(stored('discord-webhook').ref)
  assert.equal(stored('discord-webhook').value, undefined)
  assert.equal(s.discord.configured, true)
  assert.equal(s.discord.hint, 'outpost › APP_TOKEN')
  assert.match(s.discord.error, DOWN)
})

test('notification settings are saved, the webhook left alone, and ntfy gets a message while Discord’s key is down', async () => {
  const before = stored('discord-webhook')
  const saved = await saveNotifySettings({ ntfy: { server: NTFY, topic: 'outpost' }, onRestart: true })
  assert.equal(saved.ok, true, saved.error)
  assert.deepEqual(stored('discord-webhook'), before)
  assert.deepEqual(await notify({ event: 'chat-message', message: 'hello' }), { ok: true, via: 'ntfy' })
  assert.equal(published.length, 1)
  assert.equal(posts, 0)
})

test('with ntfy’s token unreadable nothing is sent there as nobody, and Discord takes the message', async () => {
  await addToken('discord-webhook', 'https://discord.com/api/webhooks/1/typed')
  await ref('ntfy-token', NTFY)
  const s = await readSettings()
  await writeSettings({ ...s, notify: { ...s.notify, ntfy: { ...s.notify.ntfy, secret: 'ntfy-token' } } })
  published = []

  const r = await notify({ event: 'chat-message', message: 'hello' })
  assert.equal(r.ok, true)
  assert.equal(r.via, 'Discord')
  assert.match(r.missed, DOWN)
  assert.equal(posts, 1)
  assert.equal(published.length, 0)

  assert.match((await testNotify()).error, DOWN)
  const view = await notifySettings()
  assert.equal(view.ntfy.tokenMissing, false)
  assert.match(view.ntfy.error, DOWN)
  assert.ok((await missingOnThisMachine()).some((m) => m.what.startsWith('ntfy') && DOWN.test(m.what)))
})

test('remoteFor throws with the reason, never this machine’s own access', async () => {
  const url = 'git@github.com:example/app.git'
  await assert.rejects(remoteFor({ url }), DOWN)
  await assert.rejects(remoteFor({ url, auth: 'github' }), DOWN)
})

test('the clients say Infisical does not answer, not that they are not set up', async () => {
  await assert.rejects(haConfig(), DOWN)
  await assert.rejects(cfRequest('GET', '/zones'), DOWN)
  assert.match((await startGoogleSignIn()).error, DOWN)
})

test('a Jenkins result is still recorded when the repo cannot be fetched', async () => {
  const repo = await saveRepo({ name: 'built', url: 'https://github.com/example/built.git' })
  await watchCommit({ workspaceId: 'aaaa0009', repoId: repo.id, repoName: repo.name, commit: 'a'.repeat(40) })
  const r = await recordResult({ job: 'app', number: 1, result: 'SUCCESS', commit: 'b'.repeat(40) })
  assert.equal(r.ok, true)
})

test('.env.local keeps its variable until it can be read, the outage waited out once and a chat deleted meanwhile left deleted', async (t) => {
  // A failed read is held a minute, and the tests before this one made some.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const minute = () => t.mock.timers.tick(61_000)
  const repo = await saveRepo({ name: 'app', url: 'https://github.com/example/app.git', env: [{ name: 'PLAIN', value: 'one', secret: false }, { name: 'APP_TOKEN', value: '', secret: true }] })
  await ref(envSecretName(repo.id, 'APP_TOKEN'))
  const before = '# >>> outpost\nAPP_TOKEN=not-a-real-value-old\n# <<< outpost\n'
  const chat = (id) => {
    const dir = path.join(process.env.OUTPOST_WORKSPACES, id)
    const checkout = path.join(dir, repo.id)
    fs.mkdirSync(checkout, { recursive: true })
    const file = path.join(checkout, '.env.local')
    fs.writeFileSync(file, before)
    fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify({ id, name: 'chat', status: 'ready', repos: [{ id: repo.id, name: 'app', path: checkout }], primary: checkout }))
    return { dir, file, manifest: () => JSON.parse(fs.readFileSync(path.join(dir, 'workspace.json'), 'utf8')) }
  }
  // Read from disk in this order, so the first is the one waiting on the read.
  const first = chat('aaaa0001')
  const second = chat('aaaa0002')

  minute()
  const start = asked
  await refreshEnvFor(repo.id)
  assert.equal(asked - start, 1)
  for (const c of [first, second]) {
    assert.equal(fs.readFileSync(c.file, 'utf8'), before)
    assert.match(c.manifest().envUnread[repo.id], /APP_TOKEN could not be read: Infisical does not answer/)
    assert.match(fs.readFileSync(path.join(c.dir, 'prepare.log'), 'utf8'), /\.env\.local in app was left as it was/)
  }

  minute()
  held = []
  const refresh = refreshEnvFor(repo.id)
  while (!held.length) await new Promise((r) => setTimeout(r, 10))
  assert.equal((await deleteWorkspace('aaaa0001', { force: true })).ok, true)
  held.forEach((answer) => answer())
  held = null
  await refresh
  assert.equal(fs.existsSync(first.dir), false)

  up = true
  minute()
  await refreshEnvFor(repo.id)
  assert.equal(fs.existsSync(first.dir), false)
  assert.match(fs.readFileSync(second.file, 'utf8'), /PLAIN=one\nAPP_TOKEN=not-a-real-value-new/)
  assert.equal(second.manifest().envUnread[repo.id], undefined)
})
