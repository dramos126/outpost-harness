/**
 * The Jenkins job a repo names for its pull requests (`prJob`), started once for each open one's head
 * with the commit as `HEAD`, and how it stands on a commit (docs/modules/integrations-ci.md, *A pull
 * request's own job*). The lane's review and the merge tool wait for its pass.
 *
 * Jenkins is what says whether a commit has a build, by that parameter: it is asked before one is
 * started, so a restart, or this file lost, starts none twice. What is kept here is what Jenkins
 * forgets: that one was started, and how it ended once the job has dropped it; and what it cannot
 * say, the main branch's tip as one was started (`prPassOn`).
 */
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { githubBranchHead, githubOpenHeads, jenkinsBuild, jenkinsBuildResult, jenkinsBuildsWith, jenkinsJobParameters, jenkinsQueueItem } from './integrations.mjs'
import { postedFailed } from './jenkins-results.mjs'
import { readJsonFile } from './lib/fsutil.mjs'
import { listRepos } from './workspaces/catalogue.mjs'
import { trunkOf } from './workspaces/stack.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = process.env.OUTPOST_DATA || path.join(here, '..', 'data')
const FILE = path.join(DATA_DIR, 'pr-builds.json')

/** The job's one parameter, by the contract with it. */
const HEAD = 'HEAD'
const TICK_MS = 60 * 1000
/** One started this long ago is no longer followed by the minute; whoever waits for it asks Jenkins itself. */
const FOLLOW_MS = 6 * 60 * 60 * 1000
/** How long one of a commit no open pull request has is kept: a pull request can be opened again. */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000
/** A result that says something of the commit. ABORTED is somebody's choice, NOT_BUILT the job's: neither passes, and neither fails. */
const VERDICTS = { SUCCESS: 'success', FAILURE: 'failure', UNSTABLE: 'failure' }

const message = (err) => String(err?.message || err)
const keyOf = (job, sha) => `${job.toLowerCase()} ${sha}`

/**
 * `job commit` → `{ repo, at, queueUrl, number, result, failed, main, after }`, there once a build of it was started or
 * found. Of one Outpost started, `main` is the main branch's tip as it did, '' when not known, and `after` the newest
 * build the commit had then: a later one merged that tip or a newer one.
 */
let kept = null
/** `job commit` → why none could be started, tried again every minute. */
const refused = new Map()
/** `repo` → what of its pull requests could not be read, said once. */
const troubles = new Map()
let writing = Promise.resolve()

async function load() {
  kept ||= (await readJsonFile(FILE, { aside: true }))?.builds || {}
  return kept
}

function persist() {
  const text = JSON.stringify({ version: 1, builds: kept }, null, 2)
  writing = writing.then(async () => {
    try {
      await fsp.mkdir(DATA_DIR, { recursive: true })
      await fsp.writeFile(`${FILE}.tmp`, text)
      await fsp.rename(`${FILE}.tmp`, FILE)
    } catch (err) {
      console.warn('[outpost] could not save the pull request builds:', message(err))
    }
  })
  return writing
}

/** What is held in memory dropped, as a restart does (tests). */
export function forgetPrBuilds() {
  kept = null
  refused.clear()
  troubles.clear()
}

/** What a failed build failed at: as the job told Outpost, which knows more than its log's stages do, else those. */
async function failedAt(job, number) {
  const heard = await postedFailed(job, number)
  if (heard.length) return heard
  // Only a name for it: with none, the failure is a failure all the same.
  return (await jenkinsBuildResult(job, number).catch(() => null))?.failed || []
}

/** Whether the one Outpost started still waits in the queue; Jenkins forgets an item minutes after it left. */
async function inQueue(url) {
  try {
    const q = await jenkinsQueueItem(url)
    return !q.cancelled && !q.number
  } catch (err) {
    if (/^Jenkins 404/.test(message(err))) return false
    throw err
  }
}

/**
 * How `job` stands on the commit `sha`: `{ job, number, result, verdict, failed, on, why }`. `verdict` is
 * `success`, `failure`, or '' while there is none, `why` then saying what is waited for and `on` whether
 * it is queued or runs. The newest build counts, one started by hand too: the job merges the main branch
 * in, so a later one says more. Throws when Jenkins cannot be read.
 */
export async function prBuildOf(job, sha) {
  await load()
  const key = keyOf(job, sha)
  const rec = kept[key]
  const none = (why, on = false, number = 0) => ({ job, number, result: '', verdict: '', failed: [], on, why })
  const { queued, builds } = await jenkinsBuildsWith(job, HEAD, sha)
  if (queued) return none('queued', true)
  const last = builds[0]
  if (last && !last.result) return none(`#${last.number} is running`, true, last.number)
  if (!last && !rec) return none(refused.has(key) ? `it could not be started: ${refused.get(key)}` : 'not started yet')
  if (!last && !rec.result) return rec.queueUrl && (await inQueue(rec.queueUrl)) ? none('queued', true) : none('its build is gone from Jenkins with no result')
  const { number, result } = last || rec
  const verdict = VERDICTS[result] || ''
  if (last && rec && (rec.number !== number || rec.result !== result)) {
    Object.assign(rec, { number, result, failed: verdict === 'failure' ? await failedAt(job, number) : [] })
    await persist()
  }
  if (!verdict) return none(`#${number} ended ${result}`, false, number)
  return { job, number, result, verdict, failed: rec ? rec.failed : verdict === 'failure' ? await failedAt(job, number) : [], on: false, why: '' }
}

const record = (repo) => ({ repo: repo.id, at: Date.now(), queueUrl: '', number: 0, result: '', failed: [], main: '', after: 0 })

/** The main branch's tip now; '' when it cannot be read, which holds no build back. */
const mainTip = async (repo) => githubBranchHead(repo.url, await trunkOf(repo)).catch(() => '')

/** Ask Jenkins for a build of `sha`, and note in `rec` what the main branch was at. Throws, in words for the owner, when it could not be. */
async function ask(job, sha, rec, main) {
  const takes = await jenkinsJobParameters(job)
  if (!takes) throw new Error(`Jenkins has no job ${job} that Outpost's user may see`)
  if (!takes.buildable) throw new Error(`${job} is disabled`)
  // Jenkins drops a parameter a job does not have, and the build would be of some other commit.
  if (!takes.params.includes(HEAD)) throw new Error(`${job} takes no parameter ${HEAD} (a job that has never run has none yet)`)
  rec.queueUrl = (await jenkinsBuild(job, { [HEAD]: sha })).queueUrl
  rec.main = main
}

/** Start `job` for a commit it has no build of. */
async function start(repo, sha) {
  const job = repo.prJob
  const rec = record(repo)
  // Read before the build is asked for: one read after could be newer than what it merges.
  const main = await mainTip(repo)
  // Before this Outpost's time, by the owner's hand, or by an answer that was lost.
  const { queued, builds } = await jenkinsBuildsWith(job, HEAD, sha)
  if (!queued && !builds.length) await ask(job, sha, rec, main)
  kept[keyOf(job, sha)] = rec
  await persist()
}

/**
 * Why `job`'s pass for `sha` does not say that the commit merged with the main branch as it is now passes,
 * or '' when it does. With the main branch moved since the build was asked for, or that not known, the job
 * is asked again for the same commit, once a tip; one already queued is waited for first. Throws when
 * Jenkins, or the main branch, could not be read, or the job could not be started.
 */
export async function prPassOn(repo, sha) {
  await load()
  const job = repo.prJob
  const key = keyOf(job, sha)
  const tip = await githubBranchHead(repo.url, await trunkOf(repo))
  const b = await prBuildOf(job, sha)
  const rec = kept[key]
  const moved = `the main branch moved since ${job} tested it, or what it tested is not known, so it runs again`
  const not = `${job} has not passed it with the main branch at ${tip.slice(0, 7)} yet${b.why ? ` (${b.why})` : ''}`
  if (rec?.main === tip) return b.verdict === 'success' && b.number > rec.after ? '' : not
  // With nothing started and no build, the minute's pass starts it (`watch`): both at once would start two.
  if (!rec && !b.number) return not
  const { queued, builds } = await jenkinsBuildsWith(job, HEAD, sha)
  if (queued) return moved
  const next = { ...record(repo), after: Math.max(0, ...builds.map((x) => x.number)) }
  await ask(job, sha, next, tip)
  kept[key] = next
  await persist()
  return moved
}

/** One repo's open pull requests: a build started for each head that has none, and the ones going followed to their end. */
async function watch(repo) {
  const now = Date.now()
  const heads = await githubOpenHeads(repo.url)
  const open = new Set(heads.map((h) => keyOf(repo.prJob, h.sha)))
  for (const { number, sha } of heads) {
    const key = keyOf(repo.prJob, sha)
    try {
      const rec = kept[key]
      if (!rec) await start(repo, sha)
      // Seen to its end here, since the job drops its old builds.
      else if (!rec.result && now - rec.at < FOLLOW_MS) await prBuildOf(repo.prJob, sha)
      refused.delete(key)
    } catch (err) {
      if (!kept[key] && refused.get(key) !== message(err)) {
        refused.set(key, message(err))
        console.warn(`[outpost] ${repo.name} #${number}: ${repo.prJob} not started for ${sha.slice(0, 7)}: ${message(err)}`)
      }
    }
  }
  const old = Object.keys(kept).filter((k) => kept[k].repo === repo.id && !open.has(k) && now - kept[k].at > KEEP_MS)
  for (const k of old) delete kept[k]
  if (old.length) await persist()
}

let going = null
/** One pass over every repo that names a job; one asked for while it goes is that one. */
export function prBuildsTick() {
  going ||= pass().finally(() => (going = null))
  return going
}

async function pass() {
  await load()
  for (const repo of (await listRepos()).filter((r) => r.prJob)) {
    try {
      await watch(repo)
      troubles.delete(repo.id)
    } catch (err) {
      if (troubles.get(repo.id) !== message(err)) console.warn(`[outpost] ${repo.name}'s pull requests were not read, so none was tested: ${message(err)}`)
      troubles.set(repo.id, message(err))
    }
  }
}

let timer = null
/** Started by `serve.mjs` alone, like the other supervisors. */
export function startPrBuilds() {
  if (timer) return
  const tick = () => prBuildsTick().catch((err) => console.warn('[outpost] pull request builds:', message(err)))
  timer = setInterval(tick, TICK_MS)
  timer.unref?.()
  tick()
}

/**
 * Why the repo's own job keeps this head from being merged, or '': no job named, or its pass for this very
 * commit. `pr` is `githubPull`'s.
 */
export async function prBuildRefusal(recipe, pr) {
  const job = recipe?.prJob
  if (!job) return ''
  const not = `#${pr.number} was not merged:`
  const head = `its head ${String(pr.headSha || '').slice(0, 7)}`
  if (pr.fork) return `${not} it comes from a fork, and ${job}, which must pass first here, is run for the repo's own branches alone. The person merges #${pr.number} on GitHub, if it is right.`
  let b
  try {
    b = await prBuildOf(job, pr.headSha)
  } catch (err) {
    return `${not} Outpost could not read whether ${head} passed ${job} on Jenkins (${message(err)}). Try again in a minute.`
  }
  if (b.verdict === 'success') return ''
  if (b.verdict === 'failure') return `${not} ${head} failed ${job} #${b.number} on Jenkins${b.failed.length ? ` at ${b.failed.join(', ')}` : ''}. Read it with jenkins_build_log, fix it, commit and push: the new head is tested by itself.`
  if (b.on) return `${not} ${job} has not passed ${head} yet (${b.why}). Try again once that build is over.`
  if (b.why === 'not started yet') return `${not} ${job} has not passed ${head} yet: Outpost starts it within a minute of a push. Try again once that build is over.`
  return `${not} ${job} has not passed ${head}: ${b.why}. It needs a pass for that commit: the job run on Jenkins with ${HEAD} ${pr.headSha}, or a new commit pushed.`
}
