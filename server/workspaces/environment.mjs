/**
 * A repo's Environment: the variables every chat on it gets in its checkout's `.env.local`
 * (docs/proposals/settings.md, phase 4).
 *
 * A plain entry's value is kept in the catalogue. A secret's is kept in the store, under
 * `envSecretName(repo, name)`, and goes in once and never comes back out (setup.md): the page
 * is told only its last four characters. Or the store keeps a `ref` there, where a provider
 * holds the value, and the catalogue is no different. The chat itself can read what lands in its
 * `.env.local` — that is the owner's deliberate exception to "a session never holds a
 * credential", scoped to a repo's runtime environment, because the app the chat runs needs
 * them (an app's API credential, say).
 *
 * An entry can be **locked**: changing, removing or unlocking one asks for the owner's Outpost
 * password, so a slip in Settings cannot flip a value nobody meant to touch. A locked secret asks
 * the same under Keys and tokens, where its value is one more secret by name. No chat has a tool
 * that edits an Environment at all.
 */
import { changeRefusal, envSecretName, listRepos, oldEnvSecretName, unmovedWhy } from './catalogue.mjs'
import { addToken, listSecrets, ProviderError, readPicked, removeSecret, tokenValue } from '../secrets/index.mjs'
import { clearFailedLogins, configuredUser, hasCredentials, loginAllowed, noteFailedLogin, verifyLoginAsync } from '../credentials.mjs'

/** A refusal the API answers with its own status, so a locked change is a 403 with a sentence. */
class EnvRefusal extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/**
 * The Environment as the page draws it: each entry, a secret's value replaced by whether it is
 * saved and its last four characters, or the `ref` to where a provider keeps it and that entry's
 * hint. Never a secret's value.
 */
export async function envView(repo) {
  const saved = new Map((await listSecrets()).filter((s) => s.kind === 'token').map((s) => [s.name, s]))
  return (repo?.env || []).map((e) => {
    if (!e.secret) return e
    const { hint = '', ref } = saved.get(envSecretName(repo.id, e.name)) || {}
    return { ...e, value: '', hint, ...(ref ? { ref } : {}) }
  })
}

/**
 * The owner's password before the locked variables named in `touched` change; nothing to ask
 * when there are none, or no password is set. `addr` is the request's socket address: a wrong
 * password counts against the login limit (auth.md), so the lock is no easier to guess than the
 * login.
 */
async function confirmLocked(touched, { password = '', addr = '' } = {}) {
  if (!touched.length || !hasCredentials()) return
  const gate = loginAllowed(addr)
  if (!gate.ok) throw new EnvRefusal(429, `Too many attempts. Try again in ${Math.ceil(gate.retryAfterMs / 60000)} minutes.`)
  if (!password) throw new EnvRefusal(403, `This changes a locked variable (${touched.join(', ')}) — confirm with your Outpost password`)
  // Counted before the check, as login is: parallel guesses must not all pass the gate.
  noteFailedLogin(addr)
  if (!(await verifyLoginAsync(configuredUser(), String(password)))) {
    throw new EnvRefusal(403, 'That is not your password — the locked variable was not changed')
  }
  clearFailedLogins(addr)
}

/**
 * The same ask for a change made to the store by name (Settings → Keys and tokens): without it
 * a locked secret was replaced or removed there with no password at all. An entry's old name asks
 * too: what is written there while its slot is empty is moved into it (catalogue.mjs). A list of
 * names (an import's references) is asked for once.
 */
export async function confirmSecretChange(secretNames, auth) {
  const names = new Set([secretNames].flat())
  const touched = []
  for (const repo of await listRepos()) {
    for (const e of repo.env || []) {
      if (e.locked && e.secret && [envSecretName, oldEnvSecretName].some((slot) => names.has(slot(repo.id, e.name)))) touched.push(e.name)
    }
  }
  await confirmLocked(touched, auth)
}

/** The page's list by name, a repeated name's first entry, a nameless one dropped. */
function byName(incoming) {
  const out = new Map()
  for (const e of Array.isArray(incoming) ? incoming : []) {
    const name = String(e?.name || '').trim()
    if (name && !out.has(name)) out.set(name, e)
  }
  return out
}

/**
 * The names of the locked variables of `previous` that `incoming`, the page's list, would
 * change: gone, unlocked, turned to or from secret, given a new value, or, a secret, pointed at
 * a provider's key (`ref`). The one test, for `acceptEnv`'s gate and for the order of an import.
 * The page sends no `ref` for the key already saved, so any sent is a change.
 */
export function lockedTouched(incoming, previous) {
  const after = byName(incoming)
  return (previous || [])
    .filter((old) => {
      if (!old.locked) return false
      const now = after.get(old.name)
      if (!now || now.locked !== true || (now.secret === true) !== old.secret) return true
      return old.secret ? Boolean(now.ref) || (typeof now.value === 'string' && now.value !== '') : String(now.value ?? '') !== old.value
    })
    .map((old) => old.name)
}

/**
 * The secrets of `after` that come with neither a value nor a `ref` and have no saved secret
 * under their store name: most likely renamed with the box left empty, which would remove the old
 * name's value and give the new one none. A plain entry of the same name has nothing in the store,
 * so does not count.
 */
function valueless(repoId, after, previous) {
  const saved = new Set((previous || []).filter((old) => old.secret).map((old) => envSecretName(repoId, old.name)))
  return [...after]
    .filter(([name, e]) => e.secret === true && !e.ref && !(typeof e.value === 'string' && e.value !== '') && !saved.has(envSecretName(repoId, name)))
    .map(([name]) => name)
}

/**
 * Turn the page's Environment into what is kept, storing what a secret was given. `incoming` is
 * the page's list — a secret with a `value` is new or replaced, one with a `ref`
 * (`{ provider, project, path, key }`) is read from that provider from now on, one with neither
 * keeps what is saved — and `previous` the repo's list as saved. Throws an `EnvRefusal` for a
 * locked entry changed without the password (`confirmLocked`) or for any save while values are
 * still to be moved to their slots (`changeRefusal`), and an `Error` naming the
 * variable for a secret with nothing to keep (`valueless`) or a key that cannot be read, with
 * nothing written. `namesToFill` is for a caller that means to save names whose values come
 * later: an import, a register or rescan card, a repo not saved yet.
 */
export async function acceptEnv(repoId, incoming, previous, { password = '', addr = '', namesToFill = false } = {}) {
  // Before anything is stored or removed.
  const owed = await changeRefusal()
  if (owed) throw new EnvRefusal(503, owed)
  await confirmLocked(lockedTouched(incoming, previous), { password, addr })
  const after = byName(incoming)
  const empty = namesToFill ? [] : valueless(repoId, after, previous)
  if (empty.length) throw new Error(`${empty.join(', ')}: a secret with nothing saved needs a value — type it, or choose its key`)
  // Every picked key is read before anything is written: one that cannot be read saves nothing.
  const picks = new Map()
  for (const [name, e] of after) {
    if (e.secret !== true || !e.ref) continue
    try {
      picks.set(name, await readPicked(e.ref))
    } catch (err) {
      throw new Error(`${name}: ${err.message}`, { cause: err })
    }
  }
  const kept = []
  for (const [name, e] of after) {
    const secret = e.secret === true
    const store = envSecretName(repoId, name)
    // A secret with nothing saved yet is kept as a name to fill in (`namesToFill`; values
    // typed in later); `envVars` leaves it out of `.env.local` until then.
    if (picks.has(name)) await picks.get(name)(store)
    else if (secret && typeof e.value === 'string' && e.value !== '') await addToken(store, e.value)
    kept.push({ name, value: secret ? '' : String(e.value ?? ''), secret, locked: e.locked === true })
  }
  // A secret that is gone, or no longer secret, leaves the store too, value or reference.
  const held = new Set(kept.filter((k) => k.secret).map((k) => k.name))
  for (const old of previous || []) {
    if (old.secret && !held.has(old.name)) await removeSecret(envSecretName(repoId, old.name)).catch(() => {})
  }
  return kept
}

export { EnvRefusal }

/**
 * Secret variables that could not be read, by name, with why. Never a value. `down`: a provider
 * not answering, or a move still owed, is all that stands in the way, so trying again later can
 * succeed.
 */
export class EnvUnread extends Error {
  constructor(message, { down = false } = {}) {
    super(message)
    this.name = 'EnvUnread'
    this.down = down
  }
}

/**
 * The variables a chat on this repo gets: every entry, a secret's value read from the store
 * now. A secret with no value yet is left out rather than written empty — an app that reads
 * `X ?? fallback` would take an empty string as set. One that cannot be read is not the same as
 * none saved: it throws `EnvUnread`, so no caller writes a block without it.
 */
export async function envVars(repo) {
  // Together: one read of a provider's folder answers them all, and an outage is waited out once.
  const read = await Promise.all(
    (repo?.env || []).map(async (e) => {
      if (!e.secret) return { name: e.name, value: e.value }
      // Its new slot is empty until the move is made, which is not "no value".
      const unmoved = unmovedWhy(repo.id, e.name)
      if (unmoved) return { name: e.name, why: unmoved, down: true }
      try {
        const value = await tokenValue(envSecretName(repo.id, e.name))
        return value ? { name: e.name, value } : null
      } catch (err) {
        if (!(err instanceof ProviderError)) throw err
        return { name: e.name, why: err.message, down: err.reason === 'down' }
      }
    })
  )
  const unread = read.filter((r) => r?.why)
  if (unread.length) {
    const reasons = [...new Set(unread.map((r) => r.why))]
    const message = reasons.map((why) => `${unread.filter((r) => r.why === why).map((r) => r.name).join(', ')} could not be read: ${why}`).join('; ')
    throw new EnvUnread(message, { down: unread.every((r) => r.down) })
  }
  return Object.fromEntries(read.filter(Boolean).map((r) => [r.name, r.value]))
}
