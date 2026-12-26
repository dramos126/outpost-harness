/**
 * Cloudflare, reached by Outpost with the owner's API token, so a chat gets a tool and a result
 * and never the credential (integrations.md, *A session never holds a credential*).
 *
 * Two doors, one token. Reads and changes go to Cloudflare's REST API (`API`) as plain requests,
 * so the method is what tells a read from a change — Cloudflare's own MCP server runs JavaScript
 * a chat writes for every call (`execute`), which could be either, so nothing could ask before a
 * change and not before a read. Finding an endpoint and reading the docs go to that MCP server
 * (`MCP`), whose `search` runs in Cloudflare's sandbox against the OpenAPI spec with no network,
 * and whose `docs` searches the documentation: neither touches the account.
 *
 * Configuration is `integrations.cloudflare` in `settings.json`: `{ secret }`, the store's name
 * for the token, never the token (setup.md). Read at each call, so Settings reaches running chats.
 */
import { readSettings } from '../config.mjs'
import { tokenValue } from '../secrets/index.mjs'
import { httpFailure, netCode, watch } from '../integration-health.mjs'

export const API = 'https://api.cloudflare.com/client/v4'
export const MCP = 'https://mcp.cloudflare.com/mcp'
const PROTOCOL = '2025-06-18'
/** A zone's whole DNS answers in a second; thirty is Cloudflare down, said as such. */
const TIMEOUT_MS = 30000

const NOT_SET = 'Cloudflare is not set up — paste an API token in Settings › Integrations › Cloudflare'

async function token() {
  const { integrations } = await readSettings()
  const name = integrations.cloudflare?.secret
  const value = name ? await tokenValue(name) : ''
  if (!value) throw new Error(NOT_SET)
  return value
}

/** `note` is the caller's, taken before it read the token. */
async function call(url, init, signal, note) {
  try {
    return await fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS) })
  } catch (err) {
    // The caller's signal is the call given up, not Cloudflare out of reach.
    if (!signal?.aborted) note?.failed('unreachable', netCode(err))
    throw new Error(`Could not reach Cloudflare: ${err?.cause?.code || err?.name || err?.message || err}`)
  }
}

/** Cloudflare's own statuses for its edge not reaching what is behind it, beside the gateway's. */
const EDGE_DOWN = new Set([520, 521, 522, 523, 524])
const downAs = (status) => (EDGE_DOWN.has(status) ? 'unreachable' : httpFailure(status))

/**
 * What a refused request says about the token. An account token is refused on `/user`, though it
 * works everywhere it was made for, so a refusal there says nothing.
 *
 * A mis-pasted or cut-off token is answered 400, not 401, with 6111 chained under 6003. Only 6111
 * names the token's header: 6003 is Cloudflare's word for any bad request header.
 */
function tokenFailure(path, status, json) {
  if (/^\/user(\/|$)/.test(path)) return downAs(status) === 'unreachable' ? 'unreachable' : ''
  const errs = Array.isArray(json?.errors) ? json.errors : []
  const all = errs.flatMap((e) => [e, ...(Array.isArray(e?.error_chain) ? e.error_chain : [])])
  return all.some((e) => e?.code === 1000 || e?.code === 6111 || /invalid (api |access )?token/i.test(String(e?.message))) ? 'refused' : downAs(status)
}

// ── the REST API ──────────────────────────────────────────────────────────────────────

/**
 * A path under the API as a chat gives it — `/zones/…`, with or without `/client/v4` or the
 * host — checked so the token goes to `API` and nowhere else: no other host, no `..`, and the
 * query in `query`, not the path.
 */
export function apiPath(p) {
  let s = String(p ?? '').trim()
  s = s.replace(/^https:\/\/api\.cloudflare\.com(?=\/)/i, '').replace(/^\/client\/v4(?=\/)/, '')
  if (!s.startsWith('/')) throw new Error(`Give path as /zones/… — the part after ${API}`)
  if (/[?#]/.test(s)) throw new Error('Put the query in query, not in path')
  if (!/^[A-Za-z0-9/_\-.:@~%+=,]+$/.test(s)) throw new Error(`"${s.slice(0, 80)}" is not a Cloudflare API path`)
  // An escape only for a character that needs one: `fetch` reads "%2e%2e" as "..", and a server
  // that decodes "%74okens" reads "tokens" — either would walk past `CREDENTIAL_PATHS`.
  const plainEscape = (m) => /[A-Za-z0-9._~/-]/.test(String.fromCharCode(parseInt(m[1], 16)))
  if (/%(?![0-9a-f]{2})/i.test(s) || [...s.matchAll(/%([0-9a-f]{2})/gi)].some(plainEscape)) throw new Error('A path escapes only the characters that need it')
  s = s.replace(/\/+$/, '')
  if (s.split('/').slice(1).some((seg) => seg === '' || seg === '.' || seg === '..')) throw new Error('A path has no empty, . or .. part')
  return s || '/'
}

/**
 * Paths whose answer is itself a credential: an API token's value when made or rolled, and a
 * tunnel's or connector's run token. Refused read or write — a session never holds a credential,
 * and a chat that could make a token could hand itself more than the owner's token allows.
 */
const CREDENTIAL_PATHS = [/^\/user\/tokens(\/|$)/i, /^\/accounts\/[^/]+\/tokens(\/|$)/i, /\/token$/i]
export const isCredentialPath = (p) => CREDENTIAL_PATHS.some((re) => re.test(p))

/**
 * Said in place of a value that is a credential — a tunnel's secret, a service token's client
 * secret, an R2 key, a signing key, a Logpush destination with its keys in the address — wherever
 * an answer carries one. A change whose body still holds this is refused: a chat that PUTs back
 * what it read would otherwise overwrite the real secret with it.
 */
export const WITHHELD = '[withheld by Outpost]'
const SECRET_KEY = /(secret|token|password|passwd|private_?key|credentials_?file|api_?key|secret_?access_?key|^pem|^jwk|destination_?conf)$/i

/** `v` with every credential-named field's value replaced by `WITHHELD`; numbers and booleans kept. */
export function withhold(v) {
  if (Array.isArray(v)) return v.map(withhold)
  if (!v || typeof v !== 'object') return v
  const out = {}
  for (const [k, x] of Object.entries(v)) {
    const named = SECRET_KEY.test(k.replace(/-/g, '_'))
    out[k] = named && ((typeof x === 'string' && x) || (x && typeof x === 'object')) ? WITHHELD : withhold(x)
  }
  return out
}

/**
 * Cloudflare's errors in its words: `code: message`, each with the deeper reasons it chains on
 * ("6003: Invalid request headers (6111: Invalid format for Authorization header)"), or the
 * status when it gave none.
 */
export function errorOf(r) {
  const errs = Array.isArray(r.json?.errors) ? r.json.errors : []
  const one = (e) => (e?.code ? `${e.code}: ${e.message || ''}` : String(e?.message || e))
  const said = errs.map((e) => `${one(e)}${Array.isArray(e?.error_chain) && e.error_chain.length ? ` (${e.error_chain.map(one).join('; ')})` : ''}`).join('; ')
  return `Cloudflare ${r.status}: ${said || r.text?.replace(/\s+/g, ' ').trim().slice(0, 300) || 'no reason given'}`
}

/**
 * One request to the API: `{ status, ok, json, text }` — `json` when Cloudflare answered JSON,
 * else its text (a zone's BIND export). `ok` is false for a non-2xx and for `success: false`, and
 * for GraphQL's `errors` beside its data.
 */
export async function cfRequest(method, path, { query, body, signal } = {}) {
  const note = watch('cloudflare')
  const url = new URL(API + path)
  for (const [k, v] of Object.entries(query && typeof query === 'object' ? query : {})) {
    for (const x of Array.isArray(v) ? v : [v]) if (x !== undefined && x !== null) url.searchParams.append(k, String(x))
  }
  const res = await call(
    url,
    {
      method,
      headers: { Authorization: `Bearer ${await token()}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    signal,
    note
  )
  const raw = await res.text()
  let json = null
  if (/json/i.test(res.headers.get('content-type') || '')) {
    try {
      json = JSON.parse(raw)
    } catch {
      /* said as text below */
    }
  }
  const failed = !res.ok || json?.success === false || (Array.isArray(json?.errors) && json.errors.length && json.success !== true)
  if (failed) note.failed(tokenFailure(path, res.status, json), res.status)
  else note.worked()
  return { status: res.status, ok: !failed, json, text: json ? '' : raw }
}

// ── Cloudflare's MCP server: finding endpoints, reading docs ──────────────────────────

/** Its `Mcp-Session-Id`, kept between calls; a 404 for it starts another. */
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

async function post(message, signal, note) {
  return call(
    MCP,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await token()}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': session?.protocol || PROTOCOL,
        ...(session?.id ? { 'Mcp-Session-Id': session.id } : {}),
      },
      body: JSON.stringify(message),
    },
    signal,
    note
  )
}

async function request(method, params, { signal, retried = false } = {}) {
  const note = watch('cloudflare')
  if (!session && method !== 'initialize') await open(signal)
  const id = ++rpcId
  const res = await post({ jsonrpc: '2.0', id, method, params }, signal, note)
  if (res.status === 404 && session?.id && method !== 'initialize' && !retried) {
    session = null
    return request(method, params, { signal, retried: true })
  }
  // Said in Cloudflare's words, never guessed: the first build blamed IP filtering for a user token
  // that lacked User Details: Read, which the server needs to see whose token it is (`/user`).
  // A 403 is a permission the token lacks for this server, not the token refused.
  if (!res.ok) note.failed(downAs(res.status), res.status)
  if (res.status === 401 || res.status === 403) {
    const raw = await res.text()
    let why = ''
    try {
      const b = JSON.parse(raw)
      why = String(b?.error_description || b?.error || '')
    } catch {
      why = /error_description="([^"]*)"/.exec(res.headers.get('www-authenticate') || '')?.[1] || ''
    }
    const hint = res.status === 403 ? ' — a user token needs User Details: Read there: add a User policy with it to the token in Cloudflare' : ''
    throw new Error(`Cloudflare’s MCP server refused the token: ${why || res.status}${hint}`)
  }
  if (!res.ok) throw new Error(`Cloudflare’s MCP server ${res.status}: ${(await res.text()).replace(/\s+/g, ' ').trim().slice(0, 200) || res.statusText}`)
  const sid = res.headers.get('mcp-session-id')
  const m = await answerOf(res, id)
  if (!m) throw new Error(`Cloudflare’s MCP server did not answer ${method}`)
  if (m.error) throw new Error(`Cloudflare’s MCP server refused ${method}: ${m.error.message || 'no reason given'}`)
  if (!m.result?.isError) note.worked()
  return { result: m.result, sid }
}

async function open(signal) {
  session = null
  const { result, sid } = await request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'Outpost', version: '1' } }, { signal })
  session = { id: sid || '', protocol: String(result?.protocolVersion || PROTOCOL) }
  // The notification has no answer to wait for; a server that refuses it still serves the session.
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal).catch(() => {})
}

/**
 * One of the two tools of Cloudflare's that never touch the account — `search` (JavaScript run
 * against the OpenAPI spec) or `docs` — called: `{ text, isError }`, its text content joined.
 * Never `execute`, which calls the API with code a chat wrote (above).
 */
export async function cfFind(name, args, { signal } = {}) {
  if (name !== 'search' && name !== 'docs') throw new Error('Only search and docs are reached through Cloudflare’s MCP server')
  const { result } = await request('tools/call', { name, arguments: args }, { signal })
  const parts = (result?.content || []).map((c) => (c?.type === 'text' ? c.text : `[${c?.type || 'content'} left out]`))
  return { text: parts.join('\n'), isError: Boolean(result?.isError) }
}

/** Forget the MCP session: a token changed in Settings starts a new one. */
export function forgetCloudflare() {
  session = null
}

// ── Settings' Test ────────────────────────────────────────────────────────────────────

/**
 * Whether the token works, and what it reaches: its status and expiry (a user token answers
 * `/user/tokens/verify`, an account token `/accounts/<id>/tokens/verify`), the accounts and zones
 * it sees, and whether Cloudflare's MCP server takes it — `find` is the one tool that needs it.
 */
export async function testCloudflare() {
  const note = watch('cloudflare')
  try {
    session = null
    let v = await cfRequest('GET', '/user/tokens/verify')
    const accounts = await cfRequest('GET', '/accounts', { query: { per_page: 50 } })
    const accountList = accounts.ok && Array.isArray(accounts.json?.result) ? accounts.json.result : []
    if (!v.ok && accountList[0]?.id) v = await cfRequest('GET', `/accounts/${accountList[0].id}/tokens/verify`)
    if (!v.ok) {
      // Neither verify took it: a 401 here is the token, whichever path said it.
      note.failed(tokenFailure('', v.status, v.json), v.status)
      return { ok: false, error: `Cloudflare refused the token — ${errorOf(v)}` }
    }
    const status = String(v.json?.result?.status || '')
    if (status && status !== 'active') {
      note.failed('refused')
      return { ok: false, error: `The token is ${status} — make it active in Cloudflare, or paste a new one` }
    }
    const zones = await cfRequest('GET', '/zones', { query: { per_page: 50 } })
    const zoneList = zones.ok && Array.isArray(zones.json?.result) ? zones.json.result : []
    let docs = ''
    try {
      await open()
    } catch (err) {
      docs = err.message
    }
    // The MCP server not taking the token is a warning, and a pass with one is a pass.
    note.worked()
    return {
      ok: true,
      expires: String(v.json?.result?.expires_on || '').slice(0, 10),
      accounts: accountList.map((a) => String(a.name || a.id)),
      zones: zoneList.map((z) => String(z.name)),
      zoneCount: Number(zones.json?.result_info?.total_count ?? zoneList.length),
      ...(docs ? { docs } : {}),
    }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}
