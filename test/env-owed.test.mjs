// A `.env.local` left unwritten because Infisical did not answer is written once it answers again
// (docs/modules/workspaces-data.md, *Environment*). Chats are prepared for real, on a repo made
// here; their container and session are stood in for, and a local server stands in for Infisical.
import { test, mock, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-env-owed-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS', 'UPLOADS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
process.env.OUTPOST_AUTH = path.join(tmp, 'auth.json')
process.env.OUTPOST_NOTIFY = path.join(tmp, 'no-old-webhook.json')
fs.mkdirSync(process.env.HOME)
fs.writeFileSync(path.join(process.env.HOME, '.claude.json'), '{}')
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const origin = path.join(tmp, 'origin')
const git = (...args) => execFileSync('git', ['-C', origin, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args])
fs.mkdirSync(origin)
git('init', '-q', '-b', 'main')
fs.writeFileSync(path.join(origin, 'README.md'), 'app\n')
git('add', 'README.md')
git('commit', '-q', '-m', 'first')

let up = false
let asked = 0
/** Holds every answer until it settles. */
let gate = null
const infisical = http.createServer((req, res) => {
  asked++
  const send = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  req.resume()
  req.on('end', async () => {
    await gate
    if (!up) return send(503, { statusCode: 503 })
    if (req.url.endsWith('/login')) return send(200, { accessToken: 'access', expiresIn: 7200 })
    send(200, { secrets: [{ secretKey: 'APP_TOKEN', secretValue: 'not-a-real-value' }] })
  })
})
await new Promise((r) => infisical.listen(0, '127.0.0.1', r))
after(() => {
  infisical.close()
  infisical.closeAllConnections()
})
const INFISICAL = `http://127.0.0.1:${infisical.address().port}`
for (const k of ['log', 'warn']) console[k] = () => {}

const containers = await import('../server/containers/index.mjs')
mock.module('../server/containers/index.mjs', {
  namedExports: {
    ...containers,
    containerPlan: async () => ({ use: true, image: 'image', mounts: [], env: {}, network: 'private', ports: [] }),
    removeContainers: async () => {},
    removeContainerFiles: async () => {},
  },
})
/** What reached a session: every prompt, with the block ahead of it. */
const prompts = []
const records = []
const structured = await import('../server/launchers/structured.mjs')
mock.module('../server/launchers/structured.mjs', {
  namedExports: {
    ...structured,
    start: async ({ workspaceId }) => {
      const record = { id: workspaceId, sessionId: workspaceId, workspaceId, unit: 'unit', startedAt: Date.now(), args: [] }
      records.push(record)
      return { ok: true, target: 'target', record }
    },
    sendPrompt: async (rec, text, { lead = '' } = {}) => (prompts.push({ id: rec.workspaceId, text, lead }), { ok: true }),
    allRecords: async () => records,
    recordForSession: async (id) => records.find((r) => r.sessionId === id),
  },
})

const { addProviderLogin, addRef } = await import('../server/secrets/index.mjs')
const { LOGIN } = await import('../server/secrets/infisical.mjs')
const { readSettings, writeSettings } = await import('../server/config.mjs')
const { envSecretName, saveRepo } = await import('../server/workspaces/catalogue.mjs')
const workspaces = await import('../server/workspaces/index.mjs')

await addProviderLogin(LOGIN, 'not-a-real-client-secret', INFISICAL)
const settings = await readSettings()
await writeSettings({ ...settings, integrations: { ...settings.integrations, infisical: { url: INFISICAL, environment: 'prod', clientId: 'id' } } })

/** A repo whose secret is read from a folder of its own, so nothing is held for it yet. */
async function repoReading(name, key = 'APP_TOKEN') {
  const repo = await saveRepo({ name, url: origin, env: [{ name: 'PLAIN', value: 'one', secret: false }, { name: 'APP_TOKEN', value: '', secret: true }] })
  await addRef(envSecretName(repo.id, 'APP_TOKEN'), { provider: 'infisical', project: 'p1', environment: 'prod', path: `/${name}`, key }, { projectName: 'outpost' })
  return repo
}

const until = async (what, ready) => {
  for (const end = performance.now() + 10_000; !ready(); await new Promise((r) => setTimeout(r, 10))) assert.ok(performance.now() < end, `never: ${what}`)
}
/** The clock put a minute on at each look: a read that failed is held that long, and not asked again (infisical.mjs). */
const realNow = Date.now
let ahead = 0
Date.now = () => realNow() + ahead
const minutely = (ready) => () => {
  ahead += 61_000
  return ready()
}
const dirOf = (id) => path.join(process.env.OUTPOST_WORKSPACES, id)
const manifestOf = (id) => JSON.parse(fs.readFileSync(path.join(dirOf(id), 'workspace.json'), 'utf8'))
const envFile = (id, repo) => path.join(dirOf(id), repo.id, '.env.local')
const envText = (id, repo) => (fs.existsSync(envFile(id, repo)) ? fs.readFileSync(envFile(id, repo), 'utf8') : '')
const logLines = (id) => fs.readFileSync(path.join(dirOf(id), 'prepare.log'), 'utf8').split('\n').filter((l) => l.includes('was left as it was')).length
const WRITTEN = /PLAIN=one\nAPP_TOKEN=not-a-real-value\n/

async function prepared(repo) {
  const { id } = await workspaces.createWorkspace({ repos: [{ id: repo.id }], prompt: 'go' }, {})
  await until('the chat is prepared', () => manifestOf(id).promptSentAt > 0)
  return id
}

/** `for` enough ticks of a fast timer that one which was going to act has. */
const ticks = async (ms = 300) => new Promise((r) => setTimeout(r, ms))

test('a chat prepared while Infisical is down has .env.local written when it answers, and is told with its next message', async () => {
  up = false
  const repo = await repoReading('app')
  const first = await prepared(repo)
  const second = await prepared(repo)
  const deleted = await prepared(repo)
  for (const id of [first, second, deleted]) {
    assert.equal(fs.existsSync(envFile(id, repo)), false)
    assert.deepEqual(manifestOf(id).envOwed, { [repo.id]: { down: true } })
    // Told with the first prompt, which clears that and not what is owed.
    assert.match(prompts.find((p) => p.id === id).lead, /tone="failure".*APP_TOKEN could not be read[^]*by itself once it can be read/)
    assert.deepEqual(manifestOf(id).envUnread, {})
  }

  const sent = prompts.length
  const stop = workspaces.startEnvRetry(20)
  try {
    const before = asked
    await until('it tries again', minutely(() => asked > before + 2))
    // Still down, nothing is said or logged again.
    assert.equal(logLines(first), 1)
    assert.deepEqual(manifestOf(first).envUnread, {})

    assert.equal((await workspaces.deleteWorkspace(deleted, { force: true })).ok, true)
    up = true
    await until('both are written', minutely(() => [first, second].every((id) => manifestOf(id).envWritten?.[repo.id])))
    await ticks()
  } finally {
    stop()
  }
  for (const id of [first, second]) {
    assert.match(envText(id, repo), WRITTEN)
    assert.deepEqual(manifestOf(id).envOwed, {})
  }
  assert.equal(fs.existsSync(dirOf(deleted)), false)
  assert.equal(prompts.length, sent, 'no turn is started for it')

  const next = await workspaces.personMessage(first, 'carry on')
  assert.match(next.lead, /<outpost-note tone="success">\.env\.local in app is written now\.<\/outpost-note>/)
  await next.commit()
  assert.equal((await workspaces.personMessage(first, 'and again')).lead, '')
})

test('what is owed outlives a restart', async () => {
  up = false
  const repo = await repoReading('later')
  const id = await prepared(repo)
  assert.equal(fs.existsSync(envFile(id, repo)), false)

  // The module again, holding nothing: the manifests on disk are all it has.
  const restarted = await import('../server/workspaces/index.mjs?restarted')
  up = true
  const stop = restarted.startEnvRetry(20)
  try {
    await until('it is written', minutely(() => manifestOf(id).envWritten?.[repo.id]))
  } finally {
    stop()
  }
  assert.match(envText(id, repo), WRITTEN)
  assert.deepEqual(manifestOf(id).envOwed, {})
})

test('a key found gone once Infisical answers is said once and waits for a save', async () => {
  up = false
  const repo = await repoReading('missing', 'NOT_THERE')
  const id = await prepared(repo)
  up = true
  const restarted = await import('../server/workspaces/index.mjs?gone')
  const stop = restarted.startEnvRetry(20)
  try {
    await until('the reason changes', minutely(() => manifestOf(id).envOwed[repo.id].down === false))
    await ticks()
  } finally {
    stop()
  }
  assert.equal(logLines(id), 2)
  assert.match(manifestOf(id).envUnread[repo.id], /Infisical has no NOT_THERE/)
  assert.equal(fs.existsSync(envFile(id, repo)), false)

  // A save is what writes it: the key picked again, and the mark goes.
  await addRef(envSecretName(repo.id, 'APP_TOKEN'), { provider: 'infisical', project: 'p1', environment: 'prod', path: '/picked-again', key: 'APP_TOKEN' }, { projectName: 'outpost' })
  await restarted.refreshEnvFor(repo.id)
  assert.match(envText(id, repo), WRITTEN)
  assert.deepEqual(manifestOf(id).envOwed, {})
})

/** A promise and what settles it. */
const latch = () => {
  let open
  return { shut: new Promise((r) => (open = r)), open }
}

test('a retry still writing when the repo is saved does not land over the save', async () => {
  up = false
  const repo = await repoReading('raced')
  const id = await prepared(repo)

  // The retry's read of the file is held: its mark has been checked and its write is still to come.
  const { shut, open } = latch()
  let holding = false
  const readFile = fsp.readFile
  const reads = mock.method(fsp, 'readFile', async (file, ...rest) => {
    if (file === envFile(id, repo) && !holding) {
      holding = true
      await shut
    }
    return readFile.call(fsp, file, ...rest)
  })
  up = true
  const stop = workspaces.startEnvRetry(20)
  try {
    await until('the retry is writing', minutely(() => holding))
    await saveRepo({ ...repo, env: [{ name: 'PLAIN', value: 'two', secret: false }, { name: 'APP_TOKEN', value: '', secret: true }] })
    const save = workspaces.refreshEnvFor(repo.id)
    await ticks()
    open()
    await save
    await ticks()
  } finally {
    stop()
    open()
    reads.mock.restore()
  }
  assert.match(envText(id, repo), /PLAIN=two\n/)
  assert.deepEqual(manifestOf(id).envOwed, {})
})

test('a save whose read waits does not land over a later save', async () => {
  up = true
  const repo = await repoReading('twice')
  const id = await prepared(repo)
  // Past what a read is held for, so the next one asks Infisical again.
  ahead += 61_000

  const { shut, open } = latch()
  gate = shut
  try {
    const before = asked
    const first = workspaces.refreshEnvFor(repo.id)
    await until('the first save is reading', () => asked > before)
    // Nothing of the second is read from Infisical, so nothing holds it.
    await saveRepo({ ...repo, env: [{ name: 'PLAIN', value: 'two', secret: false }] })
    const second = workspaces.refreshEnvFor(repo.id)
    await ticks()
    open()
    await Promise.all([first, second])
  } finally {
    gate = null
    open()
  }
  assert.match(envText(id, repo), /PLAIN=two\n/)
})

test('a retry whose read waited out a save writes nothing', async () => {
  up = false
  const repo = await repoReading('overtaken')
  const id = await prepared(repo)

  const { shut, open } = latch()
  gate = shut
  up = true
  const before = asked
  const stop = workspaces.startEnvRetry(20)
  try {
    await until('the retry is reading', minutely(() => asked > before))
    await saveRepo({ ...repo, env: [{ name: 'PLAIN', value: 'two', secret: false }] })
    await workspaces.refreshEnvFor(repo.id)
    open()
    await ticks()
  } finally {
    stop()
    gate = null
    open()
  }
  assert.match(envText(id, repo), /PLAIN=two\n/)
})
