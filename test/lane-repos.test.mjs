// The lanes of each repo (docs/modules/lane.md): one build and one review at a time of a repo, `lane.maxRuns` of
// each over all of them, the most urgent first, and a run that a plan limit stopped waited for. lane/harness.mjs has what is real.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MINUTE, allRunning, build, claimOf, ends, gh, held, idle, label, later, look, on, prepared, ready, rebooted, repo, reviews, routines, sent, stop, tipOf, tool, w, works } from './lane/harness.mjs'

const { readSettings, writeSettings } = await import('../server/config.mjs')
const atMost = async (maxRuns) => {
  const s = await readSettings()
  await writeSettings({ ...s, lane: { ...s.lane, maxRuns } })
}
const going = async () => (await allRunning()).map((x) => [x.repo, x.issue])
const runIn = async (r) => (await allRunning()).find((x) => x.repo === r.id)
const runOf = async (cur) => (await routines.laneRuns()).find((x) => x.runId === cur.runId)
/** The runner's pass with these the sessions there are, and what follows from it. */
const pass = async (...threads) => {
  on.threads = threads
  await routines.tick()
  await build.tick()
  on.threads = []
  await idle()
}
const session = (cur, more) => ({ id: `t-${cur.runId}`, workspace: { id: cur.workspaceId }, title: 'build', running: false, ...more })

test('two repos are built at once, one issue each, and a third waits for a place', async () => {
  const [a, b, x] = [await repo(), await repo(), await repo()]
  for (const r of [a, a, b, x]) ready(r, 'one')
  for (const r of [a, b, x, a]) await look(r)
  assert.deepEqual(await going(), [[a.id, 1], [b.id, 1]])
  assert.equal(await held(x), '2 builds are going, and 2 at a time is the most')
  assert.equal(await held(a), '#1 is being built, one at a time')
  assert.deepEqual(x.item(1).labels, ['agent:ready'])

  // One's end is its own: the other goes on, in its own chat.
  const other = await runIn(b)
  await prepared(other.workspaceId)
  await ends(await runIn(a), 'needs-you', 'x')
  assert.deepEqual([a.item(1).labels, b.item(1).labels], [['agent:stuck'], ['agent:working']])
  assert.equal((await runIn(b)).runId, other.runId)
  assert.equal((await going()).length, 2, 'and the place is taken again')
})

test('the place that comes free goes to the most urgent, not to the first to look', async () => {
  await atMost(1)
  try {
    const [a, low, high] = [await repo(), await repo(), await repo()]
    ready(a, 'one')
    ready(low, 'low', { labels: ['p3'] })
    ready(high, 'high', { labels: ['p1'] })
    const cur = await look(a)
    await look(low)
    await look(high)
    assert.equal(await held(low), 'another repo has a build going, and 1 at a time is the most')
    await prepared(cur.workspaceId)
    await ends(cur, 'needs-you', 'x')
    assert.deepEqual(await going(), [[high.id, 1]])
    await prepared((await runIn(high)).workspaceId)
    await ends(await runIn(high), 'needs-you', 'x')
    assert.deepEqual(await going(), [[low.id, 1]])
  } finally {
    await atMost(2)
  }
})

test('one kept out is looked at again once there is room, though nothing has ended', async () => {
  await atMost(1)
  const [a, b] = [await repo(), await repo()]
  ready(a, 'one')
  ready(b, 'one')
  await look(a)
  await look(b)
  assert.equal(await runIn(b), undefined)
  await atMost(2)
  await build.tick()
  await idle()
  assert.deepEqual(await going(), [[a.id, 1], [b.id, 1]])
})

test('Stop and Take over end the run they name and no other, and a restart keeps both', async () => {
  const [a, b] = [await repo(), await repo()]
  ready(a, 'one')
  ready(b, 'one')
  const first = (await look(a), await runIn(a))
  const second = (await look(b), await runIn(b))
  for (const cur of [first, second]) await prepared(cur.workspaceId)
  await rebooted(() => {})
  assert.deepEqual(await going(), [[a.id, 1], [b.id, 1]])
  on.threads = [first, second].map((cur) => session(cur, { running: true }))
  assert.deepEqual(await build.stopBuild(second.runId), { ok: true, issue: 1, repo: b.id })
  await idle()
  on.threads = []
  assert.deepEqual([a.item(1).labels, b.item(1).labels], [['agent:working'], ['agent:stuck']])
  on.threads = [session(first, { running: true })]
  assert.equal((await build.takeOver(first.runId)).ok, true)
  await idle()
  on.threads = []
  assert.deepEqual([await going(), a.item(1).labels], [[], ['agent:needs-you']])
})

test('two runs one outage ends count as one failure of the machine', async () => {
  const [a, b] = [await repo(), await repo()]
  ready(a, 'one')
  ready(b, 'one')
  const first = (await look(a), await runIn(a))
  const second = (await look(b), await runIn(b))
  for (const cur of [first, second]) await prepared(cur.workspaceId)
  later(MINUTE)
  await pass(session(first, { hasError: true }), session(second, { hasError: true }))
  assert.deepEqual([a.item(1).labels, b.item(1).labels], [['agent:stuck'], ['agent:stuck']])
  ready(a, 'two')
  await look(a)
  assert.match(await held(a), /the last run failed on this machine/)
})

// ── a build and a review of one repo ──

const verdictOf = (conclusion) => [{ name: 'test', status: conclusion ? 'completed' : 'in_progress', conclusion }]
const kindsIn = async (r) => (await allRunning()).filter((x) => x.repo === r.id).map((x) => [x.kind, x.issue])
const runAs = async (r, kind) => (await allRunning()).find((x) => x.repo === r.id && x.kind === kind)
/** The checks of the pull request for `issue` pass, and the lane's next minute sees it. */
const passes = async (r, issue) => {
  const pull = Object.values(gh[r.full].items).find((i) => i.pull && i.body.includes(`#${issue}`))
  gh[r.full].checks[tipOf(r.full, pull.head)] = verdictOf('success')
  later(MINUTE)
  await build.tick()
  await idle()
}
/** The review that is going posts its verdict and ends, whatever is being built. */
const reviewed = async (r, verdict) => {
  const cur = await runAs(r, 'review')
  await prepared(cur.workspaceId)
  assert.match(await tool(cur.workspaceId, 'github_pull_review', { verdict, body: 'Read.' }), /^Reviewed/)
  await ends(cur, 'done', 'Reviewed.')
}
/** A repo whose checks take their time, with `n` ready issues and the first of them built. */
const slow = async (n) => {
  const r = await repo()
  gh[r.full].checks = { all: verdictOf(null) }
  for (let i = 1; i <= n; i++) ready(r, `issue ${i}`)
  await look(r)
  await builds(r, 1)
  return r
}
/** The build that is going opens its pull request and ends. */
const builds = async (r, issue) => {
  const cur = await runAs(r, 'build')
  assert.equal(cur?.issue, issue)
  await works(cur, { file: `server/new${issue}.mjs` })
  await ends(cur, 'done', 'Done.')
}

test('a review starts beside the build that is going, and what it asks for goes before the next issue', async () => {
  const r = await slow(3)
  assert.deepEqual(await kindsIn(r), [['build', 2]], 'the next issue does not wait for the checks')
  await passes(r, 1)
  assert.deepEqual(await kindsIn(r), [['build', 2], ['review', 1]])
  await reviewed(r, 'request_changes')
  assert.deepEqual(await kindsIn(r), [['build', 2]], 'a fix waits for the build in hand')
  await builds(r, 2)
  assert.deepEqual(await kindsIn(r), [['fix', 1]], 'and goes before issue 3')
})

test('a restart with both going keeps both, each its own', async () => {
  const r = await slow(2)
  await passes(r, 1)
  const both = [['build', 2], ['review', 1]]
  for (const x of await allRunning()) await prepared(x.workspaceId)
  await rebooted(() => {})
  await look(r)
  assert.deepEqual(await kindsIn(r), both)
  await reviewed(r, 'approve')
  assert.deepEqual([await kindsIn(r), r.item(1).labels, r.item(2).labels], [[['build', 2]], [], ['agent:working']])
})

test('a build that never came to be does not take the review\'s workspace for its own', async () => {
  const r = await slow(1)
  await passes(r, 1)
  const review = await runAs(r, 'review')
  const ws = await prepared(review.workspaceId)
  ready(r, 'issue 3')
  label(r.item(3), 'agent:ready', 'outpost-dev[bot]', false)
  label(r.item(3), 'agent:working', 'outpost-dev[bot]')
  // The workspace of a run nobody wrote down, made after the build was claimed.
  await w.markWorkspace(ws.id, { routine: { ...ws.routine, runId: 'unknown' } })
  await rebooted((st) => st.running.push(claimOf(r, { issue: 3, phase: 'labelled', startedAt: ws.createdAt - 1 })))
  await build.tick()
  await idle()
  assert.deepEqual(r.item(3).labels, ['agent:stuck'])
  assert.ok(!(await w.workspaceById(ws.id)).routine.promoted)
})

test('with two pull requests on their way no new issue is begun, until one is done or is the owner\'s', async () => {
  const r = await slow(4)
  await builds(r, 2)
  assert.deepEqual(await kindsIn(r), [])
  assert.match(await held(r), /^2 other pull requests are still in progress\. It starts once one of them is done/)
  await passes(r, 1)
  assert.deepEqual(await kindsIn(r), [['review', 1]], 'a review is no new issue')
  await reviewed(r, 'approve')
  assert.deepEqual(await kindsIn(r), [['build', 3]])
  await builds(r, 3)
  assert.deepEqual(await kindsIn(r), [])
  await rebooted((s) => Object.assign(s.pulls.find((p) => p.issue === 2), { stage: 'stuck', why: 'checks' }))
  await look(r)
  assert.deepEqual(await kindsIn(r), [['build', 4]], 'a stuck one holds nothing up')
})

test('an issue put back to be built again waits for the review of its pull request that is going', async () => {
  const r = await slow(1)
  await passes(r, 1)
  assert.deepEqual(await kindsIn(r), [['review', 1]])
  label(r.item(1), 'agent:review', 'me', false)
  label(r.item(1), 'agent:ready')
  await look(r)
  assert.deepEqual(await kindsIn(r), [['review', 1]])
})

test('reviews have places of their own, as many as the builds', async () => {
  await atMost(1)
  try {
    const [a, b, x] = [await slow(1), await slow(1), await repo()]
    ready(x, 'one')
    await look(x)
    await passes(a, 1)
    await passes(b, 1)
    assert.deepEqual((await allRunning()).map((y) => [y.repo, y.kind]), [[x.id, 'build'], [a.id, 'review']])
    await reviewed(a, 'approve')
    assert.deepEqual((await allRunning()).map((y) => [y.repo, y.kind]), [[x.id, 'build'], [b.id, 'review']])
  } finally {
    await atMost(2)
  }
})

// ── a plan limit ──

const limited = (cur, retry, at = Date.now()) => session(cur, { stalled: true, failure: { class: 'transient', kind: 'rate_limit', label: 'Rate limited', at }, retry })
const due = (more) => ({ at: Date.now(), attempts: 0, max: 5, nextAt: Date.now() + 300 * MINUTE, lastAttemptAt: 0, exhausted: false, ...more })

test('a build a limit stopped waits, goes on when it lifts, and ends as any other', async () => {
  const r = await repo()
  ready(r, 'one')
  const cur = await look(r)
  await works(cur)
  await pass(limited(cur, null))
  assert.deepEqual([(await runOf(cur)).outcome, r.item(1).labels], ['running', ['agent:working']], 'before the supervisor has seen it')
  const at = Date.now()
  const retry = due()
  await pass(limited(cur, retry, at))
  later(300 * MINUTE)
  await pass(limited(cur, { ...retry, nextAt: 0, attempts: 1, lastAttemptAt: Date.now() }, at))
  assert.equal((await runOf(cur)).outcome, 'running', 'sent, and not running yet')
  later(MINUTE)
  await pass(session(cur, { running: true }))
  const run = await runOf(cur)
  assert.ok(run.waited >= 300 * MINUTE && !run.waitingSince)
  // Six hours is how long it may work, and it has worked for minutes.
  later(120 * MINUTE)
  await pass(session(cur, { running: true }))
  assert.equal((await runOf(cur)).stop, undefined)
  assert.deepEqual(sent, [])
  await ends(cur, 'done', 'Done.')
  assert.equal((await runIn(r)).kind, 'review')
  // The review waits the same.
  const review = await runIn(r)
  await prepared(review.workspaceId)
  await pass(limited(review, due()))
  assert.equal((await runIn(r)).runId, review.runId)
  await reviews('approve')
  assert.equal(await runIn(r), undefined)
})

test('one no restart will come for is stuck: the tries used up, none sent, or a failure that does not pass', async () => {
  const cases = [
    (cur) => limited(cur, due({ exhausted: true, attempts: 5 })),
    (cur) => limited(cur, null, Date.now() - 11 * MINUTE),
    (cur) => limited(cur, due({ nextAt: 0, attempts: 1, lastAttemptAt: Date.now() - 3 * MINUTE })),
    (cur) => session(cur, { stalled: true, failure: { class: 'account', label: 'Signed out', at: Date.now() }, retry: due() }),
  ]
  for (const [i, thread] of cases.entries()) {
    const r = await repo()
    ready(r, 'one')
    later(25 * 60 * MINUTE)
    const cur = (await look(r), await runIn(r))
    await prepared(cur.workspaceId)
    await pass(thread(cur))
    assert.deepEqual([(await runOf(cur)).reason, r.item(1).labels], ['stalled', ['agent:stuck']], `case ${i}`)
  }
})

test('one that waits can be stopped', async () => {
  const r = await repo()
  ready(r, 'one')
  const cur = await look(r)
  await prepared(cur.workspaceId)
  await pass(limited(cur, due()))
  on.threads = [limited(cur, due())]
  assert.equal((await stop()).ok, true)
  await idle()
  on.threads = []
  assert.deepEqual(r.item(1).labels, ['agent:stuck'])
  assert.equal((await w.workspaceById(cur.workspaceId)).routine.promoted, true)
})
