/**
 * What a lane run may do to GitHub, decided here (docs/modules/lane.md, *What a run is granted*;
 * lane-review.md, *What a review may do*).
 * Its tools (server/mcp/lane.mjs) pass on a title and a text; the repo, the base, the branch, the
 * pull request and the one tooling-gap report are the run's record's, in the data dir, which no
 * container mounts. A build's writes go out as `outpost-dev`, a review as `outpost-reviewer`, and
 * there is no other identity to fall back on.
 */
import { HOMEPAGE, githubAs } from '../github-apps.mjs'
import { githubIssue, githubIssueComment, githubIssueCreate, githubPull, githubPullFrom, githubPullReview, jenkinsJobIndex, jobAllowed, jobSegments, lastJenkinsJobIndex } from '../integrations.mjs'
import { standardNotes } from '../workspaces/standard.mjs'
import { git, remoteHasBranch, worktreeStatus } from '../workspaces/git.mjs'
import { repoById } from '../workspaces/catalogue.mjs'
import { openPullRequest, setWorkBase, workspaceById } from '../workspaces/index.mjs'
import { trunkOf } from '../workspaces/stack.mjs'
import { scrub } from '../search/index.mjs'
import { REVIEWER } from './lane-checks.mjs'
import { stackedLine, tame } from './lane-words.mjs'
import { laneRunOf, noteLaneRun } from './routines.mjs'

export const DEV = 'dev'
const GAP = 'tooling-gap'
/** What a review says, at most: it is read on a phone, and by the build run that answers it. */
const REVIEW_CHARS = { body: 8000, comment: 2000, comments: 30 }

/** The run under way in a workspace, when it is a build, or a review, as the tool asked for needs. */
async function runAs(workspaceId, review) {
  const run = await laneRunOf(workspaceId)
  if ((run.lane.kind === 'review') !== review) throw new Error(review ? 'This run builds: it reviews nothing' : 'A review run only reads and posts its one review')
  return run
}

/** `start_work` for a run already on its branch, in words; `''` when it has none yet. */
async function startWork(workspaceId) {
  const { lane } = await runAs(workspaceId, false)
  return lane.branch ? `You are on ${lane.branch} already, this run's one branch: go on there.` : ''
}

/**
 * Where a run in a stack goes into now, on its record and its checkout: what it stands on can be merged
 * under it, by a merge that deletes the branch it started from. `pr` is its own, as read, once it has one:
 * GitHub's base, or the lane's, is where that goes. One closed unmerged stays the base while its branch is
 * there, so that the work reaches GitHub, and the lane tells the owner (lane-climb.mjs).
 */
async function onBase(run, pr = null) {
  const { lane } = run
  if (!lane.under) return
  let base = pr?.base || lane.base
  for (const seen = new Set(); !pr && !seen.has(base); ) {
    seen.add(base)
    const lower = await githubAs(DEV, () => githubPullFrom(lane.url, base))
    if (lower?.state !== 'merged') break
    base = lower.base
  }
  if (base === lane.base) return
  await setWorkBase(run.workspaceId, base)
  await noteLaneRun(run, { base })
}

/** `pull` of a build run: `merge()` is the chat's, from the base as it is now. */
async function pullBase(workspaceId, merge) {
  const run = await runAs(workspaceId, false)
  await onBase(run, run.lane.under && run.lane.pr ? await githubAs(DEV, () => githubPull(run.lane.url, { number: run.lane.pr.number })) : null)
  return merge()
}

/**
 * A build run's read of a Jenkins job: `read(job)`, only for a job its repo names (`prJob`,
 * `jenkinsJobs`), the repo being the run's record's and its jobs the catalogue's at this call. The
 * name checked is the one handed on, so what was allowed is what Jenkins is asked for.
 */
async function readJob(workspaceId, job, read) {
  const { lane } = await runAs(workspaceId, false)
  const repo = await repoById(lane.repo)
  const jobs = [...new Set([repo?.prJob, ...(repo?.jenkinsJobs || [])].filter(Boolean))]
  const name = jobSegments(job).join('/')
  const index = await jenkinsJobIndex().catch(() => lastJenkinsJobIndex())
  if (!jobAllowed(name, jobs, index)) throw new Error(`${name} is not one of ${lane.name}'s Jenkins jobs, so this run cannot read it. ${jobs.length ? `It reads: ${jobs.join(', ')}` : 'The repo names none.'}`)
  return read(name)
}

/** Workspace → its run's push under way, which an ending waits for (`pushDone`). */
const pushing = new Map()
/** Settles once no push of this run is under way: stopped or taken over in the middle of one, it would be written down with no pull request. */
export const pushDone = (workspaceId) => pushing.get(workspaceId)

async function openPull(workspaceId, args) {
  const job = pushPull(workspaceId, args)
  const settled = job.catch(() => {})
  pushing.set(workspaceId, settled)
  try {
    return await job
  } finally {
    if (pushing.get(workspaceId) === settled) pushing.delete(workspaceId)
  }
}

/**
 * `github_open_pull_request`: the run's one branch pushed as `outpost-dev`, and its one pull
 * request opened to the run's base. The branch is the record's, or, the first time, one the remote
 * does not have; kept before it is pushed, so a crash between the two still names it. A run whose
 * record says its issue is a walk fix pushes the docs and nothing else.
 */
async function pushPull(workspaceId, { title, body, draft }) {
  const run = await runAs(workspaceId, false)
  const { lane } = run
  // Merged or closed by the owner under the run: a push now would open a second one in its place.
  const pr = lane.pr ? await githubAs(DEV, () => githubPull(lane.url, { number: lane.pr.number })) : null
  if (pr && pr.state !== 'open') throw new Error(`#${lane.pr.number} is ${pr.state}, and this run opens no other: call routine_end`)
  const from = lane.base
  await onBase(run, pr)
  const allow = async (branch, entry, remote) => {
    if (!branch || branch === lane.base) throw new Error(`A build run never pushes to ${lane.base}: call start_work first`)
    if (lane.branch) {
      if (branch !== lane.branch) throw new Error(`This run's branch is ${lane.branch}, and it pushes no other`)
      return
    }
    if (await remoteHasBranch(entry.path, branch, remote)) throw new Error(`${branch} is on GitHub already and is not this run's`)
    // Asked again: a stop can have ended the run while the remote was asked.
    await laneRunOf(workspaceId)
    await noteLaneRun(run, { branch })
  }
  const closes = new RegExp(`\\bcloses\\s+#${lane.issue}\\b`, 'i')
  const said = [String(body || '').trim(), lane.stack?.length && lane.base === from && stackedLine(lane.stack)].filter(Boolean).join('\n\n')
  const r = await openPullRequest(workspaceId, { base: lane.base, title, body: closes.test(said) ? said : `Closes #${lane.issue}\n\n${said}`, draft: Boolean(draft) }, { app: DEV, allow, docsOnly: Boolean(lane.walkFix) })
  await noteLaneRun(run, { pr: { number: r.pr.number, url: r.pr.url, draft: r.pr.draft } })
  return [
    `${r.pr.existing ? 'Pushed to' : 'Opened'} #${r.pr.number}${r.pr.draft ? ', a draft' : ''}: ${r.pr.url}`,
    ...(draft && !r.pr.draft ? ['It was opened ready to merge, and that cannot be changed here: end needs-you and say so.'] : []),
    ...standardNotes(r),
  ].join('\n')
}

/**
 * The one tooling-gap report of a run: a new issue on Outpost's own repo, or a comment on one
 * already there that carries the label. Counted before GitHub is asked, and given back only
 * when GitHub said no: a request whose answer was lost may have been carried out.
 */
async function reportGap(workspaceId, { title = '', body = '', number = 0 }) {
  const run = await runAs(workspaceId, false)
  if (run.lane.gap) throw new Error('This run has made its one tooling-gap report. Go on with the issue.')
  if (!String(body).trim() || (!number && !String(title).trim())) throw new Error('Say what was needed, what was tried and what was done instead')
  // Said here and not left to the run: a gap nobody can trace to its case helps nobody.
  const text = `Met while building ${run.lane.name} #${run.lane.issue} (run ${run.runId}).\n\n${scrub(String(body).trim())}`
  await noteLaneRun(run, { gap: { at: Date.now() } })
  try {
    const made = await githubAs(DEV, async () => {
      if (!number) return githubIssueCreate(HOMEPAGE, { title: scrub(String(title).trim()), body: text, labels: [GAP] })
      const issue = await githubIssue(HOMEPAGE, number, { comments: 0, bodyChars: 1 })
      if (issue.pull || issue.state !== 'open' || !issue.labels.includes(GAP)) throw Object.assign(new Error(`#${number} is not an open ${GAP} issue on Outpost's repo, so nothing was posted`), { status: 422 })
      return githubIssueComment(HOMEPAGE, number, text)
    })
    await noteLaneRun(run, { gap: { at: Date.now(), number: made.number, url: made.url } })
    return `${number ? 'Added to' : 'Filed as'} #${made.number} on Outpost's repo: ${made.url}. That was this run's one report; go on with the issue.`
  } catch (err) {
    if (err.githubApp || (err.status >= 400 && err.status < 500)) await noteLaneRun(run, { gap: null })
    throw err
  }
}

/**
 * The pull request of a review, still open and at the commit it was started on: a review counts for
 * what it read and no other, so one overtaken by a push is told to end, not to review the rest.
 */
async function pullUnderReview(lane) {
  const pr = await githubAs(REVIEWER, () => githubPull(lane.url, { number: lane.pr.number }))
  if (pr.state !== 'open') throw new Error(`#${pr.number} is ${pr.state}, so there is nothing to review: call routine_end`)
  if (pr.headSha !== lane.sha) throw new Error(`#${pr.number} has commits newer than ${lane.sha.slice(0, 7)}, the one this review is of, and is reviewed again by another run: call routine_end`)
  return pr
}

/** `github_pull` for a review: `read(url, number)` of its own pull request, whatever it names. */
async function readPull(workspaceId, read) {
  const { lane } = await runAs(workspaceId, true)
  await pullUnderReview(lane)
  return githubAs(REVIEWER, () => read(lane.url, lane.pr.number))
}

/**
 * `github_pull_review`: the run's one review, of its own pull request at the commit it read. Kept
 * on the record before GitHub is asked, and given back only when GitHub said no: a request whose
 * answer was lost may have posted it, and is looked for as the run ends (lane-review.mjs).
 */
async function reviewPull(workspaceId, { verdict, body, comments = [] }) {
  const run = await runAs(workspaceId, true)
  const { lane } = run
  if (!['approve', 'request_changes'].includes(verdict)) throw new Error('verdict is approve or request_changes')
  if (!Array.isArray(comments) || comments.length > REVIEW_CHARS.comments) throw new Error(`comments is a list of at most ${REVIEW_CHARS.comments}`)
  const review = { at: Date.now(), verdict, body: tame(body, REVIEW_CHARS.body), comments: comments.map((c) => ({ path: String(c?.path || '').trim(), line: Number(c?.line), body: tame(c?.body, REVIEW_CHARS.comment) })) }
  // Said here, so that past this point an error with no answer from GitHub is always one that may have posted it.
  if (!review.body) throw new Error('body says what the verdict rests on')
  const bad = review.comments.findIndex((c) => !c.path || !Number.isInteger(c.line) || c.line < 1 || !c.body)
  if (bad >= 0) throw new Error(`comments[${bad}] needs a path, a line number and a body`)
  await pullUnderReview(lane)
  // Asked again: a stop, or another call of this, can have come in while GitHub was asked.
  await laneRunOf(workspaceId)
  if (lane.review) throw new Error('This run has posted its one review: call routine_end')
  await noteLaneRun(run, { review })
  try {
    const r = await githubAs(REVIEWER, () => githubPullReview(lane.url, lane.pr.number, { ...review, commit: lane.sha }))
    await noteLaneRun(run, { review: { ...review, url: r.url } })
    return `Reviewed #${r.number} (${verdict}): ${r.url}. Now routine_end.`
  } catch (err) {
    if (err.githubApp || (err.status >= 400 && err.status < 500)) await noteLaneRun(run, { review: null })
    throw err
  }
}

/** Handed to the tool server (`configureMcp`), which is imported by too much to import this. */
export const laneTools = { startWork, pullBase, openPull, reportGap, readJob, readPull, reviewPull }

/**
 * What a run left in its checkout: `{ exists, chat, branch, commits, changed, pushed }`. `pushed` is
 * whether GitHub has all of it, on the branch and on whatever the run was last looking at.
 */
export async function leftover(workspaceId, { base, branch: known = '' } = {}) {
  const ws = workspaceId ? await workspaceById(workspaceId) : null
  const entry = ws?.repos?.[0]
  const branch = known || entry?.branch || ''
  const none = { exists: false, chat: ws?.name || '', branch, commits: 0, changed: 0, pushed: false }
  if (!entry) return none
  const there = (r) => git(['rev-parse', '--verify', '--quiet', r], { cwd: entry.path }).then(() => true, () => false)
  // What it stood on was merged and its branch deleted: against the main branch, which has all of that.
  if (base && !(await there(`refs/remotes/origin/${base}`))) {
    const recipe = await repoById(entry.id)
    if (recipe) base = await trunkOf(recipe)
  }
  const s = await worktreeStatus(entry.path, base, branch)
  if (!s.exists || s.broken) return none
  const count = async (range) => Number((await git(['rev-list', '--count', range], { cwd: entry.path })).trim())
  const ref = `refs/heads/${branch}`
  const own = Boolean(branch) && (await there(ref))
  const unpushed = own ? await count(`origin/${s.remoteBranch ? branch : base}..${ref}`) : 0
  return { exists: true, chat: ws.name, branch, commits: own ? await count(`origin/${base}..${ref}`) : s.ahead, changed: s.changed, pushed: s.pushed && !unpushed }
}
