/**
 * The one place the server merges a pull request by itself (docs/modules/lane-review.md, *Merged by
 * itself*): a repo with `autoMerge` on, the lane's own pull requests, with `autoMergeChats` those its
 * chats opened too, and no session's tool. Each minute, one stack at a time: all of it is asked of the
 * books, GitHub, git and Jenkins, and what nothing keeps is merged at once. The owner is told after it.
 * A chat's is never in a stack and nothing is pushed to its branch.
 *
 * Kept on a pull request: `ripe`, since when its stack has been waited for with something of it going;
 * `merging`, on each of a merge sent and not yet seen through; `refused`, the head GitHub would not merge. A merge is written down before it is sent, so after a restart GitHub is
 * asked what became of it before anything is sent again. The next one then waits for its deploy
 * (lane-deploy.mjs).
 */
import { githubIssueComment, githubMergeCommits, githubMergePull, githubOwnerSaid, githubPull, githubPullBase } from '../integrations.mjs'
import { notify } from '../notify/index.mjs'
import { prBuildRefusal, prPassOn } from '../pr-builds.mjs'
import { listRepos, repoById } from '../workspaces/catalogue.mjs'
import { hasAny, ownChange, toLand, trunkOf } from '../workspaces/stack.mjs'
import { mergeRefusal } from '../workspaces/standard.mjs'
import { lookNow } from './lane.mjs'
import { asDev, busy, givenUp, goingOn, labelled, message, runningIn, save } from './lane-books.mjs'
import { STOPPED, chatHolds, hearChat, mergesChats } from './lane-chat.mjs'
import { checksOf } from './lane-checks.mjs'
import { deployOn, noteDeploy } from './lane-deploy.mjs'
import { DEV } from './lane-run.mjs'
import { behind, leave, lowerOf, rulesOf, stackOf, unsettled, uppersOf } from './lane-stack.mjs'
import { refusedComment } from './lane-words.mjs'
import { logDecision } from './routines.mjs'

/** How long a stack with something of it still being built, fixed or reviewed is waited for. */
export const QUIET_MS = 2 * 60 * 60 * 1000
/** How long a merge with no answer, or one GitHub has not written on all it took, is given. */
const ANSWER_MS = 2 * 60 * 1000
/** How long an answer of "not yet" is kept before GitHub is asked again, while the books say the same. */
const AGAIN_MS = 5 * 60 * 1000
/** Asks in a row while GitHub has not caught up with the base a pull request was just given. */
const ASKS = 3
const ASK_AGAIN_MS = 2000
const BUSY = 'its stack is still being built, fixed or reviewed'

/** `repo#issue` → `{ why, key, at }`: what a stack waits for, said once. In memory. */
const waits = new Map()

/** What is held in memory dropped, as a restart does (tests). */
export const forgetMerges = () => waits.clear()

const at = (p) => `${p.repo}#${p.issue}`
/** Whether the server merges a repo's approved pull requests at all: nothing is merged of one the lane leaves alone. */
export const mergesByItself = (repo) => Boolean(repo?.autoMerge && repo.autoImplement && repo.prJob)
/** Whether it merges this one of the repo's: a chat's by its own setting, which needs no issue built. */
export const merges = (repo, p) => (p.chat ? mergesChats(repo) : mergesByItself(repo))
/** Why a chat's has not been merged, as last found, or '': for the Builds page. */
export const heldWhy = (p) => waits.get(at(p))?.why || ''
const pausedIn = (st, repo) => st.paused.all || st.paused.repos.includes(repo)
/** What the books say of one, so that a change to any of it is asked about at once. */
const booked = (p) => [p.issue, p.head, p.approved, p.since, p.stage, p.pr.draft, p.base, p.stopped?.at].join(':')

function waiting(p, why, key = '') {
  if (waits.get(at(p))?.why !== why) logDecision('lane', { repo: p.repo, issue: p.issue, reason: why, decision: `#${p.pr.number} is not merged yet` })
  waits.set(at(p), { why, key, at: Date.now() })
}

/** The first of the changed files the owner's list holds, a folder holding all under it, or ''. */
export const heldPath = (paths, hold = []) => paths.find((f) => hold.some((h) => f === h || f.startsWith(`${h}/`))) || ''

/** Why, by the files `land` (`toLand`) says are changed, only the owner merges it, or ''; `it` names what changes them. */
function keptFor(repo, land, it = 'it') {
  // A file's name is the pull request's to choose, and these words go on GitHub.
  const file = (f) => `\`${f.replace(/[`\r\n]/g, "'")}\``
  if (land.config) return `${it} changes ${file('.outpost/standard.json')}, which only you merge`
  const held = heldPath(land.paths, repo.autoMergeHold)
  return held ? `${it} changes ${file(held)}, which always waits for you` : ''
}

/** The same of `head`, asked at its hand-over. Throws when the files could not be read. */
export async function keptByFiles(repo, head, it) {
  return keptFor(repo, await toLand(repo, { app: DEV, head, trunk: await trunkOf(repo) }), it)
}

/** Why, as the books have it, one is not to be merged, or ''. */
function notYet(st, p) {
  if (p.chat && p.stopped?.head === p.head) return STOPPED
  if (busy(st, p)) return 'something of it is still going'
  if (p.pr.draft) return 'it is a draft'
  if (p.kept || p.lift || p.lifting || (lowerOf(st, p) && behind(st, p))) return 'it is being brought up to date'
  if (p.refused?.head === p.head) return `GitHub would not merge it${p.chat ? `: ${p.refused.why}` : ''}`
  return unsettled(st, p)
}

/** Whether something of a stack is still being built, fixed or reviewed: an issue being built on top of it counts. */
function moving(st, repo, stack) {
  const run = runningIn(st, repo, 'dev')
  if (run?.under && stack.some((p) => p.pr.number === run.under.pr)) return true
  return stack.some((p) => goingOn(st, p) || p.words?.length || (p.stage !== 'stuck' && (p.stage !== 'waiting' || p.clash || p.kept || p.lift || behind(st, p))))
}

/** Whether a stack is waited for because something of it is going: two hours at most, kept on its bottom one (`ripe`), so no run counts them afresh. */
async function unquiet(st, repo, stack, bottom) {
  const since = moving(st, repo, stack) ? bottom.ripe || Date.now() : 0
  if ((bottom.ripe || 0) !== since) {
    bottom.ripe = since
    await save()
  }
  return Boolean(since) && Date.now() - since < QUIET_MS
}

/** A head with no status of the repo standard is not judged here: it was not the lane that pushed it. */
const unjudged = async () => {
  throw new Error('Outpost posted none as that commit was pushed')
}

/**
 * Everything a merge rests on, asked now: `{ why }`, '' when nothing keeps it; `has`, whether it was tested
 * with all of `trunk`; `said`, the owner's words nobody has answered; `wait`, that `why` is over by itself.
 * Throws when any of it could not be read, or GitHub has not worked it out yet: it is asked again.
 */
async function notNow(p, repo, trunk) {
  if (p.chat) {
    // Asked first: it costs GitHub nothing.
    const held = await chatHolds(p)
    if (held) return { why: held, wait: true }
  }
  // Read by the look too, but up to ten minutes apart: closed or to be built anew, it is not wanted.
  else if (givenUp(await labelled(p.url, p.issue))) return { why: 'its issue is closed, or to be built again' }
  const pr = await githubPull(p.url, { number: p.pr.number })
  if (pr.state !== 'open') return { why: `it is ${pr.state}` }
  if (pr.headSha !== p.approved) return { why: 'its head is not the one approved' }
  if (pr.base !== p.base) return { why: `it goes into ${pr.base} now` }
  if (pr.draft) return { why: 'it is a draft' }
  const { said, unsure } = p.chat ? await hearChat(p, p.approved) : await githubOwnerSaid(p.url, p.pr.number, p.since)
  if (p.chat && p.stopped?.head === p.approved) {
    await save()
    return { why: STOPPED }
  }
  if (!p.chat && said.length) return { why: 'what you said on it is not answered', said }
  if (unsure.length) return { why: 'something said on it under your account cannot be told from your own words' }
  if (pr.mergeable === false) return { why: 'it does not merge cleanly' }
  if (pr.mergeable !== true) throw new Error('GitHub has not said yet whether it merges cleanly')
  const land = await toLand(repo, { app: DEV, head: p.approved, trunk })
  const kept = keptFor(repo, land)
  if (kept) return { why: kept }
  const sought = { url: p.url, sha: p.approved, branch: p.branch, base: await rulesOf(p, repo) }
  const passed = async (apart) => {
    const got = await checksOf(repo, { ...sought, apart })
    if (got.state === 'unread') throw new Error(`its checks could not be read: ${got.why}`)
    return got
  }
  const checks = await passed(false)
  const red = checks.state === 'green' ? '' : `its checks are not all passed: ${checks.why}`
  // A chat's job that is over without a pass still goes on, where all else passed: main may have moved since.
  if (red && (!p.chat || checks.own?.on || (await passed(true)).state !== 'green')) return { why: red }
  // With the job's build all that is red, its refusal would say only that.
  const no = (await mergeRefusal(p.url, pr, '', unjudged)) || (red ? '' : await prBuildRefusal(repo, pr))
  if (no) return { why: no }
  if (!p.chat) return { why: '', has: land.has }
  // Nothing is pushed to a chat's branch, so its job runs again instead. Asked last: it can start one.
  const why = (await prPassOn(repo, p.approved)) || ''
  return red || why ? { why: red || why } : { why: '', has: true }
}

/** The same, the owner's words it found kept to be built on, as the look would. */
async function asked(st, p, repo, trunk) {
  const got = await notNow(p, repo, trunk)
  if (got.said) {
    p.words = got.said
    await save()
    lookNow(p.repo, `you said something on #${p.pr.number}`)
  }
  return got
}

/** `trunk` moved since it was tested: brought in by `climb`, as a change from below is, and tested again before anything. */
async function bringIn(p, repo, trunk) {
  const own = await ownChange(repo, { app: DEV, base: trunk, head: p.approved })
  Object.assign(p, { lift: true, turned: false, own, ownOf: p.approved })
  await save()
  logDecision('lane', { repo: p.repo, issue: p.issue, reason: `#${p.pr.number} has not all of ${trunk}`, decision: `${trunk} is merged into it and tested, before it is merged` })
  lookNow(p.repo, `${trunk} moved under #${p.pr.number}`)
}

/** The longest line from `p` up in which every one may be merged: one that may not, or cannot be read, holds what is above it. */
async function highest(st, p, repo, trunk) {
  let best = []
  for (const up of uppersOf(st, p).sort((a, b) => a.issue - b.issue)) {
    if (notYet(st, up)) continue
    try {
      const got = await asked(st, up, repo, trunk)
      if (got.why || !got.has) {
        waiting(up, got.why || `it has not all of ${trunk}`)
        continue
      }
      const line = await highest(st, up, repo, trunk)
      if (line.length > best.length) best = line
    } catch (err) {
      waiting(up, `it could not be read: ${message(err)}`)
    }
  }
  return [p, ...best]
}

/** Whether a stack may land in one merge: only a merge commit leaves main with the commits of those below. */
const takesMergeCommits = async (url) => (await asDev(() => githubMergeCommits(url))) === true

// ── the merge ─────────────────────────────────────────────────────────────────────────

/** GitHub answered, and with a no: nothing was merged. Anything else may have gone through. */
const saidNo = (err) => err.status >= 400 && err.status < 500
/** A no that is over by itself. */
const passing = (err) => err.status === 409 || err.status === 429 || /was modified|rate limit/i.test(message(err))

const pause = () => new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS))

/**
 * Whether GitHub says `top` merges into the base it was just given, which it works out anew. Sent before
 * it says so, the answer may be a no that does not read as one that passes, and the head is given up.
 */
async function mergesInto(top) {
  for (let i = 1; ; i++) {
    if ((await githubPull(top.url, { number: top.pr.number })).mergeable === true) return true
    if (i >= ASKS) return false
    await pause()
  }
}

/** The bases a merge that did not happen gave them, given back. */
async function undo(run) {
  for (const p of run) {
    const pr = await githubPull(p.url, { number: p.pr.number })
    if (pr.state !== 'open' || pr.base === p.merging.base) continue
    await asDev(() => githubPullBase(p.url, p.pr.number, p.merging.base)).catch((err) => {
      // A branch gone meanwhile: the look finds where it goes.
      if (err.status !== 422) throw err
      logDecision('lane-error', { repo: p.repo, issue: p.issue, error: `#${p.pr.number} could not be pointed back at ${p.merging.base}: ${message(err)}` })
    })
  }
  for (const p of run) p.merging = null
  await save()
}

/**
 * The run as one merge of its top into `trunk`: those above the bottom are pointed there first, so that
 * GitHub counts each as merged once its commits arrive. Written down before anything is sent. `key`,
 * what the books say of its stack: with nothing merged, it is not tried again at once while they say the same.
 */
async function merge(st, run, trunk, key) {
  const top = run.at(-1)
  const sent = Date.now()
  for (const [n, p] of run.entries()) p.merging = { at: sent, n, top: top.issue, base: p.base, head: p.approved }
  await save()
  let unsent = false
  try {
    await asDev(async () => {
      for (const p of run.slice(1)) await githubPullBase(p.url, p.pr.number, trunk)
      unsent = run.length > 1 && !(await mergesInto(top))
      // Sent once: "Base branch was modified" is a push to `trunk` too, and sending again would land what was not tested.
      if (!unsent) await githubMergePull(top.url, top.pr.number, { method: run.length > 1 ? 'merge' : '', sha: top.approved })
    })
  } catch (err) {
    if (!saidNo(err)) return void logDecision('lane-error', { repo: top.repo, issue: top.issue, error: `whether #${top.pr.number} was merged is not known, and GitHub is asked before another try: ${message(err)}` })
    logDecision('lane-error', { repo: top.repo, issue: top.issue, error: `#${top.pr.number} was not merged: ${message(err)}` })
    const passes = passing(err)
    if (passes) waiting(run[0], `GitHub did not merge it: ${message(err)}`, key)
    await undo(run)
    if (passes) return
    top.refused = { head: top.head, why: message(err) }
    await save()
    if (!top.chat) await asDev(() => githubIssueComment(top.url, top.pr.number, refusedComment({ why: message(err) }))).catch((e) => logDecision('lane-error', { repo: top.repo, issue: top.issue, error: `that it was not merged could not be said on #${top.pr.number}: ${message(e)}` }))
    await notify({ event: 'auto-merge', label: top.name, issue: top.issue, title: top.title, pr: top.pr.number, url: top.pr.url, refused: message(err) })
    return
  }
  // Nothing was sent: the bases go back, and it is tried again as after a no that passes.
  if (unsent) {
    waiting(run[0], `GitHub has not said that #${top.pr.number} merges into ${trunk}`, key)
    return undo(run)
  }
  logDecision('lane', { repo: top.repo, issue: top.issue, reason: run.map((p) => `#${p.pr.number}`).join(', '), decision: `merged into ${trunk}` })
  await seeThrough(st, top.repo)
}

/**
 * What became of the merge a repo has under way, by GitHub's word on its top: merged, each is let go
 * and its issue closed where git says the main branch has its changes; still open, after a while for an
 * answer that was on its way, nothing was merged and the bases are given back. Throws while unread.
 */
async function seeThrough(st, repoId) {
  // The top last, so that a failure part way leaves the one the others are judged by.
  const run = st.pulls.filter((p) => p.repo === repoId && p.merging).sort((a, b) => a.merging.n - b.merging.n)
  if (!run.length) return false
  const recipe = await repoById(repoId)
  const top = run.find((p) => p.issue === p.merging.top)
  const late = Date.now() - run[0].merging.at >= ANSWER_MS
  const pr = top && recipe ? await githubPull(top.url, { number: top.pr.number }) : null
  if (pr?.state !== 'merged') {
    if (pr?.state === 'open' && !late) return false
    await undo(run)
    return true
  }
  const trunk = await trunkOf(recipe)
  const got = []
  for (const p of run) {
    const its = p === top ? pr : await githubPull(p.url, { number: p.pr.number })
    // GitHub marks those below a moment after: given that, and then git's word alone counts.
    if (its.state !== 'merged' && !late) return false
    got.push([p, its, its.state === 'merged' || (await hasAny(recipe, { app: DEV, branch: trunk, commits: [p.merging.head] }))])
  }
  // Those that rode inside one too: the owner is told all that went in.
  const went = got.filter(([, , gone]) => gone).flatMap(([p]) => [...(p.inside || []).map((x) => x.pr), p.pr])
  noteDeploy(st, recipe, { sha: pr.mergeSha, branch: trunk, pulls: went.map(({ number, url }) => ({ number, url })), at: run[0].merging.at })
  for (const [p, its, gone] of got) {
    if (gone) await leave(st, p, 'merged', its)
    else p.merging = null
  }
  await save()
  // After the save: a crash here loses the telling, and never tells it twice.
  await notify({ event: 'auto-merge', label: top.name, title: top.title, pr: top.pr.number, url: top.pr.url, trunk, merged: went.map((x) => x.number) })
  return true
}

// ── each minute ───────────────────────────────────────────────────────────────────────

/** One stack, by its bottom one: brought up to date or merged now, as far up as nothing keeps it. True when a merge was sent. */
async function turn(st, repo, trunk, bottom) {
  const no = notYet(st, bottom)
  // The page says why an approved one of a chat's stays.
  if (no && bottom.chat && bottom.stage === 'waiting') waiting(bottom, no)
  if (!no && bottom.chat && bottom.base !== trunk) waiting(bottom, `it goes into ${bottom.base}, not ${trunk}`)
  if (no || bottom.base !== trunk) return false
  const stack = stackOf(st, bottom)
  const key = stack.map(booked).join(' ')
  const before = waits.get(at(bottom))
  if (before?.key === key && Date.now() - before.at < AGAIN_MS) return false
  if (await unquiet(st, repo.id, stack, bottom)) return void waiting(bottom, BUSY) || false
  const got = await asked(st, bottom, repo, trunk)
  // Its chat's hold is asked again each minute, and ends with no change in the books.
  if (got.why) return void waiting(bottom, got.why, got.wait ? '' : key) || false
  if (!got.has) {
    await bringIn(bottom, repo, trunk)
    return false
  }
  let run = await highest(st, bottom, repo, trunk)
  if (run.length > 1 && !(await takesMergeCommits(bottom.url))) run = [bottom]
  // The reading of those above took its time, and what was read of the first is old by now: `trunk` may
  // have moved, or a word of the owner come. Seen on any of them, the bottom one brings it in for all.
  if (stack.length > 1) {
    for (const p of run) {
      const now = await asked(st, p, repo, trunk)
      if (now.why) return void waiting(p, now.why) || false
      if (!now.has) {
        await bringIn(bottom, repo, trunk)
        return false
      }
    }
  }
  waits.delete(at(bottom))
  await merge(st, run, trunk, key)
  return true
}

/** Every minute: see merges through, then each repo's stacks, one merge at a time. True when GitHub is owed something. */
export async function mergeApproved(st) {
  const owed = st.owed.length
  const failed = (p, err) => waiting(p, `it could not be read: ${message(err)}`)
  for (const repo of new Set(st.pulls.filter((p) => p.merging).map((p) => p.repo))) {
    await seeThrough(st, repo).catch((err) => failed(st.pulls.find((p) => p.repo === repo && p.merging), err))
  }
  for (const repo of await listRepos()) {
    const mine = st.pulls.filter((p) => p.repo === repo.id)
    const ours = pausedIn(st, repo.id) ? [] : mine.filter((p) => merges(repo, p))
    for (const p of mine.filter((x) => x.chat && !ours.includes(x))) waits.delete(at(p))
    if (mine.some((p) => p.merging) || deployOn(st, repo.id)) continue
    let trunk
    for (const p of ours.filter((x) => !lowerOf(st, x))) {
      try {
        trunk ||= await trunkOf(repo)
        if (await turn(st, repo, trunk, p)) break
      } catch (err) {
        failed(p, err)
        // A merge written down and not seen through: no other of this repo is sent until it is (`seeThrough`).
        if (mine.some((x) => x.merging)) break
      }
    }
  }
  return st.owed.length > owed
}
