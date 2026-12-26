// What the agent lane's tests stand on (docs/modules/lane.md, lane-review.md): real git, catalogue,
// workspaces, launcher, runner, look and tool server on a temp folder; GitHub is a stub that keeps
// state, and what is not run is the CLI, the containers, the plan usage, the app's key and the
// notifier. A test changes what those answer through `on`.
import { mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import * as child from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { CONFIG, PASSING } from '../standard/fixtures.mjs'

export const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-lane-build-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
delete process.env.OUTPOST_PERMISSION_MODE
fs.mkdirSync(process.env.HOME)
const IDENTITY = { name: 't', email: 't@t' }
const TEMPLATE = path.join(tmp, 'no-template')
fs.mkdirSync(TEMPLATE)
// Nothing here asks for upkeep after a commit, fetch or push, which is several processes each, or
// for the sample hooks git puts in every new repo, which is that many files to copy and remove.
fs.writeFileSync(
  path.join(process.env.HOME, '.gitconfig'),
  `[user]\n name = ${IDENTITY.name}\n email = ${IDENTITY.email}\n[maintenance]\n auto = false\n[gc]\n auto = 0\n[receive]\n autogc = false\n[init]\n templateDir = ${TEMPLATE}\n`
)
fs.writeFileSync(path.join(process.env.HOME, '.claude.json'), '{}')
// The server first: left open by a cleanup that failed, it kept the process from ever ending. Then
// what the last test left being prepared, which writes in the folder as it is removed.
after(async () => {
  mcp.close()
  await idle()
  for (const r of await allRunning()) await prepared(r.workspaceId).catch(() => {})
  await idle()
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

/** The clock, moved on past waits, backoffs and the minute GitHub's requirements are kept. */
const realNow = Date.now
let skew = 0
Date.now = () => realNow() + skew
export const later = (ms) => (skew += ms)
export const MINUTE = 60 * 1000

/** What a test sets: whether a review's answer is `lost` once it is posted, or a comment's (`lostSay`), which calls GitHub does not answer, what an app (`refusedApp`, or both) may not do, the container plan, the plan's usage, the roster's threads. */
export const on = { silent: () => false, appRefusal: '', refusedApp: '', plan: null, usage: null, threads: [], lost: false, lostSay: false, lostMerge: false }
/** Jenkins's builds of a repo's pull request job (`prJob`) by the commit, once a test sets `results`: a pass unless it says. Else Jenkins is the test's own. */
export const jenkins = { results: null, deploy: null, asked: [] }

const up = new Set()
const faked = (file, args) => {
  if (file === 'systemctl' && args[1] === 'is-active') return { stdout: up.has(args[2]) ? 'active' : 'inactive', stderr: '' }
  if (file === 'systemctl' && args[1] === 'stop') up.delete(args[2])
  if (file === 'mkfifo') fs.writeFileSync(args.at(-1), '')
  if (file === 'systemd-run') up.add(args.find((a) => a.startsWith('--unit=')).slice(7))
  return { stdout: '', stderr: '' }
}
const real = { execFile: child.execFile, execFileSync: child.execFileSync, spawn: child.spawn }
const execFile = (file, args, opts, cb) => {
  if (file === 'git') return real.execFile(file, args, opts, cb)
  const done = typeof opts === 'function' ? opts : cb
  setImmediate(() => done?.(null, faked(file, args).stdout, ''))
}
// Who commits is asked before every fetch: answered from what was just written, not by a git each time.
const identity = (args) => {
  const value = args[0] === 'config' && args[1] === '--global' && args[2] === '--get' && IDENTITY[args[3]?.replace('user.', '')]
  return value ? { stdout: `${value}\n`, stderr: '' } : null
}
execFile[promisify.custom] = (file, args, opts) => {
  if (file !== 'git') return Promise.resolve(faked(file, args))
  const known = identity(args)
  return known ? Promise.resolve(known) : promisify(real.execFile)(file, args, opts)
}
mock.module('node:child_process', {
  namedExports: {
    execFile,
    execFileSync: real.execFileSync,
    spawn: (file, args, opts) => {
      if (file === 'git') return real.spawn(file, args, opts)
      throw new Error('nothing but git is spawned in this test')
    },
  },
})

export const sent = []
mock.module('../../server/notify/index.mjs', { namedExports: { notify: (e) => (sent.push(e), Promise.resolve({ ok: true })), notifySettings: async () => ({}), notifyConfigured: async () => false } })
export const windowAt = (id, percent) => ({ id, label: id, percent })
mock.module('../../server/usage.ts', { namedExports: { readUsage: async () => on.usage } })

/** The app's key is not here: its token is a word, so a call shows who it went out as. */
const realApps = await import('../../server/github-apps.mjs')
const appToken = async (which) => {
  if (on.appRefusal && (!on.refusedApp || on.refusedApp === which)) throw Object.assign(new Error(on.appRefusal), { githubApp: true })
  return `app-${which}`
}
mock.module('../../server/github-apps.mjs', { namedExports: { ...realApps, installationToken: appToken, githubAppAccess: async (which) => ({ token: await appToken(which), failed: async () => {} }) } })

export const PLAN = { use: true, image: 'img', mounts: [], env: {}, network: 'private', ports: [] }
on.plan = PLAN
const realContainers = await import('../../server/containers/index.mjs')
mock.module('../../server/containers/index.mjs', { namedExports: { ...realContainers, containerPlan: async () => on.plan } })

// `jenkins.deploy`, once a test sets it, is the jobs there are and how each stands on any commit:
// undefined for no build, null for one running; `asked` notes the commits looked for.
/** Every push goes to disk; who it was made as is noted. */
export const pushedAs = []
const onDisk = (url) => path.join(tmp, 'src', url.split('/').pop().replace(/\.git$/, ''))
const realIntegrations = await import(`../../server/integrations.mjs?real`)
await realIntegrations.saveIntegration('github', { token: 'owner' })
mock.module('../../server/integrations.mjs', {
  namedExports: {
    ...realIntegrations,
    jenkinsBuildsWith: async (job, name, sha) => {
      if (!jenkins.results) return realIntegrations.jenkinsBuildsWith(job, name, sha)
      const result = sha in jenkins.results ? jenkins.results[sha] : 'SUCCESS'
      return { queued: false, builds: result === undefined ? [] : [{ number: 1, result }] }
    },
    jenkinsJobIndex: async () => (jenkins.deploy ? Object.keys(jenkins.deploy).map((name) => ({ name, kind: 'job', branches: [], repos: [] })) : realIntegrations.jenkinsJobIndex()),
    jenkinsBuildOfCommit: async (job, sha) => {
      if (!jenkins.deploy) return realIntegrations.jenkinsBuildOfCommit(job, sha)
      jenkins.asked.push(sha)
      return jenkins.deploy[job] === undefined ? 0 : 7
    },
    jenkinsBuildResult: async (job, number) => (jenkins.deploy ? { job, number, result: jenkins.deploy[job], url: `https://ci/${job}/${number}`, failed: [] } : realIntegrations.jenkinsBuildResult(job, number)),
    remoteFor: async (r) => ({ url: onDisk(r.url), env: {}, via: 'machine' }),
    appRemoteFor: async (which, url) => (await appToken(which), pushedAs.push(which), { url: onDisk(url), env: {}, via: which }),
  },
})

export const c = await import('../../server/workspaces/catalogue.mjs')
export const w = await import('../../server/workspaces/index.mjs')
export const routines = await import('../../server/state/routines.mjs')
export const lane = await import('../../server/state/lane.mjs')
export const build = await import('../../server/state/lane-build.mjs')
export const view = await import('../../server/state/lane-view.mjs')
const { laneTools } = await import('../../server/state/lane-run.mjs')
const { reviewStart } = await import('../../server/state/lane-review.mjs')
export const fixes = await import('../../server/state/walk-fix.mjs')
export const record = await import('../../server/state/walk-fix-record.mjs')
export const posts = await import('../../server/state/owner-posts.mjs')
const { configureMcp, handleMcp } = await import('../../server/mcp/index.mjs')

// ── GitHub ──

/** `o/name` → its issues and pull requests by number, one numbering, as GitHub has it. */
export let gh
export const writes = []
/** Every call, by whom. */
export const reads = []
export const OUTPOST = new URL(realApps.HOMEPAGE).pathname.slice(1)
export const stamp = () => new Date(Date.now()).toISOString()
const who = (auth) => ({ 'Bearer owner': 'me', 'Bearer app-dev': 'outpost-dev[bot]', 'Bearer app-reviewer': 'outpost-reviewer[bot]' })[auth]

globalThis.fetch = async (url, { method = 'GET', body, headers } = {}) => {
  const u = new URL(url)
  const at = decodeURIComponent(u.pathname)
  const answer = (data, status = 200) => new Response(JSON.stringify(data), { status })
  const by = who(headers.Authorization)
  reads.push({ by, at })
  const sentBody = body ? JSON.parse(body) : null
  if (on.silent(method, at)) return answer({ message: 'Bad gateway' }, 502)
  if (at === '/user') return answer({ login: 'me' })
  if (at === '/graphql') {
    const { owner, repo, number, pr } = sentBody.variables
    const i = gh[`${owner}/${repo}`].items[number]
    if (sentBody.query.includes('closer')) {
      const pull = (n) => ({ __typename: 'PullRequest', number: n, url: `https://gh/${owner}/${repo}/${n}`, merged: Boolean(gh[`${owner}/${repo}`].items[n].merged), mergedAt: gh[`${owner}/${repo}`].items[n].merged })
      return answer({ data: { repository: { issue: { state: i.state.toUpperCase(), closedAt: null, timelineItems: { nodes: [{ closer: i.closer ? pull(i.closer) : null }] } }, ...(pr ? { pullRequest: pull(pr) } : {}) } } })
    }
    return answer({ data: { repository: { issue: { title: i.title, body: i.body, state: i.state.toUpperCase(), lastEditedAt: i.edits.at(-1)?.editedAt || null, userContentEdits: { nodes: i.edits, pageInfo: { hasNextPage: false } } } } } })
  }
  const [, full, rest = ''] = /^\/repos\/([^/]+\/[^/]+)(.*)$/.exec(at)
  const repo = gh[full]
  if (!repo) return answer({ message: 'Not Found' }, 404)
  if (method !== 'GET') writes.push({ by, at: `${method} ${full}${rest}`, body: sentBody })
  // `merges`: whether the repo allows merge commits; undefined, as GitHub leaves it out for one who may not write.
  if (!rest) return answer({ private: true, visibility: 'private', allow_merge_commit: 'merges' in repo ? repo.merges : true })
  if (rest === '/git/refs') {
    const name = sentBody.ref.replace('refs/heads/', '')
    if (hasBranch(full, name)) return answer({ message: 'Reference already exists' }, 422)
    git(onDisk(full), 'branch', name, sentBody.sha)
    return answer({}, 201)
  }
  if (rest.startsWith('/rules/branches/')) return repo.rules === 'unavailable' ? answer({ message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' }, 403) : answer([{ type: 'required_status_checks', parameters: { required_status_checks: repo.rules.map((context) => ({ context })) } }])
  // A commit's checks: what the test put in the repo's `checks` by sha, else the push gate's own alone.
  const [, sha, what] = /^\/commits\/([^/]+)(?:\/(check-runs|status))?$/.exec(rest) || []
  if (what === 'check-runs') return answer({ check_runs: repo.checks?.[sha] || repo.checks?.all || [] })
  if (what === 'status') return answer({ statuses: [{ context: 'outpost/standard', state: 'success' }] })
  if (sha) return answer({ sha, commit: { committer: { date: git(onDisk(full), 'log', '-1', '--format=%cI', sha) } } })
  if (rest === '/actions/runs') return answer({ workflow_runs: [] })
  if (rest.startsWith('/branches/')) return answer({ commit: { sha: tipOf(full, rest.slice('/branches/'.length)) }, protected: false, protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } } })
  if (rest.startsWith('/statuses/')) return answer({})
  const view = (i) => ({ number: i.number, title: i.title, body: i.body, state: i.state, labels: i.labels.map((name) => ({ name })), html_url: `https://gh/${full}/${i.number}`, comments: i.comments.length, mergeable: 'mergeable' in i ? i.mergeable : true, user: { login: i.author }, created_at: i.at, issue_dependencies_summary: { blocked_by: i.blockedBy.filter((n) => repo.items[n].state === 'open').length }, ...(i.pull ? { pull_request: {}, draft: i.draft, head: { ref: i.head, sha: i.sha || tipOf(full, i.head), repo: { full_name: full } }, base: { ref: i.base, repo: { full_name: full } }, merged_at: i.merged || null, merge_commit_sha: i.mergeSha || null } : {}) })
  // The merge of a pull request: a merge commit in the source repo, and every open one whose head has
  // thereby arrived on the branch it goes into counted as merged, as GitHub does.
  const [, merging] = (method === 'PUT' && /^\/pulls\/(\d+)\/merge$/.exec(rest)) || []
  if (merging) {
    const item = repo.items[merging]
    if (repo.refuses) return answer({ message: repo.refuses }, 405)
    if (item.state !== 'open') return answer({ message: 'Pull Request is not mergeable' }, 405)
    if (sentBody.sha !== tipOf(full, item.head)) return answer({ message: 'Head branch was modified. Review and try the merge again.' }, 409)
    const dir = onDisk(full)
    git(dir, 'checkout', '-q', item.base)
    git(dir, 'merge', '-q', '--no-ff', '-m', `Merge #${merging}`, item.head)
    const mergeSha = git(dir, 'rev-parse', 'HEAD')
    git(dir, 'checkout', '-q', 'main')
    for (const x of Object.values(repo.items).filter((x) => x.pull && x.state === 'open' && x.base === item.base)) {
      try {
        git(dir, 'merge-base', '--is-ancestor', tipOf(full, x.head), item.base)
      } catch {
        continue
      }
      Object.assign(x, { state: 'closed', merged: stamp(), sha: tipOf(full, x.head), mergeSha })
    }
    return on.lostMerge ? answer({ message: 'Bad gateway' }, 502) : answer({ sha: mergeSha, merged: true })
  }
  const all = Object.values(repo.items)
  if (rest === '/issues' && method === 'POST') return answer(view(add(full, { title: sentBody.title, body: sentBody.body, labels: sentBody.labels || [], author: by })), 201)
  if (rest === '/issues') return answer(all.filter((i) => (u.searchParams.get('state') === 'all' || i.state === 'open') && (!u.searchParams.get('labels') || i.labels.includes(u.searchParams.get('labels')))).map(view))
  if (rest === '/pulls' && method === 'POST') return answer(view(add(full, { ...sentBody, pull: true, draft: Boolean(sentBody.draft), author: by })), 201)
  if (rest === '/pulls') return answer(all.filter((i) => i.pull && (u.searchParams.get('state') === 'all' || i.state === 'open') && (!u.searchParams.get('head') || `o:${i.head}` === u.searchParams.get('head'))).map(view))
  const [, , number, part = ''] = /^\/(issues|pulls)\/(\d+)(.*)$/.exec(rest)
  const item = repo.items[number]
  if (!item) return answer({ message: 'Not Found' }, 404)
  if (part === '/events') return answer(item.events)
  if (part === '/dependencies/blocked_by') return answer(item.blockedBy.map((n) => view(repo.items[n])))
  if (part === '/comments' && method === 'POST') {
    item.comments.push({ id: nextEvent(), user: { login: by }, created_at: stamp(), body: sentBody.body, html_url: `https://gh/${full}/${item.pull ? 'pull' : 'issues'}/${number}#c` })
    return on.lostSay ? answer({ message: 'Bad gateway' }, 502) : answer(item.comments.at(-1), 201)
  }
  if (part === '/comments') return answer(rest.startsWith('/pulls') ? item.reviews.flatMap((r) => (r.comments || []).map((x) => ({ ...x, id: nextEvent(), user: r.user, created_at: r.submitted_at, pull_request_review_id: r.id }))) : item.comments)
  if (part === '/reviews' && method === 'POST') {
    if (sentBody.comments?.some((x) => x.line > 1000)) return answer({ message: 'Validation Failed', errors: ['Line could not be resolved'] }, 422)
    const state = { APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED', COMMENT: 'COMMENTED' }[sentBody.event]
    item.reviews.push({ id: nextEvent(), user: { login: by }, state, body: sentBody.body, commit_id: sentBody.commit_id, comments: sentBody.comments, submitted_at: stamp(), html_url: `https://gh/${full}/${number}#r` })
    return on.lost ? answer({ message: 'Bad gateway' }, 502) : answer(item.reviews.at(-1))
  }
  if (part === '/reviews') return answer(item.reviews)
  if (part === '/files') return answer([{ filename: 'server/new.mjs', status: 'added', additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+export default 1' }])
  if (part === '/labels') {
    label(item, sentBody.labels[0], by)
    return answer([])
  }
  if (method === 'PATCH' && item.pull && sentBody.state === 'open' && !hasBranch(full, item.base)) return answer({ message: 'Validation Failed', errors: ['base branch does not exist'] }, 422)
  if (method === 'PATCH') Object.assign(item, sentBody)
  if (part.startsWith('/labels/')) {
    const name = part.slice('/labels/'.length)
    if (!item.labels.includes(name)) return answer({ message: 'Label does not exist' }, 404)
    label(item, name, by, false)
    return answer([])
  }
  return answer(view(item))
}

/** A source repo's branch, read off disk: GitHub's stub asks on every answer, and a git each time was much of the CPU. */
function branchAt(full, name) {
  const dir = path.join(onDisk(full), '.git')
  const read = (file) => {
    try {
      return fs.readFileSync(path.join(dir, file), 'utf8')
    } catch {
      return ''
    }
  }
  return read(`refs/heads/${name}`).trim() || read('packed-refs').split('\n').find((l) => l.endsWith(` refs/heads/${name}`))?.slice(0, 40) || ''
}

/** A branch's commit as GitHub would give it: the source repo's, else any 40 characters. */
export const tipOf = (full, branch) => branchAt(full, branch) || 'f'.repeat(40)

const hasBranch = (full, name) => branchAt(full, name) !== ''

/**
 * The owner merges pull request `n` on GitHub, by a merge commit or a `squash`. With `deletes` its branch goes
 * too, and what stands on it `retargets`, as GitHub says it does, or `closes`.
 */
export function merges(r, n, { squash = false, deletes = '' } = {}) {
  const item = r.item(n)
  Object.assign(item, { sha: tipOf(r.full, item.head) })
  git(r.dir, 'checkout', '-q', item.base)
  git(r.dir, 'merge', '-q', ...(squash ? ['--squash'] : ['--no-ff', '-m', `Merge #${n}`]), item.head)
  if (squash) git(r.dir, 'commit', '-qm', `Squash #${n}`)
  const mergeSha = git(r.dir, 'rev-parse', 'HEAD')
  git(r.dir, 'checkout', '-q', 'main')
  Object.assign(item, { state: 'closed', merged: stamp(), mergeSha })
  if (!deletes) return
  git(r.dir, 'branch', '-qD', item.head)
  item.events.push({ id: nextEvent(), event: 'head_ref_deleted', created_at: stamp() })
  for (const up of Object.values(gh[r.full].items).filter((x) => x.pull && x.state === 'open' && x.base === item.head)) {
    if (deletes === 'retargets') up.base = item.base
    else {
      up.state = 'closed'
      up.events.push({ id: nextEvent(), event: 'closed', actor: { login: 'me' }, created_at: stamp() })
    }
  }
}

let events = 0
export const nextEvent = () => ++events
export function label(item, name, by = 'me', on = true) {
  item.labels = item.labels.filter((l) => l !== name).concat(on ? [name] : [])
  item.events.push({ id: ++events, event: on ? 'labeled' : 'unlabeled', label: { name }, actor: { login: by }, created_at: stamp() })
}
export function add(full, more) {
  const items = gh[full].items
  const number = Object.keys(items).length + 1
  return (items[number] = { number, state: 'open', labels: [], events: [], edits: [], comments: [], reviews: [], blockedBy: [], body: '', author: 'me', at: stamp(), ...more })
}
/** An issue the owner labelled ready. */
export function ready(r, title, more) {
  const item = add(r.full, { title, body: `One job: ${title}`, ...more })
  label(item, 'agent:ready')
  later(2000)
  return item
}

// ── a repo and a run ──

export const git = (dir, ...args) => real.execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' }).toString().trim()
export function commit(dir, files, message = 'x') {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', message)
}
let made = 0
/** The source repo every `repo()` starts as, one commit, made once a level and copied. */
const seeds = new Map()
function seeded(dir, level) {
  if (!seeds.has(level)) {
    const seed = path.join(tmp, `seed-${level}`)
    fs.mkdirSync(seed)
    git(seed, 'init', '-q', '-b', 'main')
    commit(seed, { ...PASSING, '.outpost/standard.json': JSON.stringify({ ...CONFIG, level }) })
    seeds.set(level, seed)
  }
  fs.cpSync(seeds.get(level), dir, { recursive: true })
}
/** A catalogued repo at level 3 with the setting on: this temp folder's, never the real one's. */
export async function repo({ level = 3, rules = ['outpost/standard'], ...more } = {}) {
  const name = `r${++made}`
  const dir = path.join(tmp, 'src', name)
  seeded(dir, level)
  const full = `o/${name}`
  gh[full] = { items: {}, rules }
  const recipe = await c.saveRepo({ name, url: `https://github.com/${full}.git`, allow: ['Bash(node run.mjs *)'], autoImplement: true, ...more })
  await c.setWalkVerdict(recipe.id, { verdict: 'pass', at: stamp(), commit: git(dir, 'rev-parse', 'HEAD') })
  return { id: recipe.id, name, full, dir, item: (n) => gh[full].items[n] }
}

/**
 * The workspaces as the page's roster reads them: git is asked about this test's checkouts, and an
 * earlier test's, whose repo is gone, keeps the answer it had. Asked about them all, each test cost
 * more than the one before, and that was most of these files' CPU time.
 */
async function roster() {
  const repos = new Set((await c.listRepos()).map((r) => r.id))
  const active = new Set((await w.workspaceManifests()).filter((m) => m.repos.some((r) => repos.has(r.id))).map((m) => m.id))
  return { threads: on.threads, workspaces: await w.listWorkspaces({ active }) }
}
const stops = () => routines.configureRoutines({ roster, lastReply: async () => 'What it said last.', endSession: async () => {}, lane: { judge: build.judge, settled: build.runSettled }, alive: async () => true, bootAt: 1 })
build.configureLane({ deleteChat: (id) => w.deleteWorkspace(id, { endSession: async () => {} }) })
lane.onLook(build.consider)
configureMcp({ startWork: w.startWork, pullWork: w.pullWork, pushWork: w.pushWork, openPullRequest: w.openPullRequest, githubRepoFor: w.githubRepoFor, setupStatus: w.setupStatus, checkStandard: w.checkStandard, routineContextFor: w.routineContextFor, routines: { end: routines.endRun, step: routines.stepRun }, lane: { ...laneTools, stacks: view.stacksFor }, reviewStart })

export const idle = async () => {
  for (let i = 0; i < 6; i++) {
    await lane.laneIdle()
    await build.buildIdle()
  }
}
/** A look of one repo, and all that comes of it. */
export async function look(r) {
  lane.lookNow(r.id, 'test')
  await idle()
  return running()
}
/** Every run going, one a repo at most; `running` is the first begun, where a test has one repo. */
export const allRunning = async () => (await build.laneBuilds()).running
export const running = async () => (await allRunning())[0] || null
/** The owner's Stop on it. */
export const stop = async (text) => build.stopBuild((await running())?.runId, text)
export const held = async (r) => (await build.laneBuilds()).held.find((h) => h.repo === r.id)?.why || ''
export const workspaces = async () => (await w.workspaceManifests()).length

export async function prepared(id) {
  for (let i = 0; i < 800; i++) {
    const ws = await w.workspaceById(id)
    if (ws.status === 'failed' || ws.promptSentAt) return ws
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('the run never finished preparing')
}

const mcp = http.createServer(handleMcp)
await new Promise((resolve) => mcp.listen(0, '127.0.0.1', resolve))
export const tokenOf = (id) => Object.entries(JSON.parse(fs.readFileSync(path.join(process.env.OUTPOST_DATA, 'mcp-tokens.json'), 'utf8')).tokens).find(([, t]) => t.workspaceId === id)
export function rpc(id, method, params) {
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: mcp.address().port, method: 'POST', headers: { Authorization: `Bearer ${tokenOf(id)[0]}`, 'Content-Type': 'application/json' } }, (res) => {
      let text = ''
      res.on('data', (d) => (text += d))
      res.on('end', () => resolve(JSON.parse(text)))
    })
    req.on('error', reject)
    req.end(payload)
  })
}
/** A tool called as the run's session calls it: what it answers, or the refusal. */
export async function tool(id, name, args = {}) {
  const r = await rpc(id, 'tools/call', { name, arguments: args })
  return r.error?.message || r.result.content[0].text
}

/** The run's own work: a branch, a commit, and its pull request, through its own tools. */
export async function works(cur, { draft = false, file = 'server/new.mjs' } = {}) {
  const ws = await prepared(cur.workspaceId)
  assert.equal(ws.status, 'ready', ws.error)
  await tool(ws.id, 'start_work', { name: 'the change' })
  commit(ws.primary, { [file]: `export default ${made}\n` }, 'the change')
  return tool(ws.id, 'github_open_pull_request', { title: 'The change', body: 'What changed.', draft })
}
/** The run's turn ends, having said how or not, and everything that follows from it. */
export async function ends(cur, outcome, text, more = {}) {
  await prepared(cur.workspaceId)
  if (outcome) await tool(cur.workspaceId, 'routine_end', { outcome, text })
  on.threads = [{ id: 't', workspace: { id: cur.workspaceId }, title: 'build', done: true, running: false, ...more }]
  await routines.tick()
  on.threads = []
  await idle()
}
/** The review that is going, through its own tools: its verdict posted, or none, and its turn ended. */
export async function reviews(verdict, body = 'As it should be.', { comments, text = 'Reviewed.' } = {}) {
  const cur = await running()
  if (cur?.kind !== 'review') throw new Error(`no review is going, but ${JSON.stringify(cur)}`)
  await prepared(cur.workspaceId)
  if (verdict) {
    const said = await tool(cur.workspaceId, 'github_pull_review', { verdict, body, comments })
    if (!on.lost && !said.startsWith('Reviewed')) throw new Error(said)
  }
  await ends(cur, verdict ? 'done' : 'needs-you', text)
  return cur
}
export const gates = async () => {
  await routines.flushRoutineWrites()
  return fs.readFileSync(routines.LOG_FILE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.event === 'gate')
}

/** What must be true whatever happened: the owner's credential writes statuses and nothing else, and the reviewer's reviews and nothing else. */
export const noOwnerWrites = () => assert.deepEqual(writes.filter((x) => x.by !== 'outpost-dev[bot]' && !x.at.includes('/statuses/') && !(x.by === 'outpost-reviewer[bot]' && /^POST .*\/pulls\/\d+\/reviews$/.test(x.at))), [])

beforeEach(async () => {
  await idle()
  on.silent = () => false
  on.lost = on.lostSay = on.lostMerge = false
  jenkins.results = jenkins.deploy = null
  jenkins.asked.length = 0
  on.appRefusal = on.refusedApp = ''
  on.plan = PLAN
  on.usage = { ok: true, stale: false, limits: [windowAt('five_hour', 10), windowAt('seven_day', 10)] }
  gh ||= { [OUTPOST]: { items: {}, rules: [] } }
  stops()
  // One stopped can let the next of a stack start.
  for (let i = 0; i < 10 && (await running()); i++) {
    await prepared((await running()).workspaceId)
    await stop('over')
    await idle()
  }
  for (const r of await c.listRepos()) await c.deleteRepo(r.id)
  gh = { [OUTPOST]: { items: {}, rules: [] } }
  later(25 * 60 * MINUTE)
  await idle()
  sent.length = writes.length = reads.length = pushedAs.length = 0
})

// ── a crash ──

export const FILE = path.join(process.env.OUTPOST_DATA, 'lane.json')
export const saved = () => JSON.parse(fs.readFileSync(FILE, 'utf8'))
/** Another Outpost, started on what this one left on disk: the lane read again from its file. */
export async function rebooted(edit) {
  await idle()
  const kept = saved()
  edit(kept)
  fs.writeFileSync(FILE, JSON.stringify(kept))
  build.forgetLane()
}
export const claimOf = (r, more) => ({ id: 'dead', repo: r.id, name: r.name, url: `https://github.com/${r.full}.git`, issue: 1, title: 'a', kind: 'build', base: 'main', branch: '', pr: null, approvedAt: stamp(), startedAt: Date.now(), phase: 'claimed', from: 'agent:ready', runId: '', workspaceId: '', ...more })
