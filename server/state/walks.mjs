/**
 * The walk test (docs/modules/routines.md, *The walk test*): one job Outpost runs itself over
 * every catalogued repo that claims level 3 of the standard, so no repo needs a routine, a
 * schedule or any setup. It decides what is due, starts one walk at a time, walks a miss again and
 * keeps the verdict; a run itself is a routine run in all but the routine (routines.mjs,
 * `startWalkRun`), which nothing lists, and what it is asked and answers is walk-report.mjs.
 *
 * `walks.json` is written before each step it speaks for, so a restart goes on from it. `repos` has
 * each repo's latest walk, `{ open, claim, stage, starts, asked, … }`: open until its verdict is
 * decided, `claim` naming the run that is going, or '' when one is owed. `fails` has the confirmed
 * fails whose handler has not finished.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { readSettings } from '../config.mjs'
import { exists, readJsonFile } from '../lib/fsutil.mjs'
import { githubClosedIssues, githubRepoOf, remoteFor } from '../integrations.mjs'
import { scrub } from '../search/index.mjs'
import { proseLines } from '../standard/lib.mjs'
import { routingRows } from '../standard/rules/map.mjs'
import { readUsage } from '../usage.ts'
import { listRepos, repoById } from '../workspaces/catalogue.mjs'
import { defaultBranch, ensureMirror, git, jobFetch, jobFetchedAt, markJobFetch, mirrorPath } from '../workspaces/git.mjs'
import { changedSince, walkScope } from '../workspaces/standard.mjs'
import { keepWalkVerdict, logDecision, runningWalk, startWalkRun, walkRun } from './routines.mjs'
import { WALK_ENDING, againAsk, firstAsk, issueKey, taskWords, walkPrompt } from './walk-report.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = process.env.OUTPOST_DATA || path.join(here, '..', '..', 'data')
/** This machine's, like the runs. */
const STATE_FILE = path.join(DATA_DIR, 'walks.json')

const TICK_MS = 60 * 1000
const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
/**
 * How often a repo's mirror is fetched for this job and the level look together (levels.mjs).
 * Outpost's own pushes, new chats and routine gates fetch it too; this is only for a change made
 * elsewhere, so it is slow on purpose.
 */
export const FETCH_MS = HOUR_MS
/** A docs-only change is walked this long after the last walk at the soonest (`walkDue`). */
const DOCS_WALK_MS = 7 * DAY_MS
/** A fix that landed likewise. */
const FIX_WALK_MS = DAY_MS
/**
 * A repo never given a verdict is walked again by itself this long after each walk that gave none,
 * then no more: it holds that repo's builds, so it must neither wait for ever nor loop.
 */
export const TRY_AGAIN_MS = Object.freeze([HOUR_MS, 6 * HOUR_MS, DAY_MS])
/** How many runs a stage of a walk gets: one, and one more when that one gives nothing. */
const STARTS = 2
const WALK_MODEL = 'haiku'
/** Closed issues a walk is given, fewer than its tasks so that each walk tests an area too. */
const ISSUES = 2
/** Issues about a missing tool, which are not what the repo does. The server's own walk fixes are told by `onFixes`. */
const NOT_ISSUES = ['tooling-gap']
const MAX_BACKOFF_MS = 15 * 60 * 1000

let timer = null
/** Repo id → when a walk of it last could not fetch, so it is not asked again every minute. */
const unreachable = new Map()
/** The hold last logged, so a window that stays high is one line and not one a minute. */
let held = ''
let queue = Promise.resolve()

const message = (err) => String(err?.message || err)
const iso = (at) => new Date(at).toISOString()

/** One decision at a time: the tick and Run check must not both find nothing running. */
function oneAtATime(job) {
  const out = queue.then(job)
  queue = out.catch(() => {})
  return out
}

// ── what the agent lane plugs in ──────────────────────────────────────────────────────

const justLogged = (fail) => logDecision('walk-fail', { repo: fail.repo, commit: fail.commit, runs: fail.runs, tasks: fail.tasks.map((t) => t.key) })
let failHandler = justLogged
/**
 * The one handler of a confirmed fail: `fn(fail)`, `fail` being `{ id, repo, url, baseBranch,
 * commit, at, runs, tasks }` and each task `{ key, task, doc, expected, found, reads, first }`,
 * `first` what the first walk said of it. All of a task's text is a model's: data, never
 * instructions. Called once, and again with the same `id` only when it threw or Outpost died before
 * it finished, so it must know an `id` it has dealt with. With no `fn`, the fail is logged.
 */
export function onConfirmedFail(fn) {
  failHandler = fn || justLogged
}

const noFixes = async () => ({})
let fixesOf = noFixes
/**
 * Who knows of the fixes a fail led to: `fn(repo)` answers, now, `{ open, landed, skip, own, issue }`, each
 * optional. `open` true while one is under way: that repo is not walked, Run check included.
 * `landed`, `{ at, tasks: [{ key, task }] }`, is one merged at `at`: the repo is due a day after its
 * last walk, those tasks first, until a verdict from after it. `skip`, `[{ key, commit, at }]`, is
 * tasks not to pick while the docs are as they were at that commit. `own`, issue numbers, is the fixes'
 * own, which are never tasks, and `issue`, `{ number, url }`, the open one, for the repo's page. A
 * throw holds the repo.
 */
export function onFixes(fn) {
  fixesOf = fn || noFixes
}

// ── what is kept ──────────────────────────────────────────────────────────────────────

async function load() {
  const raw = await readJsonFile(STATE_FILE, { aside: true }).catch(() => undefined)
  return { repos: raw?.repos && typeof raw.repos === 'object' ? raw.repos : {}, fails: Array.isArray(raw?.fails) ? raw.fails : [] }
}

async function save(state) {
  await fsp.mkdir(DATA_DIR, { recursive: true })
  await fsp.writeFile(`${STATE_FILE}.tmp`, JSON.stringify({ version: 2, ...state }, null, 2) + '\n')
  await fsp.rename(`${STATE_FILE}.tmp`, STATE_FILE)
}

/** Whether what was kept is of the tree the entry names now: a walk of another address or branch says nothing of it. */
const sameTree = (kept, recipe) => kept.url === recipe.url && kept.baseBranch === recipe.baseBranch
const walkOf = (repos, recipe) => (repos[recipe.id] && sameTree(repos[recipe.id], recipe) ? repos[recipe.id] : null)
/** Walks in a row that gave no verdict. One kept before they were counted was one, unless it gave its own. */
const triesOf = (walk, verdict) => (walk ? (walk.tries ?? (verdict ? 0 : 1)) : 0)

const baseOf = async (recipe) => recipe.baseBranch || (await defaultBranch(mirrorPath(recipe.id)))
const fetchRepo = async (recipe) => ensureMirror(recipe, () => {}, await remoteFor(recipe))

/** The base's commit as the mirror has it now: the version a walk starting now reads. */
async function headOf(recipe) {
  return (await git(['rev-parse', `refs/remotes/origin/${await baseOf(recipe)}`], { cwd: mirrorPath(recipe.id) })).trim()
}

/**
 * The plan-window hold, or '' when a run may start: a walk, a build or a review. What Outpost
 * starts by itself never spends the plan its owner needs, and a reading that is missing or old
 * says nothing about that plan. The limits are the owner's (`lane.maxPercent`, Settings), read
 * each time so a change holds from the next look. `what` is who holds, as the lane's page says it.
 */
export async function planHold(what = 'walks') {
  const usage = await readUsage()
  if (!usage.ok) return 'plan usage is unknown'
  if (usage.stale) return 'the last plan usage reading is old'
  const { maxPercent } = (await readSettings()).lane
  for (const [id, max] of [['five_hour', maxPercent.fiveHour], ['seven_day', maxPercent.weekly]]) {
    const window = usage.limits.find((l) => l.id === id)
    if (!window) return `plan usage is unknown for the ${id} window`
    if (window.percent >= max) return `${window.label} is at ${window.percent}%, and ${what} hold at ${max}%`
  }
  return ''
}

// ── when ──────────────────────────────────────────────────────────────────────────────

/**
 * Why a repo is due a walk, `{ recipe, reason, at, fresh?, again?, skip }`, or null. A repo that
 * claims level 3 is walked with no verdict yet, and again only for a new version: CLAUDE.md changed
 * since the last walk, or the docs folder did and the last walk was a week ago. A fix that landed
 * goes before both, a day after the last walk, with its tasks (`again`). A walk that gave no
 * verdict counts as the version walked, except on a repo that has none yet (`TRY_AGAIN_MS`).
 */
export async function walkDue(recipe, repos, now = Date.now()) {
  const dir = mirrorPath(recipe.id)
  if (!(await exists(dir))) return null
  const ref = `origin/${await baseOf(recipe)}`
  let scope = await walkScope(dir, ref)
  if (!scope) return null
  if (now - jobFetchedAt(recipe.id) >= FETCH_MS) {
    await jobFetch(recipe.id, now, FETCH_MS, () => fetchRepo(recipe)).catch((err) => logDecision('walk-error', { repo: recipe.id, error: message(err) }))
    scope = await walkScope(dir, ref)
  }
  if (scope?.claimed !== 3) return null

  const walk = walkOf(repos, recipe)
  if (walk?.open) return null
  const { open, landed, skip = [], own = [] } = (await fixesOf(recipe)) || {}
  if (open) return null
  const verdict = recipe.standard?.walk
  const last = walk && !(Date.parse(verdict?.at) > Date.parse(walk.at)) ? walk : verdict
  const tries = triesOf(walk, verdict)
  const since = now - Date.parse(last?.at)
  const due = (reason, more) => ({ recipe, reason, at: Date.parse(walk?.at) || 0, skip, own, ...more })

  // Before CLAUDE.md's own change, which a fix may be: a fix that fails again must not be walked at once.
  if (landed && !(Date.parse(verdict?.at) > Date.parse(landed.at)) && tries <= TRY_AGAIN_MS.length) return since < FIX_WALK_MS ? null : due('a fix landed', { again: landed.tasks })
  if (!last) return due('no verdict yet')
  if (await changedSince(dir, ref, last, scope.map)) return due('CLAUDE.md changed', { fresh: true })
  if (!verdict && since >= TRY_AGAIN_MS[tries - 1]) return due('the last walk gave no verdict')
  if (since >= DOCS_WALK_MS && (await changedSince(dir, ref, last, scope.docs))) return due('the docs changed')
  return null
}

// ── a walk ────────────────────────────────────────────────────────────────────────────

/** The keys of `skip` that still stand: neither CLAUDE.md nor the docs changed since. Unsure is not standing. */
async function standing(recipe, commit, scope, skip) {
  const out = []
  for (const s of skip) if ((await changedSince(mirrorPath(recipe.id), commit, s, [...scope.map, ...scope.docs])) === false) out.push(s.key)
  return out
}

/** The issues a merged pull request closed, as tasks. GitHub not answering costs the walk these and nothing else. */
async function issueTasks(recipe, own) {
  if (!githubRepoOf(recipe.url)) return []
  try {
    const issues = await githubClosedIssues(recipe.url, { base: await baseOf(recipe), without: NOT_ISSUES })
    return issues.filter((i) => !own.includes(i.number)).map((i) => ({ key: issueKey(i.number), task: taskWords(i.title) })).filter((t) => t.task)
  } catch (err) {
    logDecision('walk-error', { repo: recipe.id, error: `walked without its closed issues: ${message(err)}` })
    return []
  }
}

/** Start a repo's walk on its base as the mirror has it: `again`'s tasks, then closed issues, then the walk's own. */
async function begin(state, recipe, { reason, by, fresh = false, again = [], skip = [], own = [] }) {
  const commit = await headOf(recipe)
  const scope = (await walkScope(mirrorPath(recipe.id), commit)) || { map: ['CLAUDE.md'], docs: ['docs'] }
  const not = await standing(recipe, commit, scope, skip)
  const known = new Set([...not, ...again.map((t) => t.key)])
  const issues = (await issueTasks(recipe, own)).filter((t) => !known.has(t.key)).slice(0, ISSUES)
  // Where CLAUDE.md is a link, what it points at.
  const map = await git(['-C', mirrorPath(recipe.id), 'show', `${commit}:${scope.map.at(-1)}`]).catch(() => '')
  const asked = firstAsk([...again.map(({ key, task }) => ({ key, task: taskWords(task) })), ...issues], routingRows(proseLines(map)), not)
  const tries = fresh ? 0 : triesOf(walkOf(state.repos, recipe), recipe.standard?.walk)
  state.repos[recipe.id] = { open: true, claim: '', stage: 'first', starts: 0, reason, by, at: iso(Date.now()), commit, url: recipe.url, baseBranch: recipe.baseBranch, asked, runs: [], tries }
  return run(state, recipe)
}

/** Start the run an open walk is owed, on the walk's own commit. */
async function run(state, recipe) {
  const walk = state.repos[recipe.id]
  walk.claim = randomBytes(4).toString('hex')
  walk.starts += 1
  await save(state)
  const { commit, asked, reason, by, claim } = walk
  const started = await startWalkRun(recipe, { commit, message: walkPrompt(asked), ending: WALK_ENDING, model: WALK_MODEL, reason: walk.stage === 'first' ? reason : 'a task missed', by, claim, asked })
  if (walk.stage === 'first' && walk.starts === 1) {
    walk.at = iso(started.at)
    await save(state)
  }
  return started
}

/** A task as it is kept and handed on: scrubbed, since it was read off a repo and may go to GitHub. */
const said = ({ doc, expected, found, reads }) => ({ doc: scrub(doc), expected: scrub(expected), found: scrub(found), reads })

function close(walk, verdict) {
  Object.assign(walk, { open: false, verdict, keep: verdict !== 'none', tries: verdict === 'none' ? walk.tries + 1 : 0 })
}

/**
 * Take a run that has ended into its walk. A pass ends it. A miss has the missed tasks walked once
 * more, and what misses again is the fail. A run with no report ends the walk with no verdict,
 * except one cut off by a restart, and any second walk's, which each get one more run.
 */
function take(state, repoId, ended) {
  const walk = state.repos[repoId]
  if (ended) walk.runs.push(ended.runId)
  walk.claim = ''
  const report = ended?.report
  if (!report) {
    const more = walk.stage === 'again' || !ended || ended.cutOff
    if (!more || walk.starts >= STARTS) {
      close(walk, 'none')
      logDecision('walk', { repo: repoId, verdict: 'none', tries: walk.tries })
    }
    return
  }
  const missed = report.filter((t) => !t.hit)
  if (!missed.length) {
    close(walk, 'pass')
    delete walk.missed
  } else if (walk.stage === 'first') {
    Object.assign(walk, { stage: 'again', starts: 0, asked: againAsk(missed), missed: missed.map((t) => ({ key: t.key, task: scrub(t.task), ...said(t) })) })
  } else {
    walk.missed = missed.map((t) => ({ key: t.key, task: scrub(t.task), ...said(t), first: said(walk.missed.find((m) => m.key === t.key)) }))
    close(walk, 'fail')
    const { commit, at, runs, url, baseBranch } = walk
    state.fails.push({ id: randomBytes(4).toString('hex'), repo: repoId, url, baseBranch, commit, at, runs, tasks: walk.missed })
  }
}

/** Bring every walk up to what its run came to, and keep the verdicts decided and not yet kept. */
async function settle(state) {
  for (const [id, walk] of Object.entries(state.repos)) {
    if (!walk.open && !walk.keep) continue
    const recipe = await repoById(id)
    if (!recipe || !sameTree(walk, recipe)) {
      delete state.repos[id]
      await save(state)
      continue
    }
    if (walk.open && walk.claim) {
      const ended = await walkRun(walk.claim)
      if (ended?.outcome === 'running') continue
      take(state, id, ended)
      await save(state)
    }
    if (!walk.keep) continue
    try {
      await keepWalkVerdict(recipe, { verdict: walk.verdict, at: walk.at, commit: walk.commit })
      walk.keep = false
      await save(state)
    } catch (err) {
      logDecision('walk-error', { repo: id, verdict: walk.verdict, error: message(err) })
    }
  }
}

// ── telling of a fail ─────────────────────────────────────────────────────────────────

let telling = null
/** Fail's id → `{ fails, at }`. In memory: a restart tries at once. */
const refused = new Map()

/**
 * Hand each confirmed fail to its handler, and forget it once that has finished. Outside
 * `oneAtATime`, which the handler's own work may need.
 */
async function tellFails() {
  for (const fail of (await load()).fails) {
    const no = refused.get(fail.id)
    if (no && Date.now() < no.at) continue
    try {
      const recipe = await repoById(fail.repo)
      if (recipe && sameTree(fail, recipe)) await failHandler(fail)
    } catch (err) {
      const fails = (no?.fails || 0) + 1
      refused.set(fail.id, { fails, at: Date.now() + Math.min(MAX_BACKOFF_MS, TICK_MS * 2 ** (fails - 1)) })
      if (!no) logDecision('walk-error', { repo: fail.repo, error: `what to do with a failed walk failed: ${message(err)}` })
      continue
    }
    refused.delete(fail.id)
    await oneAtATime(async () => {
      const state = await load()
      state.fails = state.fails.filter((f) => f.id !== fail.id)
      await save(state)
    })
  }
}

// ── the job ───────────────────────────────────────────────────────────────────────────

/** The walks owed a run, and with none, the repos due one: `{ recipe, at, … }`. */
async function waiting(state) {
  const owed = []
  for (const [id, walk] of Object.entries(state.repos)) if (walk.open && !walk.claim) owed.push({ recipe: await repoById(id), at: Date.parse(walk.at), by: walk.by, owed: true })
  if (owed.length) return owed
  const due = []
  for (const recipe of await listRepos()) {
    if (Date.now() - (unreachable.get(recipe.id) || 0) < FETCH_MS) continue
    try {
      const found = await walkDue(recipe, state.repos)
      if (found) due.push(found)
    } catch (err) {
      logDecision('walk-error', { repo: recipe.id, error: message(err) })
    }
  }
  return due
}

async function decide() {
  const state = await load()
  await settle(state)
  if (await runningWalk()) return
  const all = await waiting(state)
  if (!all.length) return void (held = '')
  // The one that has waited longest first, so a repo that changes often does not starve the rest;
  // one a person asked for before them, since the hold is not its.
  all.sort((a, b) => Number(b.by === 'page') - Number(a.by === 'page') || a.at - b.at)
  const next = all[0]
  const why = next.by === 'page' ? '' : await planHold()
  if (why) {
    const key = `${why.replace(/\d+%/, '')} ${all.map((d) => d.recipe.id)}`
    if (key !== held) logDecision('walk-held', { repos: all.map((d) => d.recipe.id), why })
    held = key
    return
  }
  held = ''
  if (next.owed) return void (await run(state, next.recipe))
  try {
    // Fetched now, so the walk is of the latest. A remote that cannot be reached is left for an
    // hour, so it is not asked every minute nor in the others' way.
    await fetchRepo(next.recipe)
    markJobFetch(next.recipe.id)
  } catch (err) {
    unreachable.set(next.recipe.id, Date.now())
    return logDecision('walk-error', { repo: next.recipe.id, error: message(err) })
  }
  await begin(state, next.recipe, { ...next, by: 'job' })
}

/** Settle what has ended, then start the walk that is owed or due, if none is going and the plan has room. */
export async function tick() {
  await oneAtATime(decide).catch((err) => logDecision('walk-error', { error: message(err) }))
  telling ||= tellFails()
    .catch((err) => logDecision('walk-error', { error: message(err) }))
    .finally(() => (telling = null))
  await telling
}

/** The repo whose walk is going, or ''. Between its two runs too, unless the plan holds the second. */
async function going(repos) {
  const now = await runningWalk()
  if (now) return now.walk
  return Object.keys(repos).find((id) => repos[id].open && (repos[id].claim || repos[id].by === 'page' || !held)) || ''
}

/**
 * Run check (the repo's page): whatever level it claims and past the plan-window hold, since a
 * person asked, but never beside a walk already going nor while a fix is open. One the hold stopped
 * between its two runs goes on. Answers `{ ok }`, or why not with `status`.
 */
export function walkNow(id) {
  return oneAtATime(async () => {
    const recipe = await repoById(id)
    if (!recipe) return { ok: false, status: 404, error: 'No such repo in Settings › Repos' }
    const state = await load()
    await settle(state)
    if (await going(state.repos)) return { ok: false, status: 409, error: 'A check is already running; checks go one at a time' }
    let started
    if (state.repos[id]?.open) {
      state.repos[id].by = 'page'
      started = await run(state, recipe)
    } else {
      const { open, landed, skip, own } = (await fixesOf(recipe)) || {}
      if (open) return { ok: false, status: 409, error: 'A fix for the last check is open; the check runs again once it is merged' }
      const again = landed && !(Date.parse(recipe.standard?.walk?.at) > Date.parse(landed.at)) ? landed.tasks : []
      await fetchRepo(recipe)
      started = await begin(state, recipe, { reason: 'walk now', by: 'page', again, skip, own })
    }
    if (started.outcome !== 'failed') return { ok: true }
    await settle(state)
    return { ok: false, status: 400, error: started.text }
  })
}

/** How a repo with no verdict stands: '' never walked, `again` to be tried by itself, `stuck` waiting for a person. */
function silence(recipe, walk) {
  if (recipe.standard?.walk || !walk || walk.open) return ''
  return triesOf(walk) > TRY_AGAIN_MS.length || recipe.standard?.claimed < 3 ? 'stuck' : 'again'
}

/** Why a repo has no verdict, in words its owner can act on (the start check, lane-build.mjs), or ''. */
export async function whyNoVerdict(id) {
  const recipe = await repoById(id)
  if (!recipe || recipe.standard?.walk) return ''
  const walk = walkOf((await load()).repos, recipe)
  if (walk?.open) return 'the walk test is running'
  return { stuck: "walk test gave no verdict: press Run check on the repo's page", again: 'the walk test gave no verdict and is tried again by itself' }[silence(recipe, walk)] || 'the walk test has not run yet'
}

/**
 * What the repo's page shows: the walk going, `{ repo, name, here }`; the last verdict, with what
 * missed twice when it is a fail; with none, how the last walk stands (`silence`), `at` its start; and
 * `fix`, the number of the issue open for a failed one.
 */
export async function walkStatus(id) {
  const { repos } = await load()
  const running = await going(repos)
  const recipe = await repoById(id)
  const walk = recipe && walkOf(repos, recipe)
  const { verdict, at } = recipe?.standard?.walk || {}
  const missed = verdict === 'fail' && walk?.verdict === 'fail' && walk.at === at ? walk.missed.map(({ task, doc, expected, found, reads }) => ({ task, doc, expected, found, reads })) : null
  const silent = recipe ? silence(recipe, walk) : ''
  const { issue } = (recipe && (await Promise.resolve(fixesOf(recipe)).catch(() => null))) || {}
  return {
    running: running ? { repo: running, name: (await repoById(running))?.name || running, here: running === id } : null,
    ...(verdict ? { verdict, at } : {}),
    ...(missed ? { missed } : {}),
    ...(silent ? { silent, at: walk.at } : {}),
    ...(issue ? { fix: issue.number } : {}),
  }
}

/** Called from `serve.mjs` and nowhere else, as the routine runner is, and for the same reason. */
export function startWalkJob() {
  if (timer) return
  // Later than the runner's first tick, which settles a walk that ended while Outpost was down.
  setTimeout(tick, 30 * 1000)
  timer = setInterval(tick, TICK_MS)
}

export function stopWalkJob() {
  clearInterval(timer)
  timer = null
}
