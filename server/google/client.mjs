/**
 * Google's own MCP servers for Drive, Calendar, Docs, Sheets, Tasks and Gmail — Gmail to read only
 * (`<x>mcp.googleapis.com/mcp/v1`),
 * reached by Outpost as their client, so a chat gets a tool and a result and never the credential
 * (integrations.md, *A session never holds a credential*).
 *
 * Signing in is Google's OAuth with PKCE. Google registers no client for itself (no RFC 7591), so
 * the owner makes one in their own Google Cloud project and pastes its id and secret; the id is
 * kept in settings, the secret in the store (`CLIENT_SECRET`). Connect answers the link to
 * Google's consent page; the page sends the browser to `REDIRECT_URI`, a localhost address nothing
 * listens on, and the owner pastes the address it lands on — Monarch's shape, for Monarch's reason
 * (monarch/client.mjs). The tokens are kept as one secret (`SECRET`); the access token lasts an
 * hour and is refreshed when it lapses or Google refuses it.
 *
 * The servers are stateless (MCP 2026-07-28): no session, and every request says who is asking
 * and that it can answer a form (`META`). A call that Google wants confirmed — trashing a file,
 * reading a mail — answers that it needs input; the tool layer's `elicit` (google/tools.mjs)
 * answers the form, and the same call is sent again with the answer (`googleCall`).
 *
 * Configuration is `integrations.google` in `settings.json`: `{ clientId, clientSecret, secret,
 * scope, account, workspace }` — the client's id, the store's names for its secret and for the
 * tokens, what Google granted, the account signed in, and whether it is a Workspace account
 * (which only changes the setup steps Settings shows). Never a token (setup.md).
 */
import { createHash, randomBytes } from 'node:crypto'
import { readSettings, saveIntegrations } from '../config.mjs'
import { addPickedRef, addToken, removeSecret, tokenValue } from '../secrets/index.mjs'
import { clearHealth, httpFailure, netCode, watch } from '../integration-health.mjs'

/** One server a product; a tool is named to a chat as `<server>.<tool>`. */
export const SERVERS = Object.freeze({
  drive: 'https://drivemcp.googleapis.com/mcp/v1',
  calendar: 'https://calendarmcp.googleapis.com/mcp/v1',
  docs: 'https://docsmcp.googleapis.com/mcp/v1',
  sheets: 'https://sheetsmcp.googleapis.com/mcp/v1',
  tasks: 'https://tasksmcp.googleapis.com/mcp/v1',
  gmail: 'https://gmailmcp.googleapis.com/mcp/v1',
})
/**
 * Servers whose changing tools are never offered: Gmail's send, forward and trash mail, and the
 * owner asked for reading. The sign-in asks Gmail for `gmail.readonly` too, so Google itself
 * would refuse one that slipped through.
 */
export const READ_ONLY_SERVERS = new Set(['gmail'])
const AUTH = 'https://www.googleapis.com/auth/'
/**
 * The scope each server needs. Google's consent page lets the owner untick one, and a sign-in
 * from before Tasks and Gmail were added has neither: a server whose scope was not granted is
 * left out, and named so Settings can say Connect again (`notGranted`).
 */
const SERVER_SCOPE = Object.freeze({ drive: `${AUTH}drive`, calendar: `${AUTH}calendar`, docs: `${AUTH}drive`, sheets: `${AUTH}drive`, tasks: `${AUTH}tasks`, gmail: `${AUTH}gmail.readonly` })
const AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN = 'https://oauth2.googleapis.com/token'
const REVOKE = 'https://oauth2.googleapis.com/revoke'
/**
 * All of Drive — Docs and Sheets are Drive files, and each of their servers takes it — all of
 * Calendar and Tasks, and Gmail to read. Not `drive.file`, the narrower scope Google's guide
 * lists: it reaches only files Outpost itself made, and a chat is asked to edit the owner's own.
 * `openid email` names the account, for Settings.
 */
export const SCOPE = ['openid', 'email', ...new Set(Object.values(SERVER_SCOPE))].join(' ')

/** The servers a granted scope does not reach, in `SERVERS` order. */
export const notGranted = (scope) => {
  const granted = new Set(String(scope || '').split(/\s+/))
  return Object.keys(SERVERS).filter((s) => !granted.has(SERVER_SCOPE[s]))
}
export const REDIRECT_URI = 'http://localhost:33419/callback'
/** The store's name for the tokens, as JSON `{ access, refresh, expiresAt }`. */
export const SECRET = 'google-oauth'
/** The store's name for the client's secret, pasted from Google Cloud. */
export const CLIENT_SECRET = 'google-client'
/** Google's servers speak the stateless protocol of 2026-07-28 (`META`). */
const PROTOCOL = '2026-07-28'
/** A Drive search answers in a second or two; a minute of silence is Google down, said as such. */
const IDLE_MS = 60_000
/** How long an approval link stays good: long enough to pick the account and read the warning. */
const PENDING_MS = 15 * 60_000
/** Google's tools change when Google ships; a list kept this long costs four calls a chat at most. */
const TOOLS_MS = 10 * 60_000
const CLIENT_ID = /^[\w.-]+\.apps\.googleusercontent\.com$/

const say = (raw) => {
  try {
    const b = JSON.parse(raw)
    const e = b?.error
    return String(b?.error_description || (typeof e === 'object' ? e?.message : e) || b?.message || '')
  } catch {
    return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 200)
  }
}

/** An error that says what it means for the integration (`request` notes it). */
const failure = (message, health, healthCode) => Object.assign(new Error(message), { health, healthCode })

const unreachable = (err) => failure(`Could not reach Google: ${err?.cause?.code || err?.name || err?.message || err}`, 'unreachable', netCode(err))

async function call(url, init) {
  try {
    return await fetch(url, { ...init, signal: init.signal || AbortSignal.timeout(IDLE_MS) })
  } catch (err) {
    throw unreachable(err)
  }
}

// ── the client the owner made ─────────────────────────────────────────────────────────

/**
 * Save the client the owner made in Google Cloud: its id, and its secret when one is pasted (an
 * empty one keeps the secret held). A different client cannot refresh the old one's tokens, so
 * changing it signs out. `ref` is the secret picked from a provider instead (`addPickedRef`).
 * `workspace` only chooses which setup steps Settings shows.
 */
export async function saveGoogleClient({ clientId, clientSecret, ref, workspace } = {}) {
  const { integrations } = await readSettings()
  const now = integrations.google
  const id = clientId === undefined ? now.clientId : String(clientId || '').trim()
  if (id && !CLIENT_ID.test(id)) throw new Error('A client ID ends .apps.googleusercontent.com — copy it from the client in Google Cloud')
  const pasted = String(clientSecret || '').trim()
  // Read before anything is changed: a secret that cannot be read saves nothing.
  if (ref) await addPickedRef(CLIENT_SECRET, ref)
  else if (pasted) await addToken(CLIENT_SECRET, pasted)
  const secret = Boolean(ref || pasted)
  if (now.secret && id !== now.clientId) await disconnectGoogle()
  const after = (await readSettings()).integrations
  await saveIntegrations({
    ...after,
    google: { ...after.google, clientId: id, clientSecret: secret ? CLIENT_SECRET : after.google.clientSecret, workspace: workspace === undefined ? after.google.workspace : Boolean(workspace) },
  })
  // The Workspace box alone only changes which setup steps show.
  if (secret || id !== now.clientId) clearHealth('google')
}

async function client() {
  const { integrations } = await readSettings()
  const g = integrations.google
  const secret = g.clientSecret ? await tokenValue(g.clientSecret) : ''
  if (!g.clientId || !secret) throw new Error('Google has no client yet — paste the client ID and secret from Google Cloud in Settings › Integrations › Google, and Save')
  return { id: g.clientId, secret }
}

// ── signing in ────────────────────────────────────────────────────────────────────────

/** Approvals started and not yet finished, by `state`: the PKCE verifier. */
const pending = new Map()

/** Connect: the link to Google's consent page. `{ ok, url }` or `{ ok: false, error }`. */
export async function startGoogleSignIn() {
  try {
    const c = await client()
    for (const [s, p] of pending) if (Date.now() - p.at > PENDING_MS) pending.delete(s)
    const verifier = randomBytes(32).toString('base64url')
    const state = randomBytes(16).toString('base64url')
    pending.set(state, { verifier, at: Date.now() })
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: c.id,
      redirect_uri: REDIRECT_URI,
      scope: SCOPE,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      // A refresh token, every time: Google answers one only for offline access, and only on a
      // consent it showed — a second Connect without `prompt=consent` would get none.
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
    })
    return { ok: true, url: `${AUTHORIZE}?${q}` }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

/**
 * Finish: the address Google's page sent the browser to, pasted — or the code from it alone,
 * when one approval is waiting. Exchanged for tokens, which go in the store.
 */
export async function finishGoogleSignIn(pasted) {
  try {
    const text = String(pasted || '').trim()
    if (!text) throw new Error('Paste the address Google sent your browser to')
    let code = text
    let state = ''
    if (/^https?:\/\//i.test(text)) {
      const u = new URL(text)
      if (u.searchParams.get('error')) throw new Error(`Google did not approve it: ${u.searchParams.get('error_description') || u.searchParams.get('error')}`)
      code = u.searchParams.get('code') || ''
      state = u.searchParams.get('state') || ''
      if (!code) throw new Error('That address has no code in it — paste the whole address the browser landed on after Allow')
    } else if (pending.size === 1) {
      state = [...pending.keys()][0]
    }
    const p = pending.get(state)
    if (!p || Date.now() - p.at > PENDING_MS) throw new Error('That approval is not one this Outpost is waiting for, or it has expired — press Connect again')
    const c = await client()
    const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: c.id, client_secret: c.secret, code_verifier: p.verifier })
    pending.delete(state)
    if (!t.refresh_token) throw new Error('Google answered without a refresh token — remove Outpost under your Google Account › Security › Third-party connections, then Connect again')
    await keep(t, '', SCOPE)
    forget()
    clearHealth('google')
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

async function tokenRequest(params) {
  const res = await call(TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
  })
  const raw = await res.text()
  if (!res.ok) {
    const err = new Error(`Google refused the sign-in: ${say(raw) || `${res.status} ${res.statusText}`}`)
    err.grant = /invalid_grant/.test(raw)
    err.health = err.grant || /invalid_client/.test(raw) ? 'refused' : httpFailure(res.status)
    err.healthCode = res.status
    throw err
  }
  const t = JSON.parse(raw || '{}')
  if (!t.access_token) throw new Error('Google answered the sign-in without a token')
  return t
}

/** The account an ID token names: its payload read, not verified — it came straight from Google's token endpoint over TLS. */
function accountOf(idToken) {
  try {
    return String(JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8'))?.email || '')
  } catch {
    return ''
  }
}

/**
 * Keep a token answer; a refresh answers no new refresh token, so the old one is kept, and the
 * scope held when it names none. The scope and the account go in settings: not credentials, and
 * the page reads them.
 */
async function keep(t, oldRefresh, oldScope) {
  const tokens = { access: String(t.access_token), refresh: String(t.refresh_token || oldRefresh || ''), expiresAt: t.expires_in ? Date.now() + Number(t.expires_in) * 1000 : 0 }
  await addToken(SECRET, JSON.stringify(tokens), { hint: 'signed in through Google' })
  const { integrations } = await readSettings()
  const account = accountOf(t.id_token) || integrations.google.account
  await saveIntegrations({ ...integrations, google: { ...integrations.google, secret: SECRET, scope: String(t.scope || oldScope || ''), account } })
  return tokens
}

const NOT_CONNECTED = 'Google is not connected — Settings › Integrations › Google › Connect'

async function stored() {
  const { integrations } = await readSettings()
  const name = integrations.google.secret
  if (!name) throw new Error(NOT_CONNECTED)
  // Read outside the `try`: a value that cannot be read says why, and is not "not connected".
  const value = await tokenValue(name)
  try {
    const t = JSON.parse(value)
    if (t?.access) return t
  } catch {
    /* not tokens: said below */
  }
  throw new Error(NOT_CONNECTED)
}

let refreshing = null
/** A current access token; `fresh` when Google has just refused the one held. One refresh at a time. */
async function accessToken({ fresh = false } = {}) {
  const t = await stored()
  if (!fresh && (!t.expiresAt || Date.now() < t.expiresAt - 60_000)) return t.access
  if (!t.refresh) throw failure('Google’s sign-in has run out — Connect again in Settings › Integrations › Google', 'refused')
  refreshing ||= client()
    .then((c) => tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: c.id, client_secret: c.secret }))
    .then(async (answer) => keep(answer, t.refresh, (await readSettings()).integrations.google.scope))
    .catch((err) => {
      // A Cloud project left in Testing has Google end its sign-ins after seven days.
      throw err.grant ? failure('Google withdrew Outpost’s sign-in, or it ran out — Connect again in Settings › Integrations › Google. If this happens every week, the project’s consent screen is in Testing: publish it', 'refused', err.healthCode) : err
    })
    .finally(() => {
      refreshing = null
    })
  return (await refreshing).access
}

/** Disconnect: the grant revoked at Google where it will be, and the tokens dropped here whether it is or not. The client stays. */
export async function disconnectGoogle() {
  try {
    const t = await stored()
    // Revoking the refresh token ends the whole grant, the access token with it.
    await call(REVOKE, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: t.refresh || t.access }).toString() }).catch(() => {})
  } catch {
    /* nothing held, or Google unreachable: dropped here all the same */
  }
  await removeSecret(SECRET)
  forget()
  const { integrations } = await readSettings()
  await saveIntegrations({ ...integrations, google: { ...integrations.google, secret: '', scope: '', account: '' } })
  clearHealth('google')
}

// ── the MCP client ────────────────────────────────────────────────────────────────────

/**
 * What every request carries, in `params._meta`: the servers keep nothing between requests, so
 * there is no `initialize` (they answer it "Method not found") and each request says who is
 * asking and that it can answer a confirmation form. Without the capability Google refuses a
 * call it wants confirmed — "requires user confirmation, which this client does not support".
 */
const META = Object.freeze({
  'io.modelcontextprotocol/protocolVersion': PROTOCOL,
  'io.modelcontextprotocol/clientInfo': { name: 'Outpost', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
})
/** Rounds of confirmation one call may take before Outpost stops answering: Google's own guide caps it at three. */
const ROUNDS = 3
let rpcId = 0
let tools = null

function forget() {
  tools = null
}

/**
 * One POST. The protocol version, the method and — for a tool call — the tool's name go in
 * headers as well as the body, and Google answers -32020 "Header mismatch" when they differ.
 */
function post(server, message, token, signal) {
  return call(SERVERS[server], {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Accept-Language': 'en-US',
      'MCP-Protocol-Version': PROTOCOL,
      'Mcp-Method': message.method,
      ...(message.method === 'tools/call' ? { 'Mcp-Name': String(message.params?.name || '') } : {}),
    },
    body: JSON.stringify(message),
    signal,
  })
}

/** The JSON-RPC answer to `id`: JSON, or the `data:` events of a stream. */
async function answerOf(res, id) {
  const raw = await res.text()
  if (!/text\/event-stream/i.test(res.headers.get('content-type') || '')) {
    const m = raw ? JSON.parse(raw) : null
    return Array.isArray(m) ? m.find((x) => x?.id === id) || null : m
  }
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
      /* a keep-alive or a partial event */
    }
  }
  return null
}

/** Google's refusals that say what is wrong in a way the person can act on. */
function refusal(server, method, error) {
  // -32021: a capability the call needs that the request did not declare (`META`).
  if (error?.code === -32021) return new Error(`Google ${server} wants something Outpost did not offer: ${JSON.stringify(error.data?.requiredCapabilities || error.message)}`)
  return new Error(`Google ${server} refused ${method}: ${error?.message || 'no reason given'}`)
}

/**
 * One request to one server, `META` added. A refused token is refreshed and the request sent
 * once more — never a loop. A minute without an answer is Google down, said as such.
 */
async function request(server, method, params, { signal } = {}) {
  const note = watch('google')
  const id = ++rpcId
  const body = { jsonrpc: '2.0', id, method, params: { ...params, _meta: META } }
  const wait = signal ? AbortSignal.any([AbortSignal.timeout(IDLE_MS), signal]) : AbortSignal.timeout(IDLE_MS)
  try {
    let token = await accessToken()
    let res = await post(server, body, token, wait)
    if (res.status === 401 || res.status === 403) {
      // Google says why in the body; a project without the API on says so, and no refresh mends it.
      const why = say(await res.text().catch(() => ''))
      if (/has not been used|is disabled|not enabled/i.test(why)) throw new Error(`Google: ${why}`)
      token = await accessToken({ fresh: true })
      res = await post(server, body, token, wait)
    }
    if (res.status === 401 || res.status === 403) {
      const why = say(await res.text().catch(() => ''))
      // A 403 is a permission that one thing lacks; only a 401 is the sign-in refused.
      throw failure(`Google refused Outpost${why ? `: ${why}` : ''} — if this persists, Connect again in Settings › Integrations › Google`, httpFailure(res.status), res.status)
    }
    if (!res.ok) throw failure(`Google ${server} ${res.status}: ${say(await res.text()) || res.statusText}`, httpFailure(res.status), res.status)
    const m = await answerOf(res, id)
    if (!m) throw new Error(`Google ${server} did not answer ${method}`)
    if (m.error) throw refusal(server, method, m.error)
    // Only a tool call proves the sign-in: the servers list their tools without using it. One
    // that answered with an error, or wants a yes first, is no news yet.
    if (method === 'tools/call' && !m.result?.isError && m.result?.resultType !== 'input_required') note.worked()
    return { result: m.result }
  } catch (err) {
    const thrown = err?.name === 'AbortError' || err?.name === 'TimeoutError' ? unreachable(err) : err
    // Listing is noted by `googleTools`, once for all the servers: one of them down is a warning.
    if (method === 'tools/call' && !signal?.aborted) note.failed(thrown.health, thrown.healthCode)
    throw thrown
  }
}

/**
 * Every server's tools, each named `<server>.<tool>`, kept `TOOLS_MS` — of a read-only server,
 * only those that read. A server that cannot be listed is left out and named in `missing`, so
 * Drive being down does not take Calendar with it; one the sign-in does not reach is left out
 * and named in `notGranted`.
 */
export async function googleTools({ fresh = false } = {}) {
  if (!fresh && tools && Date.now() - tools.at < TOOLS_MS) return tools.list
  const note = watch('google')
  const list = []
  const missing = []
  const errors = []
  const blocked = notGranted((await readSettings()).integrations.google.scope)
  const reached = Object.keys(SERVERS).filter((server) => !blocked.includes(server))
  await Promise.all(
    reached.map(async (server) => {
      try {
        let cursor
        do {
          const { result } = await request(server, 'tools/list', cursor ? { cursor } : {})
          for (const t of result?.tools || []) if (!READ_ONLY_SERVERS.has(server) || readsOnly(t)) list.push({ ...t, name: `${server}.${t.name}`, server, tool: t.name })
          cursor = result?.nextCursor
        } while (cursor && list.length < 1000)
      } catch (err) {
        errors.push(err)
        missing.push(`${server} (${err.message})`)
      }
    })
  )
  if (!list.length && missing.length) {
    const why = errors.find((e) => e.health)
    note.failed(why?.health, why?.healthCode)
    throw new Error(`Google listed no tools: ${missing.join('; ')}`)
  }
  const order = Object.keys(SERVERS)
  list.sort((a, b) => order.indexOf(a.server) - order.indexOf(b.server) || a.tool.localeCompare(b.tool))
  list.missing = missing
  list.notGranted = blocked
  // A partial list is not kept: the next call tries the missing server again.
  tools = missing.length ? null : { at: Date.now(), list }
  return list
}

/**
 * One of Google's tools called: `{ text, data, isError }` — its text content joined, and its
 * structured answer when it gave one (the id of what a create made is read from it).
 *
 * A call Google wants confirmed — a trash, a mail's content — answers `resultType:
 * "input_required"`: forms in `inputRequests`, each keyed, and an opaque `requestState`. Each form
 * is answered by `elicit` (google/tools.mjs: from the person's yes, or by asking them), and the
 * same call is sent again, its arguments unchanged, with `requestState` and the answers as
 * `inputResponses` beside them in `params` — never in `_meta`. A no is answered `decline`, and
 * Google ends the call as refused. With no `elicit`, nobody can be asked: declined.
 */
export async function googleCall(t, args = {}, { elicit, signal } = {}) {
  let more = {}
  for (let round = 0; round <= ROUNDS; round++) {
    const { result } = await request(t.server, 'tools/call', { name: t.tool, arguments: args, ...more }, { signal })
    if (result?.resultType !== 'input_required') {
      const parts = (result?.content || []).map((c) => (c?.type === 'text' ? c.text : c?.type === 'resource' && c.resource?.text ? c.resource.text : `[${c?.type || 'content'} left out]`))
      const text = parts.join('\n') || (result?.structuredContent ? JSON.stringify(result.structuredContent) : '')
      return { text, data: result?.structuredContent ?? null, isError: Boolean(result?.isError) }
    }
    if (round === ROUNDS) break
    const answers = {}
    for (const [key, ask] of Object.entries(result.inputRequests || {})) {
      answers[key] = ask?.method === 'elicitation/create' && elicit ? await elicit(ask.params || {}, t) : { action: 'decline' }
    }
    more = { requestState: result.requestState, inputResponses: answers }
  }
  throw new Error(`Google kept asking to confirm ${t.name} after ${ROUNDS} answers; nothing more was sent`)
}

/**
 * A tool that only reads: one Google marks `readOnlyHint: true` and not destructive, and nothing
 * else — unmarked is a change, as the MCP spec presumes, so a tool Google forgot to mark goes
 * through `google_change` and its rules rather than running unasked.
 */
export const readsOnly = (t) => t?.annotations?.readOnlyHint === true && t?.annotations?.destructiveHint !== true

/** Settings' Test: every server's tools listed afresh, and one read made with the sign-in, which is what proves it. */
export async function testGoogle() {
  const note = watch('google')
  try {
    forget()
    const list = await googleTools({ fresh: true })
    const recent = list.find((t) => t.name === 'drive.list_recent_files')
    if (recent) {
      const r = await googleCall(recent, { pageSize: 1, excludeContentSnippets: true })
      if (r.isError) throw new Error(`Google: ${r.text.slice(0, 300) || 'Drive refused a read'}`)
    }
    const reads = list.filter(readsOnly).length
    const { integrations } = await readSettings()
    note.worked()
    return { ok: true, tools: list.length, reads, changes: list.length - reads, account: integrations.google.account, missing: list.missing || [], notGranted: list.notGranted || [] }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}
