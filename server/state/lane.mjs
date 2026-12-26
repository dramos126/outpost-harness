/**
 * The look (docs/modules/lane.md, *The look*): Outpost's own timer, with no model, noticing
 * within about a minute that the issue queue of a repo with `autoImplement` on may have moved.
 * It starts no session, writes nothing to GitHub and turns no setting on: what it finds goes to
 * one handler (`onLook`). All it keeps is this process's and in memory, so a restart looks again.
 */
import { githubChanges, issueQueue } from '../integrations.mjs'
import { listRepos, repoById } from '../workspaces/catalogue.mjs'
import { logDecision } from './routines.mjs'

const TICK_MS = 60 * 1000
/** After the runner's first tick, which settles what ended while Outpost was down. */
const FIRST_MS = 30 * 1000
/** How long a queue is trusted while GitHub says nothing changed: not every change moves the list. */
const REREAD_MS = 10 * 60 * 1000
const MAX_BACKOFF_MS = 15 * 60 * 1000
/** A tick a few milliseconds early by the clock must not cost its wait another whole minute. */
const SLACK_MS = 5000
/** The `why` of a look nobody asked for: a decision it only repeats is not written again. */
const CHANGED = 'changed'
const DUE = 'ten minutes'
/** The most waiting issues one log line names. */
const NAMED = 5

/** Repo id → what is kept of it, dropped with its setting, its entry or its address. */
const states = new Map()
/** The looks under way, for `laneIdle`. */
const pending = new Set()
let handler = wouldBuild
let timer = null
let first = null
/** The catalogue not reading is said once, not every minute. */
let unread = false

const message = (err) => String(err?.message || err)
/** A repo the lane looks at: one whose issues it builds, or whose chats' pull requests it reviews. */
export const watched = (repo) => Boolean(repo?.autoImplement || repo?.reviewChatPulls)
/** The queue of a repo that builds no issues: nothing is read of them. */
const NO_ISSUES = { next: null, ready: [], held: [], others: [], unchecked: 0, moreReady: false, moreOpen: false }
const iso = (at) => (at ? new Date(at).toISOString() : '')

function stateOf(repo) {
  let state = states.get(repo.id)
  // Building turned on for one already looked at for its chats' reviews reads its queue at once.
  if (state?.url !== repo.url || state.builds !== repo.autoImplement) {
    state = { id: repo.id, url: repo.url, builds: repo.autoImplement, etag: '', lookedAt: 0, queueAt: 0, queue: null, why: '', asked: '', said: '', trouble: null, looking: null }
    states.set(repo.id, state)
  }
  return state
}

/** The catalogue's entry while this state is still its own, else null and the state is dropped. */
async function still(state) {
  const repo = await repoById(state.id)
  if (states.get(state.id) !== state) return null
  if (watched(repo) && repo.url === state.url) return repo
  states.delete(state.id)
  return null
}

/** Number → title of every issue the queue read, for the page: the one read carries them, so no row costs a call. */
const titlesOf = ({ ready, held, others }) => Object.fromEntries([...ready, ...held, ...others].map((i) => [i.number, i.title]))

/** The queue without its titles and bodies: the look carries no text a person wrote. */
function bare({ next, ready, held, others, ...rest }) {
  const cut = ({ title, body, ...issue }) => issue
  const entries = ready.map(cut)
  return { ...rest, next: next ? entries.find((e) => e.number === next.number) : null, ready: entries, held: held.map(cut), others: others.map(cut) }
}

export function whyNot({ ready, held, unchecked }) {
  const left = unchecked ? `; ${unchecked} not checked` : ''
  if (ready.length) {
    const named = ready.slice(0, NAMED).map((i) => `#${i.number} waits: ${i.waits.join('; ')}`)
    return `${named.join(' | ')}${ready.length > NAMED ? ` | and ${ready.length - NAMED} more` : ''}${left}`
  }
  return held.some((i) => i.ready) ? 'every agent:ready issue is held by another label' : `no open issue is labelled agent:ready${left}`
}

/** The handler until there is a build run: the decision, written down, and nothing started. */
function wouldBuild(repo, queue, why) {
  const state = states.get(repo.id)
  const decision = queue.next ? `would build #${queue.next.number}` : `nothing to build: ${whyNot(queue)}`
  if (decision === state?.said && (why === CHANGED || why === DUE)) return
  if (state) state.said = decision
  logDecision('lane', { repo: repo.id, reason: why, decision })
}

/** Backed off, doubling to the cap, and said at the first failure alone. The kept queue stays. */
function failed(state, err, at) {
  const error = message(err)
  const fails = (state.trouble?.fails || 0) + 1
  if (!state.trouble) logDecision('lane-error', { repo: state.id, error })
  state.trouble = { error, fails, since: state.trouble?.since || at, retryAt: at + Math.min(MAX_BACKOFF_MS, TICK_MS * 2 ** fails) }
}

async function once(state) {
  const at = Date.now()
  const asked = state.asked
  state.asked = ''
  let repo, queue, list, why
  try {
    if (!(await still(state))) return
    // The list before the queue, so a change made while the queue is read shows at the next look.
    list = await githubChanges(state.url, state.etag)
    why = asked || (!list.unchanged && CHANGED) || (at - state.queueAt >= REREAD_MS - SLACK_MS && DUE)
    if (why) queue = (await repoById(state.id))?.autoImplement ? await issueQueue(state.url) : NO_ISSUES
    repo = await still(state)
    if (!repo) return
  } catch (err) {
    if (states.get(state.id) !== state) return
    state.asked ||= asked
    return failed(state, err, at)
  }
  if (state.trouble) logDecision('lane-back', { repo: state.id })
  state.trouble = null
  state.lookedAt = at
  if (!why) return
  // The ETag is kept only with its queue: kept before, a failed read would lose the change.
  Object.assign(state, { etag: list.etag, queueAt: at, queue: bare(queue), titles: titlesOf(queue), why })
  try {
    await handler(repo, state.queue, why)
  } catch (err) {
    logDecision('lane-error', { repo: state.id, error: `what to do with the look failed: ${message(err)}` })
  }
}

function track(job) {
  pending.add(job)
  job.finally(() => pending.delete(job))
  return job
}

/**
 * One look at a time for a repo. What is asked during one is answered by one more after it, and
 * what is asked while a repo is backed off waits for its retry.
 */
function look(state) {
  if (state.looking) return state.looking
  if (state.trouble && Date.now() < state.trouble.retryAt - SLACK_MS) return Promise.resolve()
  state.looking = track(
    (async () => {
      try {
        do await once(state)
        while (state.asked && !state.trouble && states.get(state.id) === state)
      } finally {
        state.looking = null
      }
    })()
  )
  return state.looking
}

/** Look at every repo `watched`; with none, nothing is asked of GitHub. */
export async function tick() {
  let on
  try {
    on = (await listRepos()).filter(watched)
  } catch (err) {
    if (!unread) logDecision('lane-error', { error: message(err) })
    unread = true
    return
  }
  unread = false
  for (const [id, state] of states) if (!on.some((r) => r.id === id && r.url === state.url)) states.delete(id)
  await Promise.all(on.map((repo) => look(stateOf(repo))))
}

/**
 * Read a repo's queue now, changed or not: a run settled, the owner pressed a button. `why` is
 * handed to the handler and logged. Returns at once and never throws; a repo with the setting
 * off is left alone.
 */
export function lookNow(repoId, why) {
  track(
    (async () => {
      const repo = await repoById(repoId)
      if (!watched(repo)) return void states.delete(repoId)
      const state = stateOf(repo)
      state.asked = String(why || 'asked')
      await look(state)
    })().catch((err) => logDecision('lane-error', { repo: repoId, error: message(err) }))
  )
}

/**
 * The one handler of what a look found: `fn(repo, queue, why)`, `queue` being `issueQueue`'s
 * without titles and bodies. A repo's next look waits for it. With no `fn`, the decision is logged.
 */
export function onLook(fn) {
  handler = fn || wouldBuild
}

/**
 * For the page, one entry per repo `watched`. `queue` null is not read yet, never empty; with
 * `trouble` it is the last one read. `reviewsOnly`: its issues are not built, so its queue says nothing of them.
 */
export async function laneStatus() {
  const on = (await listRepos()).filter(watched)
  return on.map((repo) => {
    const kept = states.get(repo.id)
    const state = kept?.url === repo.url ? kept : null
    const trouble = state?.trouble
    return {
      repo: repo.id,
      name: repo.name,
      ...(repo.autoImplement ? {} : { reviewsOnly: true }),
      looking: !!state?.looking,
      lookedAt: iso(state?.lookedAt),
      queueAt: iso(state?.queueAt),
      why: state?.why || '',
      queue: state?.queue || null,
      trouble: trouble ? { error: trouble.error, since: iso(trouble.since), retryAt: iso(trouble.retryAt) } : null,
    }
  })
}

/** The titles of the issues in a repo's kept queue, by number: the page's, and no handler's. */
export function laneTitles(repoId) {
  return states.get(repoId)?.titles || {}
}

/** Done when no look is under way (tests). */
export async function laneIdle() {
  while (pending.size) await Promise.all(pending)
}

/** Called from `serve.mjs` and nowhere else, as the routine runner is: one process owns the timer. */
export function startLane() {
  if (timer) return
  first = setTimeout(tick, FIRST_MS).unref()
  timer = setInterval(tick, TICK_MS).unref()
}

export function stopLane() {
  clearTimeout(first)
  clearInterval(timer)
  timer = null
  states.clear()
}
