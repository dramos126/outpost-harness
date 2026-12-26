/**
 * A pull request Outpost opened for a chat (docs/modules/lane-review.md, *A chat's pull request*): taken
 * into the lane's books under its own number, followed, and its chat told what its review and its
 * checks say. Nothing here pushes, labels, comments or starts a build: the branch is the chat's.
 * Where the owner has the server merge them (lane-merge.mjs), what only a chat's has to wait for is here.
 *
 * Its entry in `pulls` has `chat`, the workspace it was opened for by the server's record
 * (chat-pulls.mjs), and `issue`, its own number, which no issue of the repo can have. Its `stage`:
 * `review`; `told`, the chat has something to change; `waiting`, approved; `stuck`. `judged` is the head
 * the last verdict was of, and `tell` what the chat has still to be sent. Where it may be merged by
 * itself: `heard`, up to when the owner's words on it were read, and `stopped`, `{ head, at }`, the head
 * they hold.
 */
import { githubApprovedIssue, githubLabelledBy, githubOwnerSaid, githubPull, githubReadyBy } from '../integrations.mjs'
import { repoById } from '../workspaces/catalogue.mjs'
import { unpushedOn } from '../workspaces/git.mjs'
import { workspaceById, workspaceGone } from '../workspaces/index.mjs'
import { chatPulls, forgetChatPull } from './chat-pulls.mjs'
import { ASIDE_MS, REVIEW, labelled, letGo, message, owe, save } from './lane-books.mjs'
import { failureLog } from './lane-checks.mjs'
import { AFRESH } from './lane-review.mjs'
import { chatData, chatWake } from './lane-words.mjs'
import { logDecision } from './routines.mjs'

let wake = async () => ({ ok: false, error: 'chats cannot be told from here' })
let midTurn = async () => {
  throw new Error('whether its chat is in the middle of a turn cannot be read from here')
}
/** `repo#number` → what kept it from being taken up or told, said once. */
const troubles = new Map()

/** `wakeChat(workspaceId, text)` → `{ ok, gone, error }` and `chatMidTurn(workspaceId)`, handed in by `api.mjs`, which has the launcher. */
export function configureChatPulls({ wakeChat, chatMidTurn }) {
  if (wakeChat) wake = wakeChat
  if (chatMidTurn) midTurn = chatMidTurn
}

/** Whether the server merges the pull requests a repo's chats open: the setting, and what it rests on. */
export const mergesChats = (repo) => Boolean(repo?.autoMergeChats && repo.autoMerge && repo.reviewChatPulls && repo.prJob)

/** Why one the owner has commented on is not merged. */
export const STOPPED = 'you commented on it, so it waits for a new push, or for you to put agent:review on it'

/**
 * The owner's words on one that may be merged by itself: `{ said, unsure }`, those not read before. Any holds
 * `head`, the one they are read with: a comment just before a push holds the new one, never the reverse.
 */
export async function hearChat(p, head) {
  const got = await githubOwnerSaid(p.url, p.pr.number, p.heard || p.since)
  if (got.said.length) {
    const { at } = got.said.at(-1)
    Object.assign(p, { heard: at, stopped: { head, at } })
  }
  return got
}

/**
 * Why its chat keeps it from being merged now, or '': the chat is in the middle of a turn, or its checkout
 * holds work on that branch which is not pushed. A chat that was deleted keeps nothing. Throws when that
 * cannot be read, which is waited for.
 */
export async function chatHolds(p) {
  if (await workspaceGone(p.chat)) return ''
  const ws = await workspaceById(p.chat)
  const entry = ws?.status === 'ready' && ws.repos.find((r) => r.id === p.repo)
  if (!entry) throw new Error('its chat has no checkout of the repo that can be read')
  if (await midTurn(p.chat)) return 'its chat is in the middle of a turn'
  const held = await unpushedOn(entry.path, p.branch)
  return held ? `its chat has ${held} on ${p.branch}` : ''
}
/** What is held in memory dropped, as a restart does (tests). */
export const forgetChatTroubles = () => troubles.clear()

function trouble(p, error) {
  const key = `${p.repo}#${p.issue}`
  if (troubles.get(key) !== error) logDecision('lane-error', { repo: p.repo, issue: p.issue, error })
  troubles.set(key, error)
}

/** The server's record of this repo's chats' pull requests, each open one the books lack put in them. */
export async function takeUpChatPulls(st, repo) {
  if (!repo.reviewChatPulls) return
  for (const { number, chat, at } of await chatPulls(repo.id)) {
    const known = st.pulls.find((p) => p.repo === repo.id && p.pr.number === number)
    // One the lane built itself, gone on with from a chat: it has its own way.
    if (known && !known.chat) await forgetChatPull(repo.id, number)
    if (known) continue
    try {
      const pr = await githubPull(repo.url, { number })
      if (pr.state !== 'open') {
        await forgetChatPull(repo.id, number)
        continue
      }
      st.pulls.push({ repo: repo.id, name: repo.name, url: repo.url, issue: number, chat, title: pr.title, pr: { number, url: pr.url, draft: pr.draft }, branch: pr.head, base: pr.base, root: pr.base, head: pr.headSha, since: new Date(at).toISOString(), workspaceId: '', stage: 'review', approved: '', ...AFRESH })
      await save()
      logDecision('lane', { repo: repo.id, reason: `a chat opened #${number}`, decision: 'to be reviewed' })
    } catch (err) {
      trouble({ repo: repo.id, issue: number }, `#${number}, which a chat opened, could not be taken up: ${message(err)}`)
    }
  }
}

/**
 * One look at one: merged or closed, it is let go; a head newer than the one judged is reviewed again;
 * a stuck one is reviewed again on `agent:review`, put on by the owner since it stuck. Throws when
 * GitHub would not say.
 */
export async function followChatPull(st, p) {
  const pr = await githubPull(p.url, { number: p.pr.number })
  if (pr.state !== 'open') return letGo(st, p, pr.state)
  const merged = mergesChats(await repoById(p.repo))
  // A draft marked ready by anybody else is a draft still, where that would have it merged.
  const draft = merged && p.pr.draft && !pr.draft && !(await githubReadyBy(p.url, p.pr.number)).owner ? true : pr.draft
  if (merged) await hearChat(p, pr.headSha)
  Object.assign(p, { title: pr.title, pr: { ...p.pr, draft }, branch: pr.head, base: pr.base, root: pr.base, head: pr.headSha })
  if (merged && p.stopped?.head === pr.headSha && (await labelled(p.url, p.issue)).has(REVIEW)) {
    const by = await githubLabelledBy(p.url, p.issue, REVIEW)
    // GitHub's clock shows whole seconds.
    if (by.owner && Date.parse(by.at) > Date.parse(p.stopped.at) - 1000) p.stopped = null
  }
  if (['told', 'waiting'].includes(p.stage) && pr.headSha !== p.judged) {
    Object.assign(p, p.stage === 'waiting' ? AFRESH : {}, { stage: 'review', ci: null, approved: '', tell: null })
  } else if (p.stage === 'stuck' && p.why !== 'gone' && (await labelled(p.url, p.issue)).has(REVIEW)) {
    const by = await githubLabelledBy(p.url, p.issue, REVIEW)
    // GitHub's clock shows whole seconds.
    if (by.owner && Date.parse(by.at) > p.stuckAt - 1000) Object.assign(p, { alone: p.why === 'checks' }, AFRESH, { stage: 'review', ci: null, approved: '' })
  }
}

const ending = (p, more) => ({ chat: true, repo: p.repo, name: p.name, url: p.url, issue: p.issue, title: p.title, pr: p.pr, branch: p.branch, base: p.base, on: p.pr.number, rounds: p.reviews || 0, kind: 'review', add: '', commentedAt: 'nothing to say', ...more })

/** It is the owner's now, and they are told why; nothing is posted, since the review is on it already. */
export function chatStuck(st, p, { why, because, text = '', chat = '', reason = 'stuck', kind, startedAt, runId, workspaceId }) {
  Object.assign(p, { stage: 'stuck', why, stuckAt: Date.now(), tell: null })
  const way = why === 'gone' ? 'Nothing more is done with it: it is yours to merge or close.' : 'Nothing more happens to it by itself: ask its chat, merge it yourself, or put `agent:review` on the pull request to have it reviewed again.'
  owe(st, ending(p, { kind: kind || 'review', reason, startedAt, runId, workspaceId, verdict: 'stuck', summary: [because, text, way, chat && `What the last review met is in the chat "${chat}".`].filter(Boolean).join('\n\n') }))
}

const tell = (p, kind, more) => (p.tell = { kind, sha: p.judged, ...more })

/** Its review asked for changes at `sha`. */
export function chatChanges(p, sha) {
  Object.assign(p, { stage: 'told', judged: sha })
  tell(p, 'changes')
}

/** Its checks failed at `sha`. */
export function chatRed(p, sha, failed) {
  Object.assign(p, { stage: 'told', judged: sha })
  tell(p, 'red', { failed })
}

/** Approved at its head: the owner is told, and the chat. `auto`, the server merges it; `kept`, why it does not where it merges others. */
export function chatApproved(st, p, about, { auto = false, kept = '' } = {}) {
  Object.assign(p, { stage: 'waiting', judged: p.approved })
  const first = auto ? (p.pr.draft ? 'It is a draft: once you mark it ready, Outpost merges it by itself, and tells you once it has.' : 'Outpost merges it by itself, and tells you once it has.') : ''
  owe(st, ending(p, { ...about, auto, verdict: 'review', first, summary: kept ? `Outpost does not merge this one by itself: ${kept}.` : '' }))
  tell(p, 'approved', { auto })
}

/**
 * What a review is started on: `{ title, issue, data }`, `issue` the one it closes where the owner
 * approved that one's text, else 0. `{}` when it is not due after all. Throws when GitHub would not say.
 */
export async function chatReviewOf(st, p) {
  if (!(await workspaceById(p.chat))) {
    chatStuck(st, p, { why: 'gone', because: 'Its chat is gone from Outpost, so it is not reviewed.' })
    await save()
    return {}
  }
  const pr = await githubPull(p.url, { number: p.pr.number })
  if (pr.state !== 'open') return {}
  // Pushed since its checks passed: those of the new head come first.
  if (pr.headSha !== p.ci.sha) {
    p.ci = null
    await save()
    return {}
  }
  const closes = Number(/\bcloses\s+#(\d+)\b/i.exec(pr.body)?.[1]) || 0
  // Somebody else's words are no measure: not labelled ready by the owner, or edited since, it is left out.
  const its = closes ? await githubApprovedIssue(p.url, closes, { was: true }).catch(() => null) : null
  const issue = its && !its.edited ? { number: closes, title: its.title, body: its.body } : null
  return { title: pr.title, issue: issue?.number || 0, data: chatData({ title: pr.title, body: pr.body, issue, review: p.review?.text }) }
}

/** What the chat is sent, its failed checks' logs read now. */
async function textFor(p, recipe) {
  const { kind, sha, failed = [], auto } = p.tell
  const log = kind === 'red' ? [failed.join('\n'), await failureLog(recipe, { url: p.url, sha, branch: p.branch })].filter(Boolean).join('\n\n') : ''
  return chatWake({ kind, auto, repo: p.name, pr: p.pr, branch: p.branch, sha, data: kind === 'changes' ? p.review.text : log })
}

/**
 * Send each chat what it has still to hear, kept in the books until it has it. A chat that is gone, or
 * cannot be reached for half an hour, is the owner's to hear of instead. True when an ending is owed.
 */
export async function tellChats(st) {
  const owed = st.owed.length
  for (const p of st.pulls.filter((x) => x.chat && x.tell)) {
    const recipe = await repoById(p.repo)
    if (!recipe?.reviewChatPulls) continue
    let sent
    try {
      sent = (await workspaceById(p.chat)) ? await wake(p.chat, await textFor(p, recipe)) : { ok: false, gone: true }
    } catch (err) {
      sent = { ok: false, error: message(err) }
    }
    const { kind, failed = [] } = p.tell
    if (sent.ok) p.tell = null
    else if (sent.gone || Date.now() - (p.tell.failedAt ||= Date.now()) >= ASIDE_MS) {
      p.tell = null
      // An approval the owner has been told of already.
      if (kind !== 'approved') chatStuck(st, p, { why: 'gone', because: sent.gone ? 'Its chat is gone from Outpost, so it could not be told:' : `Its chat could not be reached (${sent.error}), so it was not told:`, text: kind === 'changes' ? p.review.text : failed.join('\n') })
    } else trouble(p, `its chat could not be told: ${sent.error}`)
    await save()
  }
  return st.owed.length > owed
}
