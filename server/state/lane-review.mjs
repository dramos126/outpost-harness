/**
 * A pull request the lane opened, until the owner merges or closes it (docs/modules/lane-review.md):
 * what of it is due next, what its checks come to, and how a review ends. It starts nothing:
 * lane-build.mjs asks what is due and starts it: a review beside the build that is going, the rest in the builds' own turn.
 *
 * Each is one entry of `pulls` in the books, on one `stage`: `review` waits for its checks and then a
 * review, `fix` and `red` for a build run, `waiting` and `stuck` for the owner. The stage moves only
 * as a run ends or the owner acts, so a claim lost to a crash leaves it as it was.
 */
import { readSettings } from '../config.mjs'
import { appLogin, githubAs } from '../github-apps.mjs'
import { githubApprovedIssue, githubLabelledBy, githubLastSay, githubOpenPullsBy, githubOwnerSaid, githubPull, githubReadyBy, githubReviewOf, repoKey } from '../integrations.mjs'
import { listRepos, repoById } from '../workspaces/catalogue.mjs'
import { promoteRun, workspaceById, workspaceGone } from '../workspaces/index.mjs'
import { trunkOf } from '../workspaces/stack.mjs'
import { lookNow } from './lane.mjs'
import { NEEDS_YOU, REVIEW, STUCK, TICK_MS, WORKING, busy, givenUp, goingOn, isAside, labelled, letGo, load, message, moveTo, noteUnread, owe, oweLabelsOff, pullOf, release, save } from './lane-books.mjs'
import { chatApproved, chatChanges, chatRed, chatStuck, followChatPull, mergesChats } from './lane-chat.mjs'
import { REVIEWER, checksOf } from './lane-checks.mjs'
import { noteOwn, reopened } from './lane-climb.mjs'
import { heldWhy, keptByFiles, merges, mergesByItself } from './lane-merge.mjs'
import { DEV } from './lane-run.mjs'
import { behind, belowOf, belowWhy, land, leave, moved, rulesOf, settleKept, uppersOf } from './lane-stack.mjs'
import { approvedComment, checkComment, reviewText, stuckPullComment } from './lane-words.mjs'
import { laneRuns, logDecision } from './routines.mjs'
import { fixFor } from './walk-fix.mjs'
import { triedWords } from './walk-fix-words.mjs'

/** Reviews that ask for changes, and failed heads in a row, before it is the owner's. */
export const ROUNDS = 3
/** How long the build of a repo's own pull request job may be queued and run, in all. */
const OWN_BUILD_MS = 2 * 60 * 60 * 1000
/** Reviews in a row that ended with none posted. */
const TRIES = 2
/** The owner's words kept for the runs after the one they started. */
const SAID_KEPT = 20

/** Repos whose open pull requests were read since Outpost started, for `adoptPulls`. */
const read = new Set()
/** `repo#issue` → what could not be read of it, said once. */
const troubles = new Map()

/** What is held in memory dropped, as a restart does (tests). */
export function forgetReviews() {
  read.clear()
  troubles.clear()
}

/** One of a repo's is open that the books do not have: `adoptPulls` reads them at the next look. */
export const readAgain = (repoId) => read.delete(repoId)

const asReviewer = (run) => githubAs(REVIEWER, run)
const keyOf = (p) => `${p.repo}#${p.issue}`
/** Its last stop over, by a run that went through or by the owner: every count starts again. */
export const AFRESH = { rounds: 0, reds: 0, tries: 0, clashes: 0, why: '' }

/** Which of its repo's own push steps put a branch somewhere other than main (push-steps.mjs), so it can be seen before a merge. */
export function deploysBranch(recipe) {
  if (recipe?.push !== 'custom') return false
  return (recipe.pushCustom?.steps || []).some((s) => (s.kind === 'push' && s.to !== '$MAIN' && s.to !== '$WORK') || (s.kind === 'jenkins' && Object.values(s.params || {}).some((v) => String(v).includes('$WORK'))))
}

// ── how one ends ──────────────────────────────────────────────────────────────────────

const ending = (p, more) => ({ repo: p.repo, name: p.name, url: p.url, issue: p.issue, title: p.title, pr: p.pr, branch: p.branch, base: p.base, on: p.pr.number, rounds: p.reviews || 0, ...more })

/** It is the owner's now: said on the pull request, with what stopped it and every way on; `comment` where those ways are others. */
export async function stuck(st, p, { why, because, text = '', chat = '', comment = '', job = '', ...more }) {
  if (p.chat) return chatStuck(st, p, { why, because, text, chat, ...more })
  // A record that cannot be read costs the owner a line of the story, never the ending.
  const fix = await fixFor(p.url, p.issue).catch(() => null)
  const tried = fix ? triedWords({ number: p.issue, pr: p.pr, tasks: fix.tasks }) : ''
  Object.assign(p, { stage: 'stuck', why })
  owe(st, ending(p, { kind: 'review', reason: 'stuck', ...more, verdict: 'stuck', add: STUCK, comment: comment || stuckPullComment({ because, text, branch: p.branch, issue: p.issue, pr: p.pr, chat, silent: why === 'checks', job, sha: p.ci?.sha, tried }), summary: [because, text, tried].filter(Boolean).join('\n\n') }))
}

/** Whether it is still a draft for the owner to check: GitHub's word, unless somebody else pressed *Ready for review*. */
async function draftStill(p, pr) {
  if (!p.pr.draft || pr.draft) return pr.draft
  return !(await githubReadyBy(p.url, p.pr.number)).owner
}

/** The owner's own words since the last ones heard; what no record can say is theirs is left out, and logged once. */
async function ownersWords(p) {
  const { said, unsure } = await githubOwnerSaid(p.url, p.pr.number, p.since)
  const key = `${keyOf(p)} unsure`
  if (unsure.length && troubles.get(key) !== unsure.at(-1)) logDecision('lane', { repo: p.repo, issue: p.issue, reason: `something was said on #${p.pr.number} under your account at ${unsure.join(', ')}, before Outpost kept a record of what its chats post`, decision: 'not taken as yours' })
  if (unsure.length) troubles.set(key, unsure.at(-1))
  return said
}

/**
 * A review run's ending, from what it posted: `run` as settled. Its verdict counts for the commit it
 * read, while that is still the head, and the owner's words since go before it. Throws while GitHub
 * will not say how the pull request stands, and the lane asks again.
 */
export async function endReview(st, cur, run) {
  const p = pullOf(st, cur.repo, cur.issue)
  const over = () => {
    release(st, cur)
  }
  if (!p) return over()
  // Turned off under the review: nothing is said of it.
  if (p.chat && !(await repoById(p.repo))?.reviewChatPulls) {
    letGo(st, p)
    return over()
  }
  let pr
  try {
    pr = await githubPull(p.url, { number: p.pr.number })
  } catch (err) {
    if (err.status !== 404 && err.status !== 410) throw err
    pr = { state: 'gone' }
  }
  if (pr.state !== 'open') {
    await leave(st, p, pr.state === 'gone' ? '' : pr.state, pr)
    logDecision('lane', { repo: p.repo, reason: `#${p.pr.number} was ${pr.state} while it was reviewed`, decision: 'let go' })
    return over()
  }
  let { review } = run.lane
  // Its answer was lost: GitHub says whether it was posted. An app that may not ask posted nothing.
  if (review && !review.url) {
    const login = await appLogin(REVIEWER)
    const found = await asReviewer(() => githubReviewOf(p.url, p.pr.number, { who: login, commit: cur.sha })).catch((err) => {
      if (!err.githubApp) throw err
      return null
    })
    if (!found) review = null
  }
  // On a chat's pull request they are for the chat, which the owner talks to.
  const said = p.chat ? [] : await ownersWords(p)
  // Not said who pressed it: a draft still, and the next look asks again.
  const draft = await draftStill(p, pr).catch(() => p.pr.draft)
  const about = { kind: 'review', startedAt: cur.startedAt, runId: run.runId, workspaceId: run.workspaceId || '' }
  const counts = review && pr.headSha === cur.sha
  // Read before anything is written down: the hand-over says whose the merge is, and a throw asks again.
  const kept = counts && review.verdict === 'approve' && !said.length && run.reason !== 'stopped' ? await keptFrom(st, p, cur.sha) : ''
  /** The run's chat, made the owner's: it is on no branch, so it is in no later run's way. */
  const chat = async () => {
    if (!run.workspaceId || !(await workspaceById(run.workspaceId))) return ''
    await promoteRun(run.workspaceId, { outcome: 'needs-you', endedAt: Date.now() })
    return (await workspaceById(run.workspaceId))?.name || ''
  }
  p.pr = { ...p.pr, draft }
  logDecision('lane', { repo: p.repo, reason: `the review of #${p.pr.number} ended`, decision: counts ? review.verdict : review ? 'its commit is no longer the head' : 'no review posted' })
  if (counts) Object.assign(p, { tries: 0, reviews: (p.reviews || 0) + 1, review: review.verdict === 'approve' ? null : { text: reviewText(review), sha: cur.sha }, approved: review.verdict === 'approve' ? cur.sha : '', kept: '' })

  if (run.reason === 'stopped') await stuck(st, p, { ...about, why: 'stopped', reason: 'stopped', because: `${run.text}.`, chat: await chat() })
  else if (said.length) p.words = said
  else if (review && !counts) p.ci = null
  else if (!review) {
    p.tries = (p.tries || 0) + 1
    if (p.tries >= TRIES) await stuck(st, p, { ...about, why: 'no review', because: `${TRIES} reviews of it in a row ended with none posted. The last one said:`, text: run.text || 'Nothing.', chat: await chat() })
  } else if (review.verdict === 'approve') await handOver(st, p, about, kept)
  else {
    p.rounds = (p.rounds || 0) + 1
    if (p.rounds >= ROUNDS) await stuck(st, p, { ...about, why: 'rounds', because: `It was reviewed ${ROUNDS} times, and changes were asked for each time. The last review:`, text: p.review.text, chat: await chat() })
    else if (p.chat) chatChanges(p, cur.sha)
    else p.stage = 'fix'
  }
  over()
}

/** What the build said to check, and what a later round changed: the words of its hand-over. */
const toCheck = (p) => [p.check, p.after && `Changed since:\n${p.after}`].filter(Boolean).join('\n\n')

/** Why the server will not merge `head` by itself, by the files it changes, where it merges this repo's at all. */
async function keptFrom(st, p, head) {
  const recipe = await repoById(p.repo)
  if (!merges(recipe, p)) return ''
  return keptByFiles(recipe, head, belowOf(st, p).under[0] ? 'it, or what it stands on,' : 'it')
}

/** Whether the server merges a chat's at all: its repo's setting, and it goes into the main branch. Unread, nothing is promised. */
async function mergedAlone(p) {
  const recipe = await repoById(p.repo)
  return mergesChats(recipe) && p.base === (await trunkOf(recipe).catch(() => ''))
}

/** Approved at its head: the owner's to merge, or, a draft, to check first. `kept`: `keptFrom`. */
async function handOver(st, p, about, kept) {
  Object.assign(p, { ...AFRESH, stage: 'waiting' })
  if (p.chat) return chatApproved(st, p, about, { auto: !kept && (await mergedAlone(p)), kept })
  const text = toCheck(p)
  const below = belowOf(st, p).under[0]?.pr.number || 0
  const recipe = await repoById(p.repo)
  // Merged by the server (lane-merge.mjs), the words must not leave the merge to the owner.
  const auto = mergesByItself(recipe) && !kept
  // To the phone alone: the page says it from what is open now.
  const yours = [kept && `Outpost does not merge this one by itself: ${kept}.`, below && `Merge #${below} first: this one stands on it.`].filter(Boolean).join(' ')
  const first = auto ? 'Outpost merges it by itself, and tells you once it has.' : yours
  if (p.pr.draft) owe(st, ending(p, { ...about, verdict: 'needs-you', add: NEEDS_YOU, comment: checkComment({ text, branch: p.branch, deploysBranch: deploysBranch(recipe), below, auto, kept }), summary: text, first: auto ? '' : first }))
  else owe(st, ending(p, { ...about, auto, verdict: 'review', add: '', comment: approvedComment({ issue: p.issue, pr: p.pr, branch: p.branch, below, auto, kept }), summary: '', first }))
}

// ── what the owner did ────────────────────────────────────────────────────────────────

/**
 * This repo's pull requests, asked of GitHub: one merged or closed is let go; the owner's words, at any
 * time, are kept to be built on; *Ready for review* pressed by them ends what a draft waited for;
 * `agent:review` put back by them has a stuck one reviewed; and one with commits newer than the
 * approved one is reviewed again. What anybody else said, pressed or labelled changes nothing.
 */
export async function follow(st, repo) {
  for (const p of st.pulls.filter((x) => x.repo === repo.id && (x.chat ? repo.reviewChatPulls : repo.autoImplement) && !busy(st, x) && !x.ending)) {
    try {
      if (p.chat) {
        await followChatPull(st, p)
        p.unread = null
        await save()
        troubles.delete(keyOf(p))
        continue
      }
      const issue = await labelled(p.url, p.issue)
      // Asked second, so that a pull request GitHub does not answer for can be given up by its issue.
      const pr = await githubPull(p.url, { number: p.pr.number }).catch((err) => {
        // What stands on it must not take a merge nobody could read for a pull request given up.
        if (!givenUp(issue) || p.under || uppersOf(st, p).length) throw err
        return null
      })
      if (!givenUp(issue) && pr.state === 'closed' && (await reopened(p, pr))) pr.state = 'open'
      if (givenUp(issue) || pr.state !== 'open') {
        await leave(st, p, becameOf(issue, pr), pr)
        await save()
        continue
      }
      p.words = await ownersWords(p)
      const draft = await draftStill(p, pr)
      const pressed = p.pr.draft && !draft
      p.pr = { ...p.pr, draft }
      // By GitHub as the branch below was deleted, or by a person's hand.
      if (pr.base && p.base && pr.base !== p.base) {
        const recipe = await repoById(repo.id)
        await noteOwn(p, recipe)
        moved(st, p, pr.base, await trunkOf(recipe))
      }
      p.head = pr.headSha
      // Outpost died between pushing what came up and writing it down.
      if (p.lifting?.to === p.head) land(p)
      if (p.kept !== p.head) p.kept = ''
      const newer = Boolean(p.approved) && p.approved !== pr.headSha
      if (p.stage === 'waiting' && newer) Object.assign(p, AFRESH, { stage: 'review', ci: null, approved: '' })
      else if (p.stage === 'waiting' && pressed) {
        logDecision('lane', { repo: repo.id, reason: `you marked #${p.pr.number} ready`, decision: p.approved ? 'yours to merge' : 'to be reviewed' })
        if (p.approved) oweLabelsOff(st, p, p.pr)
        // Handed over before anything was reviewed.
        else Object.assign(p, AFRESH, { stage: 'review', ci: null })
      } else if (p.stage === 'stuck' && issue.has(REVIEW) && !issue.has(STUCK)) {
        const by = await githubLabelledBy(p.url, p.issue, REVIEW)
        // Read as it stands by whoever puts the label on, which is what approves an edited text again.
        if (by.owner) Object.assign(p, { alone: p.why === 'checks', approvedAt: p.why === 'edited' ? by.at : p.approvedAt }, AFRESH, { stage: 'review', ci: null })
      }
      p.unread = null
      await save()
      troubles.delete(keyOf(p))
    } catch (err) {
      const error = message(err)
      noteUnread(p, err)
      await save()
      if (troubles.get(keyOf(p)) !== error) logDecision('lane-error', { repo: repo.id, issue: p.issue, error: `how #${p.pr.number} stands could not be read: ${error}` })
      troubles.set(keyOf(p), error)
    }
  }
}

/**
 * What `agent:review` on `number`, a pull request (`pull`) or an issue, would start, by the books and
 * the repo's setting, for the card a chat puts it on by (integrations-ci.md, *agent:review from a
 * chat*): `{}` a review; `{ release }` none, but the hold of the owner's comment comes off; `{ why }`
 * neither. It says what `follow` and `followChatPull` act on, and changes with them.
 */
export async function reviewStart(url, number, { pull }) {
  const st = await load()
  const p = st.pulls.find((x) => repoKey(x.url) === repoKey(url) && (pull ? x.pr.number === number : !x.chat && x.issue === number))
  if (!p) return { why: pull ? 'the lane does not have this pull request, so the label would start nothing' : "the lane has no pull request for it (a chat's is named by its own number)" }
  if (pull && !p.chat) return { why: `the lane built it: name its issue, #${p.issue}` }
  const repo = await repoById(p.repo)
  if (!(p.chat ? repo?.reviewChatPulls : repo?.autoImplement)) return { why: `its repo has ${p.chat ? "reviews of chats' pull requests" : 'building'} turned off` }
  // An ending still owed to GitHub would take the label off again.
  if (busy(st, p) || p.ending) return { why: 'the lane is in the middle of it: ask again shortly' }
  if (p.stage === 'stuck') return p.chat && (p.why === 'gone' || (await workspaceGone(p.chat))) ? { why: 'its chat is gone, so nothing more is done with it' } : {}
  if (p.chat && p.stopped?.head === p.head && mergesChats(repo) && ['review', 'waiting'].includes(p.stage)) return { release: true }
  const why = { review: 'its review is already to come', waiting: 'it is approved and waits for you, so it is not reviewed again', told: 'its chat has what to change, and a new push is reviewed' }
  return { why: why[p.stage] || 'the lane is building it further, and reviews it after' }
}

/** What became of one that is let go (`letGo`): merged or closed as GitHub says it, else why its issue gave it up. `pr` null when unread. */
const becameOf = (issue, pr) => (pr && pr.state !== 'open' ? pr.state : issue.open ? 'ready' : 'issue closed')

/**
 * The runs set aside because GitHub would not say how their pull request stands (`setAside`,
 * lane-build.mjs), asked again every minute: true when one was ended as it would have been then.
 */
export async function endAsides(st) {
  let ended = false
  for (const p of st.pulls.filter((x) => x.ending)) {
    try {
      const issue = await labelled(p.url, p.issue)
      if (givenUp(issue)) {
        const pr = await githubPull(p.url, { number: p.pr.number }).catch((err) => {
          if (p.under || uppersOf(st, p).length) throw err
          return null
        })
        await leave(st, p, becameOf(issue, pr), pr)
      } else {
        const cur = p.ending
        const run = (await laneRuns()).find((r) => r.lane?.claim === cur.id)
        if (cur.kind === 'review' && run) await endReview(st, cur, run)
        else if (cur.kind === 'review') p.ci = null
        else if (issue.has(WORKING)) await moveTo(p.url, p.issue, REVIEW)
        Object.assign(p, { ending: null, unread: null })
      }
      await save()
      ended = true
    } catch (err) {
      const { why } = p.unread
      noteUnread(p, err)
      if (p.unread.why !== why) await save()
    }
  }
  return ended
}

/** The owner's words taken up by a run, or by a refusal of one: not heard a second time. */
export function heard(p, words = p.words || []) {
  if (!words.length) return
  Object.assign(p, { words: [], since: words.at(-1).at, said: [...(p.said || []), ...words].slice(-SAID_KEPT) })
}

/**
 * What is due of this repo's pull requests, `[{ pull, kind }]`, first first: the owner's words, then
 * a change below that does not merge into it (`carry`), then what a review asked, then failed checks,
 * then a review whose checks have passed. In a stack all but the owner's words wait until what it
 * stands on is settled, and a review until it has all of that.
 */
export function dueOf(st, repoId) {
  const waits = (p) => ['review', 'waiting'].includes(p.stage)
  const next = (p) => (p.clash && waits(p) ? 'carry' : p.stage === 'fix' || p.stage === 'red' ? p.stage : p.stage === 'review' && p.ci?.state === 'green' && !p.kept && !behind(st, p) ? 'review' : '')
  // A chat's is reviewed and nothing else: no build is run on its branch.
  const chats = (p) => (p.stage === 'review' && p.ci?.state === 'green' && !p.tell ? 'review' : '')
  const kind = (p) => (p.chat ? chats(p) : p.broken ? '' : p.words?.length ? 'answer' : belowWhy(st, p) ? '' : next(p))
  const order = ['answer', 'carry', 'fix', 'red', 'review']
  return st.pulls
    .filter((p) => p.repo === repoId && !busy(st, p) && !p.ending && !isAside(p) && kind(p))
    .map((pull) => ({ pull, kind: kind(pull) }))
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.pull.issue - b.pull.issue)
}

/**
 * How many of a repo's pull requests the lane has still to finish: tested, reviewed or to be fixed. One
 * that waits for the owner, or for the one below it, is not counted: no run would bring it further, so a
 * queue held for it could be held for good.
 */
export const onTheWay = (st, repoId) =>
  st.pulls.filter((p) => p.repo === repoId && !p.chat && (p.words?.length || p.clash || ['review', 'fix', 'red'].includes(p.stage)) && !p.broken && !p.ending && !isAside(p) && !p.held && !p.lifts && !belowWhy(st, p)).length

/**
 * Open pull requests of the lane's that its books do not have: from before there were reviews, or with
 * `lane.json` lost. Read once a start, and again for an issue in one of the lane's labels that nothing
 * is known of. Where each stands is its issue's label and the reviewer's own review of its head.
 */
export async function adoptPulls(st, repo, queue) {
  const known = (issue) => pullOf(st, repo.id, issue) || busy(st, { repo: repo.id, issue })
  const lost = queue.held.some((i) => i.held.some((l) => [REVIEW, NEEDS_YOU].includes(l)) && !known(i.number))
  if (read.has(repo.id) && !lost) return
  const dev = await appLogin(DEV)
  const reviewer = await appLogin(REVIEWER)
  for (const pr of await githubOpenPullsBy(repo.url, dev)) {
    if (!pr.issue || known(pr.issue)) continue
    try {
      const issue = await labelled(repo.url, pr.issue)
      if (givenUp(issue) || issue.has(WORKING)) continue
      const { approvedAt } = await githubApprovedIssue(repo.url, pr.issue, { was: true })
      const since = await githubLastSay(repo.url, pr.number, { who: dev, sha: pr.sha })
      const review = await githubReviewOf(repo.url, pr.number, { who: reviewer, commit: pr.sha })
      const approved = review?.verdict === 'approve' ? pr.sha : ''
      const stage = issue.has(STUCK) ? 'stuck' : issue.has(NEEDS_YOU) || (approved && !issue.has(REVIEW)) ? 'waiting' : 'review'
      st.pulls.push({ repo: repo.id, name: repo.name, url: repo.url, issue: pr.issue, title: issue.title, pr: { number: pr.number, url: pr.url, draft: pr.draft }, branch: pr.branch, base: pr.base, approvedAt, since, workspaceId: '', stage, approved, ...AFRESH })
      logDecision('lane', { repo: repo.id, reason: `#${pr.number} is open and nothing was known of it`, decision: `taken up: ${stage}` })
    } catch (err) {
      const key = `${repo.id}#${pr.issue}`
      if (troubles.get(key) !== message(err)) logDecision('lane-error', { repo: repo.id, issue: pr.issue, error: `#${pr.number} could not be taken up: ${message(err)}` })
      troubles.set(key, message(err))
    }
  }
  read.add(repo.id)
  await save()
}

// ── its checks ────────────────────────────────────────────────────────────────────────

/** One pull request's checks read, and what follows from them. True when something is due of it. */
async function check(st, p, recipe, waitMs) {
  const pr = await githubPull(p.url, { number: p.pr.number })
  if (pr.state !== 'open') return true
  const now = Date.now()
  if (p.ci?.sha !== pr.headSha) p.ci = { sha: pr.headSha, at: now, since: now, askedAt: now, state: 'waiting', why: '' }
  const { ci } = p
  if (ci.state === 'green') return false
  const c = await checksOf(recipe, { url: p.url, sha: ci.sha, branch: p.branch, base: await rulesOf(p, recipe), alone: p.alone })
  if (c.state === 'unread') {
    Object.assign(ci, { why: `it could not be read: ${c.why}`, unread: true })
    return false
  }
  // Time in which nobody asked, or nobody answered, is not time the checks were silent.
  const gone = now - ci.askedAt
  ci.since ??= ci.at
  if (gone > 3 * TICK_MS) {
    ci.at += gone
    ci.since += gone
  } else if (c.own?.on) ci.at += gone // One that is queued or runs is not silent: it has its own end.
  Object.assign(ci, { askedAt: now, state: c.state, why: c.why, unread: false })
  if (c.state === 'green') {
    p.reds = 0
    // Its approval was kept over a change that came up from below, and waited for these alone.
    if (p.kept && p.kept === ci.sha) settleKept(st, p)
    return true
  }
  const overdue = Boolean(c.own?.on) && now - ci.since >= OWN_BUILD_MS
  const late = overdue || now - ci.at >= waitMs
  // One failed and another never ended: the failure is a verdict.
  if (c.state === 'red' || (late && c.failed.length)) {
    p.reds = (p.reds || 0) + 1
    ci.failed = c.failed
    if (p.reds < ROUNDS && p.chat) chatRed(p, ci.sha, c.failed)
    else if (p.reds < ROUNDS) p.stage = 'red'
    else await stuck(st, p, { why: 'red', because: `Its checks failed ${ROUNDS} times in a row, and ${ROUNDS - 1} builds did not mend them:`, text: c.failed.join('\n') })
    return true
  }
  if (!late) return false
  const minutes = Math.round(waitMs / 60000)
  await stuck(
    st,
    p,
    c.state === 'refused'
      ? { why: 'refused', because: 'Outpost may not read its checks, so it was not reviewed:', text: c.why }
      : overdue
        ? { why: 'checks', because: `Its Jenkins build was not over after ${OWN_BUILD_MS / 3600000} hours in the queue and running. Still waited for:`, text: c.why, job: c.own.job }
        : { why: 'checks', job: c.own?.job, because: `${minutes} minutes after the push its checks have given no verdict: the build never reported, hung, or was not started. Still waited for:`, text: c.why }
  )
  return true
}

/** Every minute: the checks of each pull request that waits for them. True when an ending is owed. */
export async function watchChecks(st) {
  const { lane } = await readSettings()
  const owed = st.owed.length
  // A repo taken out of Settings takes its pull requests with it: nothing here can act on them. One that
  // no longer has its chats' reviewed gives those up too; one under review is let go as that ends.
  const repos = new Map((await listRepos()).map((r) => [r.id, r]))
  const off = (x) => x.chat && !repos.get(x.repo)?.reviewChatPulls
  const gone = (p) => !repos.has(p.repo) || (off(p) && !goingOn(st, p))
  if (st.pulls.some(gone) || st.endings.some(off)) {
    st.pulls = st.pulls.filter((p) => !gone(p))
    st.endings = st.endings.filter((x) => !off(x))
    await save()
  }
  for (const p of st.pulls.filter((x) => x.stage === 'review' && !x.words?.length && !busy(st, x) && !x.ending && !(x.clash || x.lift))) {
    const recipe = await repoById(p.repo)
    if (!(p.chat ? recipe?.reviewChatPulls : recipe?.autoImplement) || st.paused.all || st.paused.repos.includes(p.repo)) continue
    try {
      const was = JSON.stringify(p)
      const due = await check(st, p, recipe, lane.ciWaitMinutes * 60000)
      if (JSON.stringify(p) !== was) await save()
      if (due) lookNow(p.repo, `the checks of #${p.pr.number} have a verdict`)
    } catch (err) {
      const error = message(err)
      if (troubles.get(keyOf(p)) !== error) logDecision('lane-error', { repo: p.repo, issue: p.issue, error: `the checks of #${p.pr.number} could not be read: ${error}` })
      troubles.set(keyOf(p), error)
      // Kept on it too, for the page: a stage nobody could read is not "waiting for CI".
      if (!p.ci?.unread) {
        p.ci = { ...(p.ci || { sha: '', at: Date.now(), askedAt: Date.now(), state: 'waiting', why: '' }), unread: true }
        await save()
      }
    }
  }
  return st.owed.length > owed
}

// ── for the page ──────────────────────────────────────────────────────────────────────

/** Why one that is on its way waits, in words; '' for one that waits for the owner. */
function whyWaits(st, p) {
  const pr = `PR #${p.pr.number}`
  if (p.merging) return `${pr}: Outpost is merging it`
  if (p.held) return p.held
  if (p.stage === 'stuck' && !p.words?.length) return ''
  if (p.stage === 'told') return `${pr}: ${p.tell ? 'its chat is being told what to change' : 'its chat has what to change, and a new push is reviewed'}`
  if (p.words?.length && !p.broken) return `${pr}: your comment is built on next`
  const below = belowWhy(st, p)
  if (below) return `${pr}: ${below}`
  if (p.clash) return `${pr}: ${p.clash.what}; a build resolves it next`
  if (p.lifts) return `${pr}: ${p.lifts}`
  if (behind(st, p)) return `${pr}: ${p.base} is being merged into it`
  if (p.kept) return `${pr}: approved, and waiting for its checks since what it stands on changed${p.ci?.why ? ` (${p.ci.why})` : ''}`
  if (p.stage === 'fix') return `${pr}: what its review asked for is built next, round ${p.rounds} of ${ROUNDS}`
  if (p.stage === 'red') return `${pr}: a fix of its failed checks is next`
  if (p.stage !== 'review') return ''
  if (p.ci?.state === 'green') return `${pr}: its review is next`
  return `${pr}: waiting for its checks${p.ci?.why ? ` (${p.ci.why})` : ''}`
}

/**
 * Which step of the Builds tab's row a pull request is at, off the books and never stored: `fixing`,
 * `waiting for CI`, `review n of 3`, `waiting for you`; `unknown` when what it rests on could not be
 * read; `''` for one that is stuck, which is at none of them.
 */
export function stageOf(p) {
  if (p.unread) return 'unknown'
  if (p.words?.length || (p.clash && p.stage !== 'stuck') || p.stage === 'fix' || p.stage === 'red' || p.stage === 'told') return 'fixing'
  if (p.stage === 'waiting') return 'waiting for you'
  if (p.stage !== 'review') return ''
  if (p.ci?.unread) return 'unknown'
  return p.ci?.state === 'green' ? reviewStage(p) : 'waiting for CI'
}

/** The review that is next, or going, in the row's words. */
export const reviewStage = (p) => `review ${Math.min(ROUNDS, (p?.rounds || 0) + 1)} of ${ROUNDS}`

/**
 * `waiting`, those that are the owner's to merge (`review`) or to check (`needs-you`, with `check`, the hand-over's words), a chat's that the
 * server has not merged with `hold`, why; `pulls`, those on
 * their way, each with `why` and whether it is `due` a build, which goes before an issue not begun; `aside`, those nothing could be read of for too
 * long, whatever they were waiting for. All but the last carry their `stage` (`stageOf`).
 */
export function pullRows(st) {
  const row = ({ repo, name, issue, title, pr, since }, more) => ({ repo, name, issue, title, pr, since, ...more })
  const idle = st.pulls.filter((p) => !goingOn(st, p))
  const rest = idle.filter((p) => !isAside(p))
  const why = (p) => whyWaits(st, p)
  // The one to merge before it: the bottom of its stack.
  const first = (p) => belowOf(st, p).under[0]?.pr.number || 0
  const held = (p) => (p.chat && heldWhy(p) ? { hold: heldWhy(p) } : {})
  return {
    aside: idle.filter(isAside).map((p) => row(p, { since: p.unread.since, why: p.unread.why })),
    waiting: rest.filter((p) => p.stage === 'waiting' && !why(p)).map((p) => row(p, { state: p.pr.draft && !p.chat ? 'needs-you' : 'review', stage: stageOf(p), check: p.pr.draft && !p.chat ? toCheck(p) : '', first: first(p), ...held(p) })),
    pulls: rest.filter(why).map((p) => row(p, { why: why(p), stage: p.stage === 'waiting' && !p.words?.length && !p.clash ? '' : stageOf(p), due: !p.chat && (p.stage !== 'review' || Boolean(p.words?.length)) })),
  }
}
