/**
 * The Builds tab's data and its buttons (docs/modules/lane.md, *The page*): the lane as the
 * page draws it, made from what the lane already holds. Nothing here calls GitHub. The queue and its
 * titles are the look's, so however often the page asks, it costs no request.
 */
import { createHash } from 'node:crypto'
import { readSettings } from '../config.mjs'
import { githubRepoOf, repoKey } from '../integrations.mjs'
import { listRepos } from '../workspaces/catalogue.mjs'
import { workspaceById } from '../workspaces/index.mjs'
import { laneStatus, laneTitles, lookNow } from './lane.mjs'
import { laneBuilds, pauseLane, resumeMerging, stopBuild, takeOver } from './lane-build.mjs'
import { laneRuns } from './routines.mjs'

/** Endings the page lists as finished. */
const RECENT = 20
/** How long an ending is news: the tab stays for it, and one GitHub cannot vouch for still asks for the owner. */
export const LATELY_MS = 7 * 24 * 60 * 60 * 1000
/** The label that says the owner is waited on, and the state the page calls it. */
const STATES = { 'agent:stuck': 'stuck', 'agent:needs-you': 'needs-you', 'agent:review': 'review' }
/** `taken` last: it is labelled as waiting for the owner, and they are already at it. */
const ORDER = ['stuck', 'aside', 'needs-you', 'review', 'taken']
/** How a run ended, as the finished list says it. */
const OUTCOMES = { built: 'built, its review to come', review: 'waiting for your merge', 'needs-you': 'needs you', stuck: 'stuck', edited: 'not built: its text changed', right: 'closed: the docs were right', taken: 'taken over by you' }
/** What became of its pull request since, which goes before how the run ended. */
const CLOSED = { merged: 'merged', closed: 'pull request closed, not merged', 'issue closed': 'its issue was closed', ready: 'put back to be built again' }
/** The gate's holds the page words for itself (lane-build.mjs `consider`). */
const GATE_SAYS_NOW = /^builds are paused$|one at a time$|at a time is the most$|which goes first$/

const at = (iso) => (iso ? Date.parse(iso) || 0 : 0)
const keyOf = (repo, issue) => `${repo}#${issue}`

/** `https://github.com/o/r`, off the catalogue's address, or off the pull request's for a repo since removed. */
function webOf(entry, pr) {
  const gh = githubRepoOf(entry?.url)
  if (gh) return `https://github.com/${gh.owner}/${gh.repo}`
  return /^(https:\/\/.+)\/pull\/\d+$/.exec(pr?.url || '')?.[1] || ''
}

/**
 * What waits for the owner, one row an issue, stuck first. GitHub's labels are the truth where the
 * queue was read after the lane last wrote them; where it was not (GitHub down, a restart, a repo
 * switched off) the lane's own books stand in, for as long as an ending is news.
 */
function needsOf({ builds, statuses, titles, link, now }) {
  const latest = new Map()
  for (const e of builds.endings) if (!latest.has(keyOf(e.repo, e.issue))) latest.set(keyOf(e.repo, e.issue), e)
  const going = new Set(builds.running.map((r) => keyOf(r.repo, r.issue)))
  // Under review, or a fix of it due: labelled as the owner's to look at, and nothing for them to do yet.
  const onItsWay = new Set(builds.pulls.map((p) => keyOf(p.repo, p.issue)))
  // A repo that builds no issue reads no queue, so its books stand in.
  const readSince = (status, e) => !status?.reviewsOnly && status?.queue && at(status.queueAt) > (e.onGithubAt || e.at)
  const items = new Map()
  // A repo GitHub is not answering for: the books' last word on a pull request may be old.
  const silent = new Set(statuses.filter((s) => s.trouble).map((s) => s.repo))
  const stageNow = (repo, stage) => (silent.has(repo) ? 'unknown' : stage)
  const put = (repo, name, issue, state, e, more = {}) => {
    if (going.has(keyOf(repo, issue)) || onItsWay.has(keyOf(repo, issue)) || items.has(keyOf(repo, issue))) return
    const pr = more.pr || e?.pr || null
    items.set(keyOf(repo, issue), {
      repo,
      name,
      issue,
      title: more.title || e?.title || '',
      state,
      reason: e?.reason || '',
      summary: e?.summary || '',
      at: e?.at || more.since || 0,
      url: link(repo, issue, pr),
      pr,
      runId: e?.runId || '',
      workspaceId: e?.workspaceId || '',
      pending: Boolean(e && !e.onGithub),
      known: Boolean(e),
      stage: more.stage || '',
      first: more.first || 0,
      ...(more.hold ? { hold: more.hold } : {}),
    })
  }
  // First, whatever its label or its last ending says of it: nothing more is known.
  for (const a of builds.aside) put(a.repo, a.name, a.issue, 'aside', { title: a.title, summary: a.why, at: a.since, pr: a.pr, onGithub: true })
  for (const s of statuses) {
    for (const i of s.queue?.held || []) {
      // In the order integrations.mjs names them: the one a person must act on leads.
      const state = STATES[i.held[0]]
      const e = latest.get(keyOf(s.repo, i.number))
      if (!state || i.held.includes('agent:working') || (e && !readSince(s, e))) continue
      put(s.repo, s.name, i.number, state === 'needs-you' && e?.verdict === 'taken' ? 'taken' : state, e, { title: titles[s.repo]?.[i.number] })
    }
  }
  for (const w of builds.waiting) {
    const s = statuses.find((x) => x.repo === w.repo)
    const e = latest.get(keyOf(w.repo, w.issue))
    // Handed over and since read with the label gone or changed: the loop above has said what it is now.
    // One to merge has no label to be read by: the lane lets it go as it is merged or closed.
    if (w.state !== 'review' && !s?.reviewsOnly && s?.queue && at(s.queueAt) > (e?.onGithubAt || at(w.since)) && !s.queue.moreOpen) continue
    put(w.repo, w.name, w.issue, w.state, e, { title: w.title, pr: w.pr, since: at(w.since), first: w.first, hold: w.hold })
  }
  for (const e of latest.values()) {
    if (!ORDER.includes(e.verdict) || e.closedAs) continue
    const s = statuses.find((x) => x.repo === e.repo)
    // Read since, the whole list, and no label of ours on it: dealt with, merged or closed. A chat's
    // pull request never has one, and goes as it is let go.
    if (!e.chat && e.onGithub && readSince(s, e) && !s.queue.moreOpen) continue
    if (now - e.at > LATELY_MS) continue
    put(e.repo, e.name, e.issue, e.verdict, e)
  }
  // A pull request the books have as handed over: the last step of the row.
  for (const w of builds.waiting) {
    const row = items.get(keyOf(w.repo, w.issue))
    if (!row || (row.state !== 'needs-you' && row.state !== 'review')) continue
    row.stage = stageNow(w.repo, w.stage)
    row.first = w.first || 0
    // A row whose ending is no longer kept still says what to check: the books have the words.
    if (!row.summary && w.check) Object.assign(row, { summary: w.check, known: true })
  }
  return [...items.values()].sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || b.at - a.at)
}

/** What a ready issue's one open blocker comes to: `{ pr, why }`, `pr` the top of the line on the blocker's pull request and `why` '' when the issue is built on it; null when the lane has none. */
function topOf(builds, repo, i) {
  const t = i.on ? (builds.onTop || []).find((x) => x.repo === repo && x.issue === i.on) : null
  return t ? { pr: t.pr.number, why: t.why || t.not[i.number] || '' } : null
}

/**
 * The stacks, each `{ repo, name, rows, compare }`, the bottom one first (`stackRows`): then the ready
 * issues that go on top. `compare` is the whole of it against the main branch, one link for each top.
 */
function stacksOf({ builds, statuses, titles, nameOf, link }) {
  return (builds.stacks || []).map((s) => {
    const rows = s.pulls.map(({ branch, top, ...r }) => ({ ...r, url: link(s.repo, r.issue, r.pr) }))
    const ready = statuses.find((x) => x.repo === s.repo)?.queue?.ready || []
    for (const i of ready.filter((x) => s.pulls.some((p) => p.issue === x.on) && !s.pulls.some((p) => p.issue === x.number))) {
      const t = topOf(builds, s.repo, i)
      rows.push({ issue: i.number, title: titles[s.repo]?.[i.number] || i.title || '', pr: null, on: t?.pr || 0, state: 'not built yet', why: t?.why || '', url: link(s.repo, i.number) })
    }
    const web = link(s.repo, 0, s.pulls[0].pr).replace(/\/issues\/0$/, '')
    const ref = (b) => b.split('/').map(encodeURIComponent).join('/')
    const tops = web && s.pulls.filter((p) => p.pr).length > 1 ? s.pulls.filter((p) => p.pr && p.top && p.on) : []
    return { repo: s.repo, name: nameOf(s.repo), trunk: s.trunk, rows, compare: tops.map((p) => ({ pr: p.pr.number, url: `${web}/compare/${ref(s.trunk)}...${ref(p.branch)}` })) }
  })
}

/**
 * What a repo has to do, as the gate would take it, each with why it waits: its pull requests on their
 * way, then its ready issues. Null when never read.
 */
function queueOf({ builds, status, titles, paused, hold, running, link, pulls }) {
  const stage = (p) => (status.trouble ? 'unknown' : p.stage)
  const q = status.queue
  if (!q) return null
  let first = true
  const way = pulls.map((p) => {
    const why = paused ? 'paused' : hold?.issue === p.issue ? `waiting: ${hold.why}` : p.why
    first &&= !p.due
    return { number: p.issue, title: p.title, priority: '', url: link(status.repo, p.issue, p.pr), why, pr: p.pr, stage: stage(p) }
  })
  const row = (i, why) => ({ number: i.number, title: titles[i.number] || '', priority: i.priority, url: link(status.repo, i.number), why })
  const building = (i) => running.some((r) => r.issue === i.number)
  const rows = q.ready
    .filter((i) => !building(i))
    .map((i) => {
      const top = i.waits.length ? topOf(builds, status.repo, i) : null
      if (i.waits.length && (!top || top.why)) return row(i, `${i.waits.join('; ')}${top ? `: ${top.why}` : ''}`)
      // A hold's reason once, on the one it stops: the rest wait on that one.
      const why = paused ? 'paused' : !first ? 'after the one above' : hold ? `waiting: ${hold.why}` : running.some((r) => r.kind !== 'review') ? 'next, after the build in hand' : builds.full ? 'next, once a build of another repo ends' : 'next'
      first = false
      return row(i, top ? `${why}, on top of PR #${top.pr}` : why)
    })
  const labelled = q.held.filter((i) => i.ready && !i.held.includes('agent:working') && !building(i))
  return way.concat(rows, labelled.filter((i) => !pulls.some((p) => p.issue === i.number)).map((i) => row(i, `held by ${i.held.join(', ')}`)))
}

/**
 * What finished, a row an issue, the latest first: how its last run ended, or what became of its pull
 * request since. One that waits for the owner is under what needs them, one still going is in the queue.
 */
function recentOf(endings, not) {
  const seen = new Set(not)
  return endings
    .filter((e) => !seen.has(keyOf(e.repo, e.issue)) && seen.add(keyOf(e.repo, e.issue)))
    .sort((a, b) => (b.closedAt || b.at) - (a.closedAt || a.at))
    .slice(0, RECENT)
    .map((e) => {
      const outcome = CLOSED[e.closedAs] || (e.reason === 'stopped' && e.verdict === 'stuck' ? 'stopped by you' : OUTCOMES[e.verdict] || e.verdict)
      // Why, where the word alone says nothing of it.
      return { ...e, outcome, why: outcome === 'stuck' ? e.summary : '' }
    })
}

/**
 * The tab: `{ show, paused, running, needs, stopped, stacks, repos, recent }`. `builds` is `laneBuilds()`, `status`
 * `laneStatus()`, `repos` the catalogue, `titles` repo id → number → title. The threads of the
 * running builds and what can still be read are added by `readBuilds`, which may wait.
 */
export function buildsView({ builds, status, repos, titles = {}, now = Date.now() }) {
  const entry = (id) => repos.find((r) => r.id === id)
  const link = (repo, issue, pr) => {
    const web = webOf(entry(repo), pr)
    return web ? `${web}/issues/${issue}` : ''
  }
  const running = builds.running.map((r) => ({ ...r, url: link(r.repo, r.issue, r.pr) }))
  const needs = needsOf({ builds, statuses: status, titles, link, now })
  const list = status.map((s) => {
    const paused = builds.paused.all || builds.paused.repos.includes(s.repo)
    // A hold is as old as the last gate. That it is paused, or waits for the build in hand, is said
    // from what is so now: a resume or a build's end would else be answered only at the next look.
    const kept = builds.held.find((h) => h.repo === s.repo)
    const hold = !paused && kept && !GATE_SAYS_NOW.test(kept.why) ? { why: kept.why, issue: kept.issue, since: kept.since } : null
    return {
      repo: s.repo,
      name: s.name,
      paused: builds.paused.repos.includes(s.repo),
      looking: s.looking,
      lookedAt: s.lookedAt,
      queueAt: s.queueAt,
      trouble: s.trouble,
      ...(s.reviewsOnly ? { reviewsOnly: true } : {}),
      hold,
      queue: queueOf({ builds, status: s, titles: titles[s.repo] || {}, paused, hold, running: running.filter((r) => r.repo === s.repo), link, pulls: builds.pulls.filter((p) => p.repo === s.repo) }),
      unchecked: s.queue?.unchecked || 0,
      more: Boolean(s.queue?.moreReady),
    }
  })
  const not = [...needs, ...builds.pulls, ...running].map((x) => keyOf(x.repo, x.issue))
  const recent = recentOf(builds.endings, not).map((e) => ({ ...e, url: link(e.repo, e.issue, e.pr) }))
  const stopped = builds.stopped || []
  // Shown while the setting is on anywhere, and after it is off for as long as there is something to see.
  const show = repos.some((r) => r.autoImplement || r.reviewChatPulls) || running.length > 0 || stopped.length > 0 || needs.length > 0 || builds.endings.some((e) => now - e.at <= LATELY_MS)
  const stacks = stacksOf({ builds, statuses: status, titles, nameOf: (id) => entry(id)?.name || id, link })
  return { show, paused: builds.paused, running, needs, stopped, stacks, repos: list, recent }
}

async function read(now = Date.now()) {
  const [builds, status, repos] = await Promise.all([laneBuilds(), laneStatus(), listRepos()])
  const titles = Object.fromEntries(status.map((s) => [s.repo, laneTitles(s.repo)]))
  return buildsView({ builds, status, repos, titles, now })
}

/**
 * For `github_queue`, of the repo at `url`: `lines`, its stacks in order, and `top(issue)`, what a ready
 * issue's one open blocker comes to (`topOf`). Nothing where the lane has no books of it.
 */
export async function stacksFor(url) {
  const [builds, repos] = await Promise.all([laneBuilds(), listRepos()])
  const repo = repos.find((r) => repoKey(r.url) === repoKey(url))
  if (!repo) return { lines: [], top: () => null }
  const mine = { ...builds, stacks: builds.stacks.filter((s) => s.repo === repo.id) }
  const link = (_id, issue, pr) => `${webOf(repo, pr)}/issues/${issue}`
  const lines = stacksOf({ builds: mine, statuses: [], titles: {}, nameOf: () => repo.name, link }).flatMap((s) => [
    'Stack, merged by the owner from the bottom up:',
    ...s.rows.map((r) => `${r.pr ? `PR #${r.pr.number}, ` : ''}#${r.issue} ${r.title} — ${[r.state, r.on ? `after PR #${r.on}` : 'first to merge', r.why].filter(Boolean).join('; ')}`),
    ...s.compare.map((c) => `All of it up to PR #${c.pr}: ${c.url}`),
  ])
  return { lines, top: (issue) => topOf(builds, repo.id, issue) }
}

/** The run's row on the roster: the hooks' word on its session, and what the conversation view reads it by. */
const threadOf = (roster, workspaceId) => (workspaceId && roster.threads.find((t) => t.workspace?.id === workspaceId)) || null

/**
 * `GET /api/builds`. `roster` is `fullRoster`, which keeps the hidden runs, asked only while a
 * build is going; `tokens(thread)` is what its session has spent, as usage.md counts it. A row is
 * `readable` while its chat is still on this machine.
 */
export async function readBuilds({ roster, tokens = async () => null }) {
  const view = await read()
  const has = new Map()
  const exists = async (id) => {
    if (!has.has(id)) has.set(id, Boolean(await workspaceById(id).catch(() => null)))
    return has.get(id)
  }
  for (const row of [...view.needs, ...view.recent]) row.readable = Boolean(row.runId && row.workspaceId && (await exists(row.workspaceId)))
  if (view.running.length) {
    const full = await roster()
    const { lane } = await readSettings()
    for (const r of view.running) {
      const thread = threadOf(full, r.workspaceId)
      const ws = full.workspaces.find((w) => w.id === r.workspaceId)
      const spent = thread ? await tokens(thread).catch(() => null) : null
      Object.assign(r, { thread, preparing: ws?.status === 'preparing', model: thread?.model || (r.kind === 'review' ? lane.review : lane.build).model, tokens: spent?.total || 0 })
    }
  }
  return { ok: true, ...view }
}

/**
 * What the roster carries of the lane (api.md): whether the tab shows, how many wait for the owner,
 * and `sig`, which changes when the page should read `/api/builds` again. `full` is `fullRoster`'s.
 */
export async function buildsSummary(full) {
  const view = await read()
  const chats = view.running.map((r) => threadOf(full, r.workspaceId)).map((t) => t && [t.running, t.hasError, t.stalled, t.unread, t.done, t.activity, t.retry?.nextAt])
  // A look that found nothing new moves only its own time, which the page asks after on its own.
  const still = view.repos.map(({ lookedAt, looking, ...r }) => r)
  const sig = createHash('sha1')
    .update(JSON.stringify([view.paused, view.running, view.needs, view.stopped, view.stacks, still, view.recent, chats]))
    .digest('hex')
  return { show: view.show, needs: view.needs.length + view.stopped.length, sig }
}

/** `GET /api/builds/thread`: the chat of one build run, hidden or not, for the page to read. */
export async function runThread(runId, { roster }) {
  const run = (await laneRuns()).find((r) => r.runId === runId)
  if (!run) return { status: 404, body: { ok: false, error: 'There is no such build run' } }
  const thread = threadOf(await roster(), run.workspaceId)
  if (thread) return { status: 200, body: { ok: true, thread } }
  const why = run.outcome === 'running' ? 'Its chat is still being made ready; try again in a moment' : "Its chat is gone from Outpost's machine"
  return { status: 404, body: { ok: false, error: why } }
}

/** `POST /api/builds/stop`: only the build the page showed, so a late press cannot end the next one. */
export async function stopShown(runId) {
  const stopped = await stopBuild(runId)
  return { status: stopped.ok ? 200 : 409, body: stopped }
}

/** `POST /api/builds/take-over`: the run the page showed becomes the owner's chat. A page's press: no tool of a session does it. */
export async function takeOverShown(runId) {
  const { status = 200, ...body } = await takeOver(runId)
  return { status, body }
}

/** `POST /api/builds/resume-merging`: a page's press, after a deploy stopped a repo's merging by itself. */
export async function resumeShown(repo) {
  return (await resumeMerging(repo)) ? { status: 200, body: { ok: true } } : { status: 409, body: { ok: false, error: 'Merging by itself is not stopped for that repo' } }
}

/** `PUT /api/builds/pause`: `{ paused }` for every repo, `{ repo, paused }` for one. */
export async function setPause({ repo = '', paused } = {}) {
  if (typeof paused !== 'boolean' || typeof repo !== 'string') return { status: 400, body: { ok: false, error: 'Send { paused }, with { repo } for one repo' } }
  if (repo && !(await listRepos()).some((r) => r.id === repo)) return { status: 404, body: { ok: false, error: 'No such repo' } }
  return { status: 200, body: { ok: true, paused: await pauseLane({ repo, on: paused }) } }
}

/** `POST /api/builds/check`: look at a repo now, unless GitHub is backed off, saying when it is tried. */
export async function checkNow(repo, now = Date.now()) {
  const status = (await laneStatus()).find((s) => s.repo === repo)
  if (!status) return { status: 404, body: { ok: false, error: 'That repo is not built automatically' } }
  const retryAt = at(status.trouble?.retryAt)
  if (retryAt > now) return { status: 409, body: { ok: false, error: 'GitHub could not be read, so Outpost is leaving it alone for now', retryAt: status.trouble.retryAt } }
  lookNow(repo, 'you asked')
  return { status: 200, body: { ok: true } }
}
