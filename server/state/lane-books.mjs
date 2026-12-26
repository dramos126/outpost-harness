/**
 * The lane's books (docs/modules/lane.md): the one file that must hold through a crash, and the
 * endings it owes GitHub. Written before each step it speaks for: `running`, the runs claimed, a build and a review a repo at most;
 * `owed`, the endings GitHub has not taken yet; `pulls`, every pull request the lane opened that is
 * open still; `deploys`, what the server merged and is deploying (lane-deploy.mjs).
 * lane-build.mjs and lane-review.mjs decide what goes in the rest.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { githubAs } from '../github-apps.mjs'
import { githubIssue, githubIssueClose, githubIssueComment, githubLaneLabels, githubRepoOf } from '../integrations.mjs'
import { readJsonFile } from '../lib/fsutil.mjs'
import { notify } from '../notify/index.mjs'
import { DEV } from './lane-run.mjs'
import { logDecision } from './routines.mjs'
import { endFix, fixFor } from './walk-fix.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = process.env.OUTPOST_DATA || path.join(here, '..', '..', 'data')
const STATE_FILE = path.join(DATA_DIR, 'lane.json')

export const READY = 'agent:ready'
export const WORKING = 'agent:working'
export const REVIEW = 'agent:review'
export const NEEDS_YOU = 'agent:needs-you'
export const STUCK = 'agent:stuck'

/** Endings kept for the page. */
const ENDINGS = 50
export const TICK_MS = 60 * 1000
const RETRY_MAX_MS = 15 * 60 * 1000
/** How long one pull request nothing can be read of may hold the lane. */
export const ASIDE_MS = 30 * 60 * 1000
/** Endings nobody is told of: two ask nothing of the owner, and `taken` is their own press. */
const QUIET = new Set(['right', 'built', 'taken'])

let state = null
/** Owed ending's id → `{ fails, at }`. In memory: a restart tries at once. */
const refused = new Map()

export const issueUrl = ({ url, issue }) => {
  const at = githubRepoOf(url)
  return at ? `https://github.com/${at.owner}/${at.repo}/issues/${issue}` : ''
}
export const message = (err) => String(err?.message || err)

export async function load() {
  if (state) return state
  // A file that will not parse is set aside. The builds it knew are found by their labels (`adopt`).
  const raw = await readJsonFile(STATE_FILE, { aside: true }).catch(() => undefined)
  const list = (v) => (Array.isArray(v) ? v : [])
  // `handed`: the drafts handed over before anything was reviewed. They wait as they did.
  const handed = list(raw?.handed).map((h) => ({ ...h, stage: 'waiting', approved: '', check: list(raw?.endings).find((e) => e.repo === h.repo && e.issue === h.issue)?.summary || '' }))
  // `current`: the one run there was, from before each repo had its own.
  state = { running: raw?.running ? list(raw.running) : raw?.current ? [raw.current] : [], owed: list(raw?.owed), pulls: [...list(raw?.pulls), ...handed], endings: list(raw?.endings), deploys: list(raw?.deploys), aground: raw?.aground || null, paused: { all: Boolean(raw?.paused?.all), repos: list(raw?.paused?.repos) } }
  return state
}

export async function save() {
  await fsp.mkdir(DATA_DIR, { recursive: true })
  await fsp.writeFile(`${STATE_FILE}.tmp`, JSON.stringify({ version: 1, ...state }, null, 2) + '\n')
  await fsp.rename(`${STATE_FILE}.tmp`, STATE_FILE)
}

export const asDev = (run) => githubAs(DEV, run)

/** An issue's labels as they are now, in lower case as GitHub compares them. */
export async function labelled(url, number) {
  const { state: is, title, labels } = await githubIssue(url, number, { comments: 0, bodyChars: 1 })
  const names = labels.map((l) => l.toLowerCase())
  return { open: is === 'open', title, has: (l) => names.includes(l) }
}

/** The pull request the lane has open for an issue, or undefined. */
export const pullOf = (st, repo, issue) => st.pulls.find((p) => p.repo === repo && p.issue === issue)
/** Whether GitHub has yet to take an ending of this issue. */
export const owedOn = (st, repo, issue) => st.owed.some((e) => e.repo === repo && e.issue === issue)

/** Which of its repo's two lanes a run is in: `review`, or `dev` for every kind that pushes. */
export const laneOf = (cur) => (cur.kind === 'review' ? 'review' : 'dev')
/** The run claimed in one of a repo's lanes, or undefined: each has one at most. */
export const runningIn = (st, repo, lane) => st.running.find((c) => c.repo === repo && laneOf(c) === lane)
/** The run claimed for an issue or its pull request, or undefined. */
export const goingOn = (st, { repo, issue }) => st.running.find((c) => c.repo === repo && c.issue === issue)
/** A claim that is over: its lane can have the next. One already let go is nothing to do. */
export const release = (st, cur) => void (st.running = st.running.filter((c) => c !== cur))

/** One that waits for nothing the lane does: an ending of it is on its way to GitHub, a run of it is going, or a merge of it is under way. A word on it that moves no label (`said`) is neither. */
export const busy = (st, p) => Boolean(p.merging || goingOn(st, p)) || st.owed.some((e) => e.repo === p.repo && e.issue === p.issue && e.verdict !== 'said')
/** Closed, or labelled `agent:ready` to be built again from the start: either ends what its pull request was to come to. */
export const givenUp = (issue) => !issue.open || issue.has(READY)

/** Note on a claim or a pull request that how it stands could not be read, and since when. */
export const noteUnread = (x, err) => (x.unread = { since: x.unread?.since || Date.now(), why: message(err) })
/** Whether that has gone on too long for anything to wait on it. */
export const isAside = (x) => Boolean(x.unread) && Date.now() - x.unread.since >= ASIDE_MS

/** What is held in memory dropped, as a restart does (tests). */
export function forgetBooks() {
  state = null
  refused.clear()
}

// ── what GitHub is owed ───────────────────────────────────────────────────────────────

/** Put an ending in the books: `owed` until GitHub has it, and on the page's list. */
export function owe(st, e) {
  const id = randomBytes(4).toString('hex')
  st.owed.push({ id, at: Date.now(), ...e })
  // Built and still to be reviewed is news only until what comes of it.
  st.endings = st.endings.filter((x) => !(x.verdict === 'built' && x.repo === e.repo && x.issue === e.issue))
  st.endings.unshift({ ...(e.chat ? { chat: true } : {}), id, repo: e.repo, name: e.name, issue: e.issue, title: e.title, kind: e.kind, verdict: e.verdict, reason: e.reason || '', startedAt: e.startedAt || 0, at: Date.now(), runId: e.runId || '', workspaceId: e.workspaceId || '', branch: e.branch || '', pr: e.pr || null, rounds: e.rounds || 0, summary: e.summary || '', onGithub: false })
  st.endings.length = Math.min(st.endings.length, ENDINGS)
  logDecision('lane-ended', { repo: e.repo, issue: e.issue, run: e.runId || '', verdict: e.verdict, ...(e.reason ? { reason: e.reason } : {}) })
}

/**
 * A pull request that is the lane's no longer. `closedAs` is what became of it (`merged`, `closed`,
 * `issue closed`, `ready` again): written on its issue's row of the finished list, which moves up to
 * now, or makes one where none is left. With none, nothing is said.
 */
export function letGo(st, p, closedAs = '') {
  const its = (x) => x.repo === p.repo && x.issue === p.issue
  st.pulls = st.pulls.filter((x) => !its(x))
  if (!closedAs) return
  const i = st.endings.findIndex(its)
  const was = i < 0 ? { id: randomBytes(4).toString('hex'), repo: p.repo, name: p.name, issue: p.issue, title: p.title, kind: 'build', verdict: 'over', reason: '', startedAt: 0, at: Date.now(), runId: '', workspaceId: '', branch: p.branch || '', summary: '', onGithub: true } : st.endings.splice(i, 1)[0]
  st.endings.unshift({ ...was, pr: p.pr, rounds: p.reviews || 0, closedAs, closedAt: Date.now() })
  st.endings.length = Math.min(st.endings.length, ENDINGS)
}

/** The lane's labels off one that is the owner's now, or over: owed and not awaited, since GitHub refusing it must hold nothing. */
export function oweLabelsOff(st, { repo, name, url, issue, title }, pr) {
  st.owed.push({ id: randomBytes(4).toString('hex'), at: Date.now(), repo, name, url, issue, title, pr, on: pr.number, verdict: 'over', told: true, commentedAt: 'nothing to say' })
}

/** An issue to one of the lane's labels and out of the others, or, with none, only out of the queue. */
export const moveTo = (url, issue, add) => asDev(() => githubLaneLabels(url, issue, { add, remove: add ? [READY, WORKING, REVIEW, NEEDS_YOU, STUCK].filter((l) => l !== add) : [READY] }))

/** The build found the docs right: the issue closed as not planned, in none of the lane's labels, and the walks told. */
export async function toClosed(url, issue) {
  await asDev(() => githubIssueClose(url, issue, 'not_planned'))
  await asDev(() => githubLaneLabels(url, issue, { remove: [READY, WORKING, STUCK] }))
  const fix = await fixFor(url, issue)
  if (fix) await endFix(fix, 'right')
}

/** Off the pull request too, where a list of them says which wait for a review. */
const reviewed = (url, pr) => asDev(() => githubLaneLabels(url, pr, { remove: [REVIEW] }))

/** Approved, and in none of the lane's labels: what is left is the merge, which is the owner's. */
export async function toMerge(url, issue, pr) {
  await reviewed(url, pr)
  await asDev(() => githubLaneLabels(url, issue, { remove: [READY, WORKING, REVIEW, NEEDS_YOU, STUCK] }))
}

/** The pull request carries it too, so a list of pull requests says which wait for a review. */
export async function toReview(url, issue, pr) {
  await asDev(() => githubLaneLabels(url, pr, { add: REVIEW }))
  await moveTo(url, issue, REVIEW)
}

/**
 * Put every owed ending on GitHub, the comment before the label: a label with no word of why would
 * send the owner looking. The owner is told first and apart, since their phone does not wait on
 * GitHub; a walk fix that found the docs right is told to nobody (lane.md, *The walk-fix issue*), nor is
 * what is built and still to be reviewed, which asks nothing of them, or what they took over.
 * What GitHub refuses is tried again, further apart each time, for as long as it takes.
 */
export async function pay(st) {
  let moved = false
  for (const e of [...st.owed]) {
    if (!e.told && !QUIET.has(e.verdict)) {
      e.told = true
      await save()
      await notify({ event: 'build-ended', ...(e.chat ? { chat: true } : {}), ...(e.auto ? { auto: true } : {}), label: e.name, issue: e.issue, title: e.title, verdict: e.verdict, summary: [e.first, e.summary].filter(Boolean).join('\n\n'), url: e.pr && e.on === e.pr.number ? e.pr.url : issueUrl(e) })
    }
    const no = refused.get(e.id)
    if (no && Date.now() < no.at) continue
    try {
      if (!e.commentedAt) {
        const c = await asDev(() => githubIssueComment(e.url, e.on, e.comment))
        e.commentedAt = c.at || new Date().toISOString()
        await save()
      }
      // A chat's pull request (lane-chat.mjs) has no label and no comment of the lane's: the review on it says it.
      if (e.chat) await null
      else if (e.verdict === 'built') await toReview(e.url, e.issue, e.pr.number)
      else if (e.verdict === 'review') await toMerge(e.url, e.issue, e.pr.number)
      // A pull request of a stack (lane-stack.mjs): its approval stands on a new head; a word on it and no more; its work is on the main branch.
      else if (e.verdict === 'kept') await (e.pr.draft ? reviewed(e.url, e.pr.number).then(() => moveTo(e.url, e.issue, NEEDS_YOU)) : toMerge(e.url, e.issue, e.pr.number))
      else if (e.verdict === 'said') await null
      else if (e.verdict === 'landed') {
        if ((await labelled(e.url, e.issue)).open) await asDev(() => githubIssueClose(e.url, e.issue, 'completed'))
      }
      else if (e.verdict === 'over') {
        await reviewed(e.url, e.pr.number)
        // Not `agent:ready`: by the time GitHub takes this, the owner may have put it back.
        await asDev(() => githubLaneLabels(e.url, e.issue, { remove: [WORKING, REVIEW, NEEDS_YOU, STUCK] }))
      }
      else if (e.verdict === 'right') await toClosed(e.url, e.issue)
      else {
        if (e.pr) await reviewed(e.url, e.pr.number)
        await moveTo(e.url, e.issue, e.add)
      }
      const entry = st.endings.find((x) => x.id === e.id)
      // When, too: a queue read before this cannot say whether the label is still on (lane-view.mjs).
      if (entry) Object.assign(entry, { onGithub: true, onGithubAt: Date.now() })
    } catch (err) {
      // Deleted or moved since: there is nowhere left to say it.
      const gone = !err.githubApp && (err.status === 404 || err.status === 410)
      if (!no || gone) logDecision('lane-error', { repo: e.repo, issue: e.issue, error: `its ending ${gone ? 'has nowhere to go' : 'waits for GitHub'}: ${message(err)}` })
      if (!gone) {
        const fails = (no?.fails || 0) + 1
        refused.set(e.id, { fails, at: Date.now() + Math.min(RETRY_MAX_MS, TICK_MS * 2 ** (fails - 1)) })
        continue
      }
    }
    refused.delete(e.id)
    st.owed = st.owed.filter((x) => x !== e)
    await save()
    moved = true
  }
  return moved
}
