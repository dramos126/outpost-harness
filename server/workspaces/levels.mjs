/**
 * The level each repo keeps (workspaces.md, *The repo standard*): the one place a repo is measured
 * and kept on its catalogue entry, and where a drop below the level it claims is said, once.
 * A register, a rescan, a push, a settings save, a walk's verdict and the hourly look all come
 * here, so whichever sees a drop first says it, and no other says it again.
 */
import { githubRepoOf, remoteFor } from '../integrations.mjs'
import { exists } from '../lib/fsutil.mjs'
import { notify } from '../notify/index.mjs'
import { CONFIG_PATH } from '../standard/index.mjs'
import { keepStandard, listRepos, repoById } from './catalogue.mjs'
import { defaultBranch, ensureMirror, forgetJobFetch, git, jobFetch, jobFetchedAt, mirrorPath } from './git.mjs'
import { standardAt } from './standard.mjs'

/** How long a repo goes unlooked at, and a mirror unfetched by the hourly jobs. */
export const LOOK_MS = 60 * 60 * 1000
const TICK_MS = 60 * 1000

const warn = (id, what) => console.warn(`[outpost] the level of ${id}: ${what}`)
const baseOf = async (recipe) => recipe.baseBranch || (await defaultBranch(mirrorPath(recipe.id)).catch(() => 'main'))

/** Repo id → its measurements in turn, so two at once cannot both say the same drop. */
const queues = new Map()

/** Measure a repo off its mirror as last fetched, keep the level and say what changed. */
export function keepLevel(id) {
  const out = (queues.get(id) || Promise.resolve()).then(() => measureAndKeep(id))
  queues.set(id, out.catch(() => {}))
  return out
}

async function measureAndKeep(id) {
  // Read here, inside the queue: the entry as it is now, not as the caller saw it.
  const recipe = await repoById(id)
  if (!recipe || !(await exists(mirrorPath(id)))) return
  let fault
  const s = await standardAt(mirrorPath(id), `origin/${await baseOf(recipe)}`, recipe, { detail: true, fault: (err) => (fault ||= err) })
  // What could not be read says nothing of the repo: nothing changes, and the next look tries again.
  if (!fault && s.error && !s.error.startsWith(CONFIG_PATH)) fault = new Error(s.error)
  if (fault) return warn(id, `not measured: ${fault.message}`)

  const was = recipe.standard || {}
  const had = was.lost || was.claimed || 0
  const gone = s.configured === false && had > 0
  const claimed = s.error || gone ? had : s.claimed
  const unread = s.unknown.includes('ruleset') && Boolean(githubRepoOf(recipe.url))
  // GitHub not answering for the required status takes no level 3 away.
  const held = unread && was.level === 3 && !s.failing.length && s.unknown.length === 1
  const level = held ? 3 : s.level
  // A config the checker cannot take leaves the level kept as it was.
  if (!s.error && !(await keepStandard(id, { level, claimed: s.claimed, at: Date.now(), lost: gone ? had : undefined }, recipe))) return

  const failing = s.error ? [{ rule: 'config', findings: [s.error] }] : gone ? [{ rule: 'config', findings: [`${CONFIG_PATH} is gone`] }] : s.failing.filter((f) => f.level <= claimed)
  const said = was.below
  let below = said
  if (failing.length) {
    const now = { claimed, rules: failing.map((f) => f.rule) }
    if (said || (await told({ event: 'level-dropped', label: recipe.name, level, claimed, failing }))) below = now
  } else if (said && !(unread && claimed >= 3) && !s.unknown.some((rule) => said.rules.includes(rule))) {
    // Under a claim the owner has since lowered, or with the standard taken off, there is nothing to say.
    if (claimed < said.claimed || s.configured === false || (await told({ event: 'level-recovered', label: recipe.name, level, claimed }))) below = undefined
  }
  if (JSON.stringify(below) !== JSON.stringify(said)) await keepStandard(id, { below }, recipe)
}

/** Whether nothing is owed for `event`: posted, or there is no webhook to post it to. */
async function told(event) {
  const out = await notify(event)
  return Boolean(out?.ok || out?.unconfigured)
}

/**
 * A repo just saved in Settings, `was` its entry before: measured again, never awaited by the save
 * nor able to fail it. A new address has nothing of it in the mirror yet, so that one is left to
 * the hourly look, which fetches first.
 */
export async function recheckSaved(was, entry) {
  if (was && was.url !== entry.url) {
    forgetJobFetch(entry.id)
    looked.delete(entry.id)
    return
  }
  await keepLevel(entry.id).catch((err) => warn(entry.id, err?.message || err))
}

/** Repo id → when the hourly look was last at it. */
const looked = new Map()
let looking = null
let timers = []

/** A repo the look is for: it has a mirror, and a config or a claim or a drop still standing. */
async function watched(recipe) {
  if (!(await exists(mirrorPath(recipe.id)))) return false
  const { claimed, lost, below } = recipe.standard || {}
  if (claimed || lost || below) return true
  return Boolean(await git(['ls-tree', '--full-tree', `origin/${await baseOf(recipe)}`, '--', `:(literal)${CONFIG_PATH}`], { cwd: mirrorPath(recipe.id) }))
}

/**
 * Every repo due a look, one after another: each hourly, and as soon as the walk job has fetched
 * it. It waits on no walk and no plan window, since it starts no session and uses no model.
 */
export function lookAll(now = Date.now()) {
  looking ||= (async () => {
    for (const recipe of await listRepos()) {
      const last = looked.get(recipe.id) || 0
      if (now - last < LOOK_MS && !(jobFetchedAt(recipe.id) > last)) continue
      looked.set(recipe.id, now)
      try {
        if (!(await watched(recipe))) continue
        await jobFetch(recipe.id, now, LOOK_MS, async () => ensureMirror(recipe, () => {}, await remoteFor(recipe)))
        await keepLevel(recipe.id)
      } catch (err) {
        warn(recipe.id, err?.message || err)
      }
    }
  })()
    .catch((err) => console.warn(`[outpost] the level look failed: ${err?.message || err}`))
    .finally(() => (looking = null))
  return looking
}

/** Called from `serve.mjs` and nowhere else, as the walk job is. */
export function startLevelJob() {
  if (timers.length) return
  timers = [setTimeout(() => lookAll(), 60 * 1000), setInterval(() => lookAll(), TICK_MS)]
}

export function stopLevelJob() {
  clearTimeout(timers[0])
  clearInterval(timers[1])
  timers = []
}
