/**
 * The deploy after a merge the server made by itself (docs/modules/lane-review.md, *The deploy after a
 * merge*): its next merge of that repo waits until each of the repo's Jenkins jobs has passed on the
 * merge commit. A failure, or an hour with no result, stops it until the owner presses Resume.
 *
 * Kept in the books, `deploys`, one a repo at most, since the deploy may be what restarts Outpost:
 * `{ repo, name, sha, branch, at, jobs, passed, pulls, stopped }`, `stopped` null while it is waited for.
 */
import { NOT_BUILT, deployOf, describeResult } from '../jenkins-results.mjs'
import { notify } from '../notify/index.mjs'
import { listRepos } from '../workspaces/catalogue.mjs'
import { message, save } from './lane-books.mjs'
import { logDecision } from './routines.mjs'

/** How long after a merge every job has to have passed. */
export const DEPLOY_MS = 60 * 60 * 1000
/** NOT_BUILT is a job saying the commit holds nothing of its own. */
const PASSED = new Set(['SUCCESS', NOT_BUILT])

/** The deploy a repo's next merge waits for, or was stopped by; undefined for none. */
export const deployOn = (st, repoId) => st.deploys.find((d) => d.repo === repoId)

/** A merge seen on GitHub, to be saved with what it let go. The pull requests' own job builds no merge, and with no other there is nothing to wait for. */
export function noteDeploy(st, repo, { sha, branch, pulls, at }) {
  const jobs = (repo.jenkinsJobs || []).filter((j) => j.toLowerCase() !== String(repo.prJob || '').toLowerCase())
  if (!jobs.length || st.deploys.some((d) => d.repo === repo.id && d.sha === sha)) return
  st.deploys.push({ repo: repo.id, name: repo.name, sha, branch, at, jobs, passed: [], pulls, stopped: null })
  logDecision('lane', { repo: repo.id, reason: pulls.map((p) => `#${p.number}`).join(', '), decision: `the next merge waits for ${jobs.join(', ')}` })
}

const said = (j) => {
  if (j.result) return describeResult(j)
  if (j.number) return `${j.job} #${j.number} was still running after an hour`
  return `${j.job} gave no result within an hour${j.error ? `: ${j.error}` : ''}`
}

async function look(st, repo, d) {
  let jobs = null
  let unread = ''
  try {
    jobs = await deployOf(repo, { jobs: d.jobs, commit: d.sha, branch: d.branch, since: d.at, passed: d.passed })
  } catch (err) {
    unread = message(err)
  }
  const passed = (jobs || []).filter((j) => PASSED.has(j.result)).map((j) => j.job)
  if (jobs && passed.length === jobs.length) {
    st.deploys = st.deploys.filter((x) => x !== d)
    await save()
    return logDecision('lane', { repo: d.repo, reason: `every job passed on ${d.sha.slice(0, 7)}`, decision: 'the next merge may go' })
  }
  if (passed.length) {
    d.passed.push(...passed)
    await save()
  }
  const left = (jobs || []).filter((j) => !PASSED.has(j.result))
  const failed = left.filter((j) => j.result)
  if (!failed.length && Date.now() - d.at < DEPLOY_MS) return
  const lines = jobs ? (failed.length ? failed : left).map((j) => ({ line: said(j), url: j.url })) : [{ line: `No result within an hour: ${unread}`, url: '' }]
  d.stopped = { at: Date.now(), jobs: lines }
  // Written first: after a crash the page still says it, and nothing tells it twice.
  await save()
  logDecision('lane', { repo: d.repo, reason: lines.map((l) => l.line).join('; '), decision: 'nothing more is merged by itself until you resume' })
  await notify({ event: 'auto-merge', label: d.name, stopped: lines.map((l) => l.line), pulls: d.pulls })
}

/** Every minute, pause or not: each deploy waited for is asked after. */
export async function watchDeploys(st) {
  if (!st.deploys.length) return
  const repos = new Map((await listRepos()).map((r) => [r.id, r]))
  // `autoMerge` off or out of Settings drops it. Not `autoImplement` off alone: the server sets that itself
  // on a repo found public, and the stop would be gone without Resume once it was back on.
  const kept = st.deploys.filter((d) => repos.get(d.repo)?.autoMerge)
  if (kept.length !== st.deploys.length) {
    st.deploys = kept
    await save()
  }
  for (const d of st.deploys.filter((x) => !x.stopped)) await look(st, repos.get(d.repo), d)
}
