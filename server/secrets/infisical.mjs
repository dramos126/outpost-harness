/**
 * Infisical, a provider of the secret store: an entry may say which of its keys holds the value
 * (`addRef`), and `tokenValue` reads it here at the moment of use. Read only, with the login of a
 * machine identity (Universal Auth, role Viewer).
 *
 * `integrations.infisical` in `settings.json` is `{ url, environment, clientId }`; the client secret
 * is the store's `infisical-login`, bound to `url`. A project's folder is read whole and held for
 * a minute. While Infisical does not answer the last values go on being used, after a restart from
 * the copy on disk (copy.mjs), and with none the failure is held for that minute instead; one it
 * says is gone, or refuses this login, is not served. No error holds a value or an answer's body
 * (setup.md).
 */
import { readSettings } from '../config.mjs'
import { netCode, watch } from '../integration-health.mjs'
import { deleteCopy, readCopy, refId, updateCopy } from './copy.mjs'
import { COPY, namedRefs, ProviderError, providerLogin } from './index.mjs'

export const LOGIN = 'infisical-login'
const TIMEOUT_MS = 10000
const FRESH_MS = 60000
/** Folders listed at once for a form's menu. */
const AT_ONCE = 6

/** Folders read, `{ values, at }` or `{ failed, at }`, and the reads under way. The key starts with the login's own. */
const kept = new Map()
const reading = new Map()
/** The access token of the last sign-in, `{ id, until, token }`, the token a promise. */
let signIn = null

/** Where to ask and as whom, read at each call so a change in Settings reaches the next one. */
async function setup() {
  // Before the login is read, so a call overtaken by a new one records nothing (integration-health.mjs).
  const health = watch('infisical')
  const { url, environment, clientId } = (await readSettings()).integrations.infisical
  const clientSecret = await providerLogin(LOGIN, url)
  if (!url || !clientId || !clientSecret) {
    signIn = null
    await dropAll()
    throw new ProviderError('refused', 'Infisical is not set up — give its address, client ID and client secret in Settings › Integrations › Infisical')
  }
  return { url, environment, clientId, clientSecret, health, id: JSON.stringify([url, clientId, clientSecret]) }
}

/** `code`, a status or a network error's, is what the status may keep of `why`. */
const down = (why, code = why) => Object.assign(new ProviderError('down', `Infisical does not answer (${why})`), { code })

/**
 * One request: its status and JSON. A redirect is not followed: the login is for this address.
 * The error carries a code and never the cause's words, which can quote what was sent or answered.
 */
async function call(url, init) {
  let status, text
  try {
    const res = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) })
    status = res.status
    text = await res.text()
  } catch (err) {
    throw down(netCode(err))
  }
  try {
    return { status, json: JSON.parse(text) }
  } catch {
    return { status, json: null }
  }
}

const loginRefused = (status) => new ProviderError('refused', `Infisical refused the login (HTTP ${status})`)

/**
 * What an answer that is not the one asked for means. Infisical's own errors are JSON with a
 * `statusCode`. The 401 or 404 of a proxy in front of one that is not running is not, and read as
 * the login refused or the key gone it would drop the values just when they are needed.
 */
function failure({ status, json }, missing, forbidden = loginRefused) {
  if (Number.isInteger(json?.statusCode)) {
    if (status === 401) return loginRefused(status)
    if (status === 403) return forbidden(status)
    if (status === 400 || status === 404 || status === 422) return missing(status)
  }
  return down(`HTTP ${status}`, status)
}

/** Note a failed call for Settings' status: no answer, or the login refused. */
function noted(conf, err) {
  conf.health.failed(err.reason === 'down' ? 'unreachable' : 'refused', err.code)
  return err
}

async function logIn(conf) {
  const { url, clientId, clientSecret } = conf
  try {
    const r = await call(`${url}/api/v1/auth/universal-auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, clientSecret }),
    })
    if (r.status === 200 && typeof r.json?.accessToken === 'string') {
      conf.health.worked()
      return r.json
    }
    // Whatever Infisical says against a sign-in is about the login.
    throw failure(r, loginRefused)
  } catch (err) {
    throw noted(conf, err)
  }
}

/** The access token, signed in for once however many ask, and again a minute before it runs out. */
function signedIn(conf) {
  if (signIn?.id === conf.id && Date.now() < signIn.until) return signIn.token
  const mine = { id: conf.id, until: Infinity }
  mine.token = logIn(conf).then(
    ({ accessToken, expiresIn }) => {
      mine.until = Date.now() + ((Number(expiresIn) || 0) - 60) * 1000
      return accessToken
    },
    async (err) => {
      if (signIn === mine) signIn = null
      if (err.reason === 'refused') await dropAll()
      throw err
    }
  )
  signIn = mine
  return mine.token
}

async function get(conf, path, query) {
  const url = `${conf.url}${path}?${new URLSearchParams(query)}`
  const ask = async (token) => {
    const headers = { Authorization: `Bearer ${await token}` }
    return call(url, { headers }).catch((err) => {
      throw noted(conf, err)
    })
  }
  const token = signedIn(conf)
  let r = await ask(token)
  // A token run out early or taken back is not the login refused: one new one, once.
  if (r.status === 401 || r.status === 403) {
    if (signIn?.token === token) signIn = null
    r = await ask(signedIn(conf))
  }
  if (r.status === 200 && r.json) {
    conf.health.worked()
    return r.json
  }
  const err = failure(
    r,
    (status) => new ProviderError('gone', `Infisical has no such project, environment or folder (HTTP ${status})`),
    (status) => new ProviderError('refused', `This login may not read that folder or project in Infisical (HTTP ${status})`)
  )
  // Past the sign-in, a folder it has not got or keeps from this login (403) is Infisical answering.
  if (err.reason === 'down' || r.status === 401) noted(conf, err)
  else conf.health.worked()
  // A token just signed in for and not taken is the login refused.
  if (err.reason === 'refused' && r.status === 401) await dropAll()
  throw err
}

/**
 * A folder's keys and values, its imports' among them: its own win over an imported one, a later
 * import over an earlier. A value the login may not see is null, never the placeholder sent for it.
 */
async function fetchFolder(conf, { project, environment, path }, withValues) {
  const json = await get(conf, '/api/v4/secrets', {
    projectId: project,
    environment,
    secretPath: path,
    viewSecretValue: String(withValues),
    expandSecretReferences: 'true',
    includeImports: 'true',
  })
  if (!Array.isArray(json.secrets)) throw noted(conf, down('that is not Infisical’s answer'))
  const imported = (Array.isArray(json.imports) ? json.imports : []).flatMap((i) => i?.secrets || [])
  return new Map([...imported, ...json.secrets].map((s) => [s?.secretKey, s?.secretValueHidden ? null : String(s?.secretValue ?? '').trim()]))
}

/** The refs entries name in the folder `at` is in: the only ones the copy on disk is for. */
async function namedIn({ project, environment, path }) {
  const refs = await namedRefs()
  return refs.filter((r) => r.provider === 'infisical' && r.project === project && r.environment === environment && r.path === path)
}

/** Bring the copy of a folder's refs in line with what was just read of it; nothing, for a folder that is gone. */
const keepCopy = (conf, at, values) =>
  updateCopy(COPY, conf, async (copy) => {
    for (const ref of await namedIn(at)) {
      const value = values.get(ref.key)
      if (value) copy.set(refId(ref), value)
      else copy.delete(refId(ref))
    }
  })

/** What the copy on disk has of a folder, as `fetchFolder` answers it, or `undefined` for nothing. */
async function fromCopy(conf, at) {
  const copy = await readCopy(COPY, conf)
  const values = new Map((await namedIn(at)).filter((r) => copy.has(refId(r))).map((r) => [r.key, copy.get(refId(r))]))
  return values.size ? values : undefined
}

const heldAt = (conf, ref) => JSON.stringify([conf.id, ref.project, ref.environment, ref.path])

/** A refused login takes every folder with it, not only the one being read. */
async function dropAll() {
  kept.clear()
  await deleteCopy(COPY)
}

/** A folder that is gone, or kept from this login, leaves memory and the copy; no other does. */
async function drop(conf, at) {
  kept.delete(heldAt(conf, at))
  await keepCopy(conf, at, new Map())
}

/**
 * The folder as held, read again once it is a minute old, by one request however many ask.
 * `stale` is the failure behind values served because Infisical did not answer. With no values to
 * serve, that failure is held for the minute and thrown again without asking.
 */
function folder(conf, ref) {
  const key = heldAt(conf, ref)
  const held = kept.get(key)
  if (held && Date.now() - held.at < FRESH_MS) {
    if (held.failed) throw held.failed
    return held
  }
  let read = reading.get(key)
  if (read) return read
  read = fetchFolder(conf, ref, true)
    .then(
      (values) => {
        const fresh = { values, at: Date.now() }
        kept.set(key, fresh)
        return fresh
      },
      async (err) => {
        if (err.reason === 'gone' || err.reason === 'refused') await drop(conf, ref)
        if (err.reason !== 'down') throw err
        // The last values: those in memory, or after a restart those in the copy on disk.
        const last = kept.get(key)?.values ?? (await fromCopy(conf, ref))
        // Held a minute either way, so that an outage does not make every use wait out the timeout.
        const next = last ? { values: last, at: Date.now(), stale: err } : { failed: err, at: Date.now() }
        kept.set(key, next)
        if (!last) throw err
        return next
      }
    )
    .finally(() => reading.delete(key))
  reading.set(key, read)
  return read
}

/** The value a `ref` points to, or a `ProviderError`. */
export async function read(ref) {
  const conf = await setup()
  const { values, stale } = await folder(conf, ref)
  // What was just read is what a restart during an outage gets; a value now hidden leaves it.
  if (!stale) await keepCopy(conf, ref, values)
  return pick(ref, values, stale)
}

function pick(ref, values, stale) {
  // Not among the last values is not Infisical saying it is gone: it may have been added since.
  if (!values.has(ref.key)) throw stale || new ProviderError('gone', `Infisical has no ${ref.key} where it was picked`)
  const value = values.get(ref.key)
  if (value === null) throw new ProviderError('refused', `This login may not read the value of ${ref.key} — give it the Viewer role`)
  if (!value) throw new ProviderError('gone', `${ref.key} is empty in Infisical`)
  return value
}

/** The projects this login can see, `[{ id, name }]`. */
export async function projects() {
  const conf = await setup()
  const json = await get(conf, '/api/v1/projects', { type: 'secret-manager' })
  if (!Array.isArray(json.projects)) throw noted(conf, down('that is not Infisical’s answer'))
  return json.projects.map((p) => ({ id: String(p?.id), name: String(p?.name) }))
}

/** The names of a folder's keys, never a value, in the environment Settings names unless one is given. */
export async function names({ project, environment, path = '/' }) {
  const conf = await setup()
  const values = await fetchFolder(conf, { project, environment: environment || conf.environment, path }, false)
  return [...values.keys()].sort()
}

/** The folders of a project in one environment, `/` first; `relativePath` is from the root. */
async function folders(conf, project) {
  const json = await get(conf, '/api/v2/folders', { projectId: project, environment: conf.environment, path: '/', recursive: 'true' })
  if (!Array.isArray(json.folders)) throw noted(conf, down('that is not Infisical’s answer'))
  const under = json.folders.filter((f) => f?.relativePath).map((f) => `/${String(f.relativePath).replace(/^\/+|\/+$/g, '')}`)
  return [...new Set(['/', ...under.sort()])]
}

/**
 * Every key of a project in the environment Settings names, `[{ path, key }]` by folder then name,
 * never a value: what a form's menu lists. A folder at a time, since only that says which folder an
 * imported key is read from; one this login may not read is left out.
 */
export async function keys({ project }) {
  const conf = await setup()
  const paths = await folders(conf, project)
  const found = []
  for (let i = 0; i < paths.length; i += AT_ONCE) {
    const batch = paths.slice(i, i + AT_ONCE).map(async (path) => {
      try {
        return (await names({ project, environment: conf.environment, path })).map((key) => ({ path, key }))
      } catch (err) {
        if (err.reason !== 'refused' && err.reason !== 'gone') throw err
        return []
      }
    })
    found.push(...(await Promise.all(batch)).flat())
  }
  return found
}

/**
 * A key picked in a form, as the `ref` to save and its project's name, once it has been read: from
 * Infisical now and not the folder held, since the key may have been made this minute. `value` is
 * for the server to check before it saves (`readPicked`), never for an answer.
 */
export async function picked({ project, path = '/', key } = {}) {
  if (!project || !key) throw new Error('Choose a project and a key')
  const conf = await setup()
  const ref = { provider: 'infisical', project: String(project), environment: conf.environment, path: String(path), key: String(key) }
  const found = (await projects()).find((p) => p.id === ref.project)
  if (!found) throw new ProviderError('gone', 'This login can read no such project in Infisical')
  const values = await fetchFolder(conf, ref, true).catch(async (err) => {
    if (err.reason === 'refused') await drop(conf, ref)
    throw err
  })
  kept.set(heldAt(conf, ref), { values, at: Date.now() })
  // An entry may name a key here already: hidden or gone, it leaves the copy now.
  await keepCopy(conf, ref, values)
  return { ref, projectName: found.name, value: pick(ref, values) }
}

/** Settings' Test: `{ ok, projects }` by name, or `{ ok: false, error }`. */
export async function test() {
  // A token from an earlier sign-in says nothing of the login as it is now.
  signIn = null
  try {
    return { ok: true, projects: (await projects()).map((p) => p.name) }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}
