/**
 * Whether each integration last worked (docs/modules/integrations.md, *Whether it last worked*):
 * one record per integration and one per host, `{ ok, at, reason, kind, okAt }`, written by every
 * Test and by each service's own request function, and kept in the data dir so it survives a restart.
 *
 * Nothing here calls a service: a status nobody has a record for reads `unchecked`. A Test made to
 * fill one in would write to a repo (GitHub's) or spend plan usage (Claude's).
 *
 * The reason is never a service's words. A caller says what kind of failure it was and at most a
 * status or an error code, and the sentence is made here, so no token a service echoed back can
 * reach the file or the page.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = process.env.OUTPOST_DATA || path.join(here, '..', 'data')
export const HEALTH_FILE = path.join(DATA_DIR, 'integration-health.json')

const REASONS = Object.freeze({
  refused: 'The sign-in or key was refused',
  unreachable: 'Could not be reached',
  hostkey: 'The host key has changed since it was last seen',
})
/** An error's code or name as Node writes one: nothing longer or looser is put in a reason. */
const CODE = /^(E[A-Z_]{2,30}|UND_ERR_[A-Z_]{2,30}|TimeoutError)$/

/** A status from a proxy or a service that is down, rather than an answer about what was asked. */
const GATEWAY = new Set([502, 503, 504])

/** What an HTTP status says about the integration: a `failed` kind, or '' when it says nothing. */
export const httpFailure = (status) => (status === 401 ? 'refused' : GATEWAY.has(status) ? 'unreachable' : '')

/** The code of a request that got no answer, for `failed`. A timeout's own `code` is a number. */
export const netCode = (err) => [err?.cause?.code, err?.code].find((c) => typeof c === 'string') || err?.name

/** The record key of one host. */
export const hostKey = (name) => `host:${name}`

let state = null
function load() {
  if (state) return state
  let raw = {}
  try {
    raw = JSON.parse(fs.readFileSync(HEALTH_FILE, 'utf8'))
  } catch (err) {
    // Only what was last seen: unreadable reads as never checked, and the next result mends it.
    if (err.code !== 'ENOENT') console.warn(`[outpost] ${HEALTH_FILE} is not readable (${err.message}); starting empty`)
  }
  state = { records: { ...raw?.records }, cleared: { ...raw?.cleared } }
  return state
}

/**
 * Written at once: a few hundred bytes, and a result noted just before a restart is still there
 * after it, with nothing left writing behind a caller that has moved on.
 */
function persist() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.writeFileSync(`${HEALTH_FILE}.tmp`, JSON.stringify({ version: 1, ...state }, null, 2) + '\n')
    fs.renameSync(`${HEALTH_FILE}.tmp`, HEALTH_FILE)
  } catch (err) {
    // A call that worked must not fail because its result could not be noted.
    console.warn(`[outpost] could not save ${HEALTH_FILE}: ${err.message}`)
  }
}

/** How many times each key, and everything at once, has been cleared since the server started. */
const generations = new Map()
let epoch = 0
const generationOf = (key) => `${epoch}.${generations.get(key) || 0}`

/**
 * Take this **before** reading the credential or address a call uses, and tell it how the call
 * went: a record cleared in between drops the result, which was about what is no longer saved.
 * `failed` with no kind changes nothing, so a caller passes on whatever `httpFailure` made of a
 * status. `of` names what was called (a host's address), for a caller handed its configuration
 * rather than reading it (`statusOf`).
 */
export function watch(key, of = '') {
  const then = generationOf(key)
  const write = (rec) => {
    if (generationOf(key) !== then) return
    // When it last worked outlives a failure, so an outage can be told with since when.
    const okAt = rec.ok ? Date.now() : load().records[key]?.okAt
    load().records[key] = { ...rec, at: Date.now(), ...(okAt ? { okAt } : {}), ...(of ? { of } : {}) }
    persist()
  }
  return {
    worked: () => write({ ok: true, reason: '' }),
    failed(kind, code) {
      if (!Object.hasOwn(REASONS, kind)) return
      const detail = Number.isInteger(code) ? `HTTP ${code}` : CODE.test(String(code)) ? String(code) : ''
      write({ ok: false, kind, reason: detail ? `${REASONS[kind]} (${detail})` : REASONS[kind] })
    },
  }
}

/** The records of what was just saved, connected, disconnected or removed. */
export function clearHealth(...keys) {
  const s = load()
  for (const key of keys) {
    generations.set(key, (generations.get(key) || 0) + 1)
    delete s.records[key]
    s.cleared[key] = Date.now()
  }
  persist()
}

/** Every record, when the settings are replaced whole (an import). */
export function clearAllHealth() {
  const s = load()
  epoch++
  const at = Date.now()
  s.records = {}
  for (const key of new Set([...Object.keys(s.cleared), 'claude'])) s.cleared[key] = at
  persist()
}

/** When a key was last cleared, or 0: a chat started before then holds the sign-in that was replaced. */
export const clearedAt = (key) => load().cleared[key] || 0

/**
 * `{ status, reason, at }`: `unconfigured`, `unchecked`, `connected` or `failing`. A record made
 * of something other than `of` is no record.
 */
export function statusOf(key, configured, of = '') {
  const rec = configured ? load().records[key] : null
  if (!rec || (of && rec.of && rec.of !== of)) return { status: configured ? 'unchecked' : 'unconfigured', reason: '', at: 0 }
  return { status: rec.ok ? 'connected' : 'failing', reason: rec.reason || '', at: rec.at || 0 }
}

/** `{ down: true, answeredAt }` while the last call got no answer (`answeredAt` 0 for never), else `{}`. */
export function outageOf(key) {
  const rec = load().records[key]
  return rec?.kind === 'unreachable' ? { down: true, answeredAt: rec.okAt || 0 } : {}
}

/**
 * The one status of all hosts, `[{ name, of }]`. `reason` names the latest host to fail and
 * `failing` lists every one, latest first: with the one, a page loaded after the failures could name
 * no other. Connected is dated by the host checked longest ago, so it claims no more than every one
 * of them has shown.
 */
export function hostsStatus(hosts) {
  if (!hosts.length) return { status: 'unconfigured', reason: '', at: 0, failing: [] }
  const all = hosts.map((h) => ({ name: h.name, ...statusOf(hostKey(h.name), true, h.of) }))
  const failing = all
    .filter((h) => h.status === 'failing')
    .sort((a, b) => b.at - a.at)
    .map(({ name, reason, at }) => ({ name, reason, at }))
  const [latest] = failing
  if (latest) return { status: 'failing', reason: `${latest.name}: ${latest.reason}`, at: latest.at, failing }
  if (all.some((h) => h.status === 'unchecked')) return { status: 'unchecked', reason: '', at: 0, failing }
  return { status: 'connected', reason: '', at: Math.min(...all.map((h) => h.at)), failing }
}
