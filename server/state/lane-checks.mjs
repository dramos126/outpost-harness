/**
 * Whether a pull request's head may be reviewed (docs/modules/lane-review.md, *Its checks*): GitHub's
 * check runs and statuses, read as `outpost-reviewer`, Jenkins's builds of the commit, and the build
 * of the repo's own pull request job (`prJob`), taken together. Only what was read whole is an answer; nothing here decides what follows from one.
 */
import { githubAs } from '../github-apps.mjs'
import { githubBranchHead, githubHeadChecks, githubRequiredChecks, githubRun, githubRuns, jenkinsBuildLog } from '../integrations.mjs'
import { buildsOf } from '../jenkins-results.mjs'
import { prBuildOf } from '../pr-builds.mjs'

export const REVIEWER = 'reviewer'

const asReviewer = (run) => githubAs(REVIEWER, run)
/** The push gate posts these itself, so one on a commit does not say that anything builds it. */
const ours = (name) => /^outpost\//i.test(name)
const PASSED = new Set(['success', 'skipped'])
/** Jenkins's words. ABORTED is somebody's choice and no verdict: it waits, as a build cancelled on GitHub does. */
const JENKINS = { SUCCESS: 'success', FAILURE: 'failure', UNSTABLE: 'failure' }
/** Failed jobs whose logs are read, and how much of each a build run is handed. */
const LOGS = 3
const LOG = { lines: 60, bytes: 4000 }

const message = (err) => String(err?.message || err)
/** A no from GitHub about what the app may do, and not GitHub being away. */
const refusal = (err) => Boolean(err?.githubApp) && !(err.status >= 500)

/** What the base's rules ask for by name. Throws when a source was not read, unless the plan has no such thing. */
async function requiredBy(url, base) {
  const { rulesets, classic } = await githubRequiredChecks(url, base)
  const unread = [rulesets, classic].find((s) => !s.read && !s.unavailable)
  if (unread) throw new Error(`which checks ${base} requires could not be read: ${unread.reason}`)
  return [...new Set([...(rulesets.checks || []), ...(classic.checks || [])])]
}

/** Jenkins on a head: `buildsOf`, with `own`, how the repo's `prJob` stands on it, or null where it names none. */
async function jenkinsOf(repo, { sha, branch }, apart = false) {
  const { built, due } = await buildsOf(repo, { commit: sha, branch })
  if (!repo?.prJob) return { built, due, own: null }
  // Asked of Jenkins by its parameter, never taken from what was heard of the commit.
  const mine = repo.prJob.toLowerCase()
  return { built: built.filter((b) => b.job.toLowerCase() !== mine), due: due.filter((j) => j.toLowerCase() !== mine), own: apart ? null : await prBuildOf(repo.prJob, sha) }
}

/**
 * How a head's checks stand: `{ state, why, failed }`. `green` is every check passed and none missing;
 * `red`, one failed and none still to come; `waiting`, not known yet, `why` naming what for;
 * `refused`, an app that may not read them, `why` naming the permission; `unread`, no answer.
 *
 * Missing is what the base requires, a multibranch job's build, or, with no GitHub check on the head,
 * any check where the base's own tip has one: a repo with none anywhere has no CI, and its head is
 * green at once. `alone`: the owner asked for the review after a silence, so nothing missing is waited for,
 * but `prJob`'s build: that repo's owner has said what must pass. While it is not over, `own` says so:
 * its `job`, and `on` while it is queued or running. `apart`: how all but `prJob`'s own build stands.
 */
export async function checksOf(repo, { url, sha, branch, base, alone = false, apart = false }) {
  try {
    return await asReviewer(async () => {
      const { built, due, own } = await jenkinsOf(repo, { sha, branch }, apart)
      const onGithub = await githubHeadChecks(url, sha)
      const checks = [...onGithub, ...(own?.verdict ? [{ name: `Jenkins ${own.job} #${own.number}`, result: own.verdict, detail: own.failed.join(', ') }] : []), ...built.map((b) => ({ name: `Jenkins ${b.job} #${b.number}`, result: b.result ? JENKINS[b.result] || b.result.toLowerCase() : 'pending', detail: '' }))]
      const failed = checks.filter((c) => c.result === 'failure').map((c) => `${c.name}${c.detail ? `: ${c.detail}` : ''}`)
      const open = checks.filter((c) => c.result !== 'failure' && !PASSED.has(c.result)).map((c) => (c.result === 'pending' ? c.name : `${c.name} (${c.result})`))
      if (own && !own.verdict) open.push(`Jenkins ${own.job} (${own.why})`)
      if (!alone) {
        const names = new Set(checks.map((c) => c.name.toLowerCase()))
        open.push(...due.map((job) => `Jenkins ${job}`), ...(await requiredBy(url, base)).filter((name) => !names.has(name.toLowerCase())))
        const none = !open.length && !onGithub.some((c) => !ours(c.name))
        if (none && (await githubHeadChecks(url, await githubBranchHead(url, base))).some((c) => !ours(c.name))) open.push(`any check at all, as ${base} has`)
      }
      if (open.length) return { state: 'waiting', why: open.join(', '), failed, ...(own && !own.verdict ? { own: { job: own.job, on: own.on } } : {}) }
      return { state: failed.length ? 'red' : 'green', why: failed.join('; '), failed }
    })
  } catch (err) {
    return { state: refusal(err) ? 'refused' : 'unread', why: message(err), failed: [] }
  }
}

/** The end of the logs of what failed on a head, a part a job, for a build run to read as data. What cannot be read says so in its place. */
export async function failureLog(repo, { url, sha, branch }) {
  const parts = []
  const add = (name, text) => parts.length < LOGS && parts.push(`== ${name}\n${text}`)
  try {
    await asReviewer(async () => {
      const { runs } = await githubRuns(url, { commit: sha })
      for (const r of runs.filter((x) => ['failure', 'timed_out', 'startup_failure'].includes(x.result)).slice(0, LOGS)) {
        const run = await githubRun(url, r.id, LOG)
        for (const j of run.failed) add(`${run.workflow}, job ${j.name}${j.steps.length ? `, step ${j.steps.join(', ')}` : ''}`, j.text)
      }
    })
  } catch (err) {
    add('GitHub Actions', `(its log could not be read: ${message(err)})`)
  }
  try {
    const { built, own } = await jenkinsOf(repo, { sha, branch })
    for (const b of [...(own?.verdict === 'failure' ? [own] : []), ...built.filter((x) => JENKINS[x.result] === 'failure')]) {
      const log = await jenkinsBuildLog(b.job, b.number, LOG)
      for (const s of log.sections.length ? log.sections : [{ stage: '', text: log.tail }]) add(`Jenkins ${b.job} #${b.number}${s.stage ? `, stage ${s.stage}` : ''}`, s.text)
    }
  } catch (err) {
    add('Jenkins', `(its log could not be read: ${message(err)})`)
  }
  return parts.join('\n\n')
}
