/**
 * A work branch Outpost made is deleted on GitHub once everything on it is on main
 * (docs/modules/workspaces-git.md, *A landed branch*). Without this every push leaves one behind.
 *
 * Each branch pushed is written down until it is gone, since "on main" often comes later: its
 * pull request is merged on GitHub, or another one stands on it, and its chat may be deleted by
 * then. Everything is read off the remote and the mirror, with no checkout.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJsonFile } from '../lib/fsutil.mjs'
import { githubBranchInUse, githubRepoOf, remoteFor } from '../integrations.mjs'
import { repoById } from './catalogue.mjs'
import { branchExists, branchHas, deleteRemoteBranch, ensureMirror, git, markLanded, remoteHeads, remoteTip } from './git.mjs'
import { trunkOf } from './stack.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = process.env.OUTPOST_DATA || path.join(here, '..', '..', 'data')
const STORE_FILE = path.join(DATA_DIR, 'branches.json')
/** A pull request merged on GitHub is heard of nowhere else. */
const EVERY_MS = 60 * 60_000
/** How long a branch a Jenkins job was given stays: the job checks it out after the push has answered. */
const JOB_MS = 60 * 60_000

/** Only these are ever deleted: a name outside it may be a person's. */
export const OURS = 'outpost/'

/** @type {Promise<{ repo: string, url: string, branch: string, after?: number }[]> | null} */
let store = null
let writing = Promise.resolve()

const load = () =>
  (store ??= readJsonFile(STORE_FILE, { aside: true }).then(
    (raw) => (Array.isArray(raw?.branches) ? raw.branches : []),
    (err) => {
      console.warn(`[outpost] ${err.message}; no branch is waiting to be deleted`)
      return []
    }
  ))

/**
 * `change(list)` answers the list to keep. One at a time, the read with it: two that read the same
 * list would each drop the other's branch, which nothing would then look for.
 */
function save(change) {
  writing = writing.then(async () => {
    try {
      const kept = change(await load())
      store = Promise.resolve(kept)
      await fsp.mkdir(DATA_DIR, { recursive: true })
      await fsp.writeFile(`${STORE_FILE}.tmp`, JSON.stringify({ version: 1, branches: kept }, null, 2))
      await fsp.rename(`${STORE_FILE}.tmp`, STORE_FILE)
    } catch (err) {
      console.warn(`[outpost] could not save the branches to delete: ${err.message}`)
    }
  })
  return writing
}

const is = (repo, branch) => (x) => x.repo === repo && x.branch === branch

/**
 * What is read of a repo before any of its branches goes: how it is reached, its mirror fetched,
 * and the remote's branches, with `main`, the one work ends in.
 */
export async function lookAt(recipe) {
  const remote = await remoteFor(recipe)
  const mirror = await ensureMirror(recipe, () => {}, remote)
  const heads = await remoteHeads(mirror, remote)
  const main = await trunkOf(recipe)
  if (!heads.has(main)) throw new Error(`${main} is not on the remote`)
  return { remote, mirror, heads, main }
}

/**
 * Why `branch`, as `lookAt` found it, stays, or '' when it may go: it is Outpost's by name, neither
 * main nor one of `bases`, main has all of it, no open pull request comes from it or goes into
 * it (GitHub closes one whose base is deleted), and no Jenkins job given it may still need it. Throws when any of that could not be read.
 */
export async function whyKept(recipe, { mirror, heads, main }, branch, bases = new Set()) {
  if (!branch.startsWith(OURS)) return `not named ${OURS}…`
  if (branch === main || branch === recipe.baseBranch || bases.has(branch)) return 'work starts on it'
  if (!(await branchHas(mirror, heads.get(main), heads.get(branch)))) return `${main} does not have all of it`
  if (await githubBranchInUse(recipe.url, branch)) return 'an open pull request uses it'
  // Read last, nearest the delete: a push may have handed it to a job while GitHub was answering.
  if ((await load()).find(is(recipe.id, branch))?.after > Date.now()) return 'a Jenkins job may still need it'
  return ''
}

/** One at a time a repo: two checks of one branch would both try to delete it. */
const turns = new Map()

function inTurn(repo, job) {
  const next = (turns.get(repo) || Promise.resolve()).then(job)
  turns.set(repo, next.catch(() => {}))
  return next
}

/** Delete those of `branches` that may go, and forget those that are gone. Every failure is logged and keeps the branch for later. */
async function check(repo, url, branches, log, bases) {
  const forget = (branch) => save((list) => list.filter((x) => !is(repo, branch)(x)))
  const recipe = await repoById(repo)
  // Out of Settings, or at another address now: nothing says these names are still Outpost's there.
  if (recipe?.url !== url) {
    for (const branch of branches) await forget(branch)
    return
  }
  const at = await lookAt(recipe)
  const taken = await bases(repo)
  for (const branch of branches) {
    try {
      const tip = at.heads.get(branch)
      if (!tip) {
        // Deleted by GitHub or a person: a checkout still on it has to read as before.
        const local = `refs/heads/${branch}`
        if ((await branchExists(at.mirror, local)) && (await branchHas(at.mirror, at.heads.get(at.main), local))) await markLanded(at.mirror, branch, (await git(['rev-parse', local], { cwd: at.mirror })).trim())
        // Asked again: one pushed since the list was read keeps the note that push made.
        if (!(await remoteTip(at.mirror, branch, at.remote))) await forget(branch)
      } else if (!(await whyKept(recipe, at, branch, taken))) {
        await deleteRemoteBranch(at.mirror, branch, tip, at.remote)
        await forget(branch)
        await log(`Deleted ${branch} on GitHub: ${at.main} has all of it`)
      }
    } catch (err) {
      await log(`${branch} was not deleted on GitHub: ${err.message}`)
    }
  }
}

/**
 * Write down `branches` of `entry`'s repo (`{ id, url }`) as ones to delete once landed, and answer
 * those that could be. `forJob`: a Jenkins job is being given them, so none goes for `JOB_MS`.
 */
export async function noteBranches(entry, branches, { forJob = false } = {}) {
  const names = [...new Set(branches)].filter((b) => b?.startsWith(OURS))
  // Pull requests are asked of GitHub: elsewhere nothing says whether one uses the branch.
  if (!names.length || !githubRepoOf(entry.url)) return []
  await save((list) => {
    const kept = [...list]
    for (const branch of names) {
      const i = kept.findIndex(is(entry.id, branch))
      // Noting it again never cuts short a hold an earlier push put on it.
      const after = Math.max(forJob ? Date.now() + JOB_MS : 0, kept[i]?.after || 0)
      kept[i < 0 ? kept.length : i] = { repo: entry.id, url: entry.url, branch, ...(after ? { after } : {}) }
    }
    return kept
  })
  return names
}

/**
 * `noteBranches`, then delete those that have landed already. Never throws: the push or merge it
 * follows has happened. `bases(repo)` answers the branches some chat's work starts on.
 */
export async function tidyBranches(entry, branches, { log = async (_line) => {}, bases = async (_repo) => new Set() } = {}) {
  try {
    const names = await noteBranches(entry, branches)
    if (names.length) await inTurn(entry.id, () => check(entry.id, entry.url, names, log, bases))
  } catch (err) {
    await Promise.resolve(log(`Landed branches were not looked at: ${err.message}`)).catch(() => {})
  }
}

/** Look again at every branch written down. */
export async function tidyWaiting({ bases = async (_repo) => new Set() } = {}) {
  const log = async (line) => console.warn(`[outpost] ${line}`)
  const repos = new Map()
  for (const x of await load()) repos.set(x.repo, [...(repos.get(x.repo) || []), x])
  for (const [repo, list] of repos) {
    await inTurn(repo, () => check(repo, list[0].url, list.map((x) => x.branch), log, bases)).catch((err) => log(`Landed branches of ${repo} were not looked at: ${err.message}`))
  }
}

/**
 * The branches already piled up, from before they were written down, for a person to read over
 * (tools/landed-branches.mjs): every one of `recipe`'s that may go, as `{ branch, tip }`. Deletes nothing.
 */
export async function listLanded(recipe) {
  const at = await lookAt(recipe)
  const found = []
  for (const [branch, tip] of at.heads) if (branch.startsWith(OURS) && !(await whyKept(recipe, at, branch))) found.push({ branch, tip })
  return found
}

/**
 * Delete what a person approved of that list, each only while it is still at the commit listed and
 * may still go. Answers `{ branch, kept }` each, `kept` saying why it stayed, or ''.
 */
export async function deleteListed(recipe, listed) {
  const at = await lookAt(recipe)
  const out = []
  for (const { branch, tip } of listed) {
    const kept = await (async () => {
      if (!at.heads.has(branch)) return 'not on the remote'
      if (at.heads.get(branch) !== tip) return 'pushed to since it was listed'
      const why = await whyKept(recipe, at, branch)
      if (!why) await deleteRemoteBranch(at.mirror, branch, tip, at.remote)
      return why
    })().catch((err) => err.message)
    out.push({ branch, kept })
  }
  return out
}

let timer = null

/** Called once, by the API at boot. */
export function startTidy(options) {
  if (timer) return
  timer = setInterval(() => {
    tidyWaiting(options).catch((err) => console.warn(`[outpost] landed branches: ${err.message}`))
  }, EVERY_MS)
  timer.unref?.()
}
