/**
 * Keeping a stack true (docs/modules/lane-review.md, *A stack*): each look, bottom first, a pull request
 * whose lower one was merged is pointed at where that went, a change below is merged into it, and one
 * whose lower one is gone stops and is told. Asked of the books, git and GitHub as they are now, so a
 * restart at any step goes on from what is there. One that stands on none is asked whether it still
 * merges with the branch it goes into. No model, no force push, and no merge of a pull request.
 */
import { githubClosedWithBranch, githubIssue, githubMergeCommits, githubPull, githubPullBase, githubPullFrom, githubReopen } from '../integrations.mjs'
import { repoById } from '../workspaces/catalogue.mjs'
import { workspaceManifests } from '../workspaces/index.mjs'
import { conflictsWith, mergeUp, ownChange, trunkOf } from '../workspaces/stack.mjs'
import { appLogin } from '../github-apps.mjs'
import { asDev, busy, givenUp, goingOn, labelled, message, owe, pullOf, save } from './lane-books.mjs'
import { checksOf } from './lane-checks.mjs'
import { ROUNDS, readAgain, stuck } from './lane-review.mjs'
import { DEV } from './lane-run.mjs'
import { HOPS, behind, belowOf, land, lowerOf, moved, rulesOf, unsettled } from './lane-stack.mjs'
import { belowComment } from './lane-words.mjs'
import { logDecision } from './routines.mjs'
import { fixFor } from './walk-fix.mjs'

/** `repo#issue` → what kept it from being looked after, said once. */
const troubles = new Map()

/** What is held in memory dropped, as a restart does (tests). */
export const forgetClimb = () => troubles.clear()

/** The chat of a person's that has its branch checked out, by name, or '': a push would leave that chat behind. */
export async function chatOn(p) {
  const at = (m) => m.repos?.some((r) => r.id === p.repo && r.branch === p.branch)
  return (await workspaceManifests()).find((m) => at(m) && (!m.routine || m.routine.promoted))?.name || ''
}

// ── what one may be built on ──────────────────────────────────────────────────────────

/** Why no issue may be built on top of it right now, asked of GitHub, or ''. The books have said yes (`carryWhy`). Throws when it could not be read. */
export async function refusesOnTop(p) {
  const pr = `PR #${p.pr.number}`
  if (await fixFor(p.url, p.issue)) return `#${p.issue} is one of Outpost's own docs fixes, which nothing is stacked on`
  // GitHub says it only to who may write there: the owner's token may not be, the app's is.
  const allowed = (await githubMergeCommits(p.url)) ?? (await asDev(() => githubMergeCommits(p.url)))
  if (allowed === null) return 'whether this repo takes merge commits could not be read, so nothing is stacked yet'
  if (!allowed) return `this repo allows only squash or rebase merges, so nothing is stacked on it: it waits for ${pr} to be merged`
  const now = await githubPull(p.url, { number: p.pr.number })
  if (now.state !== 'open' || now.headSha !== p.approved || now.base !== p.base) return `${pr} has changed since it was approved`
  const recipe = await repoById(p.repo)
  const checks = await checksOf(recipe, { url: p.url, sha: p.approved, branch: p.branch, base: await rulesOf(p, recipe), alone: p.alone })
  return checks.state === 'green' ? '' : `the checks of ${pr} are not all passed now: ${checks.why}`
}

/**
 * What its approval was of, taken down while what the review compared it with is still known: before its
 * base is another. Without it (`moved`) the approval falls.
 */
export async function noteOwn(p, recipe) {
  if (!p.approved || p.ownOf === p.approved) return
  const from = p.on?.head === p.approved ? p.on.lower : ''
  if (from || p.under) Object.assign(p, { own: await ownChange(recipe, { app: DEV, base: p.base, from, head: p.approved }), ownOf: p.approved })
}

// ── where one goes into ───────────────────────────────────────────────────────────────

/** Whether the owner has said to go on without the one that is gone: their words since, or `agent:review` put on. */
const goesOn = (p) => p.stage === 'review' || Boolean(p.words?.some((w) => Date.parse(w.at) > p.broken.at))

/** Its lower one is gone, not merged. Said once; true when the owner has since said to go on, and it goes to `trunk` with that one's changes in it. */
async function broken(st, p, lower, trunk) {
  if (p.broken?.pr === lower.number) {
    if (!goesOn(p)) return false
    if (!(await retarget(st, p, trunk, trunk))) return false
    // It has the closed one's changes in it now, which no approval of its own was of.
    Object.assign(p, { approved: '', kept: '', ownOf: '' })
    return true
  }
  const how = lower.state === 'closed' ? 'closed' : 'again'
  p.broken = { pr: lower.number, issue: lower.issue, how, at: Date.now() }
  logDecision('lane', { repo: p.repo, issue: p.issue, reason: `#${lower.number}, which #${p.pr.number} stands on, is ${how === 'closed' ? 'closed unmerged' : 'to be built again'}`, decision: 'stopped' })
  // One already the owner's has its own way on said on it.
  if (p.stage === 'stuck') return false
  const because = `#${lower.number}, which this one is built on, ${how === 'closed' ? 'was closed without being merged' : 'is being built again from the start'}.`
  await stuck(st, p, { why: 'below', because, comment: belowComment({ because, how, lower, issue: p.issue, pr: p.pr, trunk }) })
  return false
}

/**
 * Point it at `to`, unless GitHub has it merged or closed by now: given another base then, a merged one is
 * said to have gone where it did not. False then, and the next look lets it go.
 */
async function retarget(st, p, to, trunk) {
  await noteOwn(p, await repoById(p.repo))
  if ((await githubPull(p.url, { number: p.pr.number })).state !== 'open') return false
  await asDev(() => githubPullBase(p.url, p.pr.number, to))
  logDecision('lane', { repo: p.repo, issue: p.issue, reason: `#${p.pr.number} went into ${p.base}`, decision: `pointed at ${to}` })
  moved(st, p, to, trunk)
  return true
}

/** One whose lower pull request is not in the books: GitHub says what became of that. True when it has somewhere to go and is still open. */
async function place(st, p, trunk) {
  let to = p.base
  for (let i = 0; i < HOPS; i++) {
    const lower = await githubPullFrom(p.url, to)
    if (!lower) {
      // A branch no pull request goes out from is one of the repo's own, which is where this ends.
      if (to !== p.base) return retarget(st, p, to, trunk)
      p.root = to
      return true
    }
    if (lower.state === 'merged') {
      to = lower.base
      if (to !== trunk && !st.pulls.some((x) => x.repo === p.repo && x.branch === to)) continue
      return retarget(st, p, to, trunk)
    }
    if (!p.under && lower.author.toLowerCase() !== (await appLogin(DEV)).toLowerCase()) {
      p.root = p.base
      return true
    }
    // Open, and the lane's: gone where its issue is given up, or built again already; else it is still to be read.
    const again = pullOf(st, p.repo, lower.issue) || goingOn(st, { repo: p.repo, issue: lower.issue })?.kind === 'build'
    const said = p.broken?.pr === lower.number && goesOn(p)
    if (lower.state === 'open' && lower.issue && !again && !said && !givenUp(await labelled(p.url, lower.issue))) {
      readAgain(p.repo)
      throw new Error(`#${lower.number}, which it stands on, has not been read yet`)
    }
    return broken(st, p, lower, trunk)
  }
  throw new Error('its base leads down through more merged branches than are followed')
}

/**
 * One GitHub closed by itself: its lower one was merged and that branch deleted in a way that does not
 * retarget what stands on it (`git push --delete`). True when it is open again. One the owner closed, or
 * GitHub will not open, is left closed. The lane leaves the branch put back: GitHub says nowhere whether it is
 * in use. If it is still written down, the hourly look deletes it once no open pull request uses it
 * (docs/modules/workspaces-git.md, *A landed branch*).
 */
export async function reopened(p, pr) {
  if (!p.under || pr.base !== p.base) return false
  const lower = await githubPullFrom(p.url, p.base)
  if (lower?.state !== 'merged' || !(await githubClosedWithBranch(p.url, p.pr.number, lower.number))) return false
  try {
    await asDev(() => githubReopen(p.url, p.pr.number, { branch: p.base, sha: lower.sha }))
  } catch (err) {
    // A no is an answer; anything else is asked again.
    if (!(err.status === 422 || err.status === 404)) throw err
    logDecision('lane-error', { repo: p.repo, issue: p.issue, error: `GitHub closed #${p.pr.number} with the branch of #${lower.number}, and would not open it again: ${message(err)}` })
    return false
  }
  logDecision('lane', { repo: p.repo, issue: p.issue, reason: `GitHub closed #${p.pr.number} as the branch of #${lower.number} was deleted`, decision: 'opened again' })
  return true
}

// ── bringing a change up ──────────────────────────────────────────────────────────────

/** Stopped for its lower one, which is back: it goes on from where it was. */
function back(st, p) {
  Object.assign(p, { stage: 'review', why: '', ci: null, kept: p.approved && p.approved === p.head ? p.approved : p.kept || '', approved: '' })
  const { repo, name, url, issue, title, pr } = p
  st.owed.push({ id: `${pr.number}-back-${Date.now().toString(36)}`, at: Date.now(), repo, name, url, issue, title, pr, on: pr.number, verdict: 'built', told: true, commentedAt: 'nothing to say' })
}

/** Merge what it stands on into it, once that is settled. A conflict is written down, for a build run (`carry`). */
async function raise(st, p, recipe) {
  const lower = lowerOf(st, p)
  if (!['review', 'waiting'].includes(p.stage) || p.words?.length || !behind(st, p) || (lower && unsettled(st, lower)) || belowOf(st, p).loops) return
  const r = await mergeUp(recipe, { app: DEV, branch: p.branch, head: p.head, base: p.base })
  // Pushed to since the books read it: the next look has it.
  if (lower && r.lower !== lower.head) return
  const judged = p.approved || p.kept
  const alike = Boolean(judged && r.own && p.own && p.ownOf === judged && r.own === p.own)
  if (r.state === 'in') {
    // Only a base that changed can make another change of the same commits.
    if (p.turned && judged && !alike) Object.assign(p, { stage: 'review', ci: null, approved: '', kept: '' })
    return void Object.assign(p, { on: { base: p.base, lower: r.lower, head: p.head }, lift: false, turned: false, clash: null, clashes: 0 })
  }
  if (r.state !== 'merged') {
    const what = `${p.base} into it ${r.state === 'conflict' ? `conflicts in ${r.files.join(', ')}` : 'breaks the repo standard'}`
    if ((p.clashes || 0) >= ROUNDS) return stuck(st, p, { why: 'carry', because: `What it stands on changed, and ${ROUNDS} builds in a row did not bring that into it: merging ${what}.`, text: r.why || '' })
    if (p.clash?.lower !== r.lower) logDecision('lane', { repo: p.repo, issue: p.issue, reason: `merging ${what}`, decision: 'a build resolves it' })
    p.clash = { lower: r.lower, what: `merging ${what}`, why: r.why || '' }
    return
  }
  const chat = await chatOn(p)
  if (chat) return void (p.lifts = `what it stands on has changed, and the chat "${chat}" has ${p.branch} checked out. Delete that chat, and it goes on`)
  p.lifting = { to: r.commit, lower: r.lower, base: p.base, same: alike }
  await save()
  const statusError = await r.push()
  land(p)
  logDecision('lane', { repo: p.repo, issue: p.issue, reason: `${p.base} changed under #${p.pr.number}`, decision: `merged up${judged ? (alike ? ', its approval kept' : ', to be reviewed again') : ''}${statusError ? `; its status was not posted: ${statusError}` : ''}` })
}

/**
 * One that goes straight into the main branch, or another of the repo's own: that moves under it as
 * others are merged, and a conflict is written down for a build run (`carry`), as one from below is. While
 * it merges cleanly nothing is pushed: each merge would else have every open one checked again.
 */
async function meets(st, p, recipe) {
  if (!['review', 'waiting'].includes(p.stage) || p.words?.length) return
  const known = p.met?.head === p.head && p.met.base === p.base ? p.met.lower : ''
  const { lower, files } = await conflictsWith(recipe, { app: DEV, head: p.head, base: p.base, known })
  if (!files.length) {
    // Why its build could not start goes with the conflict it was for.
    if (p.clash) p.held = ''
    return void Object.assign(p, { met: { base: p.base, head: p.head, lower }, clash: null, clashes: 0 })
  }
  const what = `merging ${p.base} into it conflicts in ${files.join(', ')}`
  if ((p.clashes || 0) >= ROUNDS) return stuck(st, p, { why: 'carry', because: `It conflicts with ${p.base}, and ${ROUNDS} builds in a row did not resolve that: ${what}.` })
  if (p.clash?.lower !== lower) logDecision('lane', { repo: p.repo, issue: p.issue, reason: what, decision: 'a build resolves it' })
  Object.assign(p, { met: null, clash: { lower, what, why: '', trunk: true } })
}

async function lookAfter(st, p, { recipe, trunk, paused }) {
  const lower = lowerOf(st, p)
  if (lower) Object.assign(p, { under: { issue: lower.issue, pr: lower.pr.number }, broken: null })
  else if (p.base !== trunk && p.root !== p.base && !(await place(st, p, trunk))) return
  if (p.stage === 'stuck' && p.why === 'below') return back(st, p)
  await noteOwn(p, recipe)
  if (!paused) await raise(st, p, recipe)
}

/**
 * Every pull request of a repo: those on the bottom first, then the stacked, the lower before the upper. A stacked one
 * that cannot be read now waits, and says so; one on the bottom stays as it was, the owner's to merge if it was that.
 */
export async function climb(st, repo, { paused = false } = {}) {
  const recipe = await repoById(repo.id)
  // A chat's pull request is its chat's: nothing is merged into it or pushed to it.
  const mine = st.pulls.filter((p) => p.repo === repo.id && !p.chat)
  if (!recipe || !mine.length) return
  const trunk = await trunkOf(recipe)
  const stacked = mine.filter((p) => p.lift || (p.base && p.base !== trunk && p.root !== p.base))
  for (const p of paused ? [] : mine.filter((x) => x.base && !stacked.includes(x))) {
    if (busy(st, p) || p.ending || p.unread) continue
    const key = `${p.repo}#${p.issue}`
    try {
      await meets(st, p, recipe)
      troubles.delete(key)
    } catch (err) {
      const error = `whether #${p.pr.number} still merges into ${p.base} could not be read: ${message(err)}`
      if (troubles.get(key) !== error) logDecision('lane-error', { repo: p.repo, issue: p.issue, error })
      troubles.set(key, error)
    }
    await save()
  }
  for (const p of stacked.sort((a, b) => belowOf(st, a).under.length - belowOf(st, b).under.length || a.issue - b.issue)) {
    if (busy(st, p) || p.ending || p.unread) continue
    const key = `${p.repo}#${p.issue}`
    try {
      p.lifts = ''
      await lookAfter(st, p, { recipe, trunk, paused })
      troubles.delete(key)
    } catch (err) {
      p.lifts = `it could not be brought up to date with what it stands on: ${message(err)}`
      if (troubles.get(key) !== p.lifts) logDecision('lane-error', { repo: p.repo, issue: p.issue, error: p.lifts })
      troubles.set(key, p.lifts)
    }
    await save()
  }
}

/** The contract of what it stands on, for a run that resolves a conflict: data, scrubbed and cut as `github_issue` answers it. */
export async function lowerContract(p) {
  if (!p.under?.issue) return ''
  const i = await githubIssue(p.url, p.under.issue, { comments: 0 })
  return `#${i.number} ${i.title}\n\n${i.body}`
}
