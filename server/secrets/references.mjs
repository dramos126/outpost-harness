/**
 * The references as an export carries them and an import puts them back (setup.md, *Export and
 * import*): which key of which provider an entry reads, never a value and never the provider's
 * login. With the login entered, a new machine reads every key they name.
 *
 * Also where each name that may hold a reference is entered, for what says one cannot be read
 * (machine.mjs) or was replaced.
 */
import { MEDIA_APPS, mediaSecret } from '../media/apps.ts'
import { envSecretName, oldEnvSlots } from '../workspaces/catalogue.mjs'
import { refId } from './copy.mjs'
import { addRef, boundServer, listRefs, listSecrets, validName } from './index.mjs'

/** The names a form saves a reference under, beside a repo's secret variables. */
export const PLACES = Object.freeze({
  github: { what: 'The GitHub token', where: 'Integrations › GitHub' },
  jenkins: { what: "Jenkins's API token", where: 'Integrations › Jenkins' },
  homeassistant: { what: "Home Assistant's token", where: 'Integrations › Home Assistant' },
  cloudflare: { what: "Cloudflare's API token", where: 'Integrations › Cloudflare' },
  'google-client': { what: "Google's client secret", where: 'Integrations › Google' },
  'discord-webhook': { what: 'The Discord webhook', where: 'General › Notifications' },
  'ntfy-token': { what: "ntfy's access token", where: 'General › Notifications' },
  ...Object.fromEntries(MEDIA_APPS.map(({ id, label }) => [mediaSecret(id), { what: `${label}'s API key`, where: 'Integrations › Media' }])),
})

/**
 * Claude's sign-in, a sign-in Outpost renews itself and Jenkins's notify token are never a
 * reference (setup.md), so a file cannot make one.
 */
const mayHoldRef = (name) => Object.hasOwn(PLACES, name) || name.startsWith('env-')

/** `{ what, where }` for the entry `name`: an integration's, or the repo variable that keeps it. */
export function placeOf(name, repos) {
  if (Object.hasOwn(PLACES, name)) return PLACES[name]
  for (const r of repos) {
    const e = (r.env || []).find((v) => v.secret && envSecretName(r.id, v.name) === name)
    if (e) return { what: `${r.name}: ${e.name}`, where: `Repos › ${r.name} › Environment` }
  }
  return { what: `The key "${name}"`, where: 'Keys and tokens' }
}

const text = (v) => typeof v === 'string' && v.trim() !== ''

/** One entry of a file's list, cut to what is saved, or `null` for one that is not whole. */
function shaped(entry) {
  const { name, ref, projectName, server } = entry || {}
  if (typeof name !== 'string' || !validName(name) || !mayHoldRef(name)) return null
  const { provider, project, environment, path = '/', key } = ref || {}
  if (provider !== 'infisical' || ![project, environment, key, path].every(text) || !path.trim().startsWith('/')) return null
  // ntfy's token goes to one server only, so it is nothing without it; no other is bound.
  if (name === 'ntfy-token' && !text(server)) return null
  return {
    name,
    ref: { provider, project: project.trim(), environment: environment.trim(), path: path.trim(), key: key.trim() },
    projectName: text(projectName) ? projectName.trim() : '',
    server: name === 'ntfy-token' ? server.trim() : '',
  }
}

/**
 * The list an import came with, checked before anything is changed: `refs`, those to save, and
 * `dropped`, the others by name or, with none, by place. A file with no list is one with nothing
 * to say of references.
 */
export function readRefs(list) {
  if (list === undefined) return { refs: [], dropped: [] }
  if (!Array.isArray(list)) return { refs: [], dropped: ['the whole list'] }
  const refs = new Map()
  const dropped = []
  list.forEach((entry, i) => {
    const r = shaped(entry)
    if (r && !refs.has(r.name)) refs.set(r.name, r)
    else dropped.push(typeof entry?.name === 'string' && entry.name ? entry.name.slice(0, 60) : `number ${i + 1}`)
  })
  return { refs: [...refs.values()], dropped }
}

/**
 * An export from before a slot had a hash names a variable's reference by its old name: each is
 * renamed to the slot of the one variable of the file's `repos` that used it. `shared` is those
 * that more than one did, left out as nobody can tell whose they are.
 */
export function renameOldRefs(refs, repos) {
  const old = oldEnvSlots(repos)
  const named = new Set(refs.map((r) => r.name))
  const out = []
  const shared = []
  for (const r of refs) {
    const slots = old.get(r.name)
    if (!slots) out.push(r)
    else if (slots.length > 1) shared.push(r.name)
    else if (!named.has(slots[0])) out.push({ ...r, name: slots[0] })
  }
  return { refs: out, shared }
}

const same = (a, b) => Boolean(a) && refId(a.ref) === refId(b.ref) && (a.server || '') === (b.server || '')

/** Those of `refs` whose entry here is not already that reference: what saving them would change. */
export async function changedRefs(refs) {
  const held = new Map((await listRefs()).map((r) => [r.name, r]))
  return refs.filter((r) => !same(held.get(r.name), r))
}

/**
 * Save what changes. `replaced` is the names whose entry here was a key typed in, which is gone
 * now and has to be said; `kept`, those left as they were, being saved for another server than
 * the file's; `failed`, `{ name, why }` for one the store would not take.
 */
export async function importRefs(refs) {
  const entered = new Set((await listSecrets()).filter((s) => s.kind === 'token' && !s.ref).map((s) => s.name))
  const replaced = []
  const kept = []
  const failed = []
  for (const r of await changedRefs(refs)) {
    // ntfy's token goes to the server it was saved for and no other (resilience.md): a file
    // that moved the entry would have the next notification take it to the file's server.
    const bound = r.server && (await boundServer(r.name))
    if (bound && bound !== r.server) {
      kept.push(r.name)
      continue
    }
    try {
      await addRef(r.name, r.ref, { projectName: r.projectName, server: r.server })
      if (entered.has(r.name)) replaced.push(r.name)
    } catch (err) {
      failed.push({ name: r.name, why: String(err?.message || err) })
    }
  }
  return { replaced, kept, failed }
}
