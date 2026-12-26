/**
 * A stack of the lane's pull requests, as the books have it (docs/modules/lane-review.md, *A stack*): which
 * stands on which, whether one is settled enough to build on, and what follows when one moves or is
 * over. Nothing is kept of a stack as such: one stands on another when its base is that one's branch, so
 * a restart, or a base changed on GitHub, leaves nothing to mend. What asks git and GitHub to carry a
 * change up is lane-climb.mjs.
 */
import { githubPullFrom } from '../integrations.mjs'
import { repoById } from '../workspaces/catalogue.mjs'
import { hasAny, trunkOf } from '../workspaces/stack.mjs'
import { STUCK, busy, goingOn, letGo, owe, oweLabelsOff, runningIn } from './lane-books.mjs'
import { DEV } from './lane-run.mjs'
import { movedComment, strandedComment } from './lane-words.mjs'

/** Merged branches followed down before giving up. */
export const HOPS = 10

const same = (a, b) => a.repo === b.repo && a.issue === b.issue
const refOf = (p) => ({ issue: p.issue, pr: p.pr.number })

/** The pull request one stands on, or undefined. */
export const lowerOf = (st, p) => (p.chat ? undefined : st.pulls.find((x) => x.repo === p.repo && !x.chat && !same(x, p) && x.branch && x.branch === p.base))
/** Those that stand on it. */
export const uppersOf = (st, p) => (p.chat ? [] : st.pulls.filter((x) => x.repo === p.repo && !x.chat && !same(x, p) && p.branch && x.base === p.branch))

/** All it stands on, the bottom one first; `loops` when a base changed by hand has it standing on itself. */
export function belowOf(st, p) {
  const under = []
  for (let x = lowerOf(st, p); x; x = lowerOf(st, x)) {
    if (same(x, p) || under.includes(x)) return { under, loops: true }
    under.unshift(x)
  }
  return { under, loops: false }
}

/** The whole stack one is in, itself too, each after what it stands on: two may stand on the same one. */
export function stackOf(st, p) {
  const { under, loops } = belowOf(st, p)
  if (loops) return [p]
  const all = []
  const add = (x) => {
    all.push(x)
    for (const up of uppersOf(st, x).sort((a, b) => a.issue - b.issue)) add(up)
  }
  add(under[0] || p)
  return all
}

/** Whether what it stands on has moved since it was last known to have all of that. */
export function behind(st, p) {
  const lower = lowerOf(st, p)
  if (!lower) return Boolean(p.lift)
  return !(p.on?.base === p.base && p.on.head === p.head && p.on.lower === lower.head)
}

/** The branch whose rules say which checks it needs: the one its work ends in, since a branch of a stack has none of its own and may be gone. */
export const rulesOf = async (p, recipe) => (p.root && p.root === p.base ? p.base : await trunkOf(recipe).catch(() => p.base))

/** Why nothing may rest on it as it is, in words, or '': its head approved and read as such, and nothing still to come of it. */
export function unsettled(st, p) {
  const pr = `PR #${p.pr.number}`
  if (p.merging) return `${pr} is being merged`
  if (p.ending || p.unread) return `how ${pr} stands cannot be read just now`
  if (belowOf(st, p).loops) return `${pr} and what it stands on go into each other`
  if (p.stage === 'stuck') return p.why === 'taken' ? `you took ${pr} over` : `${pr} is stuck`
  const going = goingOn(st, p)
  if (going) return `${pr} is being ${going.kind === 'review' ? 'reviewed' : 'built on'}`
  if (p.words?.length) return `your comment on ${pr} is built on first`
  if (p.clash || behind(st, p)) return `${pr} is being brought up to date first`
  if (p.stage !== 'waiting' || !p.approved) return `${pr} is not approved yet`
  if (p.head !== p.approved) return `${pr} has not been read since its approval`
  return ''
}

/** What one waits for below it, in words, or ''. */
export function belowWhy(st, p) {
  if (p.broken) return `PR #${p.broken.pr}, which it stands on, ${p.broken.how === 'closed' ? 'was closed without being merged' : 'is being built again from the start'}`
  const lower = lowerOf(st, p)
  const why = lower && unsettled(st, lower)
  return why ? `it stands on PR #${lower.pr.number}, and ${why}` : ''
}

/** Why no issue may be built on top of it, as far as the books say, or ''. `max` is `lane.stackMax`. */
export function carryWhy(st, p, max) {
  const why = unsettled(st, p) || belowWhy(st, p)
  if (why) return why
  if (busy(st, p)) return `GitHub has yet to take what became of PR #${p.pr.number}`
  const stack = stackOf(st, p)
  return stack.length >= max ? `the stack has ${stack.length} open pull requests, the most there may be (${max}): merge PR #${stack[0].pr.number} first` : ''
}

/**
 * What a new issue goes on when `p` is what blocks it: the top of the line on `p`, never `p`'s own branch
 * beside what already stands there, since the owner's one press on GitHub merges one line and leaves the
 * other behind. Where there are two lines already, the pull request opened last.
 */
export function topOn(st, p) {
  if (belowOf(st, p).loops) return p
  const tops = (x) => {
    const ups = uppersOf(st, x)
    return ups.length ? ups.flatMap(tops) : [x]
  }
  return tops(p).sort((a, b) => b.pr.number - a.pr.number)[0]
}

/** Why no issue that `p` blocks is built now, as far as the books say, or '': all of the line it would stand on is settled, and the stack has room. */
export function lineWhy(st, p, max) {
  const top = topOn(st, p)
  const below = belowOf(st, top).under.map((x) => carryWhy(st, x, Infinity))
  return below.find(Boolean) || carryWhy(st, top, max)
}

/** What a run on top of `p` is told and its pull request says: the stack below, bottom first. */
export const standingOn = (st, p) => ({ under: refOf(p), stack: [...belowOf(st, p).under, p].map(refOf) })

/**
 * Its base is `to` now, by Outpost's hand, GitHub's or the owner's. What the approval was of can only be
 * compared if it was taken down before (`own`), so without that it is reviewed again.
 */
export function moved(st, p, to, trunk) {
  if (p.approved && p.ownOf !== p.approved) Object.assign(p, { own: '', ownOf: p.approved })
  const from = p.under
  const asked = Boolean(p.broken)
  Object.assign(p, { base: to, on: null, clash: null, broken: null, lifts: '', alone: false, turned: true, lift: Boolean(from) && to === trunk, ...(p.stage === 'review' ? { ci: null } : {}) })
  if (from && to === trunk) say(st, p, movedComment({ under: from, trunk, asked }))
}

/** One comment on its pull request, owed like an ending, which the owner is not sent. */
function say(st, { repo, name, url, issue, title, pr }, comment) {
  st.owed.push({ id: `${pr.number}-${Date.now().toString(36)}`, at: Date.now(), repo, name, url, issue, title, pr, on: pr.number, verdict: 'said', told: true, comment })
}

/**
 * The commit that brought it up to date is its head (`p.lifting`, written down before the push, so a
 * restart in between ends here as well). An approval stands only where the server compared what the pull
 * request changes by itself and found it the same: it then waits for its checks alone (`kept`).
 */
export function land(p) {
  const { to, lower, base, same: alike } = p.lifting
  const had = p.approved || p.kept
  Object.assign(p, { lifting: null, on: { base, lower, head: to }, head: to, lift: false, turned: false, clash: null, clashes: 0, lifts: '' })
  if (had) Object.assign(p, { stage: 'review', ci: null, approved: '', kept: alike ? to : '', ownOf: alike ? to : '' })
  else if (p.stage === 'review') p.ci = null
}

/** Its checks passed on the head its approval was kept for: where it was before the change came up. */
export function settleKept(st, p) {
  Object.assign(p, { stage: 'waiting', approved: p.kept, ownOf: p.kept, kept: '' })
  const { repo, name, url, issue, title, pr } = p
  // Its labels said again: a change that came up may have found it `agent:stuck`.
  st.owed.push({ id: `${pr.number}-kept-${Date.now().toString(36)}`, at: Date.now(), repo, name, url, issue, title, pr, on: pr.number, verdict: 'kept', told: true, commentedAt: 'nothing to say' })
}

/**
 * Let go of one that is over. A stacked one merged takes more: GitHub closes an issue only for a merge
 * into the default branch, and says nothing of one whose pull request had another base before, so its
 * issue is closed here once git says `trunk` has its work, by itself or inside the one below. The base
 * GitHub names is not that word: one pointed at `trunk` as it was being merged is said to go there,
 * with its merge on the branch below. One `trunk` does not get is told the owner. GitHub merges a whole
 * stack in one press, each still said to go into the branch below.
 * `pr` is GitHub's word on it. Throws while GitHub or git will not say, and is asked again.
 */
export async function leave(st, p, closedAs, pr) {
  const recipe = await repoById(p.repo)
  // One the server merged (lane-merge.mjs) has its issue closed on git's word as well. A chat's has its own
  // number there and no issue: GitHub closes what its text says it closes.
  if (p.chat || closedAs !== 'merged' || !(p.under || p.inside?.length || p.merging) || !recipe) return letGo(st, p, closedAs)
  const trunk = await trunkOf(recipe)
  const after = (a, b) => Date.parse(a) > Date.parse(b)
  const from = pr?.base || p.base
  let into = from
  let at = pr?.mergedAt || ''
  let lower
  let low
  /** The merged ones its work was followed down through. */
  const over = []
  for (let i = 0; i < HOPS && into !== trunk; i++) {
    lower = st.pulls.find((x) => x.repo === p.repo && !x.chat && !same(x, p) && x.branch === into)
    if (lower) break
    low = await githubPullFrom(p.url, into)
    if (low?.state !== 'merged' || after(at, low.mergedAt)) break
    over.push(low)
    into = low.base
    at = low.mergedAt
    low = undefined
  }
  // A squash or a rebase leaves no commit of what was merged into it: what its head has goes where it goes.
  const carried = async (x, head, commits) => ((await hasAny(recipe, { app: DEV, head, commits: x.commits || [] })) ? { ...x, commits: [...x.commits, ...commits] } : x)
  let mine = { issue: p.issue, title: p.title, pr: p.pr, branch: p.branch, at: pr?.mergedAt || '', commits: [pr?.mergeSha, pr?.headSha] }
  for (const o of over) mine = await carried(mine, o.sha, [o.mergeSha, o.sha])
  // `late`: merged into this one's branch once this one had gone in.
  const late = []
  const inner = []
  for (const x of p.inside || []) {
    if (after(x.at, pr?.mergedAt)) late.push(x)
    else inner.push(await carried(x, pr?.headSha, mine.commits))
  }
  // Whether more than the late ones is over: what is in `lower`'s branch, or somebody's own, is not yet.
  const judged = !lower && Boolean(low || into === trunk)
  // Asked before anything is written down: what cannot be read is asked again.
  const there = new Set()
  for (const x of [...late, ...(judged ? [...inner, mine] : [])]) if (await hasAny(recipe, { app: DEV, branch: trunk, commits: x.commits || [] })) there.add(x)
  const landed = (x) => st.owed.push({ id: `${x.pr.number}-landed`, at: Date.now(), repo: p.repo, name: p.name, url: p.url, issue: x.issue, title: x.title, pr: x.pr, on: x.pr.number, verdict: 'landed', told: true, commentedAt: 'nothing to say' })
  const strand = (x, { on, branch, how }) => {
    const summary = how ? `#${x.pr.number} was merged into the branch of #${on.number}${how === 'over' ? ' after that one was over' : ''}, so its changes are not on ${trunk}.` : `GitHub says #${x.pr.number} was merged into ${trunk}, but its changes are not on it.`
    owe(st, { repo: p.repo, name: p.name, url: p.url, issue: x.issue, title: x.title, pr: x.pr, branch: x.branch, on: x.issue, kind: 'build', reason: 'stranded', verdict: 'stuck', add: STUCK, comment: strandedComment({ issue: x.issue, pr: x.pr, low: on, branch, trunk, how }), summary })
  }
  oweLabelsOff(st, p, p.pr)
  letGo(st, p, judged && !there.has(mine) ? '' : closedAs)
  const inThis = { on: p.pr, branch: p.branch }
  for (const x of late) there.has(x) ? landed(x) : strand(x, { ...inThis, how: 'over' })
  if (lower) lower.inside = [...(lower.inside || []), ...inner, mine]
  // Neither: somebody's own branch, which it was pointed at by hand, and what becomes of it there is theirs.
  else if (judged) {
    for (const x of inner) there.has(x) ? landed(x) : strand(x, { ...inThis, how: there.has(mine) ? 'over' : 'too' })
    if (there.has(mine)) landed(mine)
    // Followed through any, it went into the branch of the first, whatever GitHub names further down.
    else strand(mine, over.length ? { on: over[0], branch: from, how: 'too' } : low ? { on: low, branch: into, how: 'over' } : { branch: p.branch, how: '' })
  }
}

/** How one of a stack is, in the few words of its row. */
function stateOf(st, p) {
  const going = goingOn(st, p)
  if (going) return `being ${going.kind === 'review' ? 'reviewed' : 'built on'}`
  if (p.unread) return 'cannot be read just now'
  if (p.stage === 'stuck') return p.why === 'taken' ? 'taken over by you' : 'stuck'
  if (p.words?.length) return 'your comment is built on next'
  if (p.clash) return `conflicts with ${p.clash.trunk ? p.base : 'what it stands on'}`
  if (p.stage === 'waiting') return p.pr.draft ? `${p.approved ? 'approved, ' : ''}for you to check` : 'approved'
  if (p.kept) return 'approved, its checks run again'
  if (p.stage !== 'review') return 'changes to build'
  return p.ci?.state === 'green' ? 'to be reviewed' : 'waiting for its checks'
}

/**
 * For the page and `github_queue`: every stack of two or more, a first build on top of one counted, the
 * bottom one first. `on` is the pull request a row stands on, 0 for the one to merge first; `top`, that
 * nothing stands on it; `why`, what it waits for besides.
 */
export function stackRows(st) {
  const seen = new Set()
  const out = []
  for (const p of st.pulls) {
    if (seen.has(p)) continue
    const stack = stackOf(st, p)
    for (const x of stack) seen.add(x)
    const pulls = stack.map((x) => ({ issue: x.issue, title: x.title, pr: x.pr, branch: x.branch, on: lowerOf(st, x)?.pr.number || 0, top: !uppersOf(st, x).length, state: stateOf(st, x), why: belowWhy(st, x) || x.lifts || '' }))
    const cur = runningIn(st, p.repo, 'dev')
    if (cur?.under && !st.pulls.some((x) => same(x, cur)) && stack.some((x) => x.pr.number === cur.under.pr)) pulls.push({ issue: cur.issue, title: cur.title, pr: null, branch: '', on: cur.under.pr, top: false, state: 'being built', why: '' })
    if (pulls.length > 1) out.push({ repo: p.repo, trunk: stack[0].base, pulls })
  }
  return out
}
