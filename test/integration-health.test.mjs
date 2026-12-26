// Whether each integration last worked (docs/modules/integrations.md, *Whether it last worked*):
// Outpost's real API, clients, hooks and secret store, against services faked at the fetch seam, a
// fake `ssh` and a fake `claude`. What it holds: a refused credential or a service out of reach
// reads failing, the next success connected; a missing item, a permission one thing lacks or a
// call given up changes nothing; a save reads unchecked, and a call begun before it writes nothing
// after it; no secret reaches the record; and nothing is called just to fill a status in.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-health-'))
for (const dir of ['data', 'config', 'secrets', 'sessions', 'workspaces', 'bin']) fs.mkdirSync(path.join(tmp, dir))
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_CONFIG = path.join(tmp, 'config')
process.env.OUTPOST_SECRETS = path.join(tmp, 'secrets')
process.env.OUTPOST_SESSIONS = path.join(tmp, 'sessions')
process.env.OUTPOST_WORKSPACES = path.join(tmp, 'workspaces')
process.env.OUTPOST_AUTH = path.join(tmp, 'auth.json')
delete process.env.OUTPOST_TOKEN

/** A program that does what the file beside it says: `<exit code>` then what it prints on stderr. */
function fake(name) {
  const says = path.join(tmp, `${name}.says`)
  const bin = path.join(tmp, 'bin', name)
  fs.writeFileSync(bin, `#!/bin/sh\ncode=$(head -n 1 '${says}')\nif [ "$code" = 0 ]; then echo OK; else tail -n +2 '${says}' >&2; fi\nexit "$code"\n`, { mode: 0o700 })
  return (code, stderr = '') => fs.writeFileSync(says, `${code}\n${stderr}\n`)
}
const sshSays = fake('ssh')
// A key is two files; `ssh-keygen` is not on every machine that runs this.
fs.writeFileSync(path.join(tmp, 'bin', 'ssh-keygen'), `#!/bin/sh\nfor f in "$@"; do :; done\ncase " $* " in *" -t "*) echo key > "$f"; echo "ssh-ed25519 AAAA test" > "$f.pub";; *" -lf "*) echo "256 SHA256:test";; *) exit 1;; esac\n`, { mode: 0o700 })
const claudeSays = fake('claude')
// What it was last run with, an argument to a line.
const claudeArgs = path.join(tmp, 'claude.args')
fs.writeFileSync(path.join(tmp, 'bin', 'claude'), fs.readFileSync(path.join(tmp, 'bin', 'claude'), 'utf8').replace('#!/bin/sh\n', `#!/bin/sh\nprintf '%s\\n' "$@" > '${claudeArgs}'\n`))
// The session units running: every chat here but `ENDED_CHAT`'s.
fs.writeFileSync(path.join(tmp, 'bin', 'systemctl'), `#!/bin/sh\ncase "$2" in\n  list-units) printf '%s.service\\n' outpost-session-old outpost-session-new;;\n  is-active) case "$3" in *-old|*-new) echo active;; *) echo inactive;; esac;;\nesac\n`, { mode: 0o700 })
process.env.PATH = `${path.join(tmp, 'bin')}:${process.env.PATH}`
process.env.OUTPOST_CLAUDE_BIN = path.join(tmp, 'bin', 'claude')

// Chats Outpost started: one from before any sign-in was saved, one from after every save, and one
// as late that has ended since.
const OLD_CHAT = 'aaaaaaaa-0000-0000-0000-000000000001'
const NEW_CHAT = 'aaaaaaaa-0000-0000-0000-000000000002'
const ENDED_CHAT = 'aaaaaaaa-0000-0000-0000-000000000004'
const chat = (id, sessionId, startedAt) => [id, { id, sessionId, model: 'm', dir: path.join(tmp, 'sessions', id), unit: `outpost-session-${id}`, workspaceId: id, startedAt }]
fs.writeFileSync(path.join(tmp, 'data', 'structured.json'), JSON.stringify({ version: 1, sessions: Object.fromEntries([chat('old', OLD_CHAT, 1), chat('new', NEW_CHAT, Date.now() + 3600_000), chat('ended', ENDED_CHAT, Date.now() + 3600_000)]) }))

// ── the services ──────────────────────────────────────────────────────────────────────

/** `(url, init) => Response`, or a throw for a service out of reach. */
let answer = () => assert.fail('nothing may be called here')
const calls = []
globalThis.fetch = async (url, init = {}) => {
  calls.push(String(url))
  return answer(new URL(url), init)
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const down = () => {
  throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
}

const { apiMiddleware } = await import('../server/api.mjs')
const { HEALTH_FILE, clearHealth } = await import('../server/integration-health.mjs')
const { githubRepoAccess, githubRequiredChecks, jenkinsJobStatus } = await import('../server/integrations.mjs')
const { rest } = await import('../server/homeassistant/client.mjs')
const { cfRequest } = await import('../server/cloudflare/client.mjs')
const { monarchCall } = await import('../server/monarch/client.mjs')
const { googleCall, googleTools } = await import('../server/google/client.mjs')
const { sshRun } = await import('../server/environments.mjs')
const { environmentByName, readSettings, saveIntegrations } = await import('../server/config.mjs')
const { addToken } = await import('../server/secrets/index.mjs')
const { recordHookEvent } = await import('../server/state/hooks.mjs')

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

async function api(method, url, body) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  Object.assign(req, { method, url, headers: { host: '127.0.0.1:5274', origin: 'http://127.0.0.1:5274', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } })
  const res = { headersSent: false, on() {}, once() {}, setHeader() {}, writeHead(status) { this.status = status }, end(text) { this.body = text } }
  await apiMiddleware(req, res, null)
  assert.equal(res.status, 200, res.body)
  return JSON.parse(res.body)
}
const integrations = async () => (await api('GET', '/api/integrations')).integrations
const health = async (which) => (await integrations())[which].health
const status = async (which) => (await health(which)).status
const save = (which, body) => api('PUT', '/api/integrations', { which, ...body })
const runTest = (which) => api('POST', '/api/integrations/test', { which })

const TOKEN = 'ghp_a-token-that-must-not-be-recorded-0123456789'
const noSecretRecorded = async () => {
  const kept = fs.readFileSync(HEALTH_FILE, 'utf8')
  assert.doesNotMatch(kept, /ghp_|sk-ant-|must-not-be-recorded/)
  assert.doesNotMatch(JSON.stringify(await integrations()), /must-not-be-recorded/)
}

// ──────────────────────────────────────────────────────────────────────────────────────

test('all eight are unconfigured with nothing set up, and nothing is called to fill one in', async () => {
  const all = await integrations()
  for (const which of ['claude', 'github', 'jenkins', 'homeassistant', 'monarch', 'google', 'cloudflare', 'hosts']) {
    assert.deepEqual(all[which].health, { status: 'unconfigured', reason: '', at: 0, ...(which === 'hosts' ? { failing: [] } : {}) }, which)
  }
  assert.equal(calls.length, 0)
})

// Each service whose shared request function a real call goes through.
const SERVICES = [
  { which: 'github', setup: { token: TOKEN }, call: () => githubRepoAccess('https://github.com/o/r'), ok: { permissions: { push: true } } },
  { which: 'jenkins', setup: { token: TOKEN, url: 'http://jenkins.test', user: 'u' }, call: () => jenkinsJobStatus('job'), ok: { name: 'job' } },
  { which: 'homeassistant', setup: { token: TOKEN, url: 'http://ha.test' }, call: () => rest('/config'), ok: { version: '1' } },
  { which: 'cloudflare', setup: { token: TOKEN }, call: () => cfRequest('GET', '/zones'), ok: { success: true, result: [] } },
]

for (const s of SERVICES) {
  test(`${s.which}: refused reads failing, the next success connected, a missing item neither`, async () => {
    await save(s.which, s.setup)
    assert.equal(await status(s.which), 'unchecked')
    const call = async (respond) => {
      answer = respond
      await s.call().catch(() => {})
    }
    const missing = () => json({ message: 'Not Found', success: false, errors: [{ code: 7003, message: 'no such thing' }] }, 404)
    const forbidden = () => json({ message: 'Resource not accessible', success: false }, 403)
    const bad = () => json({ message: 'Bad request', success: false }, 400)

    await call(missing)
    assert.equal(await status(s.which), 'unchecked')
    // A service that says the token back in its refusal.
    await call(() => json({ message: `Bad credentials: ${TOKEN}`, errors: [{ message: TOKEN }] }, 401))
    const failed = await health(s.which)
    assert.equal(failed.status, 'failing')
    assert.equal(failed.reason, 'The sign-in or key was refused (HTTP 401)')
    assert.ok(failed.at > 0)
    for (const respond of [missing, forbidden, bad]) await call(respond)
    assert.deepEqual(await health(s.which), failed)

    await call(() => json(s.ok))
    assert.equal(await status(s.which), 'connected')
    for (const respond of [missing, forbidden, bad]) await call(respond)
    assert.equal(await status(s.which), 'connected')

    await call(down)
    assert.equal((await health(s.which)).reason, 'Could not be reached (ECONNREFUSED)')
    await call(() => json({}, 502))
    assert.equal((await health(s.which)).reason, 'Could not be reached (HTTP 502)')

    await save(s.which, { token: TOKEN })
    assert.deepEqual(await health(s.which), { status: 'unchecked', reason: '', at: 0 })
    await noSecretRecorded()
  })

  test(`${s.which}: a call begun before a save writes nothing after it`, async () => {
    let release
    const held = new Promise((resolve) => (release = resolve))
    let reached
    const asked = new Promise((resolve) => (reached = resolve))
    answer = async () => {
      reached()
      await held
      return json({}, 401)
    }
    const old = s.call().catch(() => {})
    await asked
    await save(s.which, { token: TOKEN })
    release()
    await old
    assert.equal(await status(s.which), 'unchecked')
  })
}

test('a missing URL reads unconfigured, whatever was recorded', async () => {
  answer = () => json({ name: 'job' })
  await jenkinsJobStatus('job')
  assert.equal(await status('jenkins'), 'connected')
  await save('jenkins', { url: '' })
  assert.equal(await status('jenkins'), 'unconfigured')
  await save('jenkins', { url: 'http://jenkins.test' })
  assert.equal(await status('jenkins'), 'unchecked')
})

test('a call given up by its caller changes nothing', async () => {
  const stop = new AbortController()
  answer = () => {
    stop.abort()
    throw Object.assign(new Error('aborted'), { name: 'AbortError' })
  }
  await githubRequiredChecks('https://github.com/o/r', 'main', { signal: stop.signal })
  await cfRequest('GET', '/zones', { signal: stop.signal }).catch(() => {})
  assert.equal(await status('github'), 'unchecked')
  assert.equal(await status('cloudflare'), 'unchecked')
})

test('a timeout says so', async () => {
  answer = () => {
    throw new DOMException('The operation timed out.', 'TimeoutError')
  }
  await githubRepoAccess('https://github.com/o/r').catch(() => {})
  assert.equal((await health('github')).reason, 'Could not be reached (TimeoutError)')
  clearHealth('github')
})

test('a deadline the caller set is a timeout, not a call given up', async () => {
  const signal = AbortSignal.timeout(20)
  answer = () =>
    new Promise((resolve, reject) => {
      // The deadline's own timer does not hold the process open.
      const hold = setTimeout(resolve, 5000)
      signal.addEventListener('abort', () => {
        clearTimeout(hold)
        reject(signal.reason)
      })
    })
  await githubRequiredChecks('https://github.com/o/r', 'main', { signal })
  assert.equal((await health('github')).reason, 'Could not be reached (TimeoutError)')
  clearHealth('github')
})

test('a Test records its outcome, and one that passes with a warning worked', async () => {
  answer = () => json({ message: 'Bad credentials' }, 401)
  assert.equal((await runTest('github')).ok, false)
  assert.equal(await status('github'), 'failing')
  // Cloudflare's MCP server refusing the token is a warning beside a pass.
  answer = (url) => {
    if (url.host === 'mcp.cloudflare.com') return json({ error: 'invalid_token' }, 401)
    if (url.pathname.endsWith('/verify')) return json({ success: true, result: { status: 'active' } })
    return json({ success: true, result: [] })
  }
  const passed = await runTest('cloudflare')
  assert.equal(passed.ok, true)
  assert.ok(passed.docs, 'the warning')
  assert.equal(await status('cloudflare'), 'connected')
  // A token Cloudflare says is disabled is a refused one, though it answered 200.
  answer = (url) => json({ success: true, result: url.pathname.endsWith('/verify') ? { status: 'disabled' } : [] })
  assert.equal((await runTest('cloudflare')).ok, false)
  assert.equal(await status('cloudflare'), 'failing')
})

test('a Cloudflare token of the wrong shape is refused, though answered 400', async () => {
  const badHeaders = (error_chain) => () => json({ success: false, errors: [{ code: 6003, message: 'Invalid request headers', error_chain }] }, 400)
  await save('cloudflare', { token: TOKEN })
  // 6003 alone is any bad request header.
  answer = badHeaders()
  await cfRequest('GET', '/zones')
  assert.equal(await status('cloudflare'), 'unchecked')
  answer = badHeaders([{ code: 6111, message: 'Invalid format for Authorization header' }])
  assert.equal((await runTest('cloudflare')).ok, false)
  assert.equal(await status('cloudflare'), 'failing')
})

test('a record survives a restart', async () => {
  const before = await health('github')
  const restarted = await import('../server/integration-health.mjs?restarted')
  assert.deepEqual(restarted.statusOf('github', true), before)
})

test('saving or removing the key under Keys and tokens, and the old whole-object save, start over', async () => {
  assert.equal(await status('github'), 'failing')
  await api('POST', '/api/secrets', { action: 'token', name: 'github', value: TOKEN })
  assert.equal(await status('github'), 'unchecked')
  answer = () => json({ message: 'Bad credentials' }, 401)
  await githubRepoAccess('https://github.com/o/r').catch(() => {})
  const { github, jenkins } = (await readSettings()).integrations
  await api('PUT', '/api/integrations', { github, jenkins })
  assert.equal(await status('github'), 'unchecked')
})

test('monarch: a sign-in it withdrew reads failing, a tool that finds nothing changes nothing', async () => {
  const signedIn = async (expiresAt) => {
    await addToken('monarch-oauth', JSON.stringify({ access: TOKEN, refresh: TOKEN, expiresAt }))
    const all = (await readSettings()).integrations
    await saveIntegrations({ ...all, monarch: { secret: 'monarch-oauth', clientId: 'c', scope: 'mcp:read' } })
    clearHealth('monarch')
  }
  await signedIn(1)
  answer = () => json({ error: 'invalid_grant', error_description: TOKEN }, 400)
  await monarchCall('accounts').catch(() => {})
  assert.equal(await status('monarch'), 'failing')

  await signedIn(0)
  let result = { content: [], isError: false }
  answer = (url, init) => {
    const m = JSON.parse(init.body)
    return json({ jsonrpc: '2.0', id: m.id, result: m.method === 'tools/call' ? result : {} })
  }
  await monarchCall('accounts')
  assert.equal(await status('monarch'), 'connected')
  clearHealth('monarch')
  result = { content: [{ type: 'text', text: 'no such account' }], isError: true }
  await monarchCall('accounts')
  assert.equal(await status('monarch'), 'unchecked')

  // A 403 is a permission lacking, at the handshake or on a tool; a 401 is the sign-in refused.
  result = { content: [], isError: false }
  const answering = answer
  let refusal = 403
  answer = (url, init) => {
    if (url.pathname.startsWith('/oauth')) return json({ access_token: TOKEN, refresh_token: TOKEN, expires_in: 3600 })
    const m = JSON.parse(init.body)
    return refusal && m.method === 'tools/call' ? json({}, refusal) : answering(url, init)
  }
  await monarchCall('accounts').catch(() => {})
  assert.equal(await status('monarch'), 'unchecked')
  // The Test starts a new session, so here the handshake is what is refused.
  answer = (url) => (url.pathname.startsWith('/oauth') ? json({ access_token: TOKEN, refresh_token: TOKEN, expires_in: 3600 }) : json({}, 403))
  assert.equal((await runTest('monarch')).ok, false)
  assert.equal(await status('monarch'), 'unchecked')
  answer = (url) => (url.pathname.startsWith('/oauth') ? json({ access_token: TOKEN, refresh_token: TOKEN, expires_in: 3600 }) : json({}, 401))
  assert.equal((await runTest('monarch')).ok, false)
  assert.equal((await health('monarch')).reason, 'The sign-in or key was refused (HTTP 401)')
  await noSecretRecorded()
  await save('monarch', { clear: true })
  assert.equal(await status('monarch'), 'unconfigured')
})

test('google: listing tools proves nothing, a call does', async () => {
  await addToken('google-oauth', JSON.stringify({ access: TOKEN, refresh: TOKEN, expiresAt: 0 }))
  await addToken('google-client', TOKEN)
  const all = (await readSettings()).integrations
  await saveIntegrations({ ...all, google: { clientId: 'x.apps.googleusercontent.com', clientSecret: 'google-client', secret: 'google-oauth', scope: 'https://www.googleapis.com/auth/drive' } })
  let refused = false
  answer = (url, init) => {
    if (url.host === 'oauth2.googleapis.com') return json({ error: 'invalid_grant' }, 400)
    const m = JSON.parse(init.body)
    if (refused) return json({ error: { message: 'invalid credentials' } }, 401)
    return json({ jsonrpc: '2.0', id: m.id, result: m.method === 'tools/list' ? { tools: [{ name: 't' }] } : { content: [] } })
  }
  await googleTools({ fresh: true })
  assert.equal(await status('google'), 'unchecked')
  await googleCall({ server: 'drive', tool: 't', name: 'drive.t' })
  assert.equal(await status('google'), 'connected')
  refused = true
  await googleCall({ server: 'drive', tool: 't', name: 'drive.t' }).catch(() => {})
  assert.equal(await status('google'), 'failing')
  // The Workspace box is not a credential; disconnecting is.
  await save('google', { workspace: true })
  assert.equal(await status('google'), 'failing')
  await save('google', { clear: true })
  assert.equal(await status('google'), 'unconfigured')
})

const turn = async (session_id, event) => {
  await recordHookEvent({ session_id, cwd: tmp, ...event })
  // The listener looks the chat up after the hook is answered.
  await new Promise((resolve) => setTimeout(resolve, 100))
}
const DIED = { hook_event_name: 'StopFailure', error: 'authentication_failed' }
const DONE = { hook_event_name: 'Stop' }

test('claude: only chats that run on the saved sign-in count, and its Test', async () => {
  answer = () => assert.fail('claude is not fetched')
  await turn(NEW_CHAT, DIED)
  assert.equal(await status('claude'), 'unconfigured')
  await api('PUT', '/api/integrations/claude', { token: 'sk-ant-oat01-must-not-be-recorded' })
  assert.equal(await status('claude'), 'unchecked')

  // A chat started before the save holds the old sign-in; one run by hand, this machine's own.
  await turn(OLD_CHAT, DIED)
  await turn('bbbbbbbb-0000-0000-0000-000000000003', DIED)
  // One that has ended is carried on only by hand, under the same session id.
  await turn(ENDED_CHAT, DIED)
  assert.equal(await status('claude'), 'unchecked')
  await turn(NEW_CHAT, DIED)
  assert.equal(await status('claude'), 'failing')
  // Another way for a turn to die says nothing of the sign-in.
  await turn(NEW_CHAT, { hook_event_name: 'StopFailure', error: 'rate_limit' })
  assert.equal(await status('claude'), 'failing')
  await turn(NEW_CHAT, DONE)
  assert.equal(await status('claude'), 'connected')

  claudeSays(1, 'Invalid API key · sk-ant-oat01-must-not-be-recorded')
  assert.equal((await runTest('claude')).ok, false)
  assert.equal(await status('claude'), 'failing')
  claudeSays(0)
  assert.equal((await runTest('claude')).ok, true)
  assert.equal(await status('claude'), 'connected')
  claudeSays(1, 'API Error: 429 rate limited')
  await runTest('claude')
  assert.equal(await status('claude'), 'connected')
  await noSecretRecorded()
})

test('claude: a run on this machine takes nothing from ~/.claude, where a chat can plant a command', async () => {
  const { startClaudeSignIn } = await import('../server/claude-auth.mjs')
  const { readSentence } = await import('../server/workspaces/custom-push.mjs')
  const ranWith = async (run) => {
    fs.rmSync(claudeArgs, { force: true })
    await run()
    return fs.readFileSync(claudeArgs, 'utf8').split('\n').slice(0, -1)
  }
  claudeSays(0)
  for (const run of [() => runTest('claude'), () => readSentence('push to main').catch(() => {})]) {
    const args = await ranWith(run)
    assert.equal(args[0], '-p')
    for (const flag of ['--safe-mode', '--strict-mcp-config', '--no-session-persistence']) assert.ok(args.includes(flag), flag)
    // Safe mode still runs the settings' apiKeyHelper and takes their env; no source leaves them out.
    for (const flag of ['--setting-sources', '--tools']) assert.equal(args[args.indexOf(flag) + 1], '', flag)
  }
  // The sign-in takes a BROWSER from the settings' env and runs it. Its flag goes before the
  // subcommand, which has none.
  assert.deepEqual(await ranWith(startClaudeSignIn), ['--setting-sources', '', 'setup-token'])
  // The plan's name, asked for once a chat has reported its limits.
  const reported = path.join(tmp, 'sessions', 'reported')
  fs.mkdirSync(reported)
  fs.writeFileSync(path.join(reported, 'out.jsonl'), `${JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: 4102444800 } } } })}\n`)
  assert.deepEqual(await ranWith(() => api('GET', '/api/usage')), ['--setting-sources', '', 'auth', 'status', '--json'])
  fs.rmSync(reported, { recursive: true })
})

test('claude: a CLI that dies before it reads its input is an error in words, not the end of the server', async () => {
  const { readSentence } = await import('../server/workspaces/custom-push.mjs')
  claudeSays(1, 'unknown option')
  // More than a pipe holds, so the write is still going when the CLI is gone.
  await assert.rejects(readSentence('x'.repeat(2_000_000)), /unknown option/)
})

test('claude: its token saved or removed under Keys and tokens reaches the chats’ env file', async () => {
  const envFile = path.join(tmp, 'secrets', 'claude.env')
  await api('POST', '/api/secrets', { action: 'token', name: 'claude', value: 'sk-ant-oat01-replaced-must-not-be-recorded' })
  assert.match(fs.readFileSync(envFile, 'utf8'), /=sk-ant-oat01-replaced-/)
  assert.equal(await status('claude'), 'unchecked')
  await api('DELETE', '/api/secrets', { name: 'claude' })
  assert.equal(fs.existsSync(envFile), false)
  assert.equal(await status('claude'), 'unconfigured')
})

test('hosts: one status over them, from the Test and from commands run on them', async () => {
  const testHost = (name) => api('POST', '/api/environments/test', { name })
  await api('POST', '/api/secrets', { action: 'generate', name: 'hostkey' })
  const put = (name) => api('PUT', '/api/environments', { name, host: `${name}.test`, user: 'u', key: 'hostkey' })
  await put('a')
  await put('b')
  assert.equal(await status('hosts'), 'unchecked')

  sshSays(0)
  await testHost('a')
  assert.equal(await status('hosts'), 'unchecked', 'b has no record')
  await testHost('b')
  assert.equal(await status('hosts'), 'connected')

  sshSays(255, 'u@b.test: Permission denied (publickey).')
  await testHost('b')
  const failed = await health('hosts')
  assert.equal(failed.status, 'failing')
  assert.equal(failed.reason, 'b: The sign-in or key was refused')
  assert.deepEqual(failed.failing, [{ name: 'b', reason: 'The sign-in or key was refused', at: failed.at }])

  // A command that fails by itself changes nothing; ssh not getting there does.
  const run = async (name) => sshRun(await environmentByName(name), 'cat /nothing').catch(() => {})
  sshSays(1, 'cat: /nothing: No such file or directory')
  await run('b')
  assert.deepEqual(await health('hosts'), failed)
  sshSays(0)
  await run('b')
  assert.equal(await status('hosts'), 'connected')
  sshSays(255, 'ssh: connect to host a.test port 22: Connection refused')
  await run('a')
  assert.equal((await health('hosts')).reason, 'a: Could not be reached')
  // Both at once, from commands run on them: the latest first.
  await new Promise((resolve) => setTimeout(resolve, 5))
  await run('b')
  const both = await health('hosts')
  assert.deepEqual(both.failing.map((h) => [h.name, h.reason]), [['b', 'Could not be reached'], ['a', 'Could not be reached']])
  assert.deepEqual([both.reason, both.at], ['b: Could not be reached', both.failing[0].at])
  sshSays(0)
  await run('b')

  const stale = await environmentByName('a')
  await put('a')
  assert.equal(await status('hosts'), 'unchecked')
  // A sync still holding the host as it was saved before says nothing of it now.
  await api('PUT', '/api/environments', { name: 'a', host: 'elsewhere.test', user: 'u', key: 'hostkey' })
  await sshRun(stale, 'true').catch(() => {})
  assert.equal(await status('hosts'), 'unchecked')
  await api('DELETE', '/api/environments', { name: 'a' })
  assert.equal(await status('hosts'), 'connected')
  await api('DELETE', '/api/environments', { name: 'b' })
  assert.equal(await status('hosts'), 'unconfigured')
})
