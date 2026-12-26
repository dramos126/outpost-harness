// The Builds tab's data and its three buttons (docs/modules/lane.md, *The page*): what the page is
// told of the lane, and what each endpoint refuses. The lane's own memory (the look's queue, the
// build's books) is a fixture here; the catalogue, the settings and the routes are real.
import { test, mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-lane-view-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS', 'DATASETS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
process.env.OUTPOST_NOTIFY = path.join(tmp, 'no-old-webhook.json')
fs.mkdirSync(process.env.HOME)
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
globalThis.fetch = async (url) => {
  throw new Error(`the page's data asks nobody, and asked ${url}`)
}

let builds
let status
let titles
let runs
const asked = []
const kept = new Set()

const realLane = await import('../server/state/lane.mjs')
mock.module('../server/state/lane.mjs', { namedExports: { ...realLane, laneStatus: async () => status, laneTitles: (id) => titles[id] || {}, lookNow: (...args) => asked.push(['look', ...args]) } })
const realBuild = await import('../server/state/lane-build.mjs')
mock.module('../server/state/lane-build.mjs', {
  namedExports: {
    ...realBuild,
    laneBuilds: async () => builds,
    stopBuild: async (runId) => (asked.push(['stop', runId]), runId === 'run7' ? { ok: true, issue: 7, repo: 'r' } : { ok: false, error: 'That build has already ended' }),
    takeOver: async (runId) => (asked.push(['take', runId]), runId === 'run7' ? { ok: true, issue: 7, repo: 'r', workspaceId: 'ws7' } : { ok: false, status: 409, error: 'That run has already ended' }),
    pauseLane: async (to) => (asked.push(['pause', to]), { all: false, repos: to.repo ? [to.repo] : [] }),
  },
})
const realRoutines = await import('../server/state/routines.mjs')
mock.module('../server/state/routines.mjs', { namedExports: { ...realRoutines, laneRuns: async () => runs } })
const realWorkspaces = await import('../server/workspaces/index.mjs')
mock.module('../server/workspaces/index.mjs', { namedExports: { ...realWorkspaces, workspaceById: async (id) => (kept.has(id) ? { id } : null) } })

const c = await import('../server/workspaces/catalogue.mjs')
const view = await import('../server/state/lane-view.mjs')
const { apiMiddleware } = await import('../server/api.mjs')

const NOW = Date.now()
const ago = (min) => NOW - min * 60000
const iso = (ms) => new Date(ms).toISOString()
const ending = (issue, verdict, more = {}) => ({ id: `e${issue}`, repo: 'r', name: 'r', issue, title: `ended ${issue}`, kind: 'build', verdict, reason: verdict, startedAt: ago(90), at: ago(60), onGithub: true, onGithubAt: ago(59), runId: `run${issue}`, workspaceId: `ws${issue}`, branch: `b${issue}`, pr: null, summary: `why ${issue}`, ...more })
const entry = (number, more = {}) => ({ number, priority: 'p2', ready: true, held: [], waits: [], ...more })
const queueWith = (more) => ({ next: null, ready: [], held: [], others: [], unchecked: 0, moreReady: false, moreOpen: false, ...more })
const repoStatus = (more = {}) => ({ repo: 'r', name: 'r', looking: false, lookedAt: iso(ago(1)), queueAt: iso(ago(1)), why: 'changed', queue: queueWith(), trouble: null, ...more })
const thread = { id: 't7', title: 'Build #7', workspace: { id: 'ws7' }, running: true, model: 'claude-sonnet-5', activity: 'Running Bash' }

beforeEach(async () => {
  for (const r of await c.listRepos()) await c.deleteRepo(r.id)
  await c.saveRepo({ name: 'r', url: 'https://github.com/o/r.git' })
  builds = { running: [], endings: [], waiting: [], pulls: [], aside: [], held: [], paused: { all: false, repos: [] } }
  status = [repoStatus()]
  titles = {}
  runs = []
  asked.length = 0
  kept.clear()
})

const running = () => ({ repo: 'r', name: 'r', issue: 7, title: 'seven', kind: 'build', startedAt: ago(4), runId: 'run7', workspaceId: 'ws7', branch: 'outpost/seven', pr: null, stopping: false })

test('a running build: its chat off the whole roster, which hides it from the list, and the queue behind it', async () => {
  builds.running = [running()]
  status = [repoStatus({ queue: queueWith({ ready: [entry(8), entry(9, { waits: ['blocked by #7'] }), entry(10)], held: [entry(7, { ready: false, held: ['agent:working'] })] }) })]
  titles = { r: { 8: 'eight', 9: 'nine', 10: 'ten' } }
  const got = await view.readBuilds({ roster: async () => ({ threads: [thread], workspaces: [{ id: 'ws7', status: 'ready' }] }) })
  assert.equal(got.running[0].thread, thread)
  assert.deepEqual([got.running[0].url, got.running[0].model, got.running[0].preparing], ['https://github.com/o/r/issues/7', 'claude-sonnet-5', false])
  assert.deepEqual(
    got.repos[0].queue.map((i) => [i.number, i.title, i.why]),
    [
      [8, 'eight', 'next, after the build in hand'],
      [9, 'nine', 'blocked by #7'],
      [10, 'ten', 'after the one above'],
    ]
  )
  assert.deepEqual(got.needs, [])
})

test('two repos at once: each run its own row and chat, and a repo kept out says what for', async () => {
  await c.saveRepo({ name: 'q', url: 'https://github.com/o/q.git' })
  await c.saveRepo({ name: 'p', url: 'https://github.com/o/p.git' })
  builds.running = [running(), { ...running(), repo: 'q', name: 'q', runId: 'run8', workspaceId: 'ws8' }]
  builds.full = true
  builds.held = [{ repo: 'p', issue: 7, why: '2 builds are going, and 2 at a time is the most', since: ago(5) }]
  const queue = queueWith({ ready: [entry(7), entry(8)] })
  status = ['r', 'q', 'p'].map((repo) => repoStatus({ repo, name: repo, queue }))
  const got = await view.readBuilds({ roster: async () => ({ threads: [thread, { ...thread, id: 't8', workspace: { id: 'ws8' } }], workspaces: [] }) })
  assert.deepEqual(got.running.map((r) => [r.url, r.thread.id]), [['https://github.com/o/r/issues/7', 't7'], ['https://github.com/o/q/issues/7', 't8']])
  assert.deepEqual(got.repos.map((r) => [r.queue.map((i) => [i.number, i.why]), r.hold]), [
    [[[8, 'next, after the build in hand']], null],
    [[[8, 'next, after the build in hand']], null],
    [[[7, 'next, once a build of another repo ends'], [8, 'after the one above']], null],
  ])
})

test('a review beside it is no build in hand: the next issue is next, and the issue reviewed is not', async () => {
  builds.running = [{ ...running(), kind: 'review' }]
  builds.pulls = [{ repo: 'r', name: 'r', issue: 6, title: 'six', pr: { number: 12, url: 'https://github.com/o/r/pull/12' }, since: iso(ago(9)), why: 'PR #12: its review is next', stage: 'review 1 of 3', due: false }]
  status = [repoStatus({ queue: queueWith({ ready: [entry(7), entry(8)] }) })]
  const queue = async () => view.buildsView({ builds, status, repos: await c.listRepos(), now: NOW }).repos[0].queue.map((i) => [i.number, i.why])
  assert.deepEqual(await queue(), [[6, 'PR #12: its review is next'], [8, 'next']])
  builds.running.push({ ...running(), issue: 8, runId: 'run8' })
  assert.deepEqual(await queue(), [[6, 'PR #12: its review is next']])
})

test('with no chat yet it is being made ready, on the model the settings name', async () => {
  builds.running = [running()]
  const got = await view.readBuilds({ roster: async () => ({ threads: [], workspaces: [{ id: 'ws7', status: 'preparing' }] }) })
  assert.deepEqual([got.running[0].thread, got.running[0].preparing, got.running[0].model], [null, true, 'sonnet'])
})

test('with nothing running the roster is not scanned', async () => {
  const got = await view.readBuilds({ roster: async () => assert.fail('scanned') })
  assert.deepEqual(got.running, [])
  assert.deepEqual(got.repos[0].queue, [])
})

test('a held queue says why on each issue, and a queue never read is not an empty one', async () => {
  builds.held = [{ repo: 'r', issue: 8, why: '5-hour limit is at 74%, and builds hold at 70%', since: ago(5) }]
  status = [repoStatus({ queue: queueWith({ ready: [entry(8), entry(9, { waits: ['blocked by #8'] }), entry(10)], held: [entry(11, { held: ['agent:stuck'] })] }) })]
  let [r] = view.buildsView({ builds, status, repos: await c.listRepos(), now: NOW }).repos
  assert.deepEqual(r.queue.map((i) => i.why), ['waiting: 5-hour limit is at 74%, and builds hold at 70%', 'blocked by #8', 'after the one above', 'held by agent:stuck'])
  assert.equal(r.hold.why, builds.held[0].why)
  status = [repoStatus({ queue: null, queueAt: '', trouble: { error: 'Bad gateway', since: iso(ago(20)), retryAt: iso(NOW + 60000) } })]
  ;[r] = view.buildsView({ builds, status, repos: await c.listRepos(), now: NOW }).repos
  assert.equal(r.queue, null)
  assert.equal(r.trouble.error, 'Bad gateway')
})

test('a paused repo: its rows say so, and a gate that has not looked since the resume does not', async () => {
  status = [repoStatus({ queue: queueWith({ ready: [entry(8)] }) })]
  builds.paused = { all: false, repos: ['r'] }
  builds.held = [{ repo: 'r', issue: 8, why: 'builds are paused', since: ago(5) }]
  const repos = await c.listRepos()
  let got = view.buildsView({ builds, status, repos, now: NOW })
  assert.deepEqual([got.repos[0].paused, got.repos[0].queue[0].why, got.repos[0].hold], [true, 'paused', null])
  builds.paused = { all: true, repos: [] }
  got = view.buildsView({ builds, status, repos, now: NOW })
  assert.deepEqual([got.repos[0].paused, got.repos[0].queue[0].why], [false, 'paused'])
  builds.paused = { all: false, repos: [] }
  got = view.buildsView({ builds, status, repos, now: NOW })
  assert.deepEqual([got.repos[0].queue[0].why, got.repos[0].hold], ['next', null])
})

test('what needs the owner is stuck, then needs-you, then review, each once, and not again under finished', async () => {
  builds.endings = [ending(3, 'review', { pr: { number: 30, url: 'https://github.com/o/r/pull/30', draft: false } }), ending(2, 'needs-you'), ending(1, 'stuck'), ending(1, 'stuck', { id: 'older', at: ago(600) }), ending(4, 'edited')]
  builds.waiting = [{ repo: 'r', name: 'r', issue: 2, title: 'ended 2', pr: { number: 20, url: 'https://github.com/o/r/pull/20', draft: true }, since: iso(ago(59)), state: 'needs-you' }]
  status = [repoStatus({ queue: queueWith({ held: [entry(1, { held: ['agent:stuck'] }), entry(2, { held: ['agent:needs-you'] }), entry(3, { held: ['agent:review'] })] }) })]
  const got = view.buildsView({ builds, status, repos: await c.listRepos(), now: NOW })
  assert.deepEqual(got.needs.map((n) => [n.issue, n.state]), [[1, 'stuck'], [2, 'needs-you'], [3, 'review']])
  assert.deepEqual(got.needs.map((n) => [n.summary, n.url]), [['why 1', 'https://github.com/o/r/issues/1'], ['why 2', 'https://github.com/o/r/issues/2'], ['why 3', 'https://github.com/o/r/issues/3']])
  assert.equal(got.needs[2].pr.number, 30)
  assert.deepEqual(got.recent.map((e) => e.issue), [4])
})

test('GitHub read since says what was dealt with: a merged one goes, a label by hand is a row', async () => {
  builds.endings = [ending(3, 'review'), ending(1, 'stuck')]
  builds.waiting = [{ repo: 'r', name: 'r', issue: 2, title: 'two', pr: null, since: iso(ago(59)), state: 'needs-you' }]
  status = [repoStatus({ queue: queueWith({ held: [entry(9, { ready: false, held: ['agent:stuck'] })] }) })]
  titles = { r: { 9: 'nine' } }
  const got = view.buildsView({ builds, status, repos: await c.listRepos(), titles, now: NOW })
  assert.deepEqual(got.needs.map((n) => [n.issue, n.title, n.state, n.known]), [[9, 'nine', 'stuck', false]])
  assert.deepEqual(got.recent.map((e) => e.issue), [3, 1])
})

test('where GitHub cannot say, the books do: an ending not on it yet, and a repo switched off', async () => {
  // Read before the label went on, or GitHub has not taken it.
  builds.endings = [ending(1, 'stuck', { at: ago(0.5), onGithubAt: ago(0.4) }), ending(2, 'stuck', { onGithub: false, onGithubAt: undefined })]
  let got = view.buildsView({ builds, status, repos: await c.listRepos(), now: NOW })
  assert.deepEqual(got.needs.map((n) => [n.issue, n.pending]), [[1, false], [2, true]])
  // Switched off: no queue. It stays while it is news, and the tab with it; then both go.
  status = []
  got = view.buildsView({ builds, status, repos: await c.listRepos(), now: NOW })
  assert.deepEqual([got.show, got.needs.length], [true, 2])
  got = view.buildsView({ builds, status, repos: await c.listRepos(), now: NOW + view.LATELY_MS + 60000 })
  assert.deepEqual([got.show, got.needs.length], [false, 0])
  builds.running = [running()]
  assert.equal(view.buildsView({ builds, status, repos: await c.listRepos(), now: NOW + view.LATELY_MS + 60000 }).show, true)
})

test('the tab shows while a repo is built automatically, and not otherwise', async () => {
  const repos = await c.listRepos()
  assert.equal(view.buildsView({ builds, status: [], repos, now: NOW }).show, false)
  assert.equal(view.buildsView({ builds, status: [], repos: [{ ...repos[0], autoImplement: true }], now: NOW }).show, true)
})

test("the roster's line counts what waits and moves when the page should read again, not on each look", async () => {
  builds.endings = [ending(1, 'stuck')]
  status = [repoStatus({ queueAt: iso(ago(70)) })]
  const first = await view.buildsSummary({ threads: [] })
  assert.deepEqual([first.show, first.needs], [true, 1])
  status = [repoStatus({ queueAt: iso(ago(70)), lookedAt: iso(NOW), looking: true })]
  assert.equal((await view.buildsSummary({ threads: [] })).sig, first.sig)
  builds.paused = { all: true, repos: [] }
  assert.notEqual((await view.buildsSummary({ threads: [] })).sig, first.sig)
  builds.running = [running()]
  const going = await view.buildsSummary({ threads: [thread] })
  assert.notEqual((await view.buildsSummary({ threads: [{ ...thread, running: false }] })).sig, going.sig)
})

async function api(method, url, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  Object.assign(req, { method, url, headers: { host: '127.0.0.1:5274', origin: 'http://127.0.0.1:5274', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } })
  const res = { headersSent: false, on() {}, once() {}, setHeader() {}, writeHead(code) { this.status = code }, end(text) { this.body = text } }
  await apiMiddleware(req, res, null)
  return { status: res.status, json: JSON.parse(res.body) }
}

test('GET /api/builds answers the tab, a row readable while its chat is kept', async () => {
  builds.endings = [ending(1, 'stuck'), ending(4, 'edited')]
  kept.add('ws1')
  const { status: code, json } = await api('GET', '/api/builds')
  assert.equal(code, 200)
  assert.equal(json.ok, true)
  assert.deepEqual([json.needs.map((n) => [n.issue, n.readable]), json.recent.map((e) => [e.issue, e.readable])], [[], [[1, true], [4, false]]])
})

test('Stop ends only the build the page showed', async () => {
  assert.deepEqual(await api('POST', '/api/builds/stop', { runId: 'older' }), { status: 409, json: { ok: false, error: 'That build has already ended' } })
  assert.equal((await api('POST', '/api/builds/stop', { runId: 'run7' })).status, 200)
  assert.deepEqual(asked, [['stop', 'older'], ['stop', 'run7']])
})

test('Take over is a press on the run the page showed, answered as the lane answers it', async () => {
  assert.deepEqual(await api('POST', '/api/builds/take-over', { runId: 'run7' }), { status: 200, json: { ok: true, issue: 7, repo: 'r', workspaceId: 'ws7' } })
  assert.deepEqual(await api('POST', '/api/builds/take-over', { runId: 'run6' }), { status: 409, json: { ok: false, error: 'That run has already ended' } })
  assert.deepEqual(asked, [['take', 'run7'], ['take', 'run6']])
})

test('Pause is for one repo or all of them, and only a repo there is', async () => {
  assert.equal((await api('PUT', '/api/builds/pause', { paused: true })).status, 200)
  assert.equal((await api('PUT', '/api/builds/pause', { repo: 'r', paused: false })).status, 200)
  assert.deepEqual(asked, [['pause', { repo: '', on: true }], ['pause', { repo: 'r', on: false }]])
  assert.equal((await api('PUT', '/api/builds/pause', { repo: 'nope', paused: true })).status, 404)
  assert.equal((await api('PUT', '/api/builds/pause', { repo: 'r', paused: 'yes' })).status, 400)
})

test('Check now looks, and is refused while GitHub is backed off, saying when it tries again', async () => {
  assert.equal((await api('POST', '/api/builds/check', { repo: 'r' })).status, 200)
  assert.deepEqual(asked, [['look', 'r', 'you asked']])
  const retryAt = iso(Date.now() + 120000)
  status = [repoStatus({ trouble: { error: 'Bad gateway', since: iso(ago(20)), retryAt } })]
  const refused = await api('POST', '/api/builds/check', { repo: 'r' })
  assert.deepEqual([refused.status, refused.json.retryAt], [409, retryAt])
  assert.equal(asked.length, 1)
  assert.equal((await api('POST', '/api/builds/check', { repo: 'other' })).status, 404)
})

test('a run opens its chat, hidden or not, and says why when there is none', async () => {
  runs = [{ runId: 'run7', workspaceId: 'ws7', outcome: 'running' }, { runId: 'run1', workspaceId: 'ws1', outcome: 'failed' }]
  const roster = async () => ({ threads: [thread], workspaces: [] })
  assert.deepEqual(await view.runThread('run7', { roster }), { status: 200, body: { ok: true, thread } })
  assert.match((await view.runThread('run1', { roster })).body.error, /gone from Outpost/)
  assert.equal((await view.runThread('nothing', { roster })).status, 404)
  assert.match((await api('GET', '/api/builds/thread?runId=run7')).json.error, /still being made ready/)
})

test('a pull request on its way is in the queue with why, before what is not begun, and asks nothing of the owner', async () => {
  const pull = (issue, more) => ({ repo: 'r', name: 'r', issue, title: `t${issue}`, pr: { number: issue + 10, url: `https://github.com/o/r/pull/${issue + 10}`, draft: false }, since: '', ...more })
  builds.pulls = [pull(3, { why: 'PR #13: waiting for its checks (ci)', due: false }), pull(4, { why: 'PR #14: its review is next', due: true })]
  builds.waiting = [pull(5, { state: 'review' })]
  builds.endings = [ending(3, 'built'), ending(5, 'review')]
  status = [repoStatus({ queue: queueWith({ ready: [entry(8)], held: [3, 4].map((n) => entry(n, { ready: false, held: ['agent:review'] })) }) })]
  const repos = await c.listRepos()
  const got = view.buildsView({ builds, status, repos, now: NOW })
  assert.deepEqual(got.repos[0].queue.map((i) => [i.number, i.why]), [[3, 'PR #13: waiting for its checks (ci)'], [4, 'PR #14: its review is next'], [8, 'after the one above']])
  assert.deepEqual(got.needs.map((n) => [n.issue, n.state, n.pr.number]), [[5, 'review', 15]], 'approved: in no label, and still theirs to merge')
  builds.held = [{ repo: 'r', issue: 4, why: 'the plan is at 90%', since: ago(5) }]
  assert.equal(view.buildsView({ builds, status, repos, now: NOW }).repos[0].queue[1].why, 'waiting: the plan is at 90%')
})

test('a review that runs is on the model the settings name for one', async () => {
  builds.running = [{ ...running(), kind: 'review' }]
  const got = await view.readBuilds({ roster: async () => ({ threads: [], workspaces: [] }) })
  assert.equal(got.running[0].model, 'opus')
})

test('a stack: its order, what is ready to go on top, one link for the whole of it, and what the queue says of each blocker', async () => {
  const pr = (n) => ({ number: n, url: `https://github.com/o/r/pull/${n}`, draft: false })
  const row = (issue, n, on, top) => ({ issue, title: `t${issue}`, pr: pr(n), branch: `outpost/c ${issue}`, on, top, state: 'approved', why: '' })
  builds.stacks = [{ repo: 'r', trunk: 'main', pulls: [row(1, 11, 0, false), row(2, 12, 11, true)] }]
  builds.onTop = [{ repo: 'r', issue: 1, pr: pr(11), why: '', not: { 6: 'a reason' } }, { repo: 'r', issue: 2, pr: pr(12), why: '', not: {} }]
  builds.waiting = [{ repo: 'r', name: 'r', issue: 2, title: 't2', pr: pr(12), since: '', state: 'review', stage: 'waiting for you', first: 11 }]
  const blocked = (n, on) => entry(n, { waits: [`blocked by #${on}`], on })
  status = [repoStatus({ queue: queueWith({ ready: [blocked(5, 2), blocked(6, 1), blocked(7, 99)] }) })]
  titles = { r: { 5: 'five' } }
  const got = view.buildsView({ builds, status, repos: await c.listRepos(), titles, now: NOW })
  assert.deepEqual(got.stacks[0].rows.map((x) => [x.issue, x.title, x.pr?.number, x.on, x.state, x.why]), [[1, 't1', 11, 0, 'approved', ''], [2, 't2', 12, 11, 'approved', ''], [5, 'five', undefined, 12, 'not built yet', ''], [6, '', undefined, 11, 'not built yet', 'a reason']])
  assert.deepEqual(got.stacks[0].compare, [{ pr: 12, url: 'https://github.com/o/r/compare/main...outpost/c%202' }])
  assert.deepEqual(got.repos[0].queue.map((i) => i.why), ['next, on top of PR #12', 'blocked by #1: a reason', 'blocked by #99'])
  assert.equal(got.needs[0].first, 11)
  const before = (await view.buildsSummary({ threads: [] })).sig
  builds.stacks[0].pulls[0].state = 'stuck'
  assert.notEqual((await view.buildsSummary({ threads: [] })).sig, before)
})
