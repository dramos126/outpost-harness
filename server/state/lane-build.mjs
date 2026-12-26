/**
 * The build run (docs/modules/lane.md): one `agent:ready` issue becomes one pull request, with
 * nobody watching. This is what decides that a build may start, starts it, and sees that it ends on
 * GitHub in words the owner can act on; what the run itself may do is lane-run.mjs's.
 *
 * What must hold through a crash is in the books (lane-books.mjs). A build is claimed there before its
 * label moves, so whatever a restart finds is either undone or ended as `agent:stuck`, never left
 * `agent:working`.
 */
import { randomBytes } from 'node:crypto'
import { readSettings } from '../config.mjs'
import { HOMEPAGE, installationToken } from '../github-apps.mjs'
import { githubApprovedIssue, githubLaneLabels, githubPull, githubRepoOf, nextIssue, remoteFor } from '../integrations.mjs'
import { autoImplementBeforeRun } from '../workspaces/auto-implement.mjs'
import { listRepos, repoById } from '../workspaces/catalogue.mjs'
import { defaultBranch, ensureMirror } from '../workspaces/git.mjs'
import { markWorkspace, promoteRun, workspaceById, workspaceManifests } from '../workspaces/index.mjs'
import { standardAt } from '../workspaces/standard.mjs'
import { lookNow, onLook, watched, whyNot } from './lane.mjs'
import { NEEDS_YOU, READY, REVIEW, STUCK, TICK_MS, WORKING, asDev, forgetBooks, goingOn, isAside, labelled, laneOf, letGo, load, message, moveTo, noteUnread, owe, oweLabelsOff, owedOn, pay, pullOf, release, runningIn, save } from './lane-books.mjs'
import { chatReviewOf, configureChatPulls, forgetChatTroubles, takeUpChatPulls, tellChats } from './lane-chat.mjs'
import { REVIEWER, failureLog } from './lane-checks.mjs'
import { chatOn, climb, forgetClimb, lowerContract, refusesOnTop } from './lane-climb.mjs'
import { adoptPulls, dueOf, endAsides, endReview, follow, forgetReviews, heard, onTheWay, pullRows, reviewStage, watchChecks } from './lane-review.mjs'
import { DEV, leftover, pushDone } from './lane-run.mjs'
import { forgetMerges, mergeApproved } from './lane-merge.mjs'
import { watchDeploys } from './lane-deploy.mjs'
import { lineWhy, lowerOf, stackRows, standingOn, topOn } from './lane-stack.mjs'
import { BUILD_ENDING, buildData, buildPrompt, builtComment, editedComment, reviewPrompt, rightComment, stuckComment, takenComment } from './lane-words.mjs'
import { LANE_ID, laneRuns, logDecision, startLaneRun, stopLaneRun } from './routines.mjs'
import { loadPosts } from './owner-posts.mjs'
import { buildingFix, fileFix, fixFor, fixesOf, followFixes, notePull } from './walk-fix.mjs'
import { saysRight, triedWords } from './walk-fix-words.mjs'
import { onConfirmedFail, onFixes, planHold, whyNoVerdict } from './walks.mjs'

/** After the routine runner's first pass, which settles what ended while Outpost was down. */
const FIRST_MS = 40 * 1000
/**
 * A build still going after this is stopped: a turn that never ends would hold everything else of its
 * lane. What it waited for a plan limit to lift is not counted (routines.mjs `awaitsRestart`).
 */
const LONGEST_MS = 6 * 60 * 60 * 1000
/** Issues passed over in one look, for text that changed or cannot be read, before it gives up till the next. */
const PASSED_OVER = 5
/** Pull requests of a repo still to be tested, reviewed or fixed at which no new issue of it is begun: builds that outrun the reviews would pile up, each to be brought up to date with the others. */
const ON_THE_WAY = 2
/** The level a base must reach, with every rule answered. */
const LEVEL = 3
/**
 * Endings that say the machine failed and not the issue. The next build waits after one, twice as long
 * after each more in a row: a runtime that is down would else mark the whole queue stuck in minutes.
 */
const AGROUND = new Set(['preparation', 'no-session', 'error', 'stalled'])
const AGROUND_MS = 60 * 60 * 1000
const AGROUND_MAX_MS = 24 * 60 * 60 * 1000
/**
 * How long a place that has come free is kept for the most urgent repo waiting for one. The repos are
 * looked at apart, so the first answer in is not the one to go; and one whose look fails holds nobody up.
 */
const YIELD_MS = 2 * 60 * 1000

let timer = null
let deleteChat = async () => ({ ok: false, error: 'chats cannot be deleted from here' })
/** Repo id → `{ why, key, since }`: why its next build is not started. In memory: the next look says it again. */
const holds = new Map()
/** Claim id → what last kept that run from being settled, said once. */
const unsettled = new Map()
/**
 * For each lane, repo id → how urgent what it would start is (`rankOf`), of those kept out by `lane.maxRuns`.
 * In memory, with when a place last came free: after a restart the first to look goes first.
 */
const wants = { dev: new Map(), review: new Map() }
const freedAt = { dev: 0, review: 0 }
/** `repo#issue` → why it is not built on top of its one blocker after all, as GitHub has it, for the page: the books alone would say it is next. */
const notOnTop = new Map()
/** `repo#issue` → why how it stands could not be read, said once. */
const unadopted = new Map()
let queue = Promise.resolve()

/** One thing at a time over the whole lane, looks of every repo and the tick alike: what keeps a repo to one run a lane, and all of them to `lane.maxRuns` of each. */
function locked(job) {
  const out = queue.then(job)
  queue = out.catch(() => {})
  return out
}

/** `deleteChat(id)` is the workspace's own delete, never forced. Handed in by `api.mjs`, which ends sessions. */
export function configureLane({ deleteChat: del, wakeChat, chatMidTurn }) {
  if (del) deleteChat = del
  configureChatPulls({ wakeChat, chatMidTurn })
}

// ── how a build ends ──────────────────────────────────────────────────────────────────

/**
 * What a run's own ending comes to, asked as it settles (routines.mjs `settleRuns`): only a pull
 * request with everything on GitHub is a build done, its review next. Anything else is stuck,
 * whatever the run called it, and its chat is the owner's. A walk fix has one ending more: the docs
 * were right, said in the words its issue gives for it, with nothing changed. A review is what it
 * posted, read as it ends (`endReview`).
 */
export async function judge(run, ending) {
  const { lane } = run
  if (lane.kind === 'review') return { outcome: lane.review ? 'done' : 'needs-you', promote: false }
  const left = await leftover(run.workspaceId, lane)
  const whole = left.exists && !left.changed && left.pushed
  if (lane.pr && whole) {
    if (lane.pr.draft && ending.outcome !== 'nothing') return { outcome: 'needs-you', verdict: 'built', promote: false }
    if (!lane.pr.draft && ending.outcome === 'done') return { outcome: 'done', verdict: 'built', promote: false }
  }
  if (lane.walkFix && !lane.pr && ending.outcome === 'done' && saysRight(ending.text) && left.exists && !left.commits && !left.changed) return { outcome: 'done', verdict: 'right', promote: false }
  const because =
    ending.outcome === 'needs-you'
      ? 'The run stopped short and says why:'
      : ending.outcome === 'nothing'
        ? 'The run said there was nothing to do:'
        : !lane.pr
          ? 'The run said it was done, but it opened no pull request:'
          : 'The run said it was done, but not all of its work is on GitHub:'
  return { outcome: 'needs-you', verdict: 'stuck', promote: true, reason: 'stuck', because }
}

/** Told as a lane run settles; the ending is made apart, since the runner is mid-pass. */
export function runSettled() {
  tick()
}

const BECAUSE = {
  stopped: '',
  preparation: 'Its chat could not be made ready, so nothing was built:',
  'no-session': 'Its session never started, so nothing was built.',
  stalled: 'Its session stopped on a failure:',
  error: 'Its session stopped on a failure:',
  gone: "Its chat is gone from Outpost's machine.",
  unread: 'What it left could not be read, so it is taken as unfinished:',
  'no-ending': 'The run stopped without saying how it ended. The last thing it said:',
}

/**
 * A build's ending from what is known of it: `cur` as claimed, `run` as settled, or none. One the
 * owner took over, a review too, is theirs from their press on, whatever it had said or posted.
 */
async function endBuild(st, cur, run, { reason = run?.reason || '', because, text = run?.text || '' } = {}) {
  // A review of a chat's pull request, taken over: there is no label to move and nothing to say on it.
  const chats = cur.kind === 'review' && pullOf(st, cur.repo, cur.issue)
  if (chats?.chat) {
    Object.assign(chats, { stage: 'stuck', why: 'taken', stuckAt: Date.now(), tries: 0, ci: null })
    return release(st, cur)
  }
  const lane = run?.lane || cur
  const workspaceId = run?.workspaceId || cur.workspaceId || ''
  await pushDone(workspaceId)
  const left = await leftover(workspaceId, lane).catch(() => ({ exists: false, chat: '', branch: lane.branch || '', commits: 0, changed: 0, pushed: false }))
  const pr = lane.pr || null
  // The two others are a run's that was judged before there were reviews, and is ended after.
  const taken = Boolean(run?.stop?.takeOver)
  const verdict = taken ? 'taken' : ['review', 'needs-you'].includes(lane.verdict) ? 'built' : lane.verdict || 'stuck'
  // Merged or closed by the owner under the run: theirs, whatever the run came to. Unread, the next look finds it.
  const is = pr && (await githubPull(cur.url, { number: pr.number }).then((p) => p.state, () => 'open'))
  if (is && is !== 'open') {
    oweLabelsOff(st, cur, pr)
    // Where one of a stack went is asked of GitHub, which this must not wait for: the next look does (`leave`).
    if (lane.under || pullOf(st, cur.repo, cur.issue)?.under) upPull(st, cur, { pr, branch: left.branch, base: lane.base, workspaceId, stage: 'review', why: '' })
    else letGo(st, { repo: cur.repo, name: cur.name, issue: cur.issue, title: cur.title, ...pullOf(st, cur.repo, cur.issue), pr }, is)
    logDecision('lane', { repo: cur.repo, reason: `#${pr.number} was ${is} while a run went on with it`, decision: 'let go' })
    return release(st, cur)
  }
  const why = because ?? lane.because ?? BECAUSE[reason] ?? 'The run ended without finishing.'
  // A record that cannot be read costs the owner a line of the story, never the ending.
  const fix = await fixFor(cur.url, cur.issue).catch(() => null)
  if (fix && pr) await notePull(fix, pr)
  const tried = fix ? triedWords({ number: cur.issue, pr, tasks: fix.tasks }) : ''
  const base = { repo: cur.repo, name: cur.name, url: cur.url, issue: cur.issue, title: cur.title, kind: cur.kind, startedAt: cur.startedAt, runId: run?.runId || '', workspaceId, branch: left.branch, base: lane.base, pr, rounds: pullOf(st, cur.repo, cur.issue)?.reviews || 0, reason: taken ? 'taken' : reason, verdict }
  // A review is on no branch: the last build's checkout stays the one that has it, and no verdict of it stands.
  if (cur.kind === 'review') Object.assign(pullOf(st, cur.repo, cur.issue) || {}, { stage: 'stuck', why: 'taken', tries: 0, ci: null, approved: '' })
  const p = cur.kind !== 'review' && pr && upPull(st, cur, { pr, branch: left.branch, base: lane.base, workspaceId, stage: verdict === 'built' ? 'review' : 'stuck', why: verdict === 'built' ? '' : taken ? 'taken' : 'build' })
  if (p && verdict === 'built') {
    const more = ['fix', 'red', 'carry'].includes(cur.kind)
    // What to check is the build's to say; what a later round changed is said beside it.
    Object.assign(p, more ? { after: text, reply: text } : { check: text, after: '', reply: cur.kind === 'build' ? '' : text })
  }
  if (taken) owe(st, { ...base, on: cur.issue, add: NEEDS_YOU, comment: takenComment({ kind: cur.kind, left, pr, chat: left.chat, issue: cur.issue, tried }), summary: '' })
  else if (verdict === 'stuck') owe(st, { ...base, on: cur.issue, add: STUCK, comment: stuckComment({ because: reason === 'stopped' ? `${text}.` : why, text: reason === 'stopped' ? '' : text, left, pr, chat: left.chat, tried }), summary: [reason === 'stopped' ? text : why, reason === 'stopped' ? '' : text, tried].filter(Boolean).join('\n\n') })
  else if (verdict === 'right') owe(st, { ...base, on: cur.issue, add: '', comment: rightComment({ issue: cur.issue, text }), summary: text })
  else owe(st, { ...base, on: pr.number, add: REVIEW, comment: builtComment({ kind: cur.kind, text, left, base: cur.under ? '' : cur.base }), summary: text })
  release(st, cur)
}

/**
 * The books' entry for the pull request a run left, made or brought up to date. The owner's words the
 * run was started with are spent here and not as it starts, so a start lost to a crash hears them again.
 */
function upPull(st, cur, fields) {
  let p = pullOf(st, cur.repo, cur.issue)
  if (!p) {
    // Whatever is said on a new one is said after the issue was approved.
    p = { repo: cur.repo, name: cur.name, url: cur.url, issue: cur.issue, title: cur.title, approvedAt: cur.approvedAt, since: (cur.kind === 'build' && cur.approvedAt) || new Date(cur.startedAt || Date.now()).toISOString(), rounds: 0, reds: 0 }
    st.pulls.push(p)
  }
  if (cur.kind === 'answer') {
    heard(p, cur.said)
    Object.assign(p, { rounds: 0, reds: 0, clashes: 0, review: null })
  }
  // Counted here and cleared once its branch has what it stands on (`raise`): a run may say it is done and not have done it.
  if (cur.kind === 'carry') p.clashes = (p.clashes || 0) + 1
  return Object.assign(p, fields, { under: p.under || cur.under || null, tries: 0, ci: null, approved: '', kept: '', clash: null, on: null, lifting: null })
}

/**
 * The count behind `agroundHold`: how many runs in a row the machine failed, and when the last did. A
 * run begun before that one failed says nothing new: two that one outage ended are one failure.
 */
function noteAground(st, cur, reason) {
  if (st.aground && cur.startedAt < st.aground.at) return
  st.aground = AGROUND.has(reason) ? { n: (st.aground?.n || 0) + 1, at: Date.now(), reason } : null
}

// ── the runs that are going ───────────────────────────────────────────────────────────

/** The run a claim started, by the claim's id: known even if Outpost died before the claim was told of it. */
const runOf = async (cur) => (await laneRuns()).find((r) => r.lane?.claim === cur.id) || null

/**
 * A claim that got no further than its label: what GitHub says of the issue decides. `ready` still
 * on: nothing had happened, and it is put back. `labelled`: the move went through. `gone`: the owner
 * has taken it away since.
 */
async function claimStands(cur) {
  const { has } = await labelled(cur.url, cur.issue)
  // One that goes on with a pull request is under whatever label it was: only the new one tells.
  if (!cur.from) return has(WORKING) ? 'labelled' : 'ready'
  if (has(cur.from)) {
    if (has(WORKING)) await asDev(() => githubLaneLabels(cur.url, cur.issue, { remove: [WORKING] }))
    return 'ready'
  }
  return has(WORKING) ? 'labelled' : 'gone'
}

/**
 * A claim whose run never came to be, put back for a run that goes on with a pull request: nothing was
 * begun, and what was due of it still is. A build's is ended instead, since its issue has left the queue.
 */
async function putBack(st, cur) {
  await failLost(cur)
  if (cur.kind !== 'review') await moveTo(cur.url, cur.issue, REVIEW)
  release(st, cur)
  logDecision('lane-unclaimed', { repo: cur.repo, issue: cur.issue, because: 'Outpost restarted as it was starting' })
}

const RESTARTED = 'Outpost restarted while it was preparing'

/** A workspace made for a claim and written down nowhere, found by the run it names, the repo and which of its lanes: another's may be going. */
async function lostWorkspace(cur) {
  const known = new Set((await laneRuns()).map((r) => r.runId))
  return (await workspaceManifests()).find((m) => m.routine?.id === LANE_ID && !m.routine.promoted && !m.routine.outcome && !known.has(m.routine.runId) && m.repos[0]?.id === cur.repo && Boolean(m.routine.review) === (laneOf(cur) === 'review') && m.createdAt >= cur.startedAt)
}

/** That workspace, of a run nobody is to hear of. */
async function failLost(cur) {
  const lost = await lostWorkspace(cur)
  if (lost) await markWorkspace(lost.id, { status: 'failed', step: '', error: RESTARTED, routine: { ...lost.routine, outcome: 'failed', endedAt: Date.now() } })
}

/** A build whose run never came to be, ended as stuck, with the workspace made for it as its chat. */
async function neverRan(st, cur) {
  const lost = await lostWorkspace(cur)
  if (lost) {
    if (lost.status === 'preparing') await markWorkspace(lost.id, { status: 'failed', step: '', error: RESTARTED })
    await promoteRun(lost.id, { outcome: 'failed', endedAt: Date.now() })
    cur.workspaceId = lost.id
  }
  await endBuild(st, cur, null, { reason: 'restarted', because: 'Outpost restarted as this build was starting, so it never ran.' })
}

/**
 * A claim GitHub has not let be settled for too long (`isAside`), so that the lane goes on. One of a pull
 * request is kept on it, to be ended as it stands once GitHub answers (`endAsides`), the owner seeing why
 * meanwhile. A build that never ran has no pull request, and is stuck: its ending is owed, which holds nothing.
 */
async function setAside(st, cur) {
  const run = await runOf(cur)
  // Ending a build waits for no answer of GitHub's.
  if (run && cur.kind !== 'review') return
  if (cur.kind === 'build') return neverRan(st, cur)
  if (!run) await failLost(cur)
  const p = pullOf(st, cur.repo, cur.issue)
  if (p) Object.assign(p, { ending: cur, unread: cur.unread })
  release(st, cur)
  logDecision('lane', { repo: cur.repo, reason: `how #${cur.pr?.number || cur.issue} stands could not be read: ${cur.unread.why}`, decision: 'set aside' })
}

/**
 * End a run that is going if it has ended, and after a restart the one that never came to be.
 */
async function settle(st, cur) {
  const run = await runOf(cur)
  if (run?.outcome === 'running') {
    const waited = (run.waited || 0) + (run.waitingSince ? Date.now() - run.waitingSince : 0)
    if (!run.stop && Date.now() - run.at - waited > LONGEST_MS) await stopLaneRun(run.runId, `Stopped by Outpost after ${LONGEST_MS / 3600000} hours without an end`)
    return
  }
  if (run) {
    await (cur.kind === 'review' && !run.stop?.takeOver ? endReview(st, cur, run) : endBuild(st, cur, run))
    return noteAground(st, cur, run.reason)
  }
  if (cur.phase === 'claimed' && cur.kind !== 'review') {
    const stands = await claimStands(cur)
    if (stands !== 'labelled') {
      release(st, cur)
      logDecision('lane-unclaimed', { repo: cur.repo, issue: cur.issue, because: stands })
      return
    }
  }
  if (cur.kind !== 'build') return putBack(st, cur)
  await neverRan(st, cur)
}

/** Every minute, and as a run settles: end what has ended, tell GitHub, and look for the next. */
export function tick() {
  return locked(async () => {
    const st = await load()
    let over = false
    for (const cur of [...st.running]) {
      // GitHub not answering here holds nothing else up: the other runs, and what is owed, are still tried.
      await settle(st, cur).then(
        () => {
          unsettled.delete(cur.id)
          cur.unread = null
        },
        async (err) => {
          if (unsettled.get(cur.id) !== message(err)) logDecision('lane-error', { repo: cur.repo, issue: cur.issue, error: message(err) })
          unsettled.set(cur.id, message(err))
          noteUnread(cur, err)
          if (isAside(cur)) await setAside(st, cur)
          await save()
        }
      )
      if (st.running.includes(cur)) continue
      unsettled.delete(cur.id)
      over = true
      freedAt[laneOf(cur)] = Date.now()
      await save()
    }
    const ended = await endAsides(st)
    let paid = await pay(st)
    if (await watchChecks(st)) paid = (await pay(st)) || paid
    if (await tellChats(st)) paid = (await pay(st)) || paid
    await watchDeploys(st)
    // Not in the pass a run ended: what goes on top of it is claimed by the look that follows, and is waited for.
    if (!over && !ended && (await mergeApproved(st))) paid = (await pay(st)) || paid
    await followFixes()
    if (paid || ended || over) await lookAll('a run ended')
    else {
      const most = await maxRuns()
      const open = Object.keys(wants).filter((lane) => wants[lane].size && inLane(st, lane) < most)
      if (open.length) await lookAll('there is room for another run', (id) => open.some((lane) => wants[lane].has(id)))
    }
  }).catch((err) => logDecision('lane-error', { error: message(err) }))
}

async function lookAll(why, of = () => true) {
  for (const r of await listRepos()) {
    if (watched(r) && of(r.id)) lookNow(r.id, why)
    // Switched off, it looks no more, and would be stood back for until it did.
    else if (!watched(r)) for (const of of Object.values(wants)) of.delete(r.id)
  }
}

// ── the gate ──────────────────────────────────────────────────────────────────────────

/** Nothing is started for this repo, and why: logged once for as long as the reason stands. */
function hold(repo, why, issue) {
  const key = `${issue || ''} ${why.replace(/\d+%/g, '')}`
  const kept = holds.get(repo.id)
  if (kept?.key === key) return void (kept.why = why)
  holds.set(repo.id, { why, key, since: Date.now(), issue: issue || 0 })
  logDecision('gate', { lane: true, repo: repo.id, name: repo.name, ran: false, ...(issue ? { issue } : {}), why })
}

const maxRuns = async () => (await readSettings()).lane.maxRuns
/** The runs going in one lane, over all repos. */
const inLane = (st, lane) => st.running.filter((c) => laneOf(c) === lane).length

/** How urgent what a repo would start is, lowest first: a pull request already open, then an issue by its priority. */
const rankOf = (due, next) => (due.length ? 0 : 1 + Number(/^p([0-3])$/.exec(next?.priority)?.[1] ?? 2))

/**
 * Whether there is no place for this repo's run in `lane`: `lane.maxRuns` of it are going, or one has just
 * come free and as many repos with more urgent work are waiting for it. `''`, or why; what it wanted is kept.
 */
async function noRoom(st, repo, lane, rank) {
  const most = await maxRuns()
  const going = inLane(st, lane)
  const free = most - going
  const what = lane === 'review' ? 'review' : 'build'
  if (free <= 0) {
    wants[lane].set(repo.id, rank)
    return `${going === 1 ? `another repo has a ${what} going` : `${going} ${what}s are going`}, and ${most} at a time is the most`
  }
  const ahead = Date.now() - freedAt[lane] < YIELD_MS ? [...wants[lane]].filter(([id, r]) => id !== repo.id && r < rank).length : 0
  if (ahead < free) return ''
  wants[lane].set(repo.id, rank)
  return 'another repo has more urgent work, which goes first'
}

const isPaused = (st, repoId) => st.paused.all || st.paused.repos.includes(repoId)

/** The wait after runs that failed for the machine's reasons, or `''`. */
function agroundHold(st) {
  if (!st.aground) return ''
  const { n, at, reason } = st.aground
  const until = at + Math.min(AGROUND_MAX_MS, AGROUND_MS * 2 ** (n - 1))
  return Date.now() < until ? `the last ${n === 1 ? 'run' : `${n} runs`} failed on this machine and not on the issue (${reason}); the next waits until ${new Date(until).toISOString()}` : ''
}

/**
 * The base as it is now, fetched and judged with the scan's facts, never the level kept on the
 * entry: `{ base }`, or `{ why }`. The push gate lets a rule nobody could check through, so a run
 * started over one could spend its tokens and be refused at the end.
 */
async function judgeBase(recipe) {
  let mirror, base, s
  try {
    mirror = await ensureMirror(recipe, () => {}, await remoteFor(recipe))
    base = recipe.baseBranch || (await defaultBranch(mirror))
    s = await standardAt(mirror, `origin/${base}`, recipe, { detail: true })
  } catch (err) {
    return { why: `its base branch could not be read: ${message(err)}` }
  }
  if (s.configured === false) return { why: `${base} has no .outpost/standard.json` }
  if (s.error) return { why: `the repo standard could not be checked on ${base}: ${s.error}` }
  const failing = s.failing.filter((f) => f.level <= LEVEL).map((f) => f.rule)
  if (failing.length) return { why: `${base} is at level ${s.level} of the repo standard and a build needs ${LEVEL}; failing: ${failing.join(', ')}` }
  if (s.unknown.length) {
    // The one rule here the owner can answer by a press, so it says when that is needed.
    const walk = s.unknown.includes('walk-test') ? await whyNoVerdict(recipe.id) : ''
    return { why: `not checked on ${base}: ${s.unknown.join(', ')}${walk && ` (${walk})`}` }
  }
  if (!(s.level >= LEVEL)) return { why: `${base} is at level ${s.level} of the repo standard and a build needs ${LEVEL}` }
  return { base }
}

/** What must hold before any run of this repo: `''`, or why it does not. `chats`: all there is to start is a review of a chat's pull request, which builds no issue. */
async function gate(st, repo, chats) {
  const why = agroundHold(st) || (await planHold('builds'))
  if (why) return why
  if (chats) return ''
  const allowed = await autoImplementBeforeRun(repo.id)
  return allowed.ok ? '' : allowed.reason
}

/** What must hold beyond it for a build, its fixes too, which push: `{ base }`, or `{ why }`. */
async function buildGate(repo) {
  try {
    await installationToken(DEV, githubRepoOf(repo.url))
  } catch (err) {
    return { why: `outpost-dev cannot act on it, and nothing here acts as you instead: ${message(err)}` }
  }
  return judgeBase(await repoById(repo.id))
}

// ── starting one ──────────────────────────────────────────────────────────────────────

/** Outpost's own repo as the catalogue calls it, for a run to look for a gap already filed; `''` when it is not there. */
async function gapRepo() {
  const key = (url) => Object.values(githubRepoOf(url) || {}).join('/').toLowerCase()
  return (await listRepos()).find((r) => key(r.url) === key(HOMEPAGE))?.name || ''
}

/** Claim, label, start: `{ started }` or `{ why }`. The order is what a restart can undo or end at every step. A review moves no label: its issue is under review before, during and after. */
async function start(st, repo, { issue, title, body, own, approvedAt, kind, base, pull = null, said = [], review = '', log = '', on = null, contract = '', chats = null }) {
  // Before anything is claimed: a build not known to be held to the docs must not start.
  let fix
  try {
    fix = await fixFor(repo.url, issue)
    if (fix && kind !== 'review') await buildingFix(fix)
  } catch (err) {
    return { why: `whether #${issue} is one of Outpost's own docs fixes could not be read: ${message(err)}` }
  }
  const { branch = '', pr = null } = pull || {}
  const sha = kind === 'review' ? pull.ci.sha : ''
  const cur = { id: randomBytes(4).toString('hex'), repo: repo.id, name: repo.name, url: repo.url, issue, title, kind, base, branch, pr, sha, approvedAt, said: kind === 'answer' ? said : [], startedAt: Date.now(), phase: 'claimed', from: pull ? '' : READY, runId: '', workspaceId: '', ...(on ? { under: on.under } : {}) }
  st.running.push(cur)
  await save()
  if (kind !== 'review') {
    try {
      await moveTo(repo.url, issue, WORKING)
    } catch (err) {
      // GitHub may have moved them and lost its answer. Unread too, the claim stays and the tick asks again.
      const stands = await claimStands(cur).catch(() => '')
      if (stands !== 'labelled') {
        if (stands) release(st, cur)
        await save()
        return { why: `its labels could not be moved as outpost-dev: ${message(err)}` }
      }
    }
  }
  cur.phase = 'labelled'
  await save()
  const { lane } = await readSettings()
  const reviewing = kind === 'review'
  const about = { repo: repo.name, issue, base, kind, branch, pr }
  const run = await startLaneRun(repo, {
    title: `${reviewing ? 'Review' : 'Build'} #${issue} · ${repo.name}`,
    message: reviewing ? reviewPrompt({ ...about, ...(chats ? { issue: chats.issue } : {}), sha }) : buildPrompt({ ...about, gapRepo: await gapRepo(), prJob: (await repoById(repo.id))?.prJob }),
    data: chats ? chats.data : buildData({ issue, title, body, said, own, review, log, kind, under: on?.under, contract }),
    ending: BUILD_ENDING,
    ...(reviewing ? lane.review : lane.build),
    reason: kind,
    record: { claim: cur.id, repo: repo.id, name: repo.name, url: repo.url, issue, kind, base, branch, pr, gap: null, ...(on ? { under: on.under, stack: on.stack } : {}), ...(sha ? { sha } : {}), ...(fix ? { walkFix: fix.id } : {}) },
  })
  Object.assign(cur, { runId: run.runId, workspaceId: run.workspaceId || '' })
  await save()
  logDecision('gate', { lane: true, repo: repo.id, name: repo.name, ran: true, issue, kind, run: run.runId })
  holds.delete(repo.id)
  wants[laneOf(cur)].delete(repo.id)
  // One that could not be made is settled already, and nothing else will say so.
  if (run.outcome !== 'running') runSettled()
  return { started: true }
}

/** Take the issue out of the queue because its text is not what the owner approved. */
function refuseEdited(st, repo, issue, title, text, { kind = 'build', add = '', pr = null } = {}) {
  owe(st, { pr, repo: repo.id, name: repo.name, url: repo.url, issue, title, kind, verdict: 'edited', on: issue, add, comment: editedComment({ edited: text.edited, approvedAt: text.approvedAt, label: add, kind }), summary: `${text.edited.chat ? 'A chat' : text.edited.who || 'Somebody'} edited it at ${text.edited.at}, after you approved it.` })
}

/** The next issue whose text is the owner's, started; or why none was, or `{}` for an empty queue. */
async function startNext(st, repo, base) {
  // One whose review is still going is not begun again beside it: its pull request is let go first.
  const skip = [...st.owed, ...st.running].filter((e) => e.repo === repo.id).map((e) => e.issue)
  const { lane } = await readSettings()
  const after = st.pulls.filter((p) => p.repo === repo.id && !p.chat && !lineWhy(st, p, lane.stackMax)).map((p) => p.issue)
  let unread = ''
  for (let i = 0; i < PASSED_OVER; i++) {
    const next = await nextIssue(repo.url, { skip, after })
    if (!next) break
    skip.push(next.number)
    const lower = next.on && pullOf(st, repo.id, next.on)
    const top = lower && topOn(st, lower)
    if (next.on) {
      const why = await notStacked(repo, next.number, lower, top).catch((err) => `whether it can be built on PR #${top.pr.number} could not be read: ${message(err)}`)
      if (why) {
        unread ||= `#${next.number} waits: ${why}`
        continue
      }
    }
    let text
    try {
      text = await githubApprovedIssue(repo.url, next.number)
    } catch (err) {
      unread ||= `whether #${next.number} is still what you approved could not be read: ${message(err)}`
      continue
    }
    if (text.edited) {
      refuseEdited(st, repo, next.number, text.title, text)
      await save()
      continue
    }
    return start(st, repo, { issue: next.number, title: text.title, body: text.body, own: text.own, approvedAt: text.approvedAt, kind: 'build', base: top ? top.branch : base, on: top ? standingOn(st, top) : null })
  }
  return unread ? { why: unread } : {}
}

/** Why an issue `lower` blocks is not built on `top` after all, both asked of GitHub now, or ''; kept for the page. */
async function notStacked(repo, issue, lower, top) {
  const key = `${repo.id}#${issue}`
  notOnTop.set(key, 'it could not be read just now')
  let why = (await fixFor(repo.url, issue)) ? 'a docs fix of Outpost\'s own goes to the main branch alone' : ''
  for (const p of new Set([lower, top])) why ||= await refusesOnTop(p)
  if (why) notOnTop.set(key, why)
  else notOnTop.delete(key)
  return why
}

/** The first ready issue of a queue that can go now: one nothing blocks, or whose one blocker can be built on. */
async function firstOf(st, repo, queue) {
  const { lane } = await readSettings()
  return queue.ready.find((i) => {
    const lower = i.waits.length ? i.on && pullOf(st, repo.id, i.on) : null
    return !i.waits.length || (lower && !lineWhy(st, lower, lane.stackMax))
  }) || null
}

// ── a pull request's next run ──

/** Start what is due of a pull request (`dueOf`): `{ started }`, `{ why }`, or `{}` when it is no longer due. */
async function startPull(st, repo, { pull: p, kind }, base) {
  if (p.chat) {
    const chats = await chatReviewOf(st, p)
    return chats.data ? start(st, repo, { issue: p.issue, title: chats.title, kind, base: p.base, pull: p, chats }) : {}
  }
  let text
  try {
    text = await githubApprovedIssue(p.url, p.issue, { since: p.approvedAt, was: true })
  } catch (err) {
    return { why: `whether #${p.issue} is still what you approved could not be read: ${message(err)}` }
  }
  if (text.edited) {
    refuseEdited(st, repo, p.issue, p.title, text, { kind, add: STUCK, pr: p.pr })
    heard(p)
    Object.assign(p, { stage: 'stuck', why: 'edited' })
    await save()
    return {}
  }
  const job = { issue: p.issue, title: text.title, body: text.body, own: text.own, approvedAt: p.approvedAt, kind, base: p.base || base, pull: p, on: lowerOf(st, p) ? standingOn(st, lowerOf(st, p)) : null }
  // The run after a review answers it; the review after that is told what it answered.
  const review = p.review ? [p.review.text, kind === 'review' && p.reply && `What the build run that followed said:\n${p.reply}`].filter(Boolean).join('\n\n') : ''
  if (kind === 'review') {
    const pr = await githubPull(p.url, { number: p.pr.number }).catch((err) => ({ why: `#${p.pr.number} could not be read: ${message(err)}` }))
    if (pr.why) return pr
    if (pr.state !== 'open') return {}
    if (pr.headSha !== p.ci.sha) {
      // Pushed since its checks passed: those of the new head come first.
      p.ci = null
      await save()
      return {}
    }
    return start(st, repo, { ...job, said: p.said || [], review })
  }
  // Two checkouts cannot be on one branch, and everything the last run's had is on GitHub. One that is
  // the owner's chat now is theirs to delete.
  const last = p.workspaceId && (await workspaceById(p.workspaceId))
  if (last?.routine?.promoted) return { why: `#${p.pr.number} waits: the chat "${last.name}" has ${p.branch} checked out. Delete that chat, and it goes on` }
  if (last) {
    const gone = await deleteChat(p.workspaceId)
    if (!gone.ok) return { why: `#${p.issue} waits: the last run's checkout of ${p.branch} could not be cleared: ${gone.error}` }
  }
  // Any other of theirs too: git holds a branch in one checkout alone.
  const chat = await chatOn(p)
  if (chat) return { why: `#${p.pr.number} waits: the chat "${chat}" has ${p.branch} checked out. Delete that chat, and it goes on` }
  if (kind === 'carry') return start(st, repo, { ...job, said: p.said || [], review, log: [p.clash.what, p.clash.why].filter(Boolean).join('\n'), ...(p.clash.trunk ? {} : { on: job.on || { under: p.under, stack: [] }, contract: await lowerContract(p) }) })
  if (kind === 'answer') return start(st, repo, { ...job, said: p.words, review })
  if (kind === 'fix') return start(st, repo, { ...job, said: p.said || [], review })
  const log = [(p.ci?.failed || []).join('\n'), await failureLog(await repoById(repo.id), { url: p.url, sha: p.ci?.sha, branch: p.branch })].filter(Boolean).join('\n\n')
  return start(st, repo, { ...job, said: p.said || [], log })
}

/**
 * `agent:working` with no build behind it: a state file lost, or a label nobody here put on. Read
 * again from GitHub, since the look's queue may be from before the last build ended.
 */
async function adopt(st, repo, queue) {
  for (const { number } of queue.held.filter((i) => i.held.includes(WORKING))) {
    const known = () => goingOn(st, { repo: repo.id, issue: number }) || owedOn(st, repo.id, number) || pullOf(st, repo.id, number)?.ending
    if (known()) continue
    const key = `${repo.id}#${number}`
    // One that cannot be read is asked at the next look, and holds up no other of the repo's.
    const issue = await labelled(repo.url, number).then(
      (i) => (unadopted.delete(key), i),
      (err) => {
        if (unadopted.get(key) !== message(err)) logDecision('lane-error', { repo: repo.id, issue: number, error: `how it stands could not be read: ${message(err)}` })
        unadopted.set(key, message(err))
      }
    )
    if (!issue?.open || !issue.has(WORKING)) continue
    const run = (await laneRuns()).filter((r) => r.lane?.repo === repo.id && r.lane.issue === number && r.lane.kind !== 'review').at(-1) || null
    if (run?.outcome === 'running') await stopLaneRun(run.runId, 'Outpost lost track of this build')
    await endBuild(st, { repo: repo.id, name: repo.name, url: repo.url, issue: number, title: issue.title, kind: 'build', startedAt: run?.at || 0, branch: '', pr: pullOf(st, repo.id, number)?.pr || null, base: run?.lane.base || (await repoById(repo.id))?.baseBranch || 'main' }, run && { ...run, lane: { ...run.lane, verdict: '', because: undefined } }, { reason: 'restarted', because: 'It was marked as being built, and no build of it is running: Outpost was restarted or lost its record of it.' })
    await save()
  }
}

/** Start the first of `due` that can go now, and why each before it could not: `[[why, issue]]`. One that cannot go on does not hold up what comes after it. */
async function startDue(st, repo, lane, due, gateOf) {
  const kept = []
  for (const d of due) {
    const builds = lane === 'dev' ? await gateOf() : null
    d.pull.held = ''
    const failed = (err) => {
      // Claimed already, it is the tick's to settle.
      if (runningIn(st, repo.id, lane)) throw err
      return { why: `#${d.pull.pr.number} could not be gone on with: ${message(err)}` }
    }
    const r = builds?.why ? builds : await startPull(st, repo, d, builds?.base).catch(failed)
    d.pull.held = r.why || ''
    if (r.why) kept.push([r.why, d.pull.issue])
    if (runningIn(st, repo.id, lane)) break
  }
  return kept
}

/** The review lane's turn: a review of one whose checks have passed, whatever is being built. `[why, issue]` of what it could not start, or undefined. */
async function reviewNext(st, repo, due) {
  if (!due.length || runningIn(st, repo.id, 'review') || (await noRoom(st, repo, 'review', 0))) return
  return (await startDue(st, repo, 'review', due))[0]
}

/**
 * The dev lane's turn: what is due of a pull request already open, then an issue not begun. `{ why, issue }`
 * of what waits, `quiet` when that is a turn and not a refusal, which would be logged; or undefined.
 */
async function buildNext(st, repo, due, next) {
  if (!due.length && !next) return
  const issue = due[0]?.pull.issue || next.number
  const going = runningIn(st, repo.id, 'dev')
  if (going) return { why: `#${going.issue} is being built, one at a time`, issue, quiet: true }
  /** Asked again once what is due was tried: one that cannot go on is no longer on its way. */
  const tooMany = () => {
    const n = onTheWay(st, repo.id)
    return n >= ON_THE_WAY ? { why: `${n} other pull requests are still in progress. It starts once one of them is done`, issue: next.number, quiet: true } : null
  }
  // Before a place is asked for, which another repo would stand back from.
  const many = !due.length && tooMany()
  if (many) return many
  const full = await noRoom(st, repo, 'dev', rankOf(due, next))
  if (full) return { why: full, issue, quiet: true }
  let builds
  const gateOf = async () => (builds ||= await buildGate(repo))
  const kept = await startDue(st, repo, 'dev', due, gateOf)
  if (!runningIn(st, repo.id, 'dev') && next) {
    const wait = tooMany()
    if (wait && !kept.length) return wait
    const { why, base } = wait ? {} : await gateOf()
    const r = wait || why ? { why } : await startNext(st, repo, base)
    if (r.why) kept.push([r.why, next.number])
  }
  if (kept.length && !runningIn(st, repo.id, 'dev')) return { why: kept[0][0], issue: kept[0][1] }
}

/** What a look found, for the lane to act on (`onLook`). Starts one run at most in each of the repo's two lanes, where it has none and there is room, and waits for neither. */
export const consider = (repo, queue, why) =>
  locked(async () => {
    const st = await load()
    // With no issue built, only its chats' pull requests are looked after.
    if (repo.autoImplement) {
      await adopt(st, repo, queue)
      await adoptPulls(st, repo, queue).catch((err) => logDecision('lane-error', { repo: repo.id, error: `its open pull requests could not be read: ${message(err)}` }))
      await followFixes({ repo: repo.id })
    }
    await takeUpChatPulls(st, repo)
    await follow(st, repo)
    // It pushes, retargets and comments, so not on what is left in the books of a repo whose building is off.
    if (repo.autoImplement) await climb(st, repo, { paused: isPaused(st, repo.id) }).catch((err) => logDecision('lane-error', { repo: repo.id, error: `its stacked pull requests could not be looked after: ${message(err)}` }))
    if (st.owed.length) await pay(st)
    const due = dueOf(st, repo.id).filter((d) => (d.pull.chat ? repo.reviewChatPulls : repo.autoImplement))
    const next = (await firstOf(st, repo, queue)) || queue.next
    // Kept only by what follows: one that would start nothing now is stood back for by nobody.
    for (const of of Object.values(wants)) of.delete(repo.id)
    if (!due.length && !next) {
      const nothing = `nothing to build: ${whyNot(queue)}`
      if (repo.autoImplement && holds.get(repo.id)?.key !== nothing) logDecision('lane', { repo: repo.id, reason: why, decision: nothing, outcome: 'nothing' })
      return void holds.set(repo.id, { why: '', key: nothing, since: Date.now(), issue: 0 })
    }
    const issue = due[0]?.pull.issue || next.number
    if (isPaused(st, repo.id)) return hold(repo, 'builds are paused', issue)
    const reviews = due.filter((d) => d.kind === 'review')
    const work = due.filter((d) => d.kind !== 'review')
    // The gate asks GitHub and the plan, so only where a lane has something it could start.
    const free = (reviews.length && !runningIn(st, repo.id, 'review')) || ((work.length || next) && !runningIn(st, repo.id, 'dev'))
    const closed = free ? await gate(st, repo, repo.reviewChatPulls && !next && due.every((d) => d.pull.chat)) : ''
    if (closed) return hold(repo, closed, issue)
    const unread = await reviewNext(st, repo, reviews)
    const waits = await buildNext(st, repo, work, next)
    // One hold a repo: the builds' is what its queue waits for, and a pull request says its own (`held`).
    if (waits?.quiet) holds.set(repo.id, { why: waits.why, key: '', since: Date.now(), issue: waits.issue })
    else if (waits) hold(repo, waits.why, waits.issue)
    else if (unread) hold(repo, ...unread)
    if (st.owed.length) await pay(st)
  })

// ── for the owner ─────────────────────────────────────────────────────────────────────

/**
 * Stop the run `runId`: it ends `agent:stuck` with `text` as why, its chat the owner's.
 * One still being made ready stops as soon as it is. `{ ok }` or `{ ok: false, error }`.
 */
export function stopBuild(runId, text = 'Stopped by the owner') {
  return locked(async () => {
    const st = await load()
    const run = (await laneRuns()).find((r) => r.runId === runId)
    const cur = run && st.running.find((c) => c.id === run.lane?.claim)
    if (!cur || run.outcome !== 'running') return { ok: false, error: 'That build has already ended' }
    if (run.stop?.takeOver) return { ok: false, error: 'You have taken it over, and it is becoming your chat' }
    await stopLaneRun(run.runId, text)
    return { ok: true, issue: cur.issue, repo: cur.repo }
  })
}

/**
 * The owner's press (`POST /api/builds/take-over`), and nothing else's: the run `runId` becomes their
 * chat. It is kept on the run, so the runner's next pass promotes it and the lane ends it the same
 * after a restart, and from this moment its lane tools refuse it (`laneRunOf`). `{ ok, issue, repo,
 * workspaceId }`, a second press too, or `{ ok: false, status, error }`.
 */
export function takeOver(runId) {
  return locked(async () => {
    const run = (await laneRuns()).find((r) => r.runId === runId)
    if (!run?.lane) return { ok: false, status: 404, error: 'There is no such build run' }
    const done = { ok: true, issue: run.lane.issue, repo: run.lane.repo, workspaceId: run.workspaceId || '' }
    if (run.stop?.takeOver) return done
    const refuse = (error) => ({ ok: false, status: 409, error })
    const over = 'That run has already ended, so there is nothing to take over'
    const st = await load()
    if (run.outcome !== 'running' || !st.running.some((c) => c.id === run.lane.claim)) return refuse(over)
    if (run.stop) return refuse('It is being stopped already, and becomes your chat as it ends')
    const ws = run.workspaceId && (await workspaceById(run.workspaceId))
    if (!ws || ws.status === 'preparing') return refuse('Its chat is still being made ready; try again in a moment')
    return (await stopLaneRun(runId, 'Taken over by you', { takeOver: true })) ? done : refuse(over)
  })
}

/** Start no build, of one repo or with no `repo` of any, until it is turned off again. One that is going goes on. */
export function pauseLane({ repo = '', on }) {
  return locked(async () => {
    const st = await load()
    if (repo) st.paused.repos = [...new Set([...st.paused.repos.filter((id) => id !== repo), ...(on ? [repo] : [])])]
    else st.paused.all = Boolean(on)
    // A pause lets a merge GitHub refused be tried again after it.
    if (on) for (const p of st.pulls.filter((x) => !repo || x.repo === repo)) p.refused = null
    await save()
    logDecision(on ? 'lane-paused' : 'lane-resumed', { repo: repo || 'all' })
    if (!on) await lookAll('no longer paused')
    return st.paused
  })
}

/** The owner's press on the Builds page: a repo stopped by a deploy (lane-deploy.mjs) merges by itself again. False when it is not stopped. */
export function resumeMerging(repo) {
  return locked(async () => {
    const st = await load()
    const was = st.deploys.find((d) => d.repo === repo && d.stopped)
    if (!was) return false
    st.deploys = st.deploys.filter((d) => d !== was)
    await save()
    logDecision('lane', { repo, reason: 'you resumed merging', decision: 'approved pull requests are merged by themselves again' })
    return true
  })
}

/**
 * How far a run in hand has come, from its kind and its round (ui.md *Builds*): `unknown` when it
 * has ended and GitHub will not say what that came to.
 */
function runStage(st, cur) {
  if (cur.unread) return 'unknown'
  if (cur.kind === 'review') return reviewStage(pullOf(st, cur.repo, cur.issue))
  return cur.kind === 'build' ? 'building' : 'fixing'
}

/**
 * For the page: `running`, the runs going, the first begun first; `endings`, newest first, `onGithub` false until
 * its comment and label are there; `waiting`, `pulls` and `aside`, the open pull requests (`pullRows`);
 * `stacks` (`stackRows`) and `onTop`; `held`, each repo whose next build is not started and why; `paused`; `full`, no place
 * for another repo's build; `stopped`, each repo a deploy stopped merging by itself.
 */
export async function laneBuilds() {
  const st = await load()
  const row = (cur, run) => ({ repo: cur.repo, name: cur.name, issue: cur.issue, title: cur.title, kind: cur.kind, startedAt: cur.startedAt, runId: run?.runId || cur.runId, workspaceId: run?.workspaceId || cur.workspaceId, branch: run?.lane.branch || cur.branch, pr: run?.lane.pr || cur.pr, on: cur.under?.pr || 0, stopping: Boolean(run?.stop && !run.stop.takeOver), taking: Boolean(run?.stop?.takeOver), stage: runStage(st, cur), ended: Boolean(run) && run.outcome !== 'running' })
  return {
    running: await Promise.all(st.running.map(async (cur) => row(cur, await runOf(cur)))),
    endings: st.endings,
    ...pullRows(st),
    stacks: stackRows(st),
    onTop: await onTop(st),
    held: [...holds].filter(([, h]) => h.why).map(([repo, { why, since, issue }]) => ({ repo, issue, why, since })),
    paused: st.paused,
    stopped: st.deploys.filter((d) => d.stopped).map((d) => ({ repo: d.repo, name: d.name, at: d.stopped.at, jobs: d.stopped.jobs, pulls: d.pulls })),
    full: inLane(st, 'dev') >= (await maxRuns()),
  }
}

/** For each open pull request, what an issue it blocks goes on (`pr`) and why none can yet, '' when one can, and `not`, those GitHub said no to: `[{ repo, issue, pr, why, not: { issue: why } }]`. */
async function onTop(st) {
  const { lane } = await readSettings()
  const not = (repo) => Object.fromEntries([...notOnTop].filter(([k]) => k.startsWith(`${repo}#`)).map(([k, why]) => [k.slice(repo.length + 1), why]))
  return st.pulls.filter((p) => !p.chat).map((p) => ({ repo: p.repo, issue: p.issue, pr: topOn(st, p).pr, why: lineWhy(st, p, lane.stackMax), not: not(p.repo) }))
}

/** Done when nothing is under way (tests). */
export async function buildIdle() {
  let seen
  do {
    seen = queue
    await seen
  } while (seen !== queue)
}

/** Everything held in memory dropped, as a restart does (tests). */
export function forgetLane() {
  forgetBooks()
  forgetReviews()
  forgetClimb()
  forgetChatTroubles()
  forgetMerges()
  notOnTop.clear()
  holds.clear()
  unadopted.clear()
  unsettled.clear()
  for (const lane of Object.keys(wants)) {
    wants[lane].clear()
    freedAt[lane] = 0
  }
}

/** Called from `serve.mjs` and nowhere else, before the look starts: without it a look only logs what it would build. */
export function startLaneBuild() {
  if (timer) return
  onLook(consider)
  // Made as early as can be: what was said before it is nobody's. Unreadable, whoever needs it says so.
  loadPosts().catch((err) => logDecision('lane-error', { error: message(err) }))
  onConfirmedFail(fileFix)
  onFixes(fixesOf)
  setTimeout(tick, FIRST_MS).unref()
  timer = setInterval(tick, TICK_MS).unref()
}
