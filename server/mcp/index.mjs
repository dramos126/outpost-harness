/**
 * Outpost as an MCP server to its own sessions.
 *
 * A session started in a workspace is launched with `--mcp-config` pointing at `POST /mcp` on
 * this server with a per-workspace bearer token. The tools it sees run *here*, with Outpost's
 * secrets, and hand back a result; the session never holds a credential, which is the whole
 * reason this exists rather than a token in its environment (docs/proposals/harness.md,
 * *Integrations reach a chat as tools*). Which tools a workspace gets is decided when it is
 * prepared: the recipe's list, narrowed or widened by the New chat dialog.
 *
 * The wire is MCP's streamable-HTTP shape, the stateless half of it: JSON-RPC over POST,
 * `initialize`, `tools/list`, `tools/call`, `ping`, notifications answered 202. No SSE stream
 * — nothing here needs to push to the session — so GET answers 405 and the client carries on.
 *
 * Gated like `/api/hook`: a loopback socket (`fromThisMachine`) plus a token this server minted. Tokens live in the
 * data dir, keyed by workspace, revoked when the workspace is deleted.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { readJsonFile } from '../lib/fsutil.mjs'
import { TOPIC_PROJECT, scrub, search } from '../search/index.mjs'
import { PROFILE_MAX, PROFILE_TOPIC, applyEdits, currentMemoryRule, listTopics, readProfile, readTopic, saveProfile, saveTopic } from '../memory/index.mjs'
import { DEFAULT_MODEL, listRepos, repoById } from '../workspaces/catalogue.mjs'
import { defaultBranch, git, mirrorPath } from '../workspaces/git.mjs'
import { standardNotes } from '../workspaces/standard.mjs'
import { checksSummary, githubIssue, githubCloseOnYes, githubIssueComment, githubIssueCreate, githubIssueEdit, githubIssueLabel, githubLabelOnYes, githubIssues, githubPull, githubPullComments, githubPullDetail, githubPullDiff, githubPullReview, githubPulls, githubRepoOf, githubRun, githubRuns, integrationsView, issueQueue, jenkinsAbort, jenkinsBuild, jenkinsBuildLog, jenkinsJobInfo, jenkinsJobStatus, jenkinsTestReport, usableTools } from '../integrations.mjs'
import { NOT_BUILT, NOT_BUILT_SAYS, postedFailed, waitAnswer, waitFor, watchBuild } from '../jenkins-results.mjs'
import { OUTPOST_ASK, awaitApproval, personSaid } from '../launchers/structured.mjs'
import { HA_READ, HA_TOOLS, HA_WRITE } from '../homeassistant/tools.mjs'
import { askedIn } from '../homeassistant/asked.mjs'
import { MONARCH_READ, MONARCH_TOOLS, MONARCH_WRITE } from '../monarch/tools.mjs'
import { GOOGLE_READ, GOOGLE_TOOLS, GOOGLE_WRITE } from '../google/tools.mjs'
import { CLOUDFLARE_READ, CLOUDFLARE_TOOLS, CLOUDFLARE_WRITE } from '../cloudflare/tools.mjs'
import { JENKINS_JOBS, JENKINS_JOB_TOOLS } from '../jenkins-jobs.mjs'
import { LANE, REVIEW, laneTools } from './lane.mjs'
import { savedLevel, startLevel } from '../jenkins-levels.ts'
import { hostRead, hostRun } from '../hosts.mjs'
import { notify, notifyConfigured, notifySettings } from '../notify/index.mjs'
import { describeCron, isoIn, nextMatches, parseCron, validTimezone } from '../state/cron.mjs'
import { BRANCH_CAP, DIGEST_CAP, DIGEST_MAX, COMMENTS, COMMENTS_MAX, COMMENT_CHARS, ISSUE_CHARS, ISSUE_COMMENTS, ISSUES, LABELS_SHOWN, LIST_CAP, LOG_LINE_BYTES, PUBLISH_LINES, PULLS, PULLS_MAX, PULL_BODY_CHARS, QUEUE, QUEUE_OTHERS, RUNS, RUN_CAP, ROUTINE_CAP, TEST_CASES, TEST_CASES_MAX, lineWindow, windowNote } from './caps.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = process.env.OUTPOST_DATA || path.join(here, '..', '..', 'data')
const TOKENS_FILE = path.join(DATA_DIR, 'mcp-tokens.json')

const PROTOCOL = '2025-06-18'
export const SERVER_NAME = 'outpost'

/** Of a write dataset's pulled files, the ones that were not simply new there. */
const pulledNote = (r) => {
  const parts = [r.behind.length ? `${r.behind.length} changed there, not here` : '', r.conflicts.length ? `${r.conflicts.length} deleted here but changed there, so brought back` : ''].filter(Boolean)
  return parts.length ? ` (${parts.join('; ')})` : ''
}

/** Changed on both sides: kept here, never sent, until the chat merges the source's version. */
const clashHead = (r) =>
  `${r.clashes.length} file${r.clashes.length === 1 ? '' : 's'} changed both here and there since, so not sent: the source's version of each is at the same path under ../.theirs-${r.dataset}/ beside the copy. Merge it into the copy's file, delete it there, and publish again`

/** Every tool, by the policy name that grants it. A workspace's `tools` is a list of these names. */
export const TOOL_GROUPS = Object.freeze({
  // The person's own memory (memory/index.mjs): loading reads, and a save is checked in the tool —
  // the profile asked of the person, nothing saved by a run nobody watches.
  memory: ['memory_search', 'chats_list', 'memory_load', 'memory_save'],
  catalogue: ['catalogue_list', 'catalogue_read'],
  github: ['github_pull_status', 'github_pull', 'github_pull_comments', 'github_actions', 'github_issue', 'github_queue'],
  'jenkins:read': ['jenkins_job_status', 'jenkins_wait', 'jenkins_build_log', 'jenkins_test_report', 'jenkins_job_info'],
  'jenkins:build': ['jenkins_build', 'jenkins_abort'],
  // Making Jenkins jobs (jenkins-jobs.mjs): chosen — every New chat, a repo's tools — never
  // `ownGroups` and never a run: every change is asked, and a run has nobody to ask. Not offered
  // until Jenkins has a checkout credential (`usableTools`).
  'jenkins:jobs': JENKINS_JOBS,
  // Not a choice in any dialog: granted by the structured launcher to its own sessions.
  approval: ['approve'],
  // Not a choice either: every workspace chat gets it, since it is how a checkout gets a
  // branch at all (workspaces-git.md, *work starts on a branch of its own*). The host tools ride
  // here too: what they reach is decided by the repo's `hosts` and each host's actions, not by
  // a tick, and they are not offered at all until some host has an action (hosts.mjs). So do
  // the routine tools: what guards them is the person's yes to each change, not a grant — and
  // `push_tag` and `github_merge_pull_request`, which ask the same way. `discord_send` too: it
  // reaches only the owner's own channel, and is held to `SENDS_PER_HOUR`.
  work: ['start_work', 'pull', 'push', 'push_tag', 'github_open_pull_request', 'github_merge_pull_request', 'github_issue_create', 'github_issue_comment', 'github_issue_label', 'github_pull_review', 'add_repo', 'host_list', 'host_read', 'host_run', 'data_list', 'data_snapshot', 'data_publish', 'data_sync', 'setup_status', 'standard_check', 'repo_settings', 'routine_list', 'routine_create', 'routine_update', 'routine_delete', 'discord_send'],
  // Not a choice: granted to a routine's run and nothing else (workspaces.md `ownGroups`).
  routine: ['routine_step', 'routine_end', 'chats_digest'],
  // Not a choice: a build run's, in place of `work` and `routine` (workspaces.md `ownGroups`,
  // lane.md). Some names are `work`'s, and what answers them is not (`toolOf`).
  lane: LANE,
  // Not a choice either: a review run's, and all it has (lane-review.md).
  review: REVIEW,
  // Every chat reads the house (`ownGroups`); a chat started by hand changes it, and a run only
  // when its routine was made to (integrations-homeassistant.md). Not offered until Home
  // Assistant has an address and a token (`usableTools`).
  'homeassistant:read': HA_READ,
  'homeassistant:write': HA_WRITE,
  // The owner's money: a chat started by hand (New chat's list), one whose repo's Tools name it,
  // or — reading only — a run whose routine says `readsMonarch` (`ownGroups`); both once a run
  // whose routine says `changesMonarchInChat` is promoted to a chat (`promoteMcpToken`), never
  // before; never every chat, as the house is (integrations-monarch.md). Not offered until Monarch
  // is connected, and the change tool not until the sign-in may write (`usableTools`).
  'monarch:read': MONARCH_READ,
  'monarch:write': MONARCH_WRITE,
  // The owner's Drive, Docs, Sheets and Calendar: chosen as Monarch is, never every chat
  // (integrations-google.md). Not offered until Google is connected (`usableTools`).
  'google:read': GOOGLE_READ,
  'google:write': GOOGLE_WRITE,
  // The owner's DNS, tunnels and firewall rules: chosen as Monarch is, never every chat and never
  // a run (integrations-cloudflare.md). Not offered until a token is saved (`usableTools`).
  'cloudflare:read': CLOUDFLARE_READ,
  'cloudflare:write': CLOUDFLARE_WRITE,
})
/** The tools that change Home Assistant, each passed through `mayChangeHome` before it runs. */
const HOME_WRITES = new Set(HA_WRITE)
/** The tools that change Monarch, each asked of the person before it runs (`mayChangeMoney`). */
const MONEY_WRITES = new Set(MONARCH_WRITE)
/** The tools that change Google, each passed through `mayChangeGoogle` before it runs. */
const GOOGLE_WRITES = new Set(GOOGLE_WRITE)
/** The tools that change Cloudflare, each passed through `mayChangeCloudflare` before it runs. */
const CLOUDFLARE_WRITES = new Set(CLOUDFLARE_WRITE)
/** The tools that change Jenkins jobs, each passed through `mayChangeJobs` — never `mayStartJob`. */
const JOB_CHANGES = new Set(JENKINS_JOBS)
/**
 * The tools that start or stop a Jenkins job, each checked before it runs (`dispatch`,
 * `mayStartJob`). Reading one is any chat's: it changes nothing.
 */
const START_JOB_TOOLS = new Set(['jenkins_build', 'jenkins_abort'])

/** `jenkins_job_info`'s *Runs* line for a job that is not Pipeline from SCM (integrations.mjs `readJobConfig`). */
const KIND_SAYS = Object.freeze({
  'pipeline-script': 'an inline pipeline script',
  branch: 'a branch of a multibranch job',
  freestyle: 'a freestyle job',
  multibranch: 'a multibranch job',
  folder: 'a folder of jobs',
  other: 'a job of another kind',
})

/** On the bar, a parameter's value and the whole list are cut to these, saying how much went. */
const PARAM_CHARS = 80
const PARAMS_CHARS = 400
const quoted = (v) => `“${scrub(String(v)).replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').replace(/[“”]/g, "'")}”`
const cut = (text, most) => (text.length > most ? `${text.slice(0, most)}… (${text.length - most} more characters)` : text)

/** A build's parameters for the question: each as it is sent, and how many are not shown. */
function paramsSaid(params) {
  const all = Object.entries(params)
  const shown = []
  for (const [k, v] of all) {
    const one = `${cut(quoted(k), PARAM_CHARS)} = ${cut(quoted(v), PARAM_CHARS)}`
    if (shown.join(', ').length + one.length > PARAMS_CHARS) break
    shown.push(one)
  }
  const left = all.length - shown.length
  return all.length ? ` with ${shown.join(', ')}${left ? `${shown.length ? ' and ' : ''}${left} more parameter${left === 1 ? '' : 's'} not shown` : ''}` : ''
}

/**
 * Whether this chat may start or stop a Jenkins job (integrations-ci-levels.md): the call's
 * arguments with the job named as it was judged, or a throw with the refusal.
 *
 * - `free` goes ahead, watched or not.
 * - `ask` is put to the person every time, and refused at once where nobody watches.
 * - `off` is refused: Jenkins's own page only.
 */
async function mayStartJob(tool, args, grant) {
  const stop = tool === 'jenkins_abort'
  // Shown to the person as it is sent: a string or a list of pairs would read as one thing on
  // the bar and go to Jenkins as another.
  const params = args.params ?? {}
  if (Object.prototype.toString.call(params) !== '[object Object]') throw new Error('params is an object of names and values')
  if (stop && !/^\d+$/.test(String(args.number || ''))) throw new Error('Name the build to stop by its number')
  const { job, level, what, note } = await startLevel(args.job)
  const call = { ...args, job, ...(stop ? {} : { params }) }
  const off = () => new Error(`${job} is off: it is ${stop ? 'stopped' : 'started'} only from Jenkins's own page, never from a chat.`)
  if (level === 'off') throw off()
  if (level === 'free') return call
  const ctx = work.routineContextFor ? await work.routineContextFor(grant.workspaceId) : { unattended: true }
  if (ctx.unattended) throw new Error(`Nobody is watching this chat to ask, and ${job} asks every time, so nothing was ${stop ? 'stopped' : 'started'}.${note ? ` ${note}` : ''}`)
  const question = [
    `This chat wants to ${stop ? `stop build #${args.number} of` : 'start'} the Jenkins job ${job}${stop ? '' : paramsSaid(params)}.`,
    what ? `Its Jenkinsfile, which a chat can edit, says it changes: ${quoted(what)}.` : 'Nothing says what it changes.',
    ...(note ? [note] : []),
    'Go ahead?',
  ].join(' ')
  const answer = await askPerson(grant, question, `${stop ? 'stop' : 'start'} ${job}`)
  if (answer !== true) throw new Error(answer)
  // Turned off while the question stood.
  if ((await savedLevel(job)) === 'off') throw off()
  return call
}

/** The name the CLI is given for `--permission-prompt-tool`. */
export const APPROVAL_TOOL = `mcp__${SERVER_NAME}__approve`
export const DEFAULT_TOOLS = Object.freeze(['memory', 'catalogue'])

let tokens = null
let roster = null
/**
 * The workspace layer's git work — `startWork`, `pushWork`, `openPullRequest` — and what a
 * chat may do with Jenkins (`jenkinsAccessFor`), handed in rather than imported: that layer
 * imports this one. The routine store too (`routines`: list, get, save, remove, check, step,
 * end), since it imports that layer in turn.
 */
let work = {}

export function configureMcp({ roster: fn, startWork, pullWork, pushWork, tagWork, openPullRequest, mergePullRequest, githubRepoFor, addRepo, jenkinsAccessFor, hostsFor, listChatData, snapshotForChat, publishForChat, syncForChat, setupStatus, checkStandard, repoSettings, routineContextFor, routines, chatsDigest, lane, reviewStart }) {
  roster = fn
  work = { startWork, pullWork, pushWork, tagWork, openPullRequest, mergePullRequest, githubRepoFor, addRepo, jenkinsAccessFor, hostsFor, listChatData, snapshotForChat, publishForChat, syncForChat, setupStatus, checkStandard, repoSettings, routineContextFor, routines, chatsDigest, lane, reviewStart }
}

/** The chat a call came from, by its title, for who saved a topic (memory/index.mjs). */
async function chatTitle(grant) {
  const thread = roster ? (await roster()).threads.find((t) => t.workspace?.id === grant.workspaceId) : null
  return thread?.title ? `chat "${thread.title.slice(0, 60)}"` : `chat ${String(grant.workspaceId || '').slice(0, 8)}`
}

/** What a question taken back with its call answers: not a No, which the person never said. */
const HUNG_UP = 'The call ended before the owner answered, so nothing was done.'

/**
 * Put a yes-or-no to the person on this chat's approval bar: true on a yes, else the sentence
 * to answer with. A chat nobody watches is refused before anything is asked, as a routine
 * tool is (`routineContext`): a routine's run never waits on a prompt. A call that hung up
 * takes its card with it (`awaitApproval`'s `signal`), and is never answered true.
 */
async function askPerson(grant, question, yes, card = null) {
  const ctx = work.routineContextFor ? await work.routineContextFor(grant.workspaceId) : { unattended: true }
  if (ctx.unattended) return 'A run with nobody watching cannot ask the owner, so nothing was done.'
  const decision = await awaitApproval(grant.workspaceId, { toolName: OUTPOST_ASK, input: { question, yes, ...(card ? { card } : {}) }, signal: grant.signal })
  if (decision?.behavior === 'allow') return true
  if (decision?.message === 'withdrawn') return HUNG_UP
  return decision?.message === 'Nobody answered in time' ? 'Nobody answered within ten minutes; nothing was done.' : 'The owner said no; nothing was done.'
}

/**
 * Whether a Home Assistant change goes ahead: '' when it does, else the sentence to answer with
 * (integrations-homeassistant.md, *A change the person asked for runs*).
 *
 * - The chat's `asked` words in the person's latest message — the last thing sent into this
 *   chat, sent by the person, its turn still running (`personSaid`) — naming what changes and
 *   saying the change (`need`, `askedIn`): it goes ahead.
 * - A routine's run made to change the house (`unaskedHome`, on the token) with nobody watching:
 *   it goes ahead, since it cannot ask.
 * - Anyone else nobody watches — a `dontAsk` chat, a failure's chat, a chat whose manifest is
 *   missing — is refused: it cannot ask, and nothing said it may act unasked.
 * - Anything else is put to the person on the bar, worded by the tool (`change`).
 *
 * A call the tool says is always asked (`asksAlways`, a delete nothing can put back) skips the
 * first two: the person's own words ask once more, and a run nobody watches is refused.
 */
async function mayChangeHome(tool, args, grant) {
  const always = Boolean(tool.asksAlways?.(args))
  if (args.asked && !always) {
    const need = tool.need ? await tool.need(args, grant) : null
    if (need && askedIn(await personSaid(grant.workspaceId), args.asked, need)) return ''
  }
  const ctx = work.routineContextFor ? await work.routineContextFor(grant.workspaceId) : { unattended: true }
  if (ctx.unattended && always) return 'Nobody is watching this chat to ask, and this change is always asked, so nothing was changed.'
  if (ctx.unattended) return grant.unaskedHome ? '' : "Nobody is watching this chat to ask, and the person's latest message did not ask for this change, so nothing was changed."
  const { question, yes } = await tool.change(args, grant)
  const answer = await askPerson(grant, question, yes)
  return answer === true ? '' : answer
}

/**
 * Whether a Monarch change goes ahead: '' on the person's yes, else the sentence to answer with
 * (integrations-monarch.md). Always asked, never the person's own words standing in for a yes as
 * the house's are: Monarch's arguments are ids, which no message names, so nothing could check
 * that the words cover the change. A chat nobody watches is refused (`askPerson`). The tool
 * words the question (`change`), throwing first whatever would stop it.
 */
async function mayChangeMoney(tool, args, grant) {
  const { question, yes } = await tool.change(args, grant)
  const answer = await askPerson(grant, question, yes)
  return answer === true ? '' : answer
}

/**
 * Whether a Google change goes ahead (integrations-google.md): `{ refused }`, the sentence to
 * answer with, or `{ approved }`, whether the person said yes to it here — so a confirmation
 * Google asks for mid-call is not asked again. The tool judges the call (`plan`), throwing first
 * whatever would stop it.
 *
 * - Making something new: goes ahead, watched or not — it harms nothing that was there.
 * - An edit of things this chat made or was let edit (`known`), or one the person's latest
 *   message asked for in the quoted `asked` words (`askedFor`): goes ahead.
 * - Any other edit: asked; refused with nobody watching.
 * - Deleting, sharing, inviting people: asked every time, the person's own words never standing
 *   in for the yes; refused with nobody watching. A batch is one question.
 */
async function mayChangeGoogle(tool, args, grant) {
  const plan = await tool.plan(args, grant)
  if (plan.kind === 'create') return { approved: false }
  if (plan.kind === 'edit') {
    if (plan.known) return { approved: false }
    if (args.asked && tool.askedFor(await personSaid(grant.workspaceId), args.asked)) return { approved: false }
  }
  const ctx = work.routineContextFor ? await work.routineContextFor(grant.workspaceId) : { unattended: true }
  if (ctx.unattended) return { refused: plan.kind === 'always' ? 'Nobody is watching this chat to ask, and deleting, sharing or inviting people is always asked, so nothing was changed.' : "Nobody is watching this chat to ask, and the person's latest message did not ask for this edit, so nothing was changed." }
  const answer = await askPerson(grant, plan.question, plan.yes)
  return answer === true ? { approved: true } : { refused: answer }
}

/**
 * Whether a Cloudflare plan goes ahead (integrations-cloudflare.md): `{ plan }` to run, or
 * `{ refused }`, the sentence to answer with. The tool reads what each change replaces and judges
 * the plan (`plan`), throwing first whatever would stop it.
 *
 * - The chat's `asked` words in the person's latest message, naming every change and saying one
 *   (`need`, `askedIn`): it goes ahead, as a Home Assistant change does.
 * - Anything else, and anything that spends money (`always`): put to the person once for the
 *   whole plan, every change on the card with what it replaces. Refused with nobody watching.
 */
async function mayChangeCloudflare(tool, args, grant) {
  const plan = await tool.plan(args, grant)
  if (args.asked && !plan.always && askedIn(await personSaid(grant.workspaceId), args.asked, plan.need)) return { plan }
  const answer = await askPerson(grant, plan.question, plan.yes, plan.card)
  return answer === true ? { plan } : { refused: answer }
}

/**
 * Whether a plan of Jenkins job changes goes ahead (integrations-ci-jobs.md): `{ plan }`
 * to run, or `{ refused }`. Asked every time — no message of the person's stands in for the yes,
 * since a job reaches every credential its folder may use — and a run nobody watches is refused
 * before Jenkins or a mirror is called. The tool checks the plan (`plan`), throwing first whatever would stop it.
 */
async function mayChangeJobs(tool, args, grant) {
  const ctx = work.routineContextFor ? await work.routineContextFor(grant.workspaceId) : { unattended: true }
  if (ctx.unattended) return { refused: 'Nobody is watching this chat to ask, and every Jenkins job change is asked, so nothing was changed.' }
  const access = work.jenkinsAccessFor ? await work.jenkinsAccessFor(grant.workspaceId) : { repos: [] }
  const plan = await tool.plan(args, grant, { repos: access.repos || [] })
  const answer = await askPerson(grant, plan.question, plan.yes, plan.card)
  return answer === true ? { plan } : { refused: answer }
}

/**
 * `discord_send`'s limit, per chat: enough for a long task's few milestones and its result, and
 * a stop for a chat that loops on it — a channel that floods is one the owner mutes, and then
 * misses the stall that mattered (notify/index.mjs). Kept in memory: a restart forgets it, which
 * costs at most one more hour's worth.
 */
const SENDS_PER_HOUR = 10
const HOUR_MS = 60 * 60 * 1000
const sent = new Map()

/**
 * Whether a chat posted with `discord_send` since `at`: a routine's run that already told the
 * owner — a reminder — owes no `done` line repeating it (routines.md). Forgotten
 * on a restart like the limit, which errs toward the line being sent.
 */
export const discordSentSince = (workspaceId, at) => (sent.get(workspaceId) || []).some((t) => t >= at)

const shortTime = (iso) => (iso ? String(iso).slice(0, 16).replace('T', ' ') : '')

// ── routines made from a chat (routines.md) ───────────────────────────────────────────

const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i
const trim = (v) => (typeof v === 'string' ? v.trim() : '')
const clockIn = (ms, tz) =>
  new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(ms))
/** When, in words, with the instant spelled out for a one-shot: what a change from one to the other reads as. */
const whenIn = (r) => (r.triggers.length ? r.triggers.map((t) => (t.kind === 'call' ? `On a call to "${t.name}"` : t.cron ? describeCron(t.cron) : `Once, ${clockIn(t.at, t.tz)}`)).join(' · ') : 'By hand only')
/** A routine's clock: its first trigger's, since a person writes them all in their own. */
/** A call trigger has no clock: the zone is the first time trigger's. */
const tzOf = (r) => r.triggers.find((t) => t.tz)?.tz || 'UTC'
/**
 * Whether a `needs-you` run's chat still wants the owner, by the page's rule (chats.md, `runNeedsYou`):
 * asking, errored, or come back and neither opened nor written in. The run's record says
 * `needs-you` for good, and a chat told only that kept telling the owner a dealt-with run needed them.
 */
export const runChatWaits = (threads, runId) =>
  threads.some((t) => t.routine?.runId === runId && !t.archived && (t.hasError || t.unread || (t.done && !t.routine.answered)))
/** The next three starts; a one-shot's only while ahead; none while paused, since the runner skips it. */
const upcoming = (r) =>
  r.enabled === false
    ? []
    : r.triggers
        .flatMap((t) => (t.cron ? nextMatches(parseCron(t.cron), Date.now(), t.tz, 3) : t.at > Date.now() ? [t.at] : []))
        .sort((a, b) => a - b)
        .slice(0, 3)
const stepsIn = (r) => r.steps.map((s) => s.title).join(' → ')
const gateIn = async (r) => (r.gate ? `Only if a chat was active${r.gate.repos.length ? ` or main moved on ${(await repoNames(r.gate.repos.map((id) => ({ id })))).join(', ')}` : ''} since the last run` : '')

async function repoNames(repos) {
  const all = await listRepos()
  return repos.map((r) => all.find((x) => x.id === r.id)?.name || r.id)
}

/**
 * The repos a routine names, from ids or names: the chat's own at the base it has them on,
 * any other catalogue repo at its main branch. Unknown names are refused here, before anybody
 * is asked about a routine that could never start (`createWorkspace` would refuse it then).
 */
async function routineRepos(asked, ctx) {
  if (!Array.isArray(asked)) throw new Error('repos is a list of repo ids or names')
  const all = await listRepos()
  const out = []
  for (const a of asked) {
    const want = trim(a).toLowerCase()
    let r = ctx.repos.find((x) => x.id === want || x.name.toLowerCase() === want)
    if (!r) {
      const recipe = all.find((x) => x.id === want || x.name.toLowerCase() === want)
      if (!recipe) throw new Error(`No repo "${a}" in Settings › Repos — name one of ${all.map((x) => x.name).join(', ') || 'none yet'}`)
      r = { id: recipe.id, name: recipe.name, base: recipe.baseBranch || (await defaultBranch(mirrorPath(recipe.id)).catch(() => '')) }
    }
    if (!out.some((x) => x.id === r.id)) out.push(r)
  }
  return out
}

/**
 * The routine as it would be saved: `existing` with `args` laid over it, or a new one from
 * this chat. Everything that could stop it saving is checked here — the store's own check
 * last — so the person is never asked about one that cannot be. A chat-made routine is
 * `dontAsk` and nothing else: only the person, on the page, gives a run more.
 */
async function draftRoutine(args, existing, ctx) {
  const has = (k) => args[k] !== undefined && args[k] !== null
  if (has('cron') && has('at')) throw new Error('Give cron or at, not both')
  const r = existing
    ? { ...existing, triggers: [...existing.triggers] }
    : { name: '', prompt: '', triggers: [], gate: null, steps: null, repos: ctx.repos.map(({ id, base }) => ({ id, base })), model: ctx.model, enabled: true, permissionMode: 'dontAsk' }
  if (has('name')) r.name = trim(args.name)
  if (has('prompt')) r.prompt = trim(args.prompt)
  if (!r.name) throw new Error('A routine needs a name')
  if (!r.prompt) throw new Error('A routine needs a prompt')
  let trigger = null
  if (has('cron')) {
    trigger = { kind: 'time', cron: parseCron(trim(args.cron)).expression } // throws a sentence on a bad one
  } else if (has('at')) {
    const at = trim(args.at)
    if (!ISO_WITH_OFFSET.test(at)) throw new Error(`at "${at}" is not ISO 8601 with an offset, like 2026-10-06T20:00-04:00 — a time without one is a guess at whose clock`)
    const ms = Date.parse(at)
    if (!Number.isFinite(ms)) throw new Error(`at "${at}" is not a date`)
    if (ms <= Date.now()) throw new Error(`at "${at}" is in the past`)
    trigger = { kind: 'time', at: ms }
  } else if (!existing) {
    throw new Error('Give cron (five fields: minute hour day month weekday) or at (one time)')
  }
  const tz = has('tz') ? trim(args.tz) : existing?.triggers.find((t) => t.tz)?.tz || ''
  if (trigger || has('tz')) {
    if (!tz) throw new Error("tz is needed: the person's timezone, an IANA name like America/New_York")
    if (!validTimezone(tz)) throw new Error(`"${tz}" is not a timezone this machine knows — an IANA name like America/New_York`)
    // A call trigger is the page's to make and has no clock: a new time keeps it, a new zone skips it.
    const calls = r.triggers.filter((t) => t.kind === 'call')
    r.triggers = trigger ? [{ ...trigger, tz }, ...calls] : r.triggers.map((t) => (t.kind === 'call' ? t : { ...t, tz }))
  }
  if (has('repos')) r.repos = (await routineRepos(args.repos, ctx)).map(({ id, base }) => ({ id, base }))
  if (has('model')) r.model = trim(args.model)
  if (has('enabled')) r.enabled = args.enabled !== false
  // A run may change Home Assistant only when its routine says so, and the card says it too.
  if (has('changes_home')) {
    if (args.changes_home === true) r.changesHome = true
    else delete r.changesHome
  }
  // A run reads Monarch only when its routine says so, and the card says it too.
  if (has('reads_monarch')) {
    if (args.reads_monarch === true) r.readsMonarch = true
    else delete r.readsMonarch
  }
  // A run promoted to a chat may change Monarch only when its routine says so, and the card says it too.
  if (has('changes_monarch_in_chat')) {
    if (args.changes_monarch_in_chat === true) r.changesMonarchInChat = true
    else delete r.changesMonarchInChat
  }
  if (has('steps')) {
    if (!Array.isArray(args.steps)) throw new Error('steps is a list of { title, detail }')
    r.steps = args.steps.length ? args.steps.map((s, i) => ({ id: `s${i + 1}`, title: trim(s?.title), detail: trim(s?.detail) })) : null
  }
  // `null` removes the gate; a list, empty or not, sets one.
  if (args.gate !== undefined) r.gate = args.gate === null ? null : { kind: 'activity', repos: (await routineRepos(args.gate, ctx)).map((x) => x.id) }
  return work.routines.check(r)
}

/** What a routine's runs may do to Home Assistant, in the card's words. */
const homeLine = (r) => (r.changesHome ? 'changes it without asking' : 'reads only')

/** What a routine's runs, and the chat a run becomes, may do to Monarch, in the card's words. */
const moneyLine = (r) => `${r.readsMonarch ? 'reads it' : 'no access'}${r.changesMonarchInChat ? '; its chat changes it, each change asked' : ''}`

/** Each field an update changes, in words, for the card. */
async function changesBetween(a, b) {
  const out = []
  const add = (field, from, to) => from !== to && out.push({ field, from, to })
  add('name', a.name, b.name)
  add('when', whenIn(a), whenIn(b))
  add('timezone', tzOf(a), tzOf(b))
  const repos = async (s) => (await repoNames(s.repos)).map((n, i) => `${n}${s.repos[i].base ? ` (${s.repos[i].base})` : ''}`).join(', ') || 'none'
  add('repos', await repos(a), await repos(b))
  add('model', a.model || DEFAULT_MODEL, b.model || DEFAULT_MODEL)
  add('prompt', a.prompt, b.prompt)
  add('steps', stepsIn(a), stepsIn(b))
  add('gate', (await gateIn(a)) || 'none', (await gateIn(b)) || 'none')
  add('state', a.enabled ? 'on' : 'paused', b.enabled ? 'on' : 'paused')
  add('Home Assistant', homeLine(a), homeLine(b))
  add('Monarch', moneyLine(a), moneyLine(b))
  return out
}

/** Where a routine's results are told, in the card's words. */
const resultsGo = (n) => (n.configured ? `${n.ntfy.configured ? 'ntfy' : 'Discord'}, when it is done or needs you` : 'Outpost only — no notifications are set up')

/**
 * What the approval bar draws instead of the tool's input (ui-conversation.md): the routine
 * as a card. Its shape is the page's contract — change both or neither.
 */
async function routineCard(action, r, { changes, next = upcoming(r), layout = null } = {}) {
  return {
    kind: 'routine',
    action,
    name: r.name,
    when: r.triggers.length ? r.triggers.map((t) => (t.kind === 'call' ? `On a call to "${t.name}"` : t.cron ? describeCron(t.cron) : 'Once')).join(' · ') : 'By hand only',
    tz: tzOf(r),
    next,
    repos: await repoNames(r.repos),
    // A blank model starts a run on DEFAULT_MODEL (`createWorkspace`): the card names that one,
    // not "default", so the person approves the model the run will actually use.
    model: r.model || DEFAULT_MODEL,
    mayDo: `${r.permissionMode === 'dontAsk' ? 'Never asks: anything not allowed outright is refused' : `Permission mode ${r.permissionMode}, set on the routine's page`}${r.changesHome ? '. Changes Home Assistant without asking' : ''}${r.readsMonarch ? `. Reads Monarch Money: every account and transaction${r.changesMonarchInChat ? '' : ', never a change'}` : ''}${r.changesMonarchInChat ? '. Once a run needs you, its chat may read and change Monarch Money, each change asked first; the run itself never changes it' : ''}`,
    prompt: r.prompt,
    results: resultsGo(await notifySettings()),
    // With each step's `next`, so a routine that branches is drawn branching on the card too.
    steps: r.steps.map(({ id, title, detail, next }) => ({ id, title, ...(detail ? { detail } : {}), ...(next?.length ? { next } : {}) })),
    gate: await gateIn(r),
    ...(changes ? { changes } : {}),
    // Where its boxes were dragged to on its page, so the card draws the routine as its owner
    // laid it out (routines.md *Layouts*); a new step lands where the automatic layout puts it.
    ...(layout ? { layout } : {}),
  }
}

/**
 * The context a routine tool works in; refuses a chat nobody is watching before anything
 * else. A routine's run (or a chat that never asks) cannot put the question, and a routine
 * that made routines would be runs nobody ever said yes to.
 */
async function routineContext(grant) {
  if (!work.routines || !work.routineContextFor) throw new Error('Routines are not available on this server.')
  const ctx = await work.routineContextFor(grant.workspaceId)
  if (ctx.unattended) throw new Error('A run with nobody watching cannot make or change routines.')
  return ctx
}

/** Put the card to the person on this chat's bar; true on a yes, else the sentence to answer with. */
async function askAboutRoutine(grant, question, yes, card) {
  const decision = await awaitApproval(grant.workspaceId, { toolName: OUTPOST_ASK, input: { question, yes, card }, signal: grant.signal })
  if (decision?.behavior === 'allow') return true
  if (decision?.message === 'withdrawn') return HUNG_UP
  const undone = card.action === 'delete' ? 'nothing was deleted' : 'nothing was saved'
  return decision?.message === 'Nobody answered in time' ? `Nobody answered within ten minutes; ${undone}.` : `The owner said no; ${undone}.`
}

/**
 * Whether this chat made the routine, in words for the card and the question. Nothing is
 * refused on it: the owner may well ask a chat to change a routine made on the page or by
 * another chat. What it prevents is that yes being given without knowing it — a chat
 * reworking another chat's run read, on the card, exactly like one tidying its own.
 */
function madeByLine(r, grant, ctx = {}) {
  // A chat made to change this routine (routines.md, *Defining chats*) is where it is defined now.
  if (ctx.defines && ctx.defines === r.id) return { mine: true, line: 'Defined in this chat' }
  const by = r.createdBy
  if (by?.workspaceId && by.workspaceId === grant.workspaceId) return { mine: true, line: 'Made by this chat' }
  if (by?.workspaceId) return { mine: false, line: 'Made by another chat, not this one' }
  if (by === 'page') return { mine: false, line: 'Made on the page, not by this chat' }
  return { mine: false, line: 'Not made by this chat as far as Outpost knows' }
}

async function existingRoutine(id) {
  const r = await work.routines.get(trim(id))
  if (!r) throw new Error(`No routine "${id}" — routine_list names them`)
  return r
}

const savedLine = (verb, r) => {
  const next = upcoming(r)[0]
  return `${verb} "${r.name}" (id ${r.id}): ${whenIn(r)}, ${tzOf(r)}${r.enabled ? '' : ', paused'}. ${next ? `Next run ${isoIn(next, tzOf(r))}.` : 'No run ahead.'}`
}

async function loadTokens() {
  if (tokens) return tokens
  // A file that will not parse is set aside, not read as "none yet": the next mint saved the
  // empty map over it. Its tokens are dead either way — nothing can check one against a file
  // nobody can read — but the file is kept, and the log says where.
  const raw = await readJsonFile(TOKENS_FILE, { aside: true })
  const loaded = new Map()
  for (const [t, rec] of Object.entries(raw?.tokens || {})) loaded.set(t, rec)
  // Two first reads at once: the one that ends last must not drop what was minted on the other's map.
  tokens ||= loaded
  return tokens
}

let savingTokens = Promise.resolve()

/**
 * One save at a time: a chat deleted as another was prepared shared the `.tmp`, the second rename
 * found it gone, and that chat's preparation failed. Each writes what stands at its turn.
 */
function saveTokens() {
  const job = savingTokens.then(async () => {
    await fsp.mkdir(DATA_DIR, { recursive: true })
    const tmp = `${TOKENS_FILE}.tmp`
    await fsp.writeFile(tmp, JSON.stringify({ version: 1, tokens: Object.fromEntries(tokens) }, null, 2), { mode: 0o600 })
    await fsp.rename(tmp, TOKENS_FILE)
    await fsp.chmod(TOKENS_FILE, 0o600).catch(() => {})
  })
  savingTokens = job.catch(() => {})
  return job
}

/** A token for a workspace, with the tool groups it may use. Replaces any earlier one. */
/**
 * `unaskedHome`: a routine's run made to change Home Assistant (`changesHome`), whose writes go
 * ahead with nobody to ask. Kept on the token, in the data dir no container mounts, and not read
 * off the workspace's manifest at the call: a chat can write its own manifest.
 *
 * `monarchInChat`: a routine's run whose routine says `changesMonarchInChat`. It changes nothing
 * while the run goes; `promoteMcpToken` reads it when the run is promoted to a chat. Kept here for
 * the same reason as `unaskedHome`.
 *
 * `workInChat`: a walk test's run, which only reads, or a build run (lane.md); `promoteMcpToken`
 * gives its chat what every chat has.
 */
export async function mintMcpToken(workspaceId, groups, { unaskedHome = false, monarchInChat = false, workInChat = false } = {}) {
  await loadTokens()
  for (const [t, rec] of tokens) if (rec.workspaceId === workspaceId) tokens.delete(t)
  const token = randomBytes(24).toString('base64url')
  tokens.set(token, { workspaceId, groups: [...groups], createdAt: Date.now(), ...(unaskedHome ? { unaskedHome: true } : {}), ...(monarchInChat ? { monarchInChat: true } : {}), ...(workInChat ? { workInChat: true } : {}) })
  await saveTokens()
  return token
}

/**
 * A routine's run promoted to a chat (routines.md): a token minted `monarchInChat` gains Monarch's
 * read and change groups, and nothing else does. The person is watching from then on, and every
 * change still asks on the bar (`mayChangeMoney`), so the chat that reported a fix can make it
 * without a new chat (integrations-monarch.md). The same token, so the session resumed in the
 * chat's mode lists the tools with no new config. True when it granted them. A `workInChat`
 * token gains what every chat has, which its run was not given (routines.md, *The walk test*), and
 * loses `lane` and `review`, whose tools are a run's alone; a review's, which read one pull request, gains
 * `github` for it.
 */
export async function promoteMcpToken(workspaceId) {
  await loadTokens()
  let granted = false
  let changed = false
  for (const rec of tokens.values()) {
    if (rec.workspaceId !== workspaceId) continue
    const more = [...(rec.workInChat ? ['work', 'homeassistant:read'] : []), ...(rec.groups.includes('review') ? ['github'] : []), ...(rec.monarchInChat ? ['monarch:read', 'monarch:write'] : [])]
    if (!more.length) continue
    rec.groups = [...new Set([...rec.groups.filter((g) => g !== 'lane' && g !== 'review'), ...more])]
    changed = true
    granted ||= Boolean(rec.monarchInChat)
  }
  if (changed) await saveTokens()
  return granted
}

export async function revokeMcpTokens(workspaceId) {
  await loadTokens()
  let n = 0
  for (const [t, rec] of tokens) {
    if (rec.workspaceId !== workspaceId) continue
    tokens.delete(t)
    n++
  }
  if (n) await saveTokens()
  return n
}

/** The file `--mcp-config` takes, pointing the session at this server with its token. */
export function mcpConfigFor({ url, token }) {
  return { mcpServers: { [SERVER_NAME]: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }
}

// ── the tools ─────────────────────────────────────────────────────────────────────────

/**
 * The repo a GitHub write goes to: found as a read's is, and one in Settings › Repos — a repo
 * added to a chat by its URL is there to be read (`add_repo`), and a write on it would go out
 * in the owner's name.
 */
async function githubWriteRepo(grant, repo) {
  const target = await work.githubRepoFor(grant.workspaceId, repo)
  const key = (url) => {
    const r = githubRepoOf(url)
    return r ? `${r.owner}/${r.repo}`.toLowerCase() : ''
  }
  const wanted = key(target.url)
  if (wanted && !(await listRepos()).some((r) => key(r.url) === wanted)) throw new Error(`${target.name} is not in Settings › Repos — it was added to be read, so nothing is written on it; add it there first`)
  return target
}

const labelList = (names) => `${names.slice(0, LABELS_SHOWN).join(', ')}${names.length > LABELS_SHOWN ? `, …(${names.length - LABELS_SHOWN} more; github_issue lists them)` : ''}`

const REPO = { type: 'string' }
const LABELS = { type: 'array', items: { type: 'string' } }
const NUMBERS = { type: 'array', items: { type: 'integer' } }

/** What `github_issue_label`'s `ready` and `review` answer: every number asked for, labelled or why not. */
function labelledAnswer(label, name, { asked, refused, labelled, not }) {
  if (refused) return refused
  const done = labelled.map((l) => `#${l.number}${l.removed.length ? ` (removed ${l.removed.join(' and ')})` : ''}${l.release ? ' (no review: the hold of their comment is off)' : ''}`)
  return [
    !asked ? 'Nobody was asked: none of these can be labelled.' : done.length ? `Labelled ${label} on ${name}: ${done.join(', ')}` : `Nothing was labelled on ${name}.`,
    ...(not.length ? ['Not labelled:', ...not.map((n) => `#${n.number} — ${n.why}`)] : []),
  ].join('\n')
}

/**
 * What each chat last read of an issue, which an edit is checked against (`githubIssueEdit`). In
 * memory: after a restart the chat reads it again. The oldest go past `ISSUES_KEPT`.
 */
const issuesRead = new Map()
const ISSUES_KEPT = 500
const readKey = (grant, url, number) => `${grant.workspaceId} ${url} ${Number(number)}`
function noteRead(key, seen) {
  // A later read that cut the same words takes nothing from an earlier one that gave them all.
  const was = issuesRead.get(key)
  issuesRead.delete(key)
  issuesRead.set(key, was?.mark === seen.mark && was.whole ? was : seen)
  if (issuesRead.size > ISSUES_KEPT) issuesRead.delete(issuesRead.keys().next().value)
}

/**
 * The `PreToolUse` answer that refuses a subagent's call to label `ready` or `review`: the person tells
 * the chat to ask, not the agents it sends out, and only the hook says which is calling
 * (`agent_id`) — the MCP call does not. Else null. Whether the session is one Outpost started is
 * the caller's to ask, as `waitDecision`'s is.
 */
export function readyDecision(payload) {
  if (payload?.hook_event_name !== 'PreToolUse' || !payload.agent_id) return null
  if (payload.tool_name !== `mcp__${SERVER_NAME}__github_issue_label` || (payload.tool_input?.ready === undefined && payload.tool_input?.review === undefined)) return null
  return { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Outpost refused this: a subagent may not ask for agent:ready or agent:review. The main conversation asks, when the person says to.' }
}

/** The parameter a cut read is continued with (caps.mjs `lineWindow`): one schema, so both reads say it alike. */
const OFFSET = { type: 'integer', description: 'First line; negative for the last lines' }

const TOOLS = {
  /**
   * The approval surface: the CLI calls this when a tool needs permission and waits for the
   * answer. The page sees the question through `/api/prompt` and answers through
   * `/api/respond`; this request stays open in between (structured.mjs `awaitApproval`).
   */
  approve: {
    description: 'Outpost asks the person whether this tool call may run. Used by the CLI as its permission prompt; not for the model to call.',
    inputSchema: {
      type: 'object',
      properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } },
      required: ['tool_name', 'input'],
    },
    async run({ tool_name, input, tool_use_id }, grant) {
      const decision = await awaitApproval(grant.workspaceId, { toolName: tool_name, input, toolUseId: tool_use_id, signal: grant.signal })
      return JSON.stringify(decision)
    },
  },
  start_work: {
    description:
      'Bring each repo checkout (or just `repo`) up to the latest of its main branch and make a branch named for the work.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The work in a few words, like "fix toast position"' },
        repo: { type: 'string', description: 'By id or name' },
        branch: { type: 'string', description: 'Go on from this pushed branch instead' },
      },
      required: ['name'],
    },
    async run({ name, repo = '', branch = '' }, grant) {
      if (!work.startWork) return 'Starting work is not available on this server.'
      const r = await work.startWork(grant.workspaceId, { name, repo, branch })
      return r.branches
        .map((b) => `${b.repo}: on ${b.branch}, ${b.continued ? 'as it was pushed' : b.fromLatest ? `from the latest ${b.base}` : `carrying your uncommitted changes (${b.base} is merged in when it is pushed)`}`)
        .join('\n')
    },
  },
  pull: {
    description:
      'Fetch the latest of main, or of `branch`, and merge it into the checkout (commit first). A conflict is left in place, its files named: resolve and commit, or git merge --abort. merge: false only fetches, for reading origin/<branch> with git log, diff or show.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'One repo, by id or name; omit for all' },
        branch: { type: 'string', description: 'Omit for main' },
        merge: { type: 'boolean', description: 'Default true' },
      },
    },
    async run({ repo = '', branch = '', merge = true }, grant) {
      if (!work.pullWork) return 'Pulling is not available on this server.'
      const r = await work.pullWork(grant.workspaceId, { repo, branch, merge })
      const commits = (n) => `${n} commit${n === 1 ? '' : 's'}`
      return r.results
        .map((x) =>
          x.fetched
            ? `${x.repo}: fetched ${x.ref} — ${commits(x.behind)} this checkout lacks, ${commits(x.ahead)} it has that ${x.ref} does not`
            : x.upToDate
              ? `${x.repo}: already has everything on ${x.ref}`
              : x.conflict
                ? `${x.repo}: merging ${x.ref} into ${x.branch} conflicts in ${x.conflict.join(', ')} — resolve and commit, or git merge --abort`
                : `${x.repo}: ${x.merged ? `merged ${x.ref} into ${x.branch}` : `moved to ${x.ref}`} (${commits(x.behind)})${x.filled ? `; ${x.filled}` : ''}`
        )
        .join('\n')
    },
  },
  push_tag: {
    description: 'Tag a commit the remote already has (default HEAD) and push the tag. Asks the person first; an existing tag is never moved.',
    inputSchema: {
      type: 'object',
      properties: {
        tag: { type: 'string', description: 'Like v1.4.0' },
        commit: { type: 'string' },
        message: { type: 'string' },
        repo: { type: 'string', description: 'By id or name, when the chat has several' },
      },
      required: ['tag'],
    },
    async run({ tag, commit = '', message = '', repo = '' }, grant) {
      if (!work.tagWork) return 'Tags are not available on this server.'
      const r = await work.tagWork(grant.workspaceId, { repo, tag, commit, message }, (q, yes) => askPerson(grant, q, yes))
      return r.ok ? `${r.repo}: pushed the tag ${r.tag} at ${r.commit} ("${r.subject}")` : r.refused
    },
  },
  push: {
    description:
      "Push committed work as the repo is set: merges the latest main in (a conflict stops it and names the files: resolve, commit, push again), then lands it on main, pushes the branch, opens or updates its pull request, or runs the owner's steps.",
    inputSchema: { type: 'object', properties: { repo: { type: 'string', description: 'One repo, by id or name; omit for all' } } },
    async run({ repo = '' }, grant) {
      if (!work.pushWork) return 'Pushing is not available on this server.'
      const r = await work.pushWork(grant.workspaceId, { repo })
      // Said only where a build can be heard of at all, so a chat without Jenkins is not told to wait on one.
      const j = (await integrationsView()).jenkins
      const canWait = (grant.groups || []).includes('jenkins:read')
      const follow = (j.configured || j.notifyConfigured) && r.results.some((x) => x.commit) ? `\nAny Jenkins build of what was pushed reports back to this chat: you are woken if it fails${canWait ? ', or call jenkins_wait to wait for it now' : ''}.` : ''
      return (
        r.results
        .map((x) =>
          x.nothing
            ? `${x.repo}: nothing to push — ${x.reason}`
            : x.refused
              ? x.refused
            : x.mode === 'main'
              ? `${x.repo}: ${x.branch} merged with the latest ${x.base}, pushed, and landed on ${x.base}`
              : x.mode === 'pr'
                ? `${x.repo}: ${x.branch} merged with the latest ${x.base} and pushed; ${x.pr ? `${x.pr.existing ? 'updated the open' : 'opened'} pull request #${x.pr.number}: ${x.pr.url}` : `no pull request could be opened (${x.noPr}) — push again`}; ${x.base} left as it is`
              : x.mode === 'custom'
                ? `${x.repo}: ${x.branch} merged with the latest ${x.base} and pushed; ${x.did.join('; ')}`
                : `${x.repo}: ${x.branch} merged with the latest ${x.base} and pushed; ${x.base} left as it is`
          )
          .map((line, i) => (r.results[i].updated ? `${line}\n  Branches updated: ${r.results[i].updated.join(', ')}` : line))
          .map((line, i) => [line, ...standardNotes(r.results[i])].join('\n'))
          .join('\n') + follow
      )
    },
  },
  add_repo: {
    description:
      'Check out another repo in this chat at the latest of its main branch: catalogue or git URL. One not in the catalogue is read-only: push and pull requests are refused.',
    inputSchema: { type: 'object', properties: { repo: { type: 'string', description: 'Catalogue id or name, or a git URL' } }, required: ['repo'] },
    async run({ repo }, grant) {
      if (!work.addRepo) return 'Adding a repo is not available on this server.'
      // `local: false` said outright rather than left to follow `notify`: a session must never
      // clone a path on this machine (another repo's mirror, another chat's checkout), and a
      // later `notify: true` here must not quietly allow it (workspaces-git.md).
      const r = await work.addRepo(grant.workspaceId, { repo, local: false })
      return r.line
    },
  },
  github_open_pull_request: {
    description:
      "Open a pull request for the work branch, against main or `base`. Merges the base in and pushes first; one already open is answered.",
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'By id or name, when the chat has several' },
        base: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
      },
    },
    async run({ repo = '', base = '', title = '', body = '' }, grant) {
      if (!work.openPullRequest) return 'Pull requests are not available on this server.'
      const r = await work.openPullRequest(grant.workspaceId, { repo, base, title, body })
      return [`${r.pr.existing ? 'Already open' : 'Opened'}: #${r.pr.number} ${r.branch} → ${r.base}`, r.pr.url, ...standardNotes(r)].join('\n')
    },
  },
  github_merge_pull_request: {
    description:
      "Merge this chat's pull request, or `number` on its repo. Asks the person first; GitHub's rules (reviews, checks) still apply.",
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'integer' },
        method: { type: 'string', enum: ['merge', 'squash', 'rebase'], description: "Default the first the repo allows" },
        repo: { type: 'string', description: 'By id or name, when the chat has several' },
      },
    },
    async run({ number = 0, method = '', repo = '' }, grant) {
      if (!work.mergePullRequest) return 'Merging is not available on this server.'
      const r = await work.mergePullRequest(grant.workspaceId, { repo, number, method }, (q, yes) => askPerson(grant, q, yes))
      if (r.already) return `#${r.pr.number} is already merged.`
      if (!r.ok) return r.refused
      return `Merged #${r.pr.number} ${r.pr.head} → ${r.pr.base} (${r.method}), ${String(r.sha).slice(0, 7)}.`
    },
  },
  github_issue_create: {
    description: 'File a GitHub issue, never agent:ready. `number` rewrites a PR, or an issue with no agent: label, you read.',
    inputSchema: {
      type: 'object',
      properties: { number: { type: 'integer' }, title: { type: 'string' }, body: { type: 'string' }, labels: LABELS, blockedBy: { type: 'array', items: { type: 'integer' } }, repo: REPO },
    },
    async run({ number, title, body, labels, blockedBy, repo = '' }, grant) {
      const target = await githubWriteRepo(grant, repo)
      if (number !== undefined) {
        if (labels?.length || blockedBy?.length) throw new Error('With `number` only `title` and `body` change; labels are github_issue_label\'s. Nothing was changed.')
        const key = readKey(grant, target.url, number)
        const r = await githubIssueEdit(target.url, number, { title, body, seen: issuesRead.get(key) })
        if (!r.changed.length) return `#${r.number} already reads that way; nothing was changed.`
        noteRead(key, r.seen)
        return `Edited the ${r.changed.join(' and ')} of #${r.number} on ${target.name}: ${r.url}`
      }
      const r = await githubIssueCreate(target.url, { title, body, labels, blockedBy })
      return [
        `Filed #${r.number} on ${target.name}: ${r.url}`,
        ...(r.labels.length ? [`Labels: ${labelList(r.labels)}`] : []),
        ...(r.blockedBy.length ? [`Blocked by ${r.blockedBy.map((n) => `#${n}`).join(', ')}`] : []),
        ...(r.unlinked.length ? [`The issue is filed, do not file it again. Not recorded as blocking it: ${r.unlinked.map((u) => `#${u.number}`).join(', ')} — ${r.unlinked[0].why}`] : []),
      ].join('\n')
    },
  },
  github_issue_comment: {
    description: 'Comment on an issue or PR. `close` closes it, asking the person.',
    inputSchema: { type: 'object', properties: { number: { type: 'integer' }, body: { type: 'string' }, close: { type: 'string', enum: ['completed', 'not_planned'] }, repo: REPO }, required: ['number'] },
    async run({ number, body, close, repo = '' }, grant) {
      const target = await githubWriteRepo(grant, repo)
      if (close !== undefined) {
        const r = await githubCloseOnYes(target.url, number, { reason: close, comment: body, name: target.name, ask: (q, yes, card) => askPerson(grant, q, yes, card) })
        return r.refused || `Closed ${r.pull ? 'pull request ' : ''}#${r.number} on ${target.name} ${r.pull ? 'unmerged, its branch kept' : `as ${close}`}${body ? ', with the comment' : ''}.`
      }
      const r = await githubIssueComment(target.url, number, body)
      return `Commented on #${r.number}: ${r.url}`
    },
  },
  github_issue_label: {
    description: "Add or remove labels on an issue or PR; agent:ready only by `ready`, agent:review by `review`; both ask.",
    inputSchema: { type: 'object', properties: { number: { type: 'integer' }, add: LABELS, remove: LABELS, ready: NUMBERS, review: NUMBERS, repo: REPO } },
    async run({ number, add, remove, ready, review, repo = '' }, grant) {
      const target = await githubWriteRepo(grant, repo)
      if (ready !== undefined || review !== undefined) {
        const label = ready !== undefined ? 'agent:ready' : 'agent:review'
        if (number !== undefined || add !== undefined || remove !== undefined || (ready !== undefined && review !== undefined)) throw new Error(`\`${ready !== undefined ? 'ready' : 'review'}\` goes with no \`number\`, \`add\`, \`remove\` or other list. Nothing was changed.`)
        const r = await githubLabelOnYes(target.url, ready ?? review, { label, name: target.name, ask: (q, yes, card) => askPerson(grant, q, yes, card), reviewStart: work.reviewStart })
        return labelledAnswer(label, target.name, r)
      }
      const r = await githubIssueLabel(target.url, number, { add, remove })
      return [`#${r.number} labels now: ${labelList(r.labels) || 'none'}`, ...(r.absent.length ? [`Was not on it: ${labelList(r.absent)}`] : [])].join('\n')
    },
  },
  github_pull_review: {
    description: "Review a PR, default this chat's. On one's own, posts a comment stating the verdict.",
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'integer' },
        verdict: { type: 'string', enum: ['approve', 'request_changes', 'comment'] },
        body: { type: 'string' },
        comments: {
          type: 'array',
          items: { type: 'object', properties: { path: { type: 'string' }, line: { type: 'integer', description: 'New-file line in the diff' }, body: { type: 'string' } }, required: ['path', 'line', 'body'] },
        },
        repo: REPO,
      },
      required: ['verdict', 'body'],
    },
    async run({ number = 0, verdict, body, comments, repo = '' }, grant) {
      const target = await githubWriteRepo(grant, repo)
      const n = Number(number) || target.pr || (await githubPull(target.url, { branch: target.branch })).number
      const r = await githubPullReview(target.url, n, { verdict, body, comments })
      const lines = r.comments ? `, ${r.comments} line comment${r.comments === 1 ? '' : 's'}` : ''
      return r.asComment
        ? `Posted on #${r.number} as a comment review, not as ${verdict}: the saved token's account opened this pull request, and GitHub lets no author approve or request changes on their own. Its first line is "Outpost verdict: ${verdict}"${lines}: ${r.url}`
        : `Reviewed #${r.number} (${verdict})${lines}: ${r.url}`
    },
  },
  // A repo's data (its `.outpost/data.json`, workspaces/datasets.mjs): where each dataset is for
  // this chat, a scrubbed database snapshot on request, and a write dataset published back.
  // Whether this chat's repos are set up yet (workspaces.md): the session asks rather than
  // guesses, and does not install over a setup still running.
  setup_status: {
    description:
      "Whether each repo's setup (install, data copies, .env.local) has finished, and the end of the log of one that failed.",
    inputSchema: { type: 'object', properties: {} },
    async run(_args, grant) {
      if (!work.setupStatus) return 'Setup status is not available on this server.'
      const { repos } = await work.setupStatus(grant.workspaceId, { lines: 20 })
      if (!repos.length) return 'Nothing in this chat has setup to run.'
      const word = { pending: 'waiting its turn', running: 'running', done: 'finished', failed: 'FAILED' }
      return repos
        .map((r) => `${r.name}: ${word[r.state] || r.state}${r.error ? ` — ${r.error}` : ''}${r.state === 'failed' && r.log ? `\n${r.log}` : ''}`)
        .join('\n')
    },
  },
  // The repo standard on this chat's checkout (workspaces-git.md, *The push gate*).
  standard_check: {
    description: 'Repo standard to-do list by level, for this checkout now, uncommitted work too.',
    inputSchema: { type: 'object', properties: { repo: { type: 'string', description: 'By id or name, when the chat has several' }, offset: OFFSET } },
    async run({ repo = '', offset = 1 }, grant) {
      if (!work.checkStandard) return 'The repo standard is not available on this server.'
      const w = lineWindow(await work.checkStandard(grant.workspaceId, { repo }), offset)
      return w.text + windowNote(w)
    },
  },
  // What Settings › Repos holds for a repo of this chat's (workspaces/repo-settings.mjs), so a chat
  // need not ask the person. Read-only, and no value of the Environment's is in it.
  repo_settings: {
    description: 'A repo’s saved Settings › Repos entry, without secret values.',
    inputSchema: { type: 'object', properties: { repo: REPO, offset: OFFSET } },
    async run({ repo = '', offset = 1 }, grant) {
      if (!work.repoSettings) return 'Repo settings are not available on this server.'
      const w = lineWindow(await work.repoSettings(grant.workspaceId, { repo }), offset)
      return w.text + windowNote(w)
    },
  },
  data_list: {
    description:
      "The datasets this chat's repos declare (.outpost/data.json): each one's variable, kind (shared read-only, this chat's writable copy, or a database snapshot) and path here.",
    inputSchema: { type: 'object', properties: {} },
    async run(_args, grant) {
      if (!work.listChatData) return 'Data is not available on this server.'
      const repos = await work.listChatData(grant.workspaceId)
      if (!repos.length) return 'No repo in this chat declares any data.'
      return repos
        .map((r) =>
          r.error
            ? `${r.repo}: ${r.error}`
            : r.datasets.length
              ? `${r.repo}:\n` +
                r.datasets
                  .map((d) => {
                    const kind = d.access === 'read' ? 'read-only, shared' : d.access === 'write' ? "this chat's own copy; data_publish sends new and changed files back" : `snapshot from ${d.sources.map((s) => s.name).join(' or ')}; data_snapshot takes one`
                    return `  ${d.name} — ${d.env} (${kind})${d.description ? `: ${d.description}` : ''}\n    ${d.here ? `here: ${d.here}${d.syncedAt ? `, synced ${new Date(d.syncedAt).toISOString()}` : ''}` : 'not here yet'}`
                  })
                  .join('\n')
              : `${r.repo}: declares no datasets`,
        )
        .join('\n')
    },
  },
  data_snapshot: {
    description:
      "Copy a database dataset from its source, scrubbed by the repo's script and checked (a failed check deletes it); .env.local then points at it. Takes a minute or so.",
    inputSchema: {
      type: 'object',
      properties: {
        dataset: { type: 'string', description: 'As data_list names it' },
        source: { type: 'string', description: 'Omit when it has one' },
        repo: { type: 'string', description: 'By id or name, when the chat has several' },
      },
      required: ['dataset'],
    },
    async run({ dataset, source = '', repo = '' }, grant) {
      if (!work.snapshotForChat) return 'Data is not available on this server.'
      const r = await work.snapshotForChat(grant.workspaceId, { repo, dataset, source })
      const points = r.unwritten ? `${r.unwritten} So start the app with ${r.env} set to that path: the file may still point elsewhere.` : `${r.env} in .env.local points at it; restart the app to pick it up.`
      return `${r.repo}: ${r.dataset} from ${r.source} at ${r.path} — scrubbed, ${r.checks} check${r.checks === 1 ? '' : 's'} passed. ${points}`
    },
  },
  data_publish: {
    description:
      "Send this chat's writable dataset back; what was deleted here is removed there only on the owner's yes.",
    inputSchema: {
      type: 'object',
      properties: {
        dataset: { type: 'string', description: 'As data_list names it' },
        path: { type: 'string', description: 'Only this folder of it' },
        empty_folders: { type: 'boolean', description: 'Also folders empty there, absent here' },
        repo: { type: 'string', description: 'By id or name, when the chat has several' },
      },
      required: ['dataset'],
    },
    async run({ dataset, path: sub = '', empty_folders = false, repo = '' }, grant) {
      if (!work.publishForChat) return 'Data is not available on this server.'
      const r = await work.publishForChat(grant.workspaceId, { repo, dataset, path: sub, emptyFolders: empty_folders === true })
      const list = (items, where = "the chat's Activity log has them all") => [...items.slice(0, PUBLISH_LINES).map((l) => `  ${l}`), ...(items.length > PUBLISH_LINES ? [`  …and ${items.length - PUBLISH_LINES} more (${where})`] : [])]
      const files = (k) => `${k} file${k === 1 ? '' : 's'}`
      const group = (items, head, where) => (items.length ? [`${head}:`, ...list(items, where)] : [])
      // What became of the files deleted or moved here: removed there on the owner's yes, or
      // kept, with why. Nothing is ever removed without that yes (workspaces-data.md).
      const n = r.pending.length
      const k = r.pendingFolders.length
      const folders = (x) => `${x} folder${x === 1 ? '' : 's'}`
      const gone = `${files(n)} deleted or moved here${k ? ` and ${folders(k)} that leaves empty` : ''}`
      const deletions = {
        removed: `${files(r.removed.length)} removed there, as the owner said`,
        kept: `${gone} kept there — the owner said no; publish again to ask again`,
        failed: `${gone} still there — the owner said yes but the source refused the removal; the Activity log says why`,
        standing: `${gone} await the owner's yes on the bar before being removed there; nothing is removed until then, and the Activity log will say`,
        later: `${gone} will be put to the owner once this run ends — carry on; nothing is removed until then`,
        nobody: `${gone} stay there: this chat never asks, so nobody can say yes`,
      }
      return [
        `${r.repo}: ${r.dataset} to ${r.to} — ${files(r.sent.length + r.same.length + r.newer.length)} compared.`,
        ...group(r.sent, `${files(r.sent.length)} sent, new or changed`),
        ...group(r.same, `${files(r.same.length)} already there, the same`, 'path narrows the list to one folder'),
        ...group(r.newer, `${files(r.newer.length)} skipped, newer there than here (changed there during this publish); publish again to compare them`),
        ...group(r.pulled, `${files(r.pulled.length)} pulled into the copy, new or changed there since${pulledNote(r)}`),
        ...group(r.clashes, clashHead(r)),
        ...group(r.dropped, `${files(r.dropped.length)} dropped from the copy, removed there since and unchanged here — not sent back`),
        ...group(r.resent, `${files(r.resent.length)} removed there since but changed here, so sent back`),
        ...(r.outcome === 'removed'
          ? [...group(r.removed, deletions.removed), ...group(r.removedFolders.map((d) => `${d}/`), `${folders(r.removedFolders.length)} removed there, left empty by that`)]
          : n || k
            ? group([...r.pending, ...r.pendingFolders.map((d) => `${d}/`)], deletions[r.outcome] || gone)
            : []),
        ...(r.partial ? [`rsync could not do everything; its errors (a file named here was not sent or not finished):`, ...list(r.errors)] : []),
      ].join('\n')
    },
  },
  data_sync: {
    description: "Bring a dataset's copy up to date from its source: a shared one refreshed, a writable one given what changed there since. Sends nothing.",
    inputSchema: {
      type: 'object',
      properties: {
        dataset: { type: 'string', description: 'As data_list names it' },
        repo: { type: 'string', description: 'By id or name, when the chat has several' },
      },
      required: ['dataset'],
    },
    async run({ dataset, repo = '' }, grant) {
      if (!work.syncForChat) return 'Data is not available on this server.'
      const r = await work.syncForChat(grant.workspaceId, { repo, dataset })
      if (r.access === 'read') return `${r.repo}: ${r.dataset} refreshed for every chat — ${r.files} files, ${(r.bytes / 1e6).toFixed(0)} MB.`
      const list = (items) => [...items.slice(0, PUBLISH_LINES).map((l) => `  ${l}`), ...(items.length > PUBLISH_LINES ? [`  …and ${items.length - PUBLISH_LINES} more (the chat's Activity log has them all)`] : [])]
      const files = (k) => `${k} file${k === 1 ? '' : 's'}`
      return [
        `${r.repo}: ${r.dataset} from ${r.from} — ${files(r.pulled.length)} pulled into the copy, new or changed there since${pulledNote(r)}.`,
        ...list(r.pulled),
        ...(r.clashes.length ? [`${clashHead(r)}:`, ...list(r.clashes)] : []),
        ...(r.dropped.length ? [`${files(r.dropped.length)} dropped from the copy, removed there since:`, ...list(r.dropped)] : []),
        ...(r.pending.length ? [`${files(r.pending.length)} deleted or moved here stay so; data_publish asks the owner whether to remove them there.`] : []),
      ].join('\n')
    },
  },
  host_list: {
    description:
      'Other machines this chat may use: the paths it may read and the commands it may run there.',
    inputSchema: { type: 'object', properties: {} },
    async run(_, grant) {
      const hosts = work.hostsFor ? await work.hostsFor(grant.workspaceId) : []
      if (!hosts.length) return "This chat may use no hosts. The owner gives a repo one on its page in Settings › Repos, and writes what a chat may do there under Integrations › Hosts."
      return hosts
        .map((h) => `${h.name} (${h.user}@${h.host})\n${h.actions.map((a) => `  ${a.kind === 'read' ? `read: ${a.target}` : `run "${a.name}": ${a.target}`}`).join('\n')}`)
        .join('\n\n')
    },
  },
  host_read: {
    description: 'Read a file or list a directory on a host, under a path host_list names. Absolute path.',
    inputSchema: { type: 'object', properties: { host: { type: 'string' }, path: { type: 'string' }, offset: OFFSET }, required: ['host', 'path'] },
    async run({ host, path: p, offset = 1 }, grant) {
      const r = await hostRead(work.hostsFor ? await work.hostsFor(grant.workspaceId) : [], host, p, { offset })
      return `${r.host}:${r.path}${r.kind === 'dir' ? ' (directory)' : ''}\n${r.text}${windowNote(r)}`
    },
  },
  host_run: {
    description: 'Run a command host_list names, exactly as written: no arguments. Answers the exit code and the end of the output.',
    inputSchema: {
      type: 'object',
      properties: { host: { type: 'string' }, action: { type: 'string' }, max_bytes: { type: 'integer', description: 'Bytes of output kept, up to 65536' } },
      required: ['host', 'action'],
    },
    async run({ host, action, max_bytes = RUN_CAP }, grant) {
      const r = await hostRun(work.hostsFor ? await work.hostsFor(grant.workspaceId) : [], host, action, { maxBytes: max_bytes })
      const head = `${r.host} · ${r.action} — ${r.timedOut ? 'stopped after two minutes' : `exit ${r.code}`}${r.cut ? ` (only the end of its output${Number(max_bytes) < 65536 ? '; max_bytes up to 65536 keeps more' : ''})` : ''}`
      return `${head}\n${r.output || '(no output)'}`
    },
  },
  routine_list: {
    description: 'Every routine: when, next run, repos, model, last run. With `id`, one with its gate, steps and prompt.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    async run({ id = '' }) {
      if (!work.routines) return 'Routines are not available on this server.'
      const all = id ? [await existingRoutine(id)] : await work.routines.list()
      if (!all.length) return 'No routines.'
      const shown = all.slice(0, ROUTINE_CAP)
      const names = await repoNames(shown.flatMap((r) => r.repos))
      const threads = shown.some((r) => r.lastRun?.outcome === 'needs-you') && roster ? (await roster()).threads : []
      let n = 0
      const blocks = []
      for (const r of shown) {
        const repos = r.repos.map((x) => `${names[n++]}${x.base ? ` (${x.base})` : ''}`).join(', ') || 'no repo'
        const last = r.lastRun
        const outcome = last?.outcome === 'needs-you' ? (runChatWaits(threads, last.runId) ? 'needs-you, its chat waiting on the owner' : 'needs-you, since dealt with in its chat') : last?.outcome
        blocks.push(
          [
            `${r.name} — id ${r.id}, ${r.enabled ? 'on' : 'paused'}`,
            `  ${whenIn(r)}, ${tzOf(r)}; ${r.next?.length ? `next ${isoIn(r.next[0], tzOf(r))}` : 'no run ahead'}`,
            `  ${repos} · model ${r.model || DEFAULT_MODEL}${r.permissionMode === 'dontAsk' ? '' : ` · mode ${r.permissionMode}`}${r.changesHome ? ' · changes Home Assistant' : ''}${r.readsMonarch ? ' · reads Monarch' : ''}${r.changesMonarchInChat ? ' · changes Monarch in its chat' : ''} · ${last ? `last run ${outcome} ${isoIn(last.at, tzOf(r))}` : 'never run'}`,
            ...(id ? [`  gate: ${(await gateIn(r)) || 'none'}`, `  steps: ${r.steps.map((s) => `${s.id} ${s.title}`).join('; ')}`, `  prompt: ${r.prompt}`] : []),
          ].join('\n')
        )
      }
      return blocks.join('\n') + (all.length > shown.length ? `\n…(${all.length - shown.length} more; the Routines list has them all)` : '')
    },
  },
  routine_create: {
    description: 'Make a routine: a run nobody watches, on a cron or once, that becomes a chat only if it needs the person. Asks the person first.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        prompt: { type: 'string', description: 'For a run nobody watches: it cannot ask anything, and whatever is not allowed outright is refused' },
        cron: { type: 'string', description: 'Five fields in tz, like "0 9 * * 1-5"' },
        at: { type: 'string', description: 'Once instead: ISO 8601 with an offset' },
        tz: { type: 'string', description: "The person's IANA timezone; ask them if you are not sure" },
        repos: { type: 'array', items: { type: 'string' }, description: "Ids or names; default this chat's" },
        model: { type: 'string', description: "Default this chat's" },
        steps: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, detail: { type: 'string' } } }, description: 'The plan, in order; default one step' },
        gate: { type: ['array', 'null'], items: { type: 'string' }, description: 'Run only if a chat was active, or main moved on these repos, since the last run' },
        changes_home: { type: 'boolean', description: 'Runs may change Home Assistant' },
        reads_monarch: { type: 'boolean', description: 'Runs may read Monarch Money' },
        changes_monarch_in_chat: { type: 'boolean', description: 'Once a run needs the person, its chat may change Monarch' },
      },
      required: ['name', 'prompt', 'tz'],
    },
    async run(args, grant) {
      const ctx = await routineContext(grant)
      const r = await draftRoutine(args, null, ctx)
      const card = await routineCard('create', r)
      const answer = await askAboutRoutine(grant, `New routine "${r.name}": ${whenIn(r)}, ${tzOf(r)}. Save it?`, 'save it', card)
      if (answer !== true) return answer
      return savedLine('Saved', await work.routines.save(r, { by: { workspaceId: grant.workspaceId } }))
    },
  },
  routine_update: {
    description: 'Change the fields given; cron replaces at and at cron; gate null removes it. Asks the person first.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        prompt: { type: 'string' },
        cron: { type: 'string' },
        at: { type: 'string' },
        tz: { type: 'string' },
        repos: { type: 'array', items: { type: 'string' } },
        model: { type: 'string' },
        steps: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, detail: { type: 'string' } } } },
        gate: { type: ['array', 'null'], items: { type: 'string' } },
        enabled: { type: 'boolean' },
        changes_home: { type: 'boolean' },
        reads_monarch: { type: 'boolean' },
        changes_monarch_in_chat: { type: 'boolean' },
      },
      required: ['id'],
    },
    async run(args, grant) {
      const ctx = await routineContext(grant)
      const old = await existingRoutine(args.id)
      const r = await draftRoutine(args, old, ctx)
      const changes = await changesBetween(old, r)
      if (!changes.length) return `Nothing would change in "${old.name}".`
      const made = madeByLine(old, grant, ctx)
      const card = { ...(await routineCard('update', r, { changes, layout: await work.routines.layout?.(old.id) })), madeBy: made.line }
      const answer = await askAboutRoutine(grant, `Change routine "${old.name}"${made.mine ? '' : ` (${made.line.toLowerCase()})`}: ${changes.map((c) => c.field).join(', ')}. Save the change?`, 'save the change', card)
      if (answer !== true) return answer
      return savedLine('Changed', await work.routines.save(r, { by: { workspaceId: grant.workspaceId } }))
    },
  },
  routine_delete: {
    description: 'Delete a routine. Asks the person first.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    async run({ id }, grant) {
      const ctx = await routineContext(grant)
      const r = await existingRoutine(id)
      const made = madeByLine(r, grant, ctx)
      const card = { ...(await routineCard('delete', r, { next: r.next || [], layout: await work.routines.layout?.(r.id) })), madeBy: made.line }
      const answer = await askAboutRoutine(grant, `Delete routine "${r.name}" (${whenIn(r)}, ${tzOf(r)})${made.mine ? '' : `, ${made.line.toLowerCase()}`}?`, 'delete it', card)
      if (answer !== true) return answer
      return (await work.routines.remove(r.id, { by: { workspaceId: grant.workspaceId } })) ? `Deleted "${r.name}".` : `"${r.name}" was already gone.`
    },
  },
  // Only a routine's run is granted these (the `routine` group, workspaces.md): how it reports
  // its path and how it ended (routines.md).
  routine_step: {
    description: "Say a step of this run started or ended, by its id from the prompt's list.",
    inputSchema: { type: 'object', properties: { step: { type: 'string' }, status: { type: 'string', enum: ['started', 'done', 'failed', 'skipped'] } }, required: ['step', 'status'] },
    async run({ step, status }, grant) {
      if (!work.routines) return 'Routines are not available on this server.'
      await work.routines.step(grant.workspaceId, { step, status })
      return `Step ${trim(step)}: ${status}.`
    },
  },
  routine_end: {
    description: 'End this run, once: nothing (nothing to do), done (text: what changed) or needs-you (text: the question; the run becomes a chat).',
    inputSchema: { type: 'object', properties: { outcome: { type: 'string', enum: ['nothing', 'done', 'needs-you'] }, text: { type: 'string' } }, required: ['outcome'] },
    async run({ outcome, text = '' }, grant) {
      if (!work.routines) return 'Routines are not available on this server.'
      await work.routines.end(grant.workspaceId, { outcome, text })
      return outcome === 'needs-you' ? 'Recorded. Stop here: the owner reads this chat and answers.' : 'Recorded. Stop here: nobody reads this run.'
    },
  },
  // The day as a routine's run reads it (routines.md, *The digest*): inputs and replies, never results.
  chats_digest: {
    description: "Each chat active since a time, routine runs left out: its repos, commits, commands, files edited and final replies. Default since: this routine's last run.",
    inputSchema: {
      type: 'object',
      properties: { since: { type: 'string', description: 'ISO time with offset' }, max_bytes: { type: 'integer', minimum: 1000, maximum: DIGEST_MAX } },
    },
    async run({ since = '', max_bytes = DIGEST_CAP }, grant) {
      if (!work.chatsDigest) return 'The digest is not available on this server.'
      let from = 0
      if (trim(since)) {
        if (!ISO_WITH_OFFSET.test(trim(since))) throw new Error('since is an ISO time with an offset, like 2026-10-15T00:00:00-05:00')
        from = Date.parse(trim(since))
      }
      const cap = Math.min(DIGEST_MAX, Math.max(1000, Math.trunc(Number(max_bytes)) || DIGEST_CAP))
      return work.chatsDigest({ since: from, maxBytes: cap }, grant)
    },
  },
  // Named for the only service there was: the name is in people's permission rules and prompts.
  discord_send: {
    description: "Message the person outside Outpost, as this chat, through whichever service its settings name. Only when they asked to be told there.",
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string', description: 'Markdown, read on a phone: a table is sent as a list; cut at 3,500 characters' }, title: { type: 'string', description: 'Default "From <chat>"' } },
      required: ['message'],
    },
    async run({ message, title = '' }, grant) {
      const text = trim(message)
      if (!text) throw new Error('The message is empty')
      // Asks no provider: `notify` reads the keys once, and an outage is not waited out twice.
      if (!(await notifyConfigured())) return 'Nothing is set up in Settings › Notifications, so nothing was sent.'
      const now = Date.now()
      const recent = (sent.get(grant.workspaceId) || []).filter((at) => now - at < HOUR_MS)
      if (recent.length >= SENDS_PER_HOUR) return `Not sent: this chat has sent ${SENDS_PER_HOUR} in the last hour. Put what is left in one message, later.`
      const thread = roster ? (await roster()).threads.find((t) => t.workspace?.id === grant.workspaceId) : null
      const r = await notify({ event: 'chat-message', thread, label: thread ? '' : 'A chat', title: trim(title).slice(0, 200), message: text })
      if (!r.ok) throw new Error(r.missed ? `ntfy did not take it: ${r.missed}. Nor did Discord: ${r.error}` : `${r.via || 'Outpost'} did not take it: ${r.error}`)
      sent.set(grant.workspaceId, [...recent, now])
      return r.missed ? `Sent to Discord, since ntfy did not take it: ${r.missed}.` : `Sent to ${r.via}.`
    },
  },
  memory_search: {
    description:
      "Search what was said in every chat on this machine, the per-repo memory, the person's topics and the catalogued repos' docs.",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to look for' },
        kinds: { type: 'array', items: { type: 'string', enum: ['chat', 'answer', 'memory', 'doc'] }, description: 'Narrow to these; chat is prompts' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['query'],
    },
    async run({ query, kinds = [], limit = 15 }) {
      const hits = await search(query, { kinds, limit })
      if (!hits.length) return 'Nothing matched.'
      return hits
        .map((h, i) => {
          const when = h.at ? new Date(h.at).toISOString().slice(0, 10) : ''
          const where = h.kind === 'doc' ? `${h.ref?.repo || ''}:${h.ref?.path || ''}` : h.kind === 'memory' ? (h.ref?.project === TOPIC_PROJECT ? `topic ${String(h.ref?.file || '').replace(/\.md$/, '')}, memory_load for all of it` : `memory/${h.ref?.file || ''}`) : `chat ${h.ref?.sessionId?.slice(0, 8) || ''}`
          return `${i + 1}. [${h.kind}] ${h.title}${when ? ` (${when})` : ''} — ${where}\n   ${h.snippet.replace(/\s+/g, ' ')}`
        })
        .join('\n')
    },
  },
  chats_list: {
    description: 'Recent chats, newest first: title, repo, when, whether running.',
    inputSchema: { type: 'object', properties: { repo: { type: 'string', description: 'Only this repo' }, limit: { type: 'integer', minimum: 1, maximum: 100 } } },
    async run({ repo = '', limit = 20 }) {
      if (!roster) return 'The roster is not available.'
      const { threads } = await roster()
      // A routine's run not promoted to a chat is not one (routines.md).
      const all = threads.filter((t) => !t.archived && !t.workspace?.hidden && (!repo || t.project === repo))
      const rows = all.slice(0, limit)
      if (!rows.length) return 'No chats.'
      return (
        rows
          .map((t) => `- ${t.title || 'Untitled'} — ${t.project || ''}${t.gitBranch ? ` @ ${t.gitBranch}` : ''}, ${new Date(t.lastActivityAt || 0).toISOString().slice(0, 16)}${t.running ? ', running' : ''}`)
          .join('\n') + (all.length > rows.length ? `\n…(${all.length - rows.length} older; a larger limit, up to 100, lists more)` : '')
      )
    },
  },
  memory_load: {
    description:
      "A topic of the person's notes, whole, with its version; or \"profile\". Once a chat: it stays in the conversation.",
    inputSchema: { type: 'object', properties: { topic: { type: 'string', description: 'A topic name, or "profile"' } }, required: ['topic'] },
    async run({ topic = '' }) {
      if (String(topic).trim().toLowerCase() === PROFILE_TOPIC) {
        const p = await readProfile()
        return `The profile (version ${p.version}${p.custom ? '' : ', the default'}). Every chat starts with it; this one already has it.\n\n${p.text || '(empty: the person chose none)'}`
      }
      const t = await readTopic(topic)
      if (!t) {
        const names = (await listTopics()).map((x) => x.name)
        return `No topic "${topic}".${names.length ? ` Topics: ${names.join(', ')}.` : ' There are no topics yet.'}`
      }
      return `Topic ${t.name} (version ${t.version}, saved ${t.updated || 'at some point'}${t.by ? ` by ${t.by}` : ''}): ${t.description}\n\n${t.text || '(no notes yet)'}`
    },
  },
  memory_save: {
    description:
      "Save a topic for later chats: text replaces the notes, or edits change them (each old found once). base is the version memory_load gave; a new topic has none and needs a description. \"profile\", what every chat starts with, asks the person.",
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'Lowercase letters, digits and dashes; or "profile"' },
        base: { type: 'string', description: 'The version memory_load gave; none for a new topic' },
        text: { type: 'string', description: 'The whole notes, replacing them' },
        edits: { type: 'array', items: { type: 'object', properties: { old: { type: 'string' }, new: { type: 'string' } }, required: ['old', 'new'] }, description: 'Instead of text' },
        description: { type: 'string', description: 'One line on what it covers; every chat sees it' },
      },
      required: ['topic'],
    },
    async run({ topic = '', base = '', text, edits, description }, grant) {
      // Notes every later chat reads are not written where nobody is watching: a run that read
      // mail or a web page could otherwise plant text in all of them.
      const ctx = work.routineContextFor ? await work.routineContextFor(grant.workspaceId) : { unattended: true }
      if (ctx.unattended) return 'A run with nobody watching does not save memory, so nothing was saved. Say in the run what should change, for the person to save.'
      if (String(topic).trim().toLowerCase() === PROFILE_TOPIC) {
        const now = await readProfile()
        if (base !== now.version) return `The profile is at version ${now.version}${base ? `, not ${base}` : ''}: load it with memory_load first, and save with that version as base. Nothing was saved.`
        const next = typeof text === 'string' ? text : Array.isArray(edits) && edits.length ? applyEdits(now.text, edits) : null
        if (next === null) return 'Give the new profile as text, or edits to it. Nothing was saved.'
        if (next.trim().length > PROFILE_MAX) return `That profile is ${next.trim().length} characters; the most is ${PROFILE_MAX}, since every chat carries it on every message. Move what matters only now and then into a topic. Nothing was saved.`
        const lines = next.trim() ? next.trim().split('\n') : ['(empty: no profile at all)']
        const answer = await askPerson(grant, 'Change your profile? Every chat starts with it, so this reaches every chat started from now on.', 'save it', { kind: 'files', title: 'The new profile', files: lines })
        if (answer !== true) return answer
        const saved = await saveProfile({ text: next, base })
        return `Saved the profile (version ${saved.version}). Chats started from now on are given it; this one goes on with the one it started with.`
      }
      const saved = await saveTopic(topic, { text, edits, description, base, by: await chatTitle(grant) })
      return `Saved topic ${saved.name} (version ${saved.version}). Later chats load it as it is now.`
    },
  },
  catalogue_list: {
    description: "The catalogue's repos, or one repo's files at its base branch, without a checkout.",
    inputSchema: {
      type: 'object',
      properties: { repo: { type: 'string', description: 'A repo id; omit to list the catalogue' }, dir: { type: 'string', description: 'A directory inside it' }, offset: { type: 'integer', description: 'Entries to skip' } },
    },
    async run({ repo = '', dir = '', offset = 0 }) {
      if (!repo) {
        const repos = await listRepos()
        return repos.length ? repos.map((r) => `- ${r.id}: ${r.name} (${r.url}${r.baseBranch ? `, base ${r.baseBranch}` : ''})`).join('\n') : 'The catalogue is empty.'
      }
      const r = await repoById(repo)
      if (!r) return `No repo "${repo}" in the catalogue.`
      const mirror = mirrorPath(r.id)
      const base = r.baseBranch || (await defaultBranch(mirror))
      const out = await git(['ls-tree', '--name-only', `origin/${base}`, dir ? `${dir.replace(/\/?$/, '/')}` : '.'], { cwd: mirror, timeout: 30000 })
      const names = out.split('\n').filter(Boolean)
      if (!names.length) return '(empty)'
      const from = Math.max(0, Math.trunc(Number(offset)) || 0)
      const shown = names.slice(from, from + LIST_CAP)
      const rest = names.length - from - shown.length
      return shown.join('\n') + (from || rest > 0 ? `\n…(entries ${from + 1}–${from + shown.length} of ${names.length}${rest > 0 ? `; call again with offset ${from + shown.length} for the rest` : ''})` : '')
    },
  },
  catalogue_read: {
    description: "Read a catalogued repo's file at its base branch, without a checkout.",
    inputSchema: { type: 'object', properties: { repo: { type: 'string' }, path: { type: 'string' }, offset: OFFSET }, required: ['repo', 'path'] },
    async run({ repo, path: file, offset = 1 }) {
      const r = await repoById(repo)
      if (!r) return `No repo "${repo}" in the catalogue.`
      const mirror = mirrorPath(r.id)
      const base = r.baseBranch || (await defaultBranch(mirror))
      const text = await git(['show', `origin/${base}:${String(file).replace(/^\/+/, '')}`], { cwd: mirror, timeout: 30000 })
      const w = lineWindow(text, offset)
      return `${w.text}${windowNote(w)}`
    },
  },
  // Every github_* read takes a repo of this chat (its only one when none is named) or any
  // catalogue repo (`githubRepoFor`); what other people wrote is scrubbed as a build log is.
  github_pull_status: {
    description:
      "List a repo's pull requests, open by default, or a branch's: author, branch, labels, mergeable state (clean, blocked, behind, dirty, unstable), checks with failures named, GitHub auto-merge, Renovate's automerge line, dates.",
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: "Id or name; default this chat's" },
        author: { type: 'string', description: 'A login; "renovate" matches renovate[bot]' },
        label: { type: 'string' },
        base: { type: 'string' },
        branch: { type: 'string', description: "A head branch's, in any state" },
        state: { type: 'string', enum: ['open', 'closed', 'all'] },
        limit: { type: 'integer', description: `Up to ${PULLS_MAX}` },
      },
    },
    async run({ repo = '', author = '', label = '', base = '', branch = '', state = 'open', limit = PULLS }, grant) {
      const target = await work.githubRepoFor(grant.workspaceId, repo)
      const want = Math.min(Math.max(Math.trunc(Number(limit)) || PULLS, 1), PULLS_MAX)
      const r = await githubPulls(target.url, { author, label, base, branch, state, limit: want })
      const filters = [author && `by ${author}`, label && `labelled ${label}`, base && `into ${base}`].filter(Boolean).join(', ')
      if (!r.pulls.length) return `No ${branch ? `pull request for ${branch}` : `${state === 'all' ? '' : `${state || 'open'} `}pull requests`}${filters ? ` ${filters}` : ''} on ${target.name}.`
      const day = (iso) => String(iso || '').slice(0, 10)
      const line = (p) =>
        `#${p.number} ${p.title} — ${p.state}${p.draft ? ' (draft)' : ''}, ${p.author}, ${p.head} → ${p.base}` +
        `${p.labels.length ? `; ${p.labels.join(', ')}` : ''}; mergeable ${p.mergeable || 'unknown'}; checks: ${checksSummary(p.checks)}` +
        `${p.autoMerge ? '; auto-merge on' : ''}${p.renovate ? `; Renovate automerge: ${p.renovate}` : ''}; opened ${day(p.created)}, updated ${day(p.updated)}`
      const more = r.total - r.pulls.length
      return [
        ...r.pulls.map(line),
        ...(more > 0 ? [`…(${more} more match${want < PULLS_MAX ? `; limit up to ${PULLS_MAX} shows more` : ''})`] : []),
        ...(r.capped ? ['(only the newest hundred were read; narrow by base or branch for older ones)'] : []),
        'github_pull reads one: its text, files, each check, and its diff.',
      ].join('\n')
    },
  },
  github_pull: {
    description:
      "Read one pull request: its text (Renovate's release notes), changed files, each check's result, mergeable state. With diff, its diff instead, file by file, paged by offset; path keeps files under it.",
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'integer' },
        repo: { type: 'string', description: "Id or name; default this chat's" },
        diff: { type: 'boolean' },
        path: { type: 'string', description: 'With diff: a file or folder' },
        offset: OFFSET,
      },
      required: ['number'],
    },
    async run({ repo = '', ...args }, grant) {
      const { url } = await work.githubRepoFor(grant.workspaceId, repo)
      return TOOLS.github_pull.read(url, args, (number, seen) => noteRead(readKey(grant, url, number), seen))
    },
    /** The same for a repo already decided: a review's, which names none (lane.mjs). */
    async read(url, { number, diff = false, path: under = '', offset = 1 }, readText = () => {}) {
      if (diff) {
        const text = await githubPullDiff(url, number, { path: under })
        if (!text) return under ? `#${number} changes nothing under ${under}.` : `#${number} changes no files.`
        const w = lineWindow(text, offset)
        return `${w.text}${windowNote(w)}`
      }
      const p = await githubPullDetail(url, number, { bodyChars: PULL_BODY_CHARS })
      readText(p.number, p.seen)
      const files = p.files.map((f) => `${f.name} (${f.status}, +${f.additions} −${f.deletions})`)
      return [
        `#${p.number} ${p.title} — ${p.state}${p.draft ? ' (draft)' : ''}, by ${p.author}, ${p.head} → ${p.base}${p.labels.length ? `; ${p.labels.join(', ')}` : ''}; mergeable ${p.mergeable || 'unknown'}${p.autoMerge ? '; auto-merge on' : ''}\n${p.url}`,
        `Checks: ${p.checks.length ? p.checks.map((c) => `${c.name} ${c.result}`).join(', ') : 'none'}`,
        `Files, +${p.additions} −${p.deletions}: ${files.join(', ')}${p.changedFiles > files.length ? `, …(${p.changedFiles - files.length} more)` : ''}`,
        `${p.comments} comment${p.comments === 1 ? '' : 's'}${p.comments ? ' (github_pull_comments reads them)' : ''}. The diff: diff: true, or pull with branch ${p.head} and merge: false.`,
        p.body || '(no description)',
      ].join('\n\n')
    },
  },
  github_pull_comments: {
    description: "What was said on a pull request, oldest first: reviews' verdicts, line comments with file and line, the conversation. Default this chat's own pull request.",
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'integer' },
        repo: { type: 'string', description: "Id or name; default this chat's" },
        limit: { type: 'integer', description: `The latest this many, up to ${COMMENTS_MAX}` },
      },
    },
    async run({ number = 0, repo = '', limit = COMMENTS }, grant) {
      const target = await work.githubRepoFor(grant.workspaceId, repo)
      const pr = await githubPull(target.url, { number: Number(number) || target.pr, branch: target.branch })
      const want = Math.min(Math.max(Math.trunc(Number(limit)) || COMMENTS, 1), COMMENTS_MAX)
      const c = await githubPullComments(target.url, pr.number, { limit: want, chars: COMMENT_CHARS })
      const head = `#${pr.number} ${pr.title} — ${pr.state}${pr.draft ? ' (draft)' : ''}, ${pr.head} → ${pr.base}, by ${pr.author}\n${pr.url}`
      if (!c.total) return `${head}\nNothing said on it yet.`
      const earlier = c.total - c.comments.length
      return [
        head,
        ...(earlier > 0 ? [`…(${earlier} earlier${want < COMMENTS_MAX ? `; limit up to ${COMMENTS_MAX} shows more` : ''})`] : []),
        ...c.comments.map((x) => `[${shortTime(x.at)}] ${x.who} ${x.what}${x.body ? `:\n${x.body}` : ''}`),
        ...(c.capped ? ['(only the first hundred of each kind were read; GitHub has the rest)'] : []),
      ].join('\n\n')
    },
  },
  github_actions: {
    description: "GitHub Actions runs for a branch or commit (default this chat's work branch), or with `run`, that run's jobs and the end of each failed job's log; secrets scrubbed.",
    inputSchema: {
      type: 'object',
      properties: {
        run: { type: 'integer', description: 'A run id, as the list gives it' },
        branch: { type: 'string' },
        commit: { type: 'string' },
        repo: { type: 'string', description: "Id or name; default this chat's" },
        lines: { type: 'integer', description: 'Per failed job, up to 400' },
      },
    },
    async run({ run = 0, branch = '', commit = '', repo = '', lines = 80 }, grant) {
      const target = await work.githubRepoFor(grant.workspaceId, repo)
      if (run) {
        const keep = Math.min(Math.max(Number(lines) || 80, 10), 400)
        const r = await githubRun(target.url, run, { lines: keep, bytes: keep * LOG_LINE_BYTES })
        const head = `${r.workflow} #${r.id} ${r.result} — ${r.branch} @ ${r.commit}\n${r.url}\nJobs: ${r.jobs.map((j) => `${j.name} ${j.result}`).join(', ') || 'none'}`
        const more = (f) => (f.lines < f.of ? `\n…(the last ${f.lines} of ${f.of} lines${keep < 400 ? '; lines up to 400 shows more' : ''})` : '')
        return [head, ...r.failed.map((f) => `── ${f.name} ${f.result}${f.steps.length ? ` at ${f.steps.join(', ')}` : ''} ──\n${f.text}${more(f)}`)].join('\n\n')
      }
      const on = branch || (commit ? '' : target.branch)
      const r = await githubRuns(target.url, { branch: on, commit, limit: RUNS })
      if (!r.runs.length) return `No Actions runs${on ? ` on ${on}` : ''}${commit ? ` for ${commit}` : ''}.`
      return (
        r.runs.map((x) => `${x.id} ${x.workflow} — ${x.result}${x.attempt > 1 ? ` (attempt ${x.attempt})` : ''}, ${x.branch} @ ${x.commit}, ${x.event}, ${shortTime(x.at)}${x.title && x.title !== x.workflow ? `\n   ${x.title}` : ''}`).join('\n') +
        (r.total > r.runs.length ? `\n…(${r.total - r.runs.length} older)` : '') +
        '\nCall again with run for one run\'s failed jobs and log.'
      )
    },
  },
  github_issue: {
    description:
      'Read a GitHub issue or PR: its text, labels and latest comments. With no number, list issues by priority, open by default.',
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'integer' },
        repo: { type: 'string', description: "Id or name; default this chat's" },
        comments: { type: 'integer', description: `The latest this many, up to ${COMMENTS_MAX}` },
        search: { type: 'string', description: 'Listing: words in the title' },
        label: { type: 'string', description: 'Commas: all must match' },
        author: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed', 'all'] },
      },
    },
    async run({ number = 0, repo = '', comments = ISSUE_COMMENTS, search: words = '', label = '', author = '', state = 'open' }, grant) {
      const target = await work.githubRepoFor(grant.workspaceId, repo)
      if (!number) {
        const r = await githubIssues(target.url, { search: words, label, author, state, limit: ISSUES })
        if (!r.issues.length) return `No ${state === 'all' ? '' : `${state || 'open'} `}issues${words ? ` titled with "${words}"` : ''}${label ? ` labelled ${label}` : ''}${author ? ` by ${author}` : ''} on ${target.name}.`
        const more = r.total - r.issues.length
        return [
          ...r.issues.map((i) => `#${i.number} ${i.title} — ${i.state}, ${i.author}${i.labels.length ? `; ${i.labels.join(', ')}` : ''}; ${i.comments} comment${i.comments === 1 ? '' : 's'}, updated ${String(i.updated).slice(0, 10)}`),
          ...(more > 0 ? [`…(${more} more match; search narrows)`] : []),
          ...(r.capped ? ['(only the newest 300 issues and pull requests were read, so a more urgent or older one may be missing)'] : []),
        ].join('\n')
      }
      const want = Math.min(Math.max(Math.trunc(Number(comments)) || 0, 0), COMMENTS_MAX)
      const i = await githubIssue(target.url, number, { comments: want, chars: COMMENT_CHARS, bodyChars: ISSUE_CHARS })
      noteRead(readKey(grant, target.url, i.number), i.seen)
      const meta = [i.labels.length ? `labels ${i.labels.join(', ')}` : '', i.assignees.length ? `assigned to ${i.assignees.join(', ')}` : ''].filter(Boolean).join('; ')
      const earlier = i.total - i.comments.length
      return [
        `${i.pull ? 'Pull request' : 'Issue'} #${i.number} ${i.title} — ${i.state}, by ${i.author}${meta ? `; ${meta}` : ''}\n${i.url}`,
        i.body || '(no description)',
        ...(earlier > 0 ? [`…(${earlier} earlier comment${earlier === 1 ? '' : 's'}${want < COMMENTS_MAX ? `; comments up to ${COMMENTS_MAX} shows more` : ''})`] : []),
        ...i.comments.map((c) => `[${shortTime(c.at)}] ${c.who}:\n${c.body}`),
      ].join('\n\n')
    },
  },
  github_queue: {
    description: 'Outstanding issues: agent:ready ones in build order with why each waits, then held and other open ones.',
    inputSchema: { type: 'object', properties: { repo: REPO } },
    async run({ repo = '' }, grant) {
      const target = await work.githubRepoFor(grant.workspaceId, repo)
      const q = await issueQueue(target.url)
      // The lane's own books: without them the queue is GitHub's alone.
      const stacks = (await work.lane?.stacks?.(target.url).catch(() => null)) || { lines: [], top: () => null }
      const waits = (i) => {
        const top = stacks.top(i)
        if (!top) return `waits: ${i.waits.join('; ')}`
        return top.why ? `waits: ${i.waits.join('; ')}: ${top.why}` : `can be built on top of PR #${top.pr}`
      }
      const name = (i) => `#${i.number} ${i.title}`
      const list = (head, items, max, line) => (items.length ? [head, ...items.slice(0, max).map(line), ...(items.length > max ? [`…(${items.length - max} more)`] : [])] : [])
      return [
        q.next ? `Next to build on ${target.name}: ${name(q.next)}` : `No issue on ${target.name} can be built now.`,
        ...list('agent:ready, in order:', q.ready, QUEUE, (i) => `${i.priority} ${name(i)} — ${i.waits.length ? waits(i) : i.number === q.next.number ? 'next' : 'can be built'}`),
        ...stacks.lines,
        ...(q.unchecked ? [`…(${q.unchecked} more agent:ready not checked)`] : []),
        ...list('Held by a label:', q.held, QUEUE, (i) => `${name(i)} — ${i.held.join(', ')}${i.ready ? ' (agent:ready)' : ''}`),
        ...list(`Open without agent:ready: ${q.others.length}`, q.others, QUEUE_OTHERS, name),
        ...(q.moreReady ? ['(only the oldest 300 agent:ready were read, so a more urgent one may be missing)'] : []),
        ...(q.moreOpen ? ['(only the oldest 300 open issues and pull requests were read for the held and other lists)'] : []),
      ].join('\n')
    },
  },
  jenkins_job_status: {
    description: "A Jenkins job's last build, build `number`, or the one that built `commit`: result, time, whether another is queued.",
    inputSchema: {
      type: 'object',
      properties: {
        job: { type: 'string', description: 'Folders and branches joined by / ("app/main")' },
        number: { type: 'number' },
        commit: { type: 'string', description: 'Seven or more characters' },
      },
      required: ['job'],
    },
    async run({ job, number = 0, commit = '' }) {
      const s = await jenkinsJobStatus(job, { number, commit })
      const b = s.lastBuild
      if (!b) return `${s.job}: ${s.missing || 'no builds'}`
      return `${s.job}: #${b.number} ${b.result === NOT_BUILT ? NOT_BUILT_SAYS : b.result} at ${new Date(b.at).toISOString().slice(0, 16)}${b.url ? ` ${b.url}` : ''}${s.inQueue ? ' (another queued)' : ''}`
    },
  },
  jenkins_build_log: {
    description:
      "Which stages of a Jenkins build failed and the end of each one's output, or of the whole log; secrets scrubbed.",
    inputSchema: {
      type: 'object',
      properties: {
        job: { type: 'string' },
        number: { type: ['number', 'string'], description: 'Default lastBuild; lastFailedBuild works' },
        lines: { type: 'number', description: 'Per failed stage, up to 400' },
        raw: { type: 'boolean', description: 'Keep the [Pipeline] lines' },
      },
      required: ['job'],
    },
    async run({ job, number = '', lines = 80, raw = false }) {
      const keep = Math.min(Math.max(Number(lines) || 80, 10), 400)
      const r = await jenkinsBuildLog(job, number, { lines: keep, bytes: keep * LOG_LINE_BYTES, posted: postedFailed, raw: raw === true })
      const head = `${r.job} #${r.number} ${r.result}${r.failed.length ? ` — failed at ${r.failed.join(', ')}` : ''}${r.url ? `\n${r.url}` : ''}${r.cut ? '\n(the log is long; only its end was read)' : ''}`
      // Each part says when it is not all its stage printed, and how to see more of it.
      const more = (p) => (p && p.lines < p.of ? `\n…(the last ${p.lines} of ${p.of} lines${keep < 400 ? '; lines up to 400 shows more' : ''})` : '')
      const body = r.sections.length ? r.sections.map((s) => `── ${s.stage} ──\n${s.text}${more(s)}`).join('\n\n') : `── ${r.failed.length ? `the end of the whole log; the job says it failed at ${r.failed.join(', ')}` : 'the end of the log'} ──\n${r.tail}${more(r.tailLines)}`
      return `${head}\n\n${body}`
    },
  },
  jenkins_test_report: {
    description: "A Jenkins build's failing tests (default the last build): counts, then each with its message and the top of its stack.",
    inputSchema: {
      type: 'object',
      properties: { job: { type: 'string' }, number: { type: ['number', 'string'] }, limit: { type: 'integer', description: `Up to ${TEST_CASES_MAX}` } },
      required: ['job'],
    },
    async run({ job, number = '', limit = TEST_CASES }) {
      const want = Math.min(Math.max(Math.trunc(Number(limit)) || TEST_CASES, 1), TEST_CASES_MAX)
      const t = await jenkinsTestReport(job, number, { limit: want })
      if (!t) return `That build published no test report (a job publishes one with a junit step).`
      const head = `${t.failCount} failed, ${t.passCount} passed, ${t.skipCount} skipped`
      if (!t.failing.length) return head
      const rest = t.failCount - t.failing.length
      return `${head}\n\n${t.failing.map((f) => `✗ ${f.name} (${f.status})\n${f.error}${f.stack ? `\n${f.stack}` : ''}`).join('\n\n')}${rest > 0 ? `\n\n…(${rest} more failing${want < TEST_CASES_MAX ? `; limit up to ${TEST_CASES_MAX} shows more` : ''})` : ''}`
    },
  },
  jenkins_job_info: {
    description: "A Jenkins job's parameters with defaults and choices, its last ten builds, and its branches if multibranch.",
    inputSchema: { type: 'object', properties: { job: { type: 'string' } }, required: ['job'] },
    async run({ job }) {
      const j = await jenkinsJobInfo(job)
      const params = j.params.length
        ? j.params.map((p) => `  ${p.name} (${p.type})${p.default !== '' ? ` = ${p.default}` : ''}${p.choices.length ? ` — one of ${p.choices.join(', ')}` : ''}${p.description ? ` — ${p.description}` : ''}`).join('\n')
        : '  none'
      const builds = j.builds.map((b) => `  #${b.number} ${b.result} ${new Date(b.at).toISOString().slice(0, 16)} (${Math.round((b.durationMs || 0) / 1000)} s)`).join('\n') || '  none'
      const branches = j.branches.slice(0, BRANCH_CAP).join(', ') + (j.branches.length > BRANCH_CAP ? ` …and ${j.branches.length - BRANCH_CAP} more` : '')
      const s = j.source
      const runs = s.unreadable
        ? `What it runs, who made it: ${s.unreadable}`
        : `Runs: ${s.kind === 'pipeline-scm' ? `${s.repo ? `${s.repo}@${s.branch} ` : ''}${s.script}` : KIND_SAYS[s.kind]}\nMade by ${s.madeBy === 'outpost' ? 'Outpost' : 'hand'}`
      const never = j.kind === 'job' && !j.builds.length ? '\nNever built' : ''
      const under = j.kind === 'folder' ? `Jobs (address one as ${j.job}/<job>)` : `Branches (address one as ${j.job}/<branch>)`
      return `${j.job}${j.buildable ? '' : ' (disabled)'}${j.inQueue ? ' (a build is queued)' : ''}\n${runs}${never}\nParameters:\n${params}\nRecent builds:\n${builds}${j.branches.length ? `\n${under}: ${branches}` : ''}`
    },
  },
  jenkins_abort: {
    description: 'Stop a running Jenkins build.',
    inputSchema: { type: 'object', properties: { job: { type: 'string' }, number: { type: 'number' } }, required: ['job', 'number'] },
    async run({ job, number }) {
      const b = await jenkinsAbort(job, number)
      return b.building ? `Asked ${job} #${number} to stop; it is still stopping.` : `${job} #${number}: ${b.result}`
    },
  },
  jenkins_build: {
    description: 'Start a Jenkins build. A build can deploy.',
    inputSchema: { type: 'object', properties: { job: { type: 'string' }, params: { type: 'object', additionalProperties: { type: 'string' } } }, required: ['job'] },
    async run({ job, params = {} }, grant) {
      const r = await jenkinsBuild(job, params)
      await watchBuild({ workspaceId: grant.workspaceId, job: r.job, queueUrl: r.queueUrl }).catch(() => {})
      return `Queued a build of ${r.job}. Call jenkins_wait with job "${r.job}" for its result, or carry on — you are woken if it fails.`
    },
  },
  jenkins_wait: {
    description:
      'Wait up to nine minutes for a Jenkins build this chat started or pushed, answered the moment it reports: cheaper than being woken.',
    inputSchema: {
      type: 'object',
      properties: {
        job: { type: 'string', description: 'Omit for the latest' },
        number: { type: 'number' },
      },
    },
    async run({ job = '', number = 0 }, grant) {
      const r = await waitFor(grant.workspaceId, { job, number }, undefined, grant.signal)
      return r.error || waitAnswer(r, { job })
    },
  },
  // Home Assistant's, kept in their own module (homeassistant/tools.mjs).
  ...HA_TOOLS,
  // Monarch's likewise (monarch/tools.mjs).
  ...MONARCH_TOOLS,
  // Google's likewise (google/tools.mjs).
  ...GOOGLE_TOOLS,
  // Cloudflare's likewise (cloudflare/tools.mjs).
  ...CLOUDFLARE_TOOLS,
  // Making Jenkins jobs likewise (jenkins-jobs.mjs).
  ...JENKINS_JOB_TOOLS,
}

/** A lane run's own tools, where their names are other groups' too: a build reads any pull request, a review its own. */
const LANE_TOOLS = laneTools(() => work, TOOLS, OFFSET)
const toolOf = (name, groups = []) => (((groups.includes('lane') && LANE.includes(name)) || (groups.includes('review') && REVIEW.includes(name))) && LANE_TOOLS[name]) || TOOLS[name]

function allowedTools(groups) {
  const names = new Set()
  for (const g of groups || []) for (const n of TOOL_GROUPS[g] || []) names.add(n)
  return [...names]
}

/**
 * The permission rule that lets a session call its granted tools without a prompt: the whole
 * server, `mcp__<server>`, which the CLI reads as every tool it offers — present and future.
 * Written into the workspace policy (workspaces.md), because a routine's run has nobody to
 * answer "Do you want to proceed?". One rule rather than a name per tool, because `tools/list`
 * already offers a chat only what its groups grant (`allowedTools`): naming them again in the
 * policy added nothing but a list that went stale, and every chat from before a new tool was
 * asked about it (2026-10-17). What it settles: an Outpost tool never relies on the CLI's own
 * prompt; one that needs a yes asks on the bar itself (`OUTPOST_ASK`, launchers.md).
 */
export const toolRulesFor = (groups) => (allowedTools(groups).length ? [`mcp__${SERVER_NAME}`] : [])

/**
 * What `initialize` tells the session about this server. The CLI puts it in the system prompt
 * of every session with Outpost's tools, so it is part of the fixed overhead (server/tokens.ts).
 * A session granted the memory tools is told the person's topics after it (`memoryRule`), read
 * at its start, so a topic saved since reaches the next chat, not this one.
 */
export const MCP_INSTRUCTIONS =
  'Outpost, the harness running this session. memory_search answers from past chats, memory and repo docs, and what an earlier chat decided, without cloning anything.'

/**
 * The tools `groups` grant, as the model is shown them: the CLI's name, the description and
 * the input schema. For measuring what a grant costs a session (server/tokens.ts); `tools/list`
 * may offer fewer, since `usableTools` drops what is not configured.
 */
export const offeredTools = (groups) =>
  allowedTools(groups).map((n) => ({ name: `mcp__${SERVER_NAME}__${n}`, description: toolOf(n, groups).description, input_schema: toolOf(n, groups).inputSchema }))

// ── the wire ──────────────────────────────────────────────────────────────────────────

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '0:0:0:0:0:0:0:1'])
const hostOf = (v) => String(v || '').replace(/^\[/, '').replace(/\]?:\d+$/, '').toLowerCase()

/** A socket address on this machine's loopback: 127/8, `::1`, or 127/8 as IPv4-mapped IPv6 (a dual-stack bind). */
export const loopbackAddress = (addr) => {
  const a = String(addr || '').toLowerCase().replace(/^::ffff:/, '')
  return a === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a)
}

/** Headers a proxy adds when it relays somebody else's request (hooks.md). */
const FORWARDED_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip']

/**
 * Whether a request came from a process on this machine, for the two callers that are not
 * the page: hooks (`/api/hook`) and sessions calling tools (`/mcp`). Judged on the socket's
 * real address, never the `Host` header alone — `Host` is written by the client, so anything on
 * the LAN could send `Host: 127.0.0.1` and pass. Every real caller connects to `127.0.0.1`: a
 * session on the host directly, a container on the host network the same, and a `private`
 * container through pasta's `-T` forward, which opens its own connection to the host's
 * loopback (containers/index.mjs). A proxy running here also connects from loopback while
 * relaying the LAN, so a request carrying any forwarding header is not from this machine.
 * The loopback `Host` stays required too: a page in a browser here, pointed at a rebinding
 * name, arrives from loopback with that name as its `Host`.
 */
export function fromThisMachine(req) {
  if (!loopbackAddress(req.socket?.remoteAddress)) return false
  if (!LOOPBACK.has(hostOf(req.headers.host))) return false
  return !FORWARDED_HEADERS.some((h) => req.headers[h] !== undefined)
}
const equals = (a, b) => {
  const x = Buffer.from(String(a))
  const y = Buffer.from(String(b))
  return x.length === y.length && timingSafeEqual(x, y)
}

function reply(res, status, body) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(payload) })
  res.end(payload)
}

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

async function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        reject(new Error('Body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export async function handleMcp(req, res) {
  if (req.method !== 'POST') return reply(res, 405, { error: 'POST only' })
  if (!fromThisMachine(req)) return reply(res, 403, { error: 'Not from this machine' })
  const auth = String(req.headers.authorization || '')
  const presented = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  await loadTokens()
  let grant = null
  for (const [t, rec] of tokens) {
    if (equals(t, presented)) {
      grant = rec
      break
    }
  }
  if (!grant) return reply(res, 401, { error: 'No such token' })

  let msg
  try {
    msg = JSON.parse(await readBody(req))
  } catch {
    return reply(res, 400, rpcError(null, -32700, 'Parse error'))
  }
  // A call whose caller has gone aborts anything that would otherwise wait on its behalf:
  // `jenkins_wait` withdraws its wait, so the result goes by the repo's rule instead of to a call
  // nobody is holding, and a card on the approval bar is taken back. A caller goes two ways: it
  // hangs up (a session ended), or, its turn interrupted, keeps the connection open and says
  // `notifications/cancelled` (CLI 2.1.356) — heeding only the first left a card up that a late
  // Yes still acted on. A server that is stopping runs none of this (nothing here handles
  // SIGTERM), which is what lets a wait cut off by a restart still wake its chat
  // (jenkins-results.mjs).
  const hangUp = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) hangUp.abort()
  })
  // A batch is answered one by one; a notification (no id) is accepted and answered with nothing.
  const messages = Array.isArray(msg) ? msg : [msg]
  const answers = []
  for (const m of messages) {
    if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') {
      answers.push(rpcError(m?.id, -32600, 'Invalid request'))
      continue
    }
    if (m.id === undefined) {
      if (m.method === 'notifications/cancelled') running.get(callKey(grant, m.params?.requestId))?.abort()
      continue
    }
    const key = callKey(grant, m.id)
    const cancel = new AbortController()
    running.set(key, cancel)
    try {
      answers.push(await dispatch(m, { ...grant, signal: AbortSignal.any([hangUp.signal, cancel.signal]) }))
    } finally {
      if (running.get(key) === cancel) running.delete(key)
    }
  }
  if (!answers.length) return reply(res, 202)
  return reply(res, 200, Array.isArray(msg) ? answers : answers[0])
}

/**
 * The calls being answered, for `notifications/cancelled` to find. A request id is its client's
 * own count, so it is kept per chat: one chat cancels none of another's.
 */
const running = new Map()
const callKey = (grant, id) => JSON.stringify([grant.workspaceId, id])

async function dispatch(m, grant) {
  // What the workspace was granted, less what cannot work right now: a GitHub tool with no
  // GitHub token, a Jenkins tool with no Jenkins. Asked per call, so configuring one in
  // Settings reaches running chats without a restart.
  const names = await usableTools(allowedTools(grant.groups))
  switch (m.method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id: m.id,
        result: {
          protocolVersion: typeof m.params?.protocolVersion === 'string' ? m.params.protocolVersion : PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: '1' },
          instructions: names.includes('memory_load') ? `${MCP_INSTRUCTIONS}\n\n${await currentMemoryRule()}`.trim() : MCP_INSTRUCTIONS,
        },
      }
    case 'ping':
      return { jsonrpc: '2.0', id: m.id, result: {} }
    case 'tools/list':
      return {
        jsonrpc: '2.0',
        id: m.id,
        result: { tools: names.map((n) => ({ name: n, description: toolOf(n, grant.groups).description, inputSchema: toolOf(n, grant.groups).inputSchema })) },
      }
    case 'tools/call': {
      const name = String(m.params?.name || '')
      if (!names.includes(name)) return rpcError(m.id, -32602, `Unknown tool "${name}"`)
      try {
        // Starting or stopping a Jenkins job goes by its level (integrations-ci-levels.md): asked
        // here, once, rather than in each tool, so a tool added later cannot forget it.
        if (START_JOB_TOOLS.has(name)) {
          const args = await mayStartJob(name, m.params?.arguments || {}, grant)
          return { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: String(await TOOLS[name].run(args, grant)) }] } }
        }
        // A Home Assistant change asks unless the person asked for it, and a Monarch change always
        // asks — here too, for the same reason.
        if (HOME_WRITES.has(name) || MONEY_WRITES.has(name)) {
          const refused = await (HOME_WRITES.has(name) ? mayChangeHome : mayChangeMoney)(TOOLS[name], m.params?.arguments || {}, grant)
          if (refused) return { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: refused }] } }
        }
        // A Google change likewise, looser (integrations-google.md); its run is told whether the
        // person said yes, and handed the bar for a confirmation Google asks for mid-call.
        if (GOOGLE_WRITES.has(name)) {
          const gate = await mayChangeGoogle(TOOLS[name], m.params?.arguments || {}, grant)
          if (gate.refused) return { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: gate.refused }] } }
          const text = await TOOLS[name].run(m.params?.arguments || {}, grant, { approved: gate.approved, ask: (q, yes) => askPerson(grant, q, yes) })
          return { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: String(text) }] } }
        }
        // A Cloudflare plan runs on the person's words or yes, read once for the question and the run.
        if (CLOUDFLARE_WRITES.has(name)) {
          const gate = await mayChangeCloudflare(TOOLS[name], m.params?.arguments || {}, grant)
          if (gate.refused) return { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: gate.refused }] } }
          const text = await TOOLS[name].run(m.params?.arguments || {}, grant, { plan: gate.plan })
          return { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: String(text) }] } }
        }
        // A Jenkins job plan likewise, but always asked (integrations-ci.md).
        if (JOB_CHANGES.has(name)) {
          const gate = await mayChangeJobs(TOOLS[name], m.params?.arguments || {}, grant)
          if (gate.refused) return { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: gate.refused }] } }
          const text = await TOOLS[name].run(m.params?.arguments || {}, grant, { plan: gate.plan })
          return { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: String(text) }] } }
        }
        // google_call is handed the bar too: Google may want a read confirmed (integrations-google.md).
        const text = await toolOf(name, grant.groups).run(m.params?.arguments || {}, grant, name === 'google_call' ? { ask: (q, yes) => askPerson(grant, q, yes) } : undefined)
        return { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: String(text) }] } }
      } catch (err) {
        return { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: `Error: ${String(err?.message || err)}` }], isError: true } }
      }
    }
    default:
      return rpcError(m.id, -32601, `Method not found: ${m.method}`)
  }
}
