/**
 * Which repo's list a Jenkins job is on (integrations-ci-lists.md): a job goes on the lists of the
 * repos its builds check out, by itself, and off the list of the repo that only holds its
 * Jenkinsfile. Where the owner ticked or unticked that job by hand (`jenkinsHand` on the repo), it is
 * proposed instead, and waits on the job's row in Settings › Integrations › Jenkins.
 *
 * What waits, and what was declined, is on the job's record in jenkins-levels.ts's store, so it
 * follows a move or delete with the level.
 */
import { forgetJenkinsJobIndex, githubRepoOf, jenkinsJobConfig, jenkinsJobIndex, jobAllowed, repoKey } from './integrations.mjs'
import { readSettings } from './config.mjs'
import { checkJob } from './jenkins-job-xml.ts'
import { change, fold, readStore, recordOf, type Move } from './jenkins-levels.ts'
import { notify } from './notify/index.mjs'
import { editRepo, listRepos } from './workspaces/catalogue.mjs'

type Entry = { name: string; kind: string; branches: string[]; repos: string[] }
type Step = { kind: string; job?: string }
type Repo = { id: string; name: string; url: string; push?: string; jenkinsJobs?: string[]; jenkinsHand?: string[]; pushCustom?: { steps: Step[] } }

const has = (list: string[] | undefined, job: string): boolean => (list || []).some((j) => fold(j) === fold(job))
const without = (list: string[] | undefined, job: string): string[] => (list || []).filter((j) => fold(j) !== fold(job))
const listed = (r: Repo, e: Entry, index: Entry[]): boolean => jobAllowed(e.name, r.jenkinsJobs, index)
const keyOf = (moves: Move[]): string => JSON.stringify(moves.map((m) => [m.id, m.on]))

/**
 * `jenkinsHand` after the owner saved `next` as the repo's list: what they changed joins it. Absent
 * stays absent: that repo has not been through `settleLists`, which takes everything there as theirs.
 */
export function handAfter(was: { jenkinsJobs?: string[]; jenkinsHand?: string[] } | null | undefined, next: unknown): string[] | undefined {
  if (!was?.jenkinsHand) return undefined
  if (!Array.isArray(next)) return was.jenkinsHand
  const now = next.map((j) => String(j || '').trim().replace(/^\/+|\/+$/g, '')).filter(Boolean)
  const had = was.jenkinsJobs || []
  const changed = [...now.filter((j) => !has(had, j)), ...had.filter((j) => !has(now, j))]
  return [...was.jenkinsHand, ...changed.filter((j) => !has(was.jenkinsHand, j))]
}

/** The repo a job's Jenkinsfile is in: null for a job with none, undefined when it could not be read. */
async function scriptRepo(job: string, repos: Repo[]): Promise<Repo | null | undefined> {
  const got = await jenkinsJobConfig(job).catch(() => null)
  const check = got && !got.unreadable && got.xml ? checkJob(got.xml) : null
  if (!check) return undefined
  if (check.kind !== 'pipeline-scm') return null
  const key = githubRepoOf(check.fields.url) ? repoKey(check.fields.url) : ''
  return (key && repos.find((r) => repoKey(r.url) === key)) || null
}

/** What the lists lack for `e`, by what its last build checked out; null when that does not say. */
async function movesFor(e: Entry, repos: Repo[], index: Entry[], pushes: string[]): Promise<Move[] | null> {
  const builds = repos.filter((r) => e.repos.includes(repoKey(r.url)))
  if (!builds.length) return null
  let owners = builds
  let script: Repo | null | undefined = null
  if (builds.length > 1 && e.kind === 'job') {
    // Settled already, as far as can be told without reading its config: on one of them only.
    script = await scriptRepo(e.name, repos)
    if (script === undefined) return null
    if (script) owners = builds.filter((r) => r !== script)
  } else if (builds.length === 1 && repos.some((r) => r !== builds[0] && has(r.jenkinsJobs, e.name))) {
    // A build that stopped before it reached the project checked out only the Jenkinsfile's repo.
    return null
  }
  const moves: Move[] = owners.filter((r) => !listed(r, e, index)).map((r) => ({ id: r.id, name: r.name, on: true }))
  // A custom push may start only a job on its repo's list: taken off, that push would be refused.
  const pushed = (r: Repo) => has(pushes, e.name) || (r.pushCustom?.steps || []).some((s) => s.kind === 'jenkins' && fold(s.job || '') === fold(e.name))
  if (script && !owners.includes(script) && has(script.jenkinsJobs, e.name) && !pushed(script)) moves.push({ id: script.id, name: script.name, on: false })
  return moves
}

/** Put `moves` in the catalogue. Without `approved`, a repo the owner has since set by hand is left. Answers those done. */
async function apply(job: string, moves: Move[], approved: boolean): Promise<Move[]> {
  const done: Move[] = []
  for (const m of moves) {
    const did = await editRepo(m.id, (r: Repo) => {
      if (!approved && (!r.jenkinsHand || has(r.jenkinsHand, job))) return null
      const jobs = without(r.jenkinsJobs, job)
      return { ...r, jenkinsJobs: m.on ? [...jobs, job] : jobs, jenkinsHand: without(r.jenkinsHand, job) }
    })
    if (did) done.push(m)
    // Not on the repo it builds, so it stays on the one it was on: a job on no list is waited on by no push.
    else if (m.on) break
  }
  return done
}

let queue: Promise<unknown> = Promise.resolve()
/** One pass or answer at a time, so nothing is told twice. */
function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn)
  queue = next.catch(() => {})
  return next
}

/**
 * Bring the lists up to what Jenkins builds, for every job of `index` (`only` those named): the hourly
 * pass, and each build's result. The first pass over a repo takes its list, and every job that
 * builds it, as the owner's: which of those they chose is not known.
 */
export function settleLists(index: Entry[], only: string[] | null = null): Promise<void> {
  return inTurn(async () => {
    for (const r of (await listRepos()) as Repo[]) {
      if (r.jenkinsHand) continue
      const mine = index.filter((e) => e.repos.includes(repoKey(r.url))).map((e) => e.name)
      await editRepo(r.id, (now: Repo) => (now.jenkinsHand ? null : { ...now, jenkinsHand: [...new Set([...(now.jenkinsJobs || []), ...mine])] }))
    }
    const settings = (await readSettings()) as unknown as { push?: { custom?: { steps?: Step[] } } }
    const pushes = (settings.push?.custom?.steps || []).filter((s) => s.kind === 'jenkins').map((s) => s.job || '')
    const wanted = only && new Set(only.map(fold))
    const moved: { job: string; moves: Move[] }[] = []
    const waits = new Map<string, Move[]>()
    for (const e of index) {
      if (e.kind === 'folder' || (wanted && !wanted.has(fold(e.name)))) continue
      const repos = (await listRepos()) as Repo[]
      const moves = await movesFor(e, repos, index, pushes)
      if (!moves) continue
      const byHand = moves.some((m) => has(repos.find((r) => r.id === m.id)?.jenkinsHand, e.name))
      if (moves.length && !byHand) {
        const done = await apply(e.name, moves, false)
        if (done.length) moved.push({ job: e.name, moves: done })
        waits.set(e.name, [])
      } else waits.set(e.name, moves)
    }
    const store = await change((s) => {
      for (const [job, moves] of waits) {
        const r = s.jobs.get(fold(job)) || (moves.length ? recordOf(s, job) : null)
        if (!r) continue
        // Declined for good, until what is proposed is something else or is no longer called for.
        if (r.moveNo && r.moveNo !== keyOf(moves)) delete r.moveNo
        if (!moves.length || r.moveNo) {
          delete r.move
          delete r.moveTold
        } else if (!r.move || keyOf(r.move) !== keyOf(moves)) {
          r.move = moves
          delete r.moveTold
        }
      }
    })
    if (moved.length) await notify({ event: 'jenkins-lists', jobs: moved })
    const due = [...store.jobs.values()].filter((r) => r.move && !r.moveTold)
    if (!due.length) return
    const res = (await notify({ event: 'jenkins-lists-confirm', jobs: due.map((r) => ({ job: r.name, moves: r.move })) })) as { ok?: boolean; unconfigured?: boolean }
    // Not taken: the next pass tells again.
    if (!res?.ok && !res?.unconfigured) return
    await change((s) => {
      for (const was of due) {
        const r = s.jobs.get(fold(was.name))
        if (r?.move && keyOf(r.move) === keyOf(was.move as Move[])) r.moveTold = true
      }
    })
  })
}

/** After a build of `job` ended: what it checked out is known now. Never throws. */
export async function settleAfter(job: string): Promise<void> {
  try {
    forgetJenkinsJobIndex()
    await settleLists((await jenkinsJobIndex()) as Entry[], [job])
  } catch (err) {
    console.warn(`[outpost] the repos' Jenkins lists were not checked after ${job}:`, (err as Error)?.message || err)
  }
}

/** What waits for the owner on `job`, brought up to date first: the moves, or none. */
export async function waitingMove(job: string): Promise<Move[]> {
  await settleAfter(job)
  return (await readStore()).jobs.get(fold(job))?.move || []
}

/** `put on app's jobs, taken off lab's`. */
export const movesWords = (moves: Move[]): string => moves.map((m, i) => `${m.on ? 'put on' : 'taken off'} ${m.name}'s${i ? '' : ' jobs'}`).join(', ')

/**
 * The owner's answer to what waits on `job`, for the `moves` the page showed. A yes puts it on the
 * lists, which are then Outpost's to keep again; a no leaves them and is not asked again. Throws the refusal.
 */
export function answerMove(body: { job?: unknown; move?: unknown; moves?: unknown }): Promise<void> {
  return inTurn(async () => {
    const key = fold(String(body.job || ''))
    const r = (await readStore()).jobs.get(key)
    const shown = Array.isArray(body.moves) ? keyOf(body.moves as Move[]) : ''
    if (!r?.move || keyOf(r.move) !== shown) throw new Error('That is not what waits for you any more — look at the job again')
    if (body.move !== 'yes' && body.move !== 'no') throw new Error('The answer is yes or no')
    if (body.move === 'yes') {
      const done = await apply(r.name, r.move, true)
      if (done.length < r.move.length) throw new Error('A repo it names is no longer in Settings › Repos')
    }
    await change((s) => {
      const now = s.jobs.get(key)
      if (!now) return
      if (body.move === 'no') now.moveNo = shown
      delete now.move
      delete now.moveTold
    })
  })
}
