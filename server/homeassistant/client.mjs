/**
 * Home Assistant's two APIs, called here with the token from the store, so a chat gets a tool
 * and a result and never the credential (integrations.md, *A session never holds a credential*).
 *
 * REST for states, history, the logbook, the error log, templates, actions, the config check and
 * the automation, script and scene config; the WebSocket API for what REST does not offer — the
 * registries, dashboards, traces, the list of actions. A WebSocket is opened per call, its
 * commands run in order, and it is closed: a tool call is a few commands, and a connection held
 * open between calls would be one more thing to keep alive and to reconnect.
 *
 * Configuration is `integrations.homeassistant` in `settings.json`: `{ url, secret }`, the name
 * of the secret and never its value (setup.md).
 */
import { readSettings } from '../config.mjs'
import { tokenValue } from '../secrets/index.mjs'
import { httpFailure, netCode, watch } from '../integration-health.mjs'

/**
 * How long one call may take. A dashboard save or a registry list on a large house answers in
 * well under a second on the LAN; twenty is a Home Assistant that is down or restarting, and
 * the chat is told so rather than left waiting.
 */
const TIMEOUT_MS = 20000

/** The address and token, or the sentence saying what is missing. */
export async function haConfig() {
  const { integrations } = await readSettings()
  const h = integrations?.homeassistant
  if (!h?.url || !h?.secret) throw new Error('Home Assistant is not set up — its address and token go in Settings › Integrations › Home Assistant')
  const token = await tokenValue(h.secret)
  if (!token) throw new Error(`The Home Assistant secret "${h.secret}" is not a token in the store`)
  return { url: h.url.replace(/\/+$/, ''), token }
}

/** Home Assistant's own words for a refusal: its JSON `message`, else the start of the body. */
function refusal(raw) {
  try {
    const m = JSON.parse(raw)?.message
    if (m) return String(m)
  } catch {
    /* not JSON: the body itself */
  }
  return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 300)
}

/**
 * One REST call under `/api`. `notFound` is what a 404 answers instead of an error — an
 * automation that does not exist yet is an answer, not a failure. `text` answers the body as
 * text (the error log, a template).
 */
export async function rest(pathname, { method = 'GET', body, text = false, notFound } = {}) {
  const note = watch('homeassistant')
  const c = await haConfig()
  let res
  try {
    res = await fetch(`${c.url}/api${pathname}`, {
      method,
      headers: { Authorization: `Bearer ${c.token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    note.failed('unreachable', netCode(err))
    throw new Error(`Could not reach Home Assistant at ${c.url}: ${err?.cause?.code || err?.name || err?.message || err}`)
  }
  if (res.ok) note.worked()
  else note.failed(httpFailure(res.status), res.status)
  if (res.status === 404 && notFound !== undefined) return notFound
  const raw = await res.text()
  if (res.status === 401) throw new Error('Home Assistant refused the token — paste a new one in Settings › Integrations › Home Assistant')
  if (!res.ok) throw new Error(`Home Assistant ${res.status}: ${refusal(raw) || res.statusText}`)
  if (text) return raw
  try {
    return raw ? JSON.parse(raw) : {}
  } catch {
    return { raw: raw.slice(0, 500) }
  }
}

/**
 * Run `commands` over one WebSocket, in order, and answer each one's result. The first refusal
 * stops the rest: the error says which command it was and carries `done`, how many went through
 * before it, so a list of changes that stopped halfway says how far it got.
 */
export async function ws(commands) {
  const note = watch('homeassistant')
  const c = await haConfig()
  const url = `${c.url.replace(/^http/i, 'ws')}/api/websocket`
  return new Promise((resolve, reject) => {
    const results = []
    let settled = false
    let sock
    const finish = (fn) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        sock?.close()
      } catch {
        /* already closed */
      }
      fn()
    }
    /** `kind` is what the failure says of the integration; a refused command says nothing. */
    const fail = (message, kind, code) => {
      const err = new Error(message)
      err.done = results.length
      finish(() => {
        note.failed(kind, code)
        reject(err)
      })
    }
    const timer = setTimeout(() => fail(`Home Assistant did not answer within ${TIMEOUT_MS / 1000} seconds`, 'unreachable', 'TimeoutError'), TIMEOUT_MS)
    const next = () => {
      if (results.length >= commands.length) {
        return finish(() => {
          note.worked()
          resolve(results)
        })
      }
      sock.send(JSON.stringify({ id: results.length + 1, ...commands[results.length] }))
    }
    try {
      sock = new WebSocket(url)
    } catch (err) {
      return fail(`Could not reach Home Assistant at ${c.url}: ${err?.message || err}`, 'unreachable')
    }
    sock.onmessage = (ev) => {
      let m
      try {
        m = JSON.parse(String(ev.data))
      } catch {
        return fail('Home Assistant answered something that is not JSON')
      }
      if (m.type === 'auth_required') return sock.send(JSON.stringify({ type: 'auth', access_token: c.token }))
      if (m.type === 'auth_invalid') return fail('Home Assistant refused the token — paste a new one in Settings › Integrations › Home Assistant', 'refused')
      if (m.type === 'auth_ok') return next()
      if (m.type !== 'result' || m.id !== results.length + 1) return
      // The code too: a caller tells "no such config" (`config_not_found`) from a real failure by it.
      if (!m.success) return fail(`Home Assistant refused ${commands[results.length].type}: ${m.error?.message || 'no reason given'}${m.error?.code ? ` (${m.error.code})` : ''}`)
      results.push(m.result)
      next()
    }
    sock.onerror = () => fail(`Could not reach Home Assistant at ${c.url}`, 'unreachable')
    sock.onclose = () => fail('Home Assistant closed the connection before answering', 'unreachable')
  })
}

/** One WebSocket command's result. */
export const ws1 = async (type, fields = {}) => (await ws([{ type, ...fields }]))[0]

/**
 * Settings' Test: the version and the house's name, and whether the token's user is an
 * administrator — editing automations and dashboards needs one, and a token that can only
 * read is the usual first mistake.
 */
export async function testHomeAssistant() {
  const note = watch('homeassistant')
  try {
    const config = await rest('/config')
    const user = await ws1('auth/current_user')
    note.worked()
    return { ok: true, version: String(config.version || ''), name: String(config.location_name || ''), user: String(user?.name || ''), admin: Boolean(user?.is_admin) }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}
