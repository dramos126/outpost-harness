/**
 * Hearing back from Jenkins: which builds a chat is owed the result of, the results as they
 * arrive, and what happens to each (docs/proposals/settings.md, phase 3, step 1).
 *
 * A **watch** is a build a chat cares about: one it started (`jenkins_build`, or a custom
 * push's Jenkins step) — followed by its queue item, then its number — or a commit its push
 * landed, which whatever job builds that commit will report. A **result** reaches here two
 * ways: Jenkins posts it to `/api/jenkins/notify` at the end of the build, and the poller asks
 * Jenkins about the builds Outpost started and the commits it pushed, so a job that does not
 * post is still heard. Either
 * may come first; a build is delivered once.
 *
 * Delivery is a rule, not a fixed act, so a later handler — a local model deciding whether a
 * result is worth a Claude turn (the proposal) — is one more branch here:
 * - a chat waiting in `jenkins_wait` gets it as the tool's answer, and no turn is spent;
 * - otherwise the repo's `jenkinsWake` decides: `failure` (the default) wakes the chat only
 *   for a build that did not succeed, `always` for any, `never` for none;
 * - a chat that was waiting when Outpost restarted — its own deploy restarts Outpost — is
 *   woken whatever the result: it asked, and its tool call died with the old server.
 *
 * Kept in `jenkins-builds.json` in the data dir, so a result posted to the new server after a
 * deploy finds the watch the old one made.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { readJsonFile } from './lib/fsutil.mjs'
import { listRepos, repoById } from './workspaces/catalogue.mjs'
import { jenkinsBuildOfCommit, jenkinsBuildResult, jenkinsJobIndex, jenkinsQueueItem, jobAllowed, lastJenkinsJobIndex, remoteFor, repoKey } from './integrations.mjs'
import { refreshLevels } from './jenkins-levels.ts'
import { settleAfter, settleLists } from './jenkins-lists.ts'
import { notify } from './notify/index.mjs'
import { ensureMirror, git, mirrorPath } from './workspaces/git.mjs'
import { refreshOnBuild } from './workspaces/datasets.mjs'
import * as structured from './launchers/structured.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = process.env.OUTPOST_DATA || path.join(here, '..', 'data')
const FILE = path.join(DATA_DIR, 'jenkins-builds.json')

/** A watch nobody has heard back on in this long is let go: the build is not coming. One that
 *  has heard stays while its result is kept (`poll`). */
const WATCH_TTL_MS = 6 * 60 * 60 * 1000
/** How often the poller asks Jenkins about the builds Outpost started. */
const POLL_MS = 20 * 1000
/** Results kept, newest first: what `jenkins_wait` can answer from, and what no chat owned. */
const KEEP_RESULTS = 100
/** A wait stays inside the session's tool timeout (launchers.md: ten and a half minutes). */
export const WAIT_MS = 9 * 60 * 1000

export const WAKE_RULES = Object.freeze(['failure', 'always', 'never'])
/** Whether this repo's chats are woken by a build: its `jenkinsWake`, else `failure`. */
export const wakeRuleOf = (recipe) => (WAKE_RULES.includes(recipe?.jenkinsWake) ? recipe.jenkinsWake : 'failure')

let state = null
/** watch id -> the `jenkins_wait` calls standing on it */
const waiters = new Map()
let writing = Promise.resolve()

async function load() {
  if (state) return state
  // A file that will not parse is set aside: a lost watch costs one result, a server that will
  // not read its store costs every one after.
  const raw = await readJsonFile(FILE, { aside: true })
  state = {
    watches: Array.isArray(raw?.watches) ? raw.watches : [],
    results: Array.isArray(raw?.results) ? raw.results : [],
    failureChats: raw?.failureChats && typeof raw.failureChats === 'object' ? raw.failureChats : {},
    multibranch: Array.isArray(raw?.multibranch) ? raw.multibranch.map(String) : [],
    held: Array.isArray(raw?.held) ? raw.held : [],
  }
  // A wait standing when the last server stopped cannot be answered by this one; the flag
  // stays, so its result wakes the chat (above).
  return state
}

function persist() {
  const snapshot = JSON.stringify({ version: 1, ...state }, null, 2)
  writing = writing.then(async () => {
    try {
      await fsp.mkdir(DATA_DIR, { recursive: true })
      await fsp.writeFile(`${FILE}.tmp`, snapshot)
      await fsp.rename(`${FILE}.tmp`, FILE)
    } catch (err) {
      console.warn('[outpost] could not save the Jenkins builds:', err?.message || err)
    }
  })
  return writing
}

const keyOf = (r) => `${r.job}#${r.number}`
const shortSha = (s) => String(s || '').slice(0, 7)

/**
 * A job that found nothing of its own in what it was handed stops itself as NOT_BUILT: in a repo
 * every job watches, one push reaches them all, and an empty commit, a merge or a wiped workspace
 * starts a build that ends so within seconds. It is no failure and no build of the push: it never
 * wakes a chat, never answers a wait for "the push's build", and never stops the poller looking
 * for the build that did take the push.
 */
export const NOT_BUILT = 'NOT_BUILT'
/** The job names `job`, or `job` is a multibranch job and this one of its branches. */
const sameJob = (name, job) => {
  const a = String(name || '').toLowerCase()
  const b = String(job || '').toLowerCase()
  return Boolean(b) && (a === b || a.startsWith(`${b}/`))
}
/** Keys of the kept results that are NOT_BUILT. */
const nothingKeys = () => new Set(state.results.filter((r) => r.result === NOT_BUILT).map(keyOf))
/**
 * A commit watch has heard a build of the push: anything but NOT_BUILT. The watch keeps its own
 * NOT_BUILT keys (`notBuilt`), so one whose result has left the kept list is still not a build;
 * the kept list is asked only for a watch from before it did.
 */
const built = (w, nothing = nothingKeys()) => w.heard.some((k) => !(w.notBuilt || []).includes(k) && !nothing.has(k))
/** What a watch heard of `r`, kept on the watch. */
function hear(w, r) {
  w.heard.push(keyOf(r))
  if (r.result === NOT_BUILT) (w.notBuilt ||= []).push(keyOf(r))
}
const jobOfKey = (k) => k.slice(0, k.lastIndexOf('#'))
/** The watch has heard from this job: a real result, or a NOT_BUILT saying the push was not its. */
const heardFrom = (w, job) => w.heard.some((k) => jobOfKey(k).toLowerCase() === String(job).toLowerCase())

/**
 * The results kept: the last hundred real ones and, apart from them, the last hundred NOT_BUILTs.
 * A push to a repo every job watches brings a NOT_BUILT from each job it is not for; counted
 * together, seven pushes to fifteen jobs pushed every real result out.
 */
function trimResults() {
  let real = 0
  let nothing = 0
  state.results = state.results.filter((r) => (r.result === NOT_BUILT ? ++nothing : ++real) <= KEEP_RESULTS)
}

/** A build a chat started: followed from its queue item until it has a number and a result. */
export async function watchBuild({ workspaceId, repoId = '', repoName = '', job, queueUrl = '', number = 0 }) {
  await load()
  const w = { id: randomBytes(4).toString('hex'), workspaceId, repoId, repoName, job, queueUrl, number, at: Date.now(), heard: [] }
  state.watches.push(w)
  await persist()
  hooks.changed()
  return w
}

/** A commit a chat's push landed: any job's build of it is this chat's to hear about. */
export async function watchCommit({ workspaceId, repoId, repoName, commit, branch = '', branches = [] }) {
  await load()
  if (!/^[0-9a-f]{7,40}$/.test(String(commit || ''))) return null
  // `branches`, every branch the push updated, is where the poller looks for a build of it in a
  // multibranch job (`commitJobs`).
  const w = { id: randomBytes(4).toString('hex'), workspaceId, repoId, repoName, commit, branch, branches: branches.map(String).filter(Boolean), at: Date.now(), heard: [] }
  state.watches.push(w)
  await persist()
  hooks.changed()
  return w
}

/** The posted body, made safe to keep, or null for one missing what makes it a build. */
export function normaliseResult(raw) {
  const job = String(raw?.job || '').trim().slice(0, 200)
  const number = Number(raw?.number)
  const result = String(raw?.result || '').trim().toUpperCase().slice(0, 20)
  if (!job || !Number.isInteger(number) || number < 1 || !result) return null
  const commit = String(raw?.commit || '').trim().toLowerCase()
  return {
    job,
    number,
    result,
    commit: /^[0-9a-f]{7,40}$/.test(commit) ? commit : '',
    branch: String(raw?.branch || '').trim().slice(0, 200),
    url: /^https?:\/\//.test(String(raw?.url || '')) ? String(raw.url).slice(0, 500) : '',
    failed: (Array.isArray(raw?.failed) ? raw.failed : []).map((s) => String(s).slice(0, 100)).filter(Boolean).slice(0, 20),
  }
}

/** What a build is known to have failed at — as its job posted it, or as the poller read its log — or none. */
export async function postedFailed(job, number) {
  await load()
  return state.results.find((r) => r.number === number && r.job.toLowerCase() === job.toLowerCase())?.failed || []
}

/** Which watches a result answers: the build itself, or the commit it built. */
function matches(w, r) {
  if (w.heard.includes(keyOf(r))) return false
  if (w.job) return w.job === r.job && w.number === r.number
  return Boolean(w.commit && r.commit && (r.commit.startsWith(w.commit) || w.commit.startsWith(r.commit)))
}

/**
 * A build's result, from the webhook or the poller. Kept, matched to the watches it answers,
 * and delivered to each. Answers what was done with it, for the caller's log.
 */
export async function recordResult(raw, { source = 'webhook' } = {}) {
  await load()
  const r = normaliseResult(raw)
  if (!r) return { ok: false, error: 'A result needs job, number and result' }
  const known = state.results.find((x) => keyOf(x) === keyOf(r))
  if (known) {
    // The second report of the same build — webhook and poller both — fills in what the first
    // lacked and is delivered to nobody again.
    if (!known.commit && r.commit) known.commit = r.commit
    if (!known.failed.length && r.failed.length) known.failed = r.failed
  } else {
    state.results.unshift({ ...r, at: Date.now(), source })
    trimResults()
  }
  const delivered = []
  const kept = known || state.results[0]
  for (const w of state.watches.filter((w) => matches(w, r))) {
    hear(w, r)
    if (w.job) w.done = true
    delivered.push(await deliver(w, kept))
  }
  // A build that *contains* a chat's commit rather than being it: a job that builds main one
  // build at a time takes several chats' pushes in one go, and builds the last — so the chat
  // whose push came first heard nothing and its watch quietly expired. A commit watch that has
  // heard no build yet is answered by one whose commit has it as an ancestor, asked of the
  // repo's mirror (fetched once, if it does not have the built commit yet). Only in the push's
  // first ten minutes, and only while a job on its list has not answered (`settled`): a push
  // whose builds all ended NOT_BUILT stays open six hours, and a later push from elsewhere that
  // failed was told to it as "includes your push" — and, taken, started no failure chat.
  if (r.commit) {
    const seen = new Map()
    const nothing = nothingKeys()
    const now = Date.now()
    for (const w of state.watches.filter((w) => !w.job && w.commit && w.repoId && now - w.at <= CONTAINS_FOR_MS && !w.settled && !built(w, nothing) && !w.heard.includes(keyOf(r)))) {
      if (!(await contains(w.repoId, w.commit, r.commit, seen))) continue
      hear(w, r)
      delivered.push(await deliver(w, kept, { contained: true }))
    }
  }
  // A failure no chat owns — a nightly run, a push from somewhere else — can start one.
  const started = !known && !delivered.length && FAILED.has(r.result) ? await failureChats(kept) : []
  // A job that makes a read dataset (its `refreshedBy`) succeeded: the shared copy is synced in
  // the background, so the next chat reads what it just made (workspaces/datasets.mjs).
  if (!known && r.result === 'SUCCESS') refreshOnBuild(r.job).catch(() => {})
  // A job's first build is what says which repo it builds; the next push there should wait on it.
  if (!known) settleAfter(r.job)
  await persist()
  if (delivered.length || started.length) hooks.changed()
  return { ok: true, result: r, delivered, started }
}

/** How long a push's watch is answered by a build of a later commit that contains it. */
const CONTAINS_FOR_MS = 10 * 60 * 1000

/** Results that mean something needs looking at. ABORTED is somebody's choice, not a fault. */
const FAILED = new Set(['FAILURE', 'UNSTABLE'])

/**
 * The multibranch jobs of an index, kept in the store, so a failure posted while Jenkins's list
 * cannot be read after a restart still finds a branch's chat. Answers the index.
 */
function remember(index) {
  state.multibranch = index.filter((e) => e.kind === 'multibranch').map((e) => e.name)
  return index
}

/**
 * The job a failure chat is kept per: the job, less a multibranch job's branch —
 * `docs-site/main` is `docs-site`'s, `hostlab/firewall-read` its own, not its folder's, which
 * would give every job in `hostlab/` one chat. With no index to ask, the job as named: one more
 * chat is the cheaper mistake than a shared one.
 */
function failureJobOf(job, index) {
  return (index || []).find((e) => e.kind === 'multibranch' && job.startsWith(`${e.name}/`))?.name || job
}

/**
 * A failed build no chat was waiting on, for each repo that asked for it
 * (`jenkinsFailureChats`, a job or a multibranch job on the repo's page): the chat already
 * looking into that job's failures (`failureJobOf`) is told of this one, or a new chat is
 * started to find out why — so a job failing every night is one chat, not one a night. Its
 * permission mode is `dontAsk` and nobody is there at its start, so it reads and reports; it
 * does not push. Discord hears a line either way. `only` and `index` are a held failure's, routed
 * again once Jenkins's job list answers (`routeHeld`).
 */
async function failureChats(r, { only = null, index: given = null } = {}) {
  const out = []
  const held = []
  state.failureChats ||= {}
  // A failed read falls back to the last good one (`lastJenkinsJobIndex`); with none since the
  // start, to the multibranch jobs the store remembers from the last read (`remember`). A name
  // covers only itself and a branch of a multibranch job known so: covering anything under a
  // name let a folder left on a list from before folders were refused start a chat for every
  // job in it. A branch of a multibranch job no read has ever shown starts none.
  const index = given || (await jenkinsJobIndex().catch(() => lastJenkinsJobIndex()))
  const known = index ? remember(index) : state.multibranch.map((name) => ({ name, kind: 'multibranch' }))
  const job = failureJobOf(r.job, known)
  for (const repo of await listRepos()) {
    if (only && !only.includes(repo.id)) continue
    if (!jobAllowed(r.job, repo.jenkinsFailureChats, known)) {
      // With no index at all, a job under a listed name may be a branch of a multibranch job no
      // read has shown, or a job in a folder: which, only the list can say. Held, not dropped.
      const under = (repo.jenkinsFailureChats || []).some((n) => r.job.toLowerCase().startsWith(`${String(n).toLowerCase()}/`))
      if (!index && under) held.push(repo)
      continue
    }
    const key = `${repo.id}\u0000${job}`
    // A key made before jobs in a folder were told apart is the folder's (`hostlab`): its chat
    // is this job's when the build that started it was.
    const legacy = state.failureChats[`${repo.id}\u0000${r.job.split('/')[0]}`]
    const prior = state.failureChats[key] || (String(legacy?.build || '').startsWith(`${r.job}#`) ? legacy : null)
    const live = prior ? (await hooks.workspaces()).find((w) => w.id === prior.workspaceId && w.status === 'ready') : null
    if (live) {
      const rec = (await structured.allRecords()).filter((x) => x.workspaceId === live.id).sort((a, b) => b.startedAt - a.startedAt)[0]
      const sent = rec ? await structured.sendPrompt(rec, failureMessage(r, { again: true })) : { ok: false }
      if (sent.ok) {
        out.push({ repo: repo.name, workspaceId: live.id, how: 'told' })
        await notify({ event: 'jenkins-failure-chat', job: r.job, number: r.number, result: r.result, label: repo.name, again: true })
        continue
      }
    }
    if (!hooks.startChat) continue
    try {
      const tools = [...new Set([...(repo.tools?.length ? repo.tools : ['memory', 'catalogue']), 'jenkins:read'])]
      const m = await hooks.startChat({ name: `${r.job} #${r.number} ${r.result.toLowerCase()}`, repos: [{ id: repo.id }], prompt: failureMessage(r), permissionMode: 'dontAsk', tools })
      state.failureChats[key] = { workspaceId: m.id, at: Date.now(), build: keyOf(r) }
      out.push({ repo: repo.name, workspaceId: m.id, how: 'started' })
      await notify({ event: 'jenkins-failure-chat', job: r.job, number: r.number, result: r.result, label: repo.name })
    } catch (err) {
      console.warn(`[outpost] could not start a chat for ${keyOf(r)}: ${err?.message || err}`)
    }
  }
  if (held.length) {
    state.held = [...state.held.filter((h) => keyOf(h.result) !== keyOf(r)), { result: r, repos: held.map((x) => x.id), at: Date.now() }].slice(-HELD_KEPT)
    for (const repo of held) {
      out.push({ repo: repo.name, how: 'held' })
      await notify({ event: 'jenkins-failure-chat', job: r.job, number: r.number, result: r.result, label: repo.name, held: true })
    }
  }
  return out
}

/** Failures held for want of a job list: at most this many, each for six hours. */
const HELD_KEPT = 20
/** How often a held failure's job list is asked for again after a read that failed. */
const HELD_RETRY_MS = 60 * 1000
let heldTriedAt = 0

/**
 * A failure held because no job list could be read (`failureChats`), routed once one can: a
 * branch of a multibranch job on the list starts its chat then, a job in a folder on it none.
 * Discord was told when it was held, so it is never silent; past six hours it is let go.
 */
async function routeHeld(now) {
  state.held = state.held.filter((h) => now - h.at <= WATCH_TTL_MS)
  if (!state.held.length || now - heldTriedAt < HELD_RETRY_MS) return false
  let index
  try {
    index = await jenkinsJobIndex()
  } catch {
    heldTriedAt = now
    return false
  }
  const held = state.held
  state.held = []
  for (const h of held) await failureChats(h.result, { only: h.repos, index })
  return true
}

/**
 * What a failure chat is sent: the build, and to find out why and say so — not to change
 * anything yet. A note the chat draws and a reminder the session reads, as a wake is, even as
 * a new chat's first message: words of Outpost's drawn as the person's is the `/addRepo` bug.
 */
function failureMessage(r, { again = false } = {}) {
  const why = again
    ? 'The Jenkins job this chat looks into has failed again.'
    : 'No chat was waiting on this Jenkins build, so Outpost started this chat to find out why it failed.'
  return [
    `<outpost-note tone="failure">Jenkins: ${describeResult(r)}</outpost-note>`,
    `<system-reminder>Outpost sent this, not the person. ${why} ${describeResult(r)}.${r.url ? ` ${r.url}` : ''} Read the failure with jenkins_build_log and jenkins_test_report, look at the code it points to, and say in a few lines what failed, why, and what would fix it. Do not change or push anything — the person decides what happens next.</system-reminder>`,
  ].join('\n')
}

/**
 * Whether `commit` has `ancestor` in its history, in this repo's mirror. A commit the mirror
 * does not have is fetched for once per `seen`, which is kept by repo and commit: what was learnt
 * of one built commit says nothing of the next. One it still does not have afterwards is not this
 * repo's, and contains nothing of it.
 */
async function contains(repoId, ancestor, commit, seen) {
  const dir = mirrorPath(repoId)
  const has = () => git(['cat-file', '-e', `${commit}^{commit}`], { cwd: dir }).then(() => true, () => false)
  const key = `${repoId}\u0000${commit}`
  if (!seen.has(key)) {
    let ok = await has()
    if (!ok) {
      const recipe = await repoById(repoId)
      // `remoteFor` inside the chain: it throws when a key cannot be read.
      if (recipe)
        await remoteFor(recipe)
          .then((remote) => ensureMirror(recipe, () => {}, remote))
          .catch((err) => console.warn(`[outpost] jenkins: ${recipe.name} not fetched: ${err?.message || err}`))
      ok = await has()
    }
    seen.set(key, ok)
  }
  if (!seen.get(key)) return false
  return git(['merge-base', '--is-ancestor', ancestor, commit], { cwd: dir }).then(() => true, () => false)
}

/** What NOT_BUILT is said as, wherever a chat reads one. */
export const NOT_BUILT_SAYS = 'NOT_BUILT (the job found nothing of its own to build)'

/** The line a result is told in: `webapp-deploy #42 FAILURE — failed at Test`. */
export function describeResult(r) {
  if (r.result === NOT_BUILT) return `${r.job} #${r.number} ${NOT_BUILT_SAYS}`
  return `${r.job} #${r.number} ${r.result}${r.failed?.length ? ` — failed at ${r.failed.join(', ')}` : ''}`
}

async function deliver(w, r, { contained = false } = {}) {
  // Each wait takes only what it asked for: a wait on one job is not answered by another's
  // build, nor a wait on a push by a job that found nothing of its own in it.
  const standing = waiters.get(w.id) || []
  const taking = standing.filter((x) => x.accept(r))
  if (taking.length) {
    const rest = standing.filter((x) => !taking.includes(x))
    if (rest.length) waiters.set(w.id, rest)
    else {
      waiters.delete(w.id)
      w.waiting = false
    }
    for (const x of taking) x.resolve(r)
    return { watch: w.id, to: 'wait' }
  }
  if (r.result === NOT_BUILT) return { watch: w.id, to: 'none', why: 'not built' }
  const recipe = w.repoId ? await repoById(w.repoId) : null
  const rule = wakeRuleOf(recipe)
  // A wait cut off by a restart has no waiter in this server; one standing here that did not
  // take this result is still waiting for its own.
  const cutOff = Boolean(w.waiting) && !standing.length && (!w.waitJob || sameJob(r.job, w.waitJob))
  const wake = cutOff || rule === 'always' || (rule === 'failure' && r.result !== 'SUCCESS')
  if (!wake) return { watch: w.id, to: 'none', rule }
  const asked = cutOff
  if (cutOff) w.waiting = false
  const rec = (await structured.allRecords()).filter((x) => x.workspaceId === w.workspaceId).sort((a, b) => b.startedAt - a.startedAt)[0]
  if (!rec) return { watch: w.id, to: 'none', error: 'no session in that chat' }
  const sent = await structured.sendPrompt(rec, wakeMessage(w, r, { asked, contained }))
  return { watch: w.id, to: sent.ok ? 'wake' : 'none', error: sent.error }
}

/**
 * What a woken chat is sent. The note is what the chat shows — the reader draws it as a note,
 * never as a message of the person's (harnesses.md); the reminder is what the session reads
 * and the reader hides.
 */
export function wakeMessage(w, r, { asked = false, contained = false } = {}) {
  const ok = r.result === 'SUCCESS'
  const why = w.job
    ? 'the build you started'
    : contained
      ? `a build of ${shortSha(r.commit)}, which includes your push of ${shortSha(w.commit)}${w.branch ? ` from ${w.branch}` : ''} with later work on top,`
      : `the build of ${shortSha(w.commit)}${w.branch ? ` on ${w.branch}` : ''} that your push triggered`
  const tone = ok ? 'success' : 'failure'
  const ask = ok
    ? 'Tell the person in a line; nothing else is needed.'
    : 'Find out what failed — jenkins_build_log and jenkins_test_report if this chat has them, else the console — and fix it if it is your work; if it is not something you can fix, say so in a line.'
  return [
    `<outpost-note tone="${tone}">Jenkins: ${describeResult(r)}</outpost-note>`,
    `<system-reminder>Outpost sent this, not the person: ${why} has finished — ${describeResult(r)}.${r.url ? ` ${r.url}` : ''}${asked ? ' You were waiting on it when Outpost restarted, so your wait was cut off; this is its answer.' : ''} ${ask}</system-reminder>`,
  ].join('\n')
}

/**
 * The `jenkins_wait` tool: the result of one of this chat's builds, as soon as it is known.
 * `job` (and `number`) pick the watch — a build started of it, or a push to a repo that names
 * it, whichever is newer; with neither, the chat's most recent. A result already
 * in — delivered while the chat was not waiting — is answered at once. Resolves null after
 * `WAIT_MS`, or the moment `signal` aborts — the call that is waiting hung up (an interrupted
 * turn) — with the watch left standing and the wait withdrawn. Before that withdrawal, a
 * dropped call kept its place and the result was handed to nobody: no answer, and no wake.
 */
export async function waitFor(workspaceId, { job = '', number = 0 } = {}, ms = WAIT_MS, signal = null) {
  await load()
  const n = Number(number) || 0
  // A push's watch has no job of its own: it is the one meant when its repo names `job` (or a
  // build of `job` has answered it). Matching only a started build's job answered a wait right
  // after a push with "nothing to wait on", or with the build the chat had started before it.
  const names = new Map()
  for (const w of state.watches) if (job && w.workspaceId === workspaceId && !w.job && w.repoId && !names.has(w.repoId)) names.set(w.repoId, (await repoById(w.repoId))?.jenkinsJobs || [])
  const pushOf = (w) => names.get(w.repoId)?.some((name) => sameJob(job, name)) || w.heard.some((k) => sameJob(k.slice(0, k.lastIndexOf('#')), job))
  // A number names one build: the watch already known to have it comes before a newer push
  // whose build of `job` may be another number.
  const has = (w) => Boolean(n) && (w.job ? w.number === n : w.heard.some((k) => k.endsWith(`#${n}`) && sameJob(jobOfKey(k), job)))
  // A build of `job` the chat started and has not heard back on comes before any push: in a repo
  // every job watches, every push names every job, and the newer push's NOT_BUILT of it answered
  // a wait for the build the chat had just started.
  const pending = (w) => Boolean(job && w.job && !w.done)
  const ours = state.watches
    .filter((w) => w.workspaceId === workspaceId)
    .filter((w) => (w.job ? (!job || sameJob(w.job, job)) && (!n || w.number === n) : job ? pushOf(w) : !n))
    .sort((a, b) => Number(has(b)) - Number(has(a)) || Number(pending(b)) - Number(pending(a)) || b.at - a.at)
  const w = ours[0]
  if (!w) return { error: job ? `This chat has started no build of ${job}, and pushed to no repo whose Jenkins jobs (jenkinsJobs) include it` : 'This chat has started no build and pushed nothing to wait on' }
  // What answers: a started build's own result; for a push, a build of `job` (`number`, if
  // given) or, with no job, the first build that took the push — never a NOT_BUILT.
  const accept = w.job ? () => true : job ? (r) => sameJob(r.job, job) && (!n || r.number === n) : (r) => r.result !== NOT_BUILT
  const nothing = () => state.results.filter((r) => w.heard.includes(keyOf(r)) && r.result === NOT_BUILT && (!job || sameJob(r.job, job)))
  const heard = state.results.find((r) => w.heard.includes(keyOf(r)) && accept(r))
  if (heard) return { watch: w, result: heard }
  if (signal?.aborted) return { watch: w, result: null, nothing: nothing() }
  w.waiting = true
  w.waitJob = job
  await persist()
  let mine
  let timer
  const result = await new Promise((resolve) => {
    mine = { resolve, accept }
    waiters.set(w.id, [...(waiters.get(w.id) || []), mine])
    timer = setTimeout(() => resolve(null), ms)
    signal?.addEventListener('abort', () => resolve(null), { once: true })
  })
  clearTimeout(timer)
  if (!result) {
    // Timed out or hung up: this wait is withdrawn, and the watch reverts to the repo's rule
    // unless another wait still stands on it.
    const rest = (waiters.get(w.id) || []).filter((f) => f !== mine)
    if (rest.length) waiters.set(w.id, rest)
    else {
      waiters.delete(w.id)
      w.waiting = false
      await persist()
    }
  }
  return { watch: w, result, nothing: result ? [] : nothing() }
}

/**
 * `jenkins_wait`'s answer. A push's build may never come — a job whose included regions leave
 * out what the push changed starts none, and Outpost cannot see that — so a wait on one that
 * did not come says so rather than promising it.
 */
export function waitAnswer({ watch: w, result, nothing = [] }, { job = '' } = {}) {
  if (result) return `${describeResult(result)}${result.url ? `\n${result.url}` : ''}`
  if (w.job) return `${w.job}${w.number ? ` #${w.number}` : ''} has not reported yet after nine minutes. Call jenkins_wait again to keep waiting, or carry on — you are woken if it fails.`
  const none = nothing.length ? ` ${nothing.map((r) => `${r.job} #${r.number}`).join(', ')} found nothing of ${nothing.length === 1 ? 'its' : 'their'} own in it (NOT_BUILT).` : ''
  return `No build of ${shortSha(w.commit)}${job ? ` by ${job}` : ''} has reported in nine minutes.${none} One may still be queued, or none may come: a job whose included regions leave out what the push changed starts no build. Call jenkins_wait again to keep waiting, or carry on — you are woken if one fails.`
}

/** One pass of the poller: each build Outpost started that has no result yet, asked about. */
export async function poll() {
  await load()
  const now = Date.now()
  let changed = false
  for (const w of state.watches) {
    if (!w.job || w.done || now - w.at > WATCH_TTL_MS) continue
    try {
      if (!w.number && w.queueUrl) {
        const q = await jenkinsQueueItem(w.queueUrl)
        if (q.cancelled) {
          w.done = true
          changed = true
          continue
        }
        if (q.number) {
          w.number = q.number
          changed = true
        }
      }
      if (!w.number) continue
      const b = await jenkinsBuildResult(w.job, w.number)
      if (b.result) await recordResult(b, { source: 'poll' })
    } catch {
      /* Jenkins unreachable or not configured: the webhook may still answer, and the next pass tries */
    }
  }
  await pollCommits(now)
  if (await routeHeld(now)) changed = true
  const before = state.watches.length
  // A watch is kept six hours, open to every job it may hear from, and after that as long as a
  // result it heard is: `jenkins_wait` answers from it, and the chat's Builds list is drawn from
  // it. Kept only while its results were, a push whose NOT_BUILTs had left the list was dropped
  // with a slow job's build still to come.
  const kept = new Set(state.results.map(keyOf))
  state.watches = state.watches.filter((w) => now - w.at <= WATCH_TTL_MS || w.heard.some((k) => kept.has(k)))
  if (changed || state.watches.length !== before) {
    await persist()
    hooks.changed()
  }
}

/**
 * How often a pushed commit that has heard no build is looked for: each look is a call per job
 * and branch, and with included regions most jobs on a repo's list never build a given push — 15
 * jobs looked at every minute for six hours is 5,400 calls a push. A push's build is in Jenkins
 * within a few minutes (hook, poll, queue), so every minute for the first ten, then every ten
 * minutes until the six hours end: a build queued behind a long one is still heard, at most ten
 * minutes late, and a job that posts its result is heard at once regardless.
 */
const COMMIT_POLL_MS = 60 * 1000
const COMMIT_POLL_SLOW_MS = 10 * 60 * 1000
const COMMIT_POLL_FAST_FOR_MS = 10 * 60 * 1000
/** And every minute while a `jenkins_wait` stands on the watch: the chat is waiting now. */
const commitPollEvery = (age, waited) => (waited || age < COMMIT_POLL_FAST_FOR_MS ? COMMIT_POLL_MS : COMMIT_POLL_SLOW_MS)

/**
 * The jobs a commit watch's build could be under: each job its repo names, and for a
 * multibranch job, the branches the push updated (`docs-site/main`). The index says which a
 * name is: a folder lists its jobs as a multibranch job lists branches, and was once polled as
 * `<folder>/<branch>`, which names nothing. A folder is skipped; a name the index does not
 * list (a job's branch, one Jenkins no longer has) is taken as it is.
 */
async function commitJobs(repo, w) {
  const kinds = new Map((await jenkinsJobIndex()).map((e) => [e.name, e.kind]))
  const out = []
  for (const job of repo?.jenkinsJobs || []) {
    const kind = kinds.get(job)
    if (kind === 'folder') continue
    if (kind !== 'multibranch') out.push(job)
    else for (const b of w.branches?.length ? w.branches : [w.branch].filter(Boolean)) out.push(`${job}/${encodeURIComponent(b)}`)
  }
  return out
}

/**
 * A push to a job that does not post its result was heard only by a wait that asked Jenkins
 * itself; with no wait, the chat never heard. So the poller also looks (`commitPollEvery`) for a
 * build of each pushed commit that has heard nothing, on the jobs its repo names. Whatever
 * finds a build first — this or the webhook — delivers it; `recordResult` delivers once.
 */
async function pollCommits(now) {
  for (const w of state.watches) {
    if (w.job || !w.commit || !w.repoId || now - w.at > WATCH_TTL_MS) continue
    if (now - (w.polledAt || 0) < commitPollEvery(now - w.at, waiters.get(w.id)?.length)) continue
    w.polledAt = now
    try {
      // Every job on the list that has not answered this push: a push touching two jobs'
      // folders is two builds, and stopping at the first left a slower one's failure unheard.
      // A job is done with when it has a result here or ended NOT_BUILT.
      const open = (await commitJobs(await repoById(w.repoId), w)).filter((j) => !heardFrom(w, j))
      // Every job has answered: builds of later commits no longer answer this push.
      if (!open.length) w.settled = true
      for (const job of open) {
        const number = await jenkinsBuildOfCommit(job, w.commit)
        if (!number) continue
        const known = state.results.find((r) => r.job === job && r.number === number)
        if (known) {
          // Heard already, by a watch from before this one: this one hears it too.
          if (!w.heard.includes(keyOf(known))) await recordResult({ ...known, commit: w.commit }, { source: 'poll' })
          continue
        }
        const b = await jenkinsBuildResult(job, number)
        if (b.result) await recordResult({ ...b, commit: w.commit }, { source: 'poll' })
      }
    } catch {
      /* as above: the webhook may still answer, and the next pass tries */
    }
  }
}

/**
 * How Jenkins stands on a pushed commit, for the agent lane, which has no chat to wake
 * (lane-checks.mjs): `{ built: [{ job, number, result }], due: [job] }`. `built` is each job's latest
 * build of it, `result` null while it runs, one that ended NOT_BUILT left out; `due` the multibranch
 * jobs the repo names with no build of it yet, since those build every branch. Any other job the repo
 * names builds what it is set to, so its silence says nothing. Throws when Jenkins cannot be read.
 */
export async function buildsOf(repo, { commit, branch }) {
  await load()
  const heard = new Map()
  for (const r of state.results) if (r.commit && commit.startsWith(r.commit) && !heard.has(r.job)) heard.set(r.job, { job: r.job, number: r.number, result: r.result })
  const due = []
  if (repo?.jenkinsJobs?.length) {
    const kinds = new Map((await jenkinsJobIndex()).map((e) => [e.name, e.kind]))
    for (const name of repo.jenkinsJobs.filter((j) => kinds.get(j) === 'multibranch')) {
      const job = `${name}/${encodeURIComponent(branch)}`
      if (heard.has(job)) continue
      const number = await jenkinsBuildOfCommit(job, commit)
      if (number) heard.set(job, { job, number, result: (await jenkinsBuildResult(job, number)).result })
      else due.push(job)
    }
  }
  return { built: [...heard.values()].filter((b) => b.result !== NOT_BUILT), due }
}

/**
 * How the deploy of a commit the server merged stands (lane-deploy.mjs). No chat owns it, so there
 * is no watch: Jenkins is asked each time, and a restart loses nothing. `{ job, number, result, url,
 * failed, error }` for each job of `jobs` not in `passed`: `number` 0 where none has built it,
 * `result` null while one runs, `error` where Jenkins would not say. A job that built the commit only
 * inside a later one, heard since `since`, is judged by that build. Throws with no job list.
 */
export async function deployOf(repo, { jobs, commit, branch, since, passed = [] }) {
  await load()
  // An empty one would match every result that names a commit.
  if (!commit) throw new Error('GitHub named no merge commit')
  const names = (await commitJobs({ jenkinsJobs: jobs }, { branch })).filter((j) => !passed.includes(j))
  const seen = new Map()
  const out = []
  for (const job of names) {
    const heard = state.results.filter((r) => r.commit && r.job.toLowerCase() === job.toLowerCase())
    try {
      let got = heard.find((r) => r.commit.startsWith(commit) || commit.startsWith(r.commit))
      if (!got) {
        const number = await jenkinsBuildOfCommit(job, commit)
        if (number) got = await jenkinsBuildResult(job, number)
      }
      // Oldest first: the first build to take it is its deploy.
      for (const r of got ? [] : heard.reverse()) {
        if (r.at < since || r.result === NOT_BUILT || !(await contains(repo.id, commit, r.commit, seen))) continue
        got = r
        break
      }
      out.push({ job, number: got?.number || 0, result: got?.result || null, url: got?.url || '', failed: got?.failed || [] })
    } catch (err) {
      out.push({ job, number: 0, result: null, url: '', failed: [], error: String(err?.message || err) })
    }
  }
  return out
}

/** How often Jenkins is asked whether a job has started building a repo that does not name it. */
const DISCOVER_MS = 60 * 60 * 1000

/**
 * The hourly look at Jenkins's jobs. Each one's level is read from its Jenkinsfile, and the owner
 * told of those that wait for them (jenkins-levels.ts `refreshLevels`). Then each job is put on the
 * lists of the repos it builds, or that is proposed (jenkins-lists.ts).
 */
export async function discoverJobs() {
  await load()
  let index
  try {
    index = await jenkinsJobIndex()
  } catch {
    return // Jenkins unreachable or not set up: the next pass asks again
  }
  // Read again next hour; until then a job is judged by what the store has, or asks.
  await refreshLevels(index, null, { retry: true }).catch((err) => console.warn(`[outpost] the Jenkins job levels were not read: ${err?.message || err}`))
  const before = JSON.stringify(state.multibranch)
  remember(index)
  if (JSON.stringify(state.multibranch) !== before) await persist()
  await settleLists(index).catch((err) => console.warn(`[outpost] the repos' Jenkins lists were not checked: ${err?.message || err}`))
}

let timer = null
let discoverTimer = null
/** Started by `serve.mjs` alone, like the other supervisors: only a running server polls. */
export function startJenkinsPoller() {
  if (timer) return
  timer = setInterval(() => poll().catch(() => {}), POLL_MS)
  timer.unref?.()
  discoverTimer = setInterval(() => discoverJobs().catch(() => {}), DISCOVER_MS)
  discoverTimer.unref?.()
  // And once soon after a start, so a pipeline made while Outpost was down is not an hour late.
  setTimeout(() => discoverJobs().catch(() => {}), 60 * 1000).unref?.()
}

/** The results and the watches, for the page and for a person reading the store. */
export async function jenkinsState() {
  await load()
  return { watches: state.watches, results: state.results }
}

/** How many builds a chat's Workspace section is handed; it shows three and folds the rest. */
const BUILDS_SHOWN = 10

/** commit -> its subject line, read once from a mirror: the roster asks every few seconds. */
const subjects = new Map()

/** A commit's subject, from the repo's mirror, or `''` for one the mirror does not have (yet). */
async function subjectOf(repoId, commit) {
  if (!repoId || !commit) return ''
  const key = `${repoId}:${commit}`
  if (subjects.has(key)) return subjects.get(key)
  const s = (await git(['log', '-1', '--format=%s', commit], { cwd: mirrorPath(repoId) }).catch(() => '')).trim()
  // A miss is not cached: the mirror may fetch the commit on the next push or start.
  if (s) subjects.set(key, s)
  return s
}

/**
 * A chat's builds, for its Workspace section: newest first, the last ten — it shows three and
 * folds the rest. A build it started shows from the moment it is queued; a push shows as
 * "waiting for a build" until a job builds it, then as each build that did — the waiting row
 * only where the push's repo names a job. `[{ job, number,
 * result, url, commit, subject, why, at }]` — `result` `QUEUED` or `RUNNING` until there is
 * one, `why` `started` or `push`, `subject` the commit's first line where the mirror has it.
 */
export async function buildsFor(workspaceId) {
  await load()
  const out = []
  const now = Date.now()
  for (const w of state.watches.filter((x) => x.workspaceId === workspaceId)) {
    const all = state.results.filter((r) => w.heard.includes(keyOf(r)))
    // A push's NOT_BUILT is a job saying the push was not its: no row. One a chat started is shown.
    const heard = w.job ? all : all.filter((r) => r.result !== NOT_BUILT)
    const why = w.job ? 'started' : 'push'
    if (heard.length) {
      for (const r of heard) out.push({ job: r.job, number: r.number, result: r.result, url: r.url, commit: r.commit || w.commit || '', repoId: w.repoId, why, at: r.at })
    } else if (w.heard.length > all.length) {
      // Heard, and the result has since left the hundred kept: not a build still running.
      continue
    } else if (w.job) {
      out.push({ job: w.job, number: w.number || 0, result: w.number ? 'RUNNING' : 'QUEUED', url: '', commit: '', repoId: w.repoId, why, at: w.at })
    } else if (now - w.at <= WATCH_TTL_MS && (await repoById(w.repoId))?.jenkinsJobs?.length) {
      // A repo that names no job has nothing to wait for: the row would wait out the watch's
      // six hours. The watch itself stays, so a build from a job it does not name still lands.
      // One that heard only NOT_BUILTs outlives the six hours (it is kept with them): not its row.
      out.push({ job: '', number: 0, result: 'WAITING', url: '', commit: w.commit, repoId: w.repoId, why, at: w.at })
    }
  }
  // A build that contained several of the chat's pushes answered each of them; it is one build.
  const seen = new Set()
  const once = out.filter((b) => {
    if (!b.job) return true
    const k = `${b.job}#${b.number}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  const shown = once.sort((a, b) => b.at - a.at).slice(0, BUILDS_SHOWN)
  for (const b of shown) {
    b.subject = await subjectOf(b.repoId, b.commit)
    delete b.repoId
  }
  return shown
}

/**
 * What the rest of the server is handed in rather than imported, since it imports this:
 * `changed()` when a chat's builds moved (the events loop pushes a fresh roster), and
 * `startChat(spec)` to start one (the workspace layer's `createWorkspace`).
 */
let hooks = { changed: () => {}, startChat: null, workspaces: async () => [] }
export function configureJenkins(next) {
  hooks = { ...hooks, ...next }
}
