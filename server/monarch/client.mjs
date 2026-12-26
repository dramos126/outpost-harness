/**
 * Monarch Money's own MCP server (`api.monarch.com/mcp`), reached by Outpost as its client, so a
 * chat gets a tool and a result and never the credential (integrations.md, *A session never holds
 * a credential*).
 *
 * Signing in is the MCP authorization flow Monarch publishes (`/.well-known/oauth-*`): Outpost
 * registers itself once (`/oauth/register`, a public client), the owner approves it on Monarch's
 * own page, and the code that page hands back is exchanged with PKCE for an access token and a
 * refresh token. The scope asked for is `mcp:read mcp:write`; what Monarch granted is kept in
 * settings, and a chat changes nothing unless it holds `mcp:write` — and then only on the
 * person's yes (mcp/index.mjs `dispatch`). Both tokens are kept in the store as one secret
 * (`SECRET`); the access token is refreshed when it lapses or Monarch refuses it.
 *
 * The approval page sends the browser to `REDIRECT_URI`, a localhost address nothing listens on:
 * the page's own sign-in is a bearer header, never a cookie (auth.md), so a redirect back into
 * Outpost would arrive signed out. The owner pastes the address it lands on — the same shape as
 * Sign in with Claude (claude-auth.mjs).
 *
 * Configuration is `integrations.monarch` in `settings.json`: `{ secret, clientId }`, the
 * secret's name and the client id Monarch registered, never a token (setup.md).
 */
import { createHash, randomBytes } from 'node:crypto'
import { readSettings, saveIntegrations } from '../config.mjs'
import { addToken, removeSecret, tokenValue } from '../secrets/index.mjs'
import { clearHealth, httpFailure, netCode, watch } from '../integration-health.mjs'

const BASE = 'https://api.monarch.com'
export const RESOURCE = `${BASE}/mcp`
/**
 * Reading and changing. Every change still asks the person first (integrations-monarch.md); a
 * sign-in Monarch granted only `mcp:read` reads, and Monarch refuses its writes itself.
 */
export const SCOPE = 'mcp:read mcp:write'
const WRITE_SCOPE = 'mcp:write'
export const REDIRECT_URI = 'http://localhost:33418/callback'
/** The store's name for the tokens, as JSON `{ access, refresh, expiresAt }`. */
export const SECRET = 'monarch-oauth'
/** Names an earlier build of this integration kept a password under: cleared on connect and disconnect. */
const OLD_SECRETS = ['monarch', 'monarch-mfa', 'monarch-session']
const PROTOCOL = '2025-06-18'
/** A month of transactions answers in a second or two; thirty is Monarch down, said as such. */
const TIMEOUT_MS = 30000
/** How long an approval link stays good: long enough to sign in to Monarch first. */
const PENDING_MS = 15 * 60_000
/** Monarch's tools change when Monarch ships; a list kept this long costs one call a chat at most. */
const TOOLS_MS = 10 * 60_000

const say = (raw) => {
  try {
    const b = JSON.parse(raw)
    return String(b?.error_description || b?.error || b?.detail || b?.message || '')
  } catch {
    return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 200)
  }
}

async function call(url, init) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (err) {
    throw failure(`Could not reach Monarch: ${err?.cause?.code || err?.name || err?.message || err}`, 'unreachable', netCode(err))
  }
}

/** An error that says what it means for the integration (`request` notes it). */
const failure = (message, health, healthCode) => Object.assign(new Error(message), { health, healthCode })

// ── signing in ────────────────────────────────────────────────────────────────────────

/** Approvals started and not yet finished, by `state`: the PKCE verifier and the client. */
const pending = new Map()

/**
 * The client id Monarch registered for this Outpost, registering it the first time — and again
 * when it was registered for another scope: a server may hold a client to the scope it
 * registered with, and the first build's was `mcp:read` alone.
 */
async function clientId() {
  const { integrations } = await readSettings()
  if (integrations.monarch?.clientId && integrations.monarch.clientScope === SCOPE) return integrations.monarch.clientId
  const res = await call(`${BASE}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ client_name: 'Outpost', redirect_uris: [REDIRECT_URI], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: SCOPE }),
  })
  const raw = await res.text()
  const id = res.ok ? String(JSON.parse(raw || '{}')?.client_id || '') : ''
  if (!id) throw new Error(`Monarch would not register Outpost: ${say(raw) || `${res.status} ${res.statusText}`}`)
  const now = (await readSettings()).integrations
  await saveIntegrations({ ...now, monarch: { ...now.monarch, clientId: id, clientScope: SCOPE } })
  return id
}

/** Connect: the link to Monarch's approval page. `{ ok, url }` or `{ ok: false, error }`. */
export async function startMonarchSignIn() {
  try {
    const id = await clientId()
    for (const [s, p] of pending) if (Date.now() - p.at > PENDING_MS) pending.delete(s)
    const verifier = randomBytes(32).toString('base64url')
    const state = randomBytes(16).toString('base64url')
    pending.set(state, { verifier, clientId: id, at: Date.now() })
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: id,
      redirect_uri: REDIRECT_URI,
      scope: SCOPE,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      resource: RESOURCE,
    })
    return { ok: true, url: `${BASE}/oauth/authorize/?${q}` }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

/**
 * Finish: the address the approval page sent the browser to, pasted — or the code from it alone,
 * when one approval is waiting. Exchanged for tokens, which go in the store; nothing is answered
 * but whether it worked.
 */
export async function finishMonarchSignIn(pasted) {
  try {
    const text = String(pasted || '').trim()
    if (!text) throw new Error('Paste the address Monarch sent your browser to')
    let code = text
    let state = ''
    if (/^https?:\/\//i.test(text)) {
      const u = new URL(text)
      if (u.searchParams.get('error')) throw new Error(`Monarch did not approve it: ${u.searchParams.get('error_description') || u.searchParams.get('error')}`)
      code = u.searchParams.get('code') || ''
      state = u.searchParams.get('state') || ''
      if (!code) throw new Error('That address has no code in it — paste the whole address the browser landed on after Allow')
    } else if (pending.size === 1) {
      state = [...pending.keys()][0]
    }
    const p = pending.get(state)
    if (!p || Date.now() - p.at > PENDING_MS) throw new Error('That approval is not one this Outpost is waiting for, or it has expired — press Connect again')
    const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: p.clientId, code_verifier: p.verifier, resource: RESOURCE })
    pending.delete(state)
    // An answer that names no scope was granted the one asked for (RFC 6749 §5.1).
    await keep(t, '', SCOPE)
    for (const name of OLD_SECRETS) await removeSecret(name)
    session = null
    clearHealth('monarch')
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

async function tokenRequest(params) {
  const res = await call(`${BASE}/oauth/token/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
  })
  const raw = await res.text()
  if (!res.ok) {
    const err = new Error(`Monarch refused the sign-in: ${say(raw) || `${res.status} ${res.statusText}`}`)
    err.grant = /invalid_grant/.test(raw)
    err.health = err.grant || /invalid_client/.test(raw) ? 'refused' : httpFailure(res.status)
    err.healthCode = res.status
    throw err
  }
  const t = JSON.parse(raw || '{}')
  if (!t.access_token) throw new Error('Monarch answered the sign-in without a token')
  return t
}

/**
 * Keep a token answer; a refresh that answers no new refresh token keeps the old one, and one
 * that names no scope the scope held. The granted scope goes in settings, not the store: it is
 * not a credential, and the page and `usableTools` read it on every call.
 */
async function keep(t, oldRefresh, oldScope) {
  const tokens = { access: String(t.access_token), refresh: String(t.refresh_token || oldRefresh || ''), expiresAt: t.expires_in ? Date.now() + Number(t.expires_in) * 1000 : 0 }
  await addToken(SECRET, JSON.stringify(tokens), { hint: 'signed in through Monarch' })
  const { integrations } = await readSettings()
  await saveIntegrations({ ...integrations, monarch: { ...integrations.monarch, secret: SECRET, scope: String(t.scope || oldScope || '') } })
  return tokens
}

/** Whether the sign-in Monarch granted may change anything (`mcp:write`). Read from settings. */
export const mayWrite = (monarch) => String(monarch?.scope || '').split(/\s+/).includes(WRITE_SCOPE)

async function stored() {
  const { integrations } = await readSettings()
  const name = integrations.monarch?.secret
  if (!name) throw new Error('Monarch is not connected — Settings › Integrations › Monarch › Connect')
  try {
    const t = JSON.parse(await tokenValue(name))
    if (t?.access) return { ...t, clientId: integrations.monarch.clientId, scope: integrations.monarch.scope }
  } catch {
    /* not tokens: said below */
  }
  throw new Error('Monarch is not connected — Settings › Integrations › Monarch › Connect')
}

let refreshing = null
/** A current access token; `fresh` when Monarch has just refused the one held. One refresh at a time. */
async function accessToken({ fresh = false } = {}) {
  const t = await stored()
  if (!fresh && (!t.expiresAt || Date.now() < t.expiresAt - 60_000)) return t.access
  if (!t.refresh) throw failure('Monarch’s sign-in has run out — Connect again in Settings › Integrations › Monarch', 'refused')
  refreshing ||= tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: t.clientId, resource: RESOURCE })
    .then((answer) => keep(answer, t.refresh, t.scope))
    .catch((err) => {
      throw err.grant ? failure('Monarch withdrew Outpost’s sign-in, or it ran out — Connect again in Settings › Integrations › Monarch', 'refused', err.healthCode) : err
    })
    .finally(() => {
      refreshing = null
    })
  return (await refreshing).access
}

/** Disconnect: the tokens revoked at Monarch where it will, and dropped here whether it does or not. */
export async function disconnectMonarch() {
  try {
    const t = await stored()
    for (const token of [t.refresh, t.access].filter(Boolean)) {
      await call(`${BASE}/oauth/revoke/`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token, client_id: t.clientId }).toString() }).catch(() => {})
    }
  } catch {
    /* nothing held, or Monarch unreachable: dropped here all the same */
  }
  for (const name of [SECRET, ...OLD_SECRETS]) await removeSecret(name)
  session = null
  tools = null
  const { integrations } = await readSettings()
  await saveIntegrations({ ...integrations, monarch: { ...integrations.monarch, secret: '', scope: '' } })
  clearHealth('monarch')
}

// ── the MCP client ────────────────────────────────────────────────────────────────────

/** Monarch's `Mcp-Session-Id`, kept between calls; a 404 for it starts another. */
let session = null
let rpcId = 0

/** The JSON-RPC answer to `id` in a response: JSON, or the `data:` events of a stream. */
async function answerOf(res, id) {
  const raw = await res.text()
  if (!/text\/event-stream/i.test(res.headers.get('content-type') || '')) return raw ? JSON.parse(raw) : null
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart())
      .join('\n')
    if (!data) continue
    try {
      const m = JSON.parse(data)
      if (m?.id === id) return m
    } catch {
      /* a keep-alive or partial event */
    }
  }
  return null
}

async function post(message, token) {
  return call(RESOURCE, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': session?.protocol || PROTOCOL,
      ...(session?.id ? { 'Mcp-Session-Id': session.id } : {}),
    },
    body: JSON.stringify(message),
  })
}

/**
 * One request to Monarch's server. A refused token is refreshed and the request sent once more;
 * a session Monarch has forgotten (404) is started again, once. Never a loop.
 */
async function request(method, params, options) {
  const note = watch('monarch')
  try {
    const answer = await ask(method, params, options)
    // A tool that answered with an error (a thing not there, say) is no news either way.
    if (!answer.result?.isError) note.worked()
    return answer
  } catch (err) {
    note.failed(err.health, err.healthCode)
    throw err
  }
}

async function ask(method, params, { retried = false } = {}) {
  if (!session && method !== 'initialize') await open()
  const id = ++rpcId
  let token = await accessToken()
  let res = await post({ jsonrpc: '2.0', id, method, params }, token)
  if (res.status === 401 || res.status === 403) {
    token = await accessToken({ fresh: true })
    res = await post({ jsonrpc: '2.0', id, method, params }, token)
  }
  if (res.status === 404 && session?.id && method !== 'initialize' && !retried) {
    session = null
    return ask(method, params, { retried: true })
  }
  // Only a 401 counts against the sign-in (`httpFailure`): a 403 is a permission one thing lacks.
  if (res.status === 401 || res.status === 403) throw failure('Monarch refused Outpost’s sign-in — Connect again in Settings › Integrations › Monarch', httpFailure(res.status), res.status)
  if (!res.ok) throw failure(`Monarch ${res.status}: ${say(await res.text()) || res.statusText}`, httpFailure(res.status), res.status)
  const sid = res.headers.get('mcp-session-id')
  const m = await answerOf(res, id)
  if (!m) throw new Error(`Monarch did not answer ${method}`)
  if (m.error) throw new Error(`Monarch refused ${method}: ${m.error.message || 'no reason given'}`)
  return { result: m.result, sid }
}

async function open() {
  session = null
  const { result, sid } = await request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'Outpost', version: '1' } })
  session = { id: sid || '', protocol: String(result?.protocolVersion || PROTOCOL) }
  // The notification has no answer to wait for; a server that refuses it still serves the session.
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, await accessToken()).catch(() => {})
}

let tools = null
/** Monarch's tools, every page of them, kept `TOOLS_MS`. */
export async function monarchTools({ fresh = false } = {}) {
  if (!fresh && tools && Date.now() - tools.at < TOOLS_MS) return tools.list
  const list = []
  let cursor
  do {
    const { result } = await request('tools/list', cursor ? { cursor } : {})
    list.push(...(result?.tools || []))
    cursor = result?.nextCursor
  } while (cursor && list.length < 1000)
  tools = { at: Date.now(), list }
  return list
}

/** One of Monarch's tools, called: `{ text, isError }`, its text content joined. */
export async function monarchCall(name, args = {}) {
  const { result } = await request('tools/call', { name, arguments: args })
  const parts = (result?.content || []).map((c) => (c?.type === 'text' ? c.text : c?.type === 'resource' && c.resource?.text ? c.resource.text : `[${c?.type || 'content'} left out]`))
  const text = parts.join('\n') || (result?.structuredContent ? JSON.stringify(result.structuredContent) : '')
  return { text, isError: Boolean(result?.isError) }
}

/**
 * A tool that only reads: one Monarch marks `readOnlyHint: true`, and nothing else. Unmarked is a
 * change, as the MCP spec presumes — `monarch_call` runs only reads, and every change goes
 * through `monarch_change` and the person's yes, so a tool Monarch forgot to mark asks rather
 * than writes.
 */
export const readsOnly = (t) => t?.annotations?.readOnlyHint === true && t?.annotations?.destructiveHint !== true

/** Settings' Test: Monarch's tools listed afresh, how many read and change, and whether this sign-in may change. */
export async function testMonarch() {
  const note = watch('monarch')
  try {
    session = null
    const list = await monarchTools({ fresh: true })
    const reads = list.filter(readsOnly).length
    note.worked()
    return { ok: true, tools: list.length, reads, changes: list.length - reads, writes: mayWrite((await readSettings()).integrations.monarch) }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}
