// Take over (docs/modules/lane.md, *Take over*): the owner's press makes the run their chat, and from
// then on the lane does nothing with it. On the lane's own stand-ins.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { MINUTE, build, c, commit, ends, fixes, gh, git, held, idle, later, look, noOwnerWrites, on, prepared, ready, rebooted, repo, reviews, routines, running, saved, sent, stamp, stop, tokenOf, tool, view, w, works, writes } from './lane/harness.mjs'

const shown = () => view.readBuilds({ roster: async () => ({ threads: [], workspaces: [] }) })
const needs = async (r) => (await shown()).needs.filter((n) => n.repo === r.id)
const press = (cur) => view.takeOverShown(cur.runId)
const run = async (cur) => (await routines.laneRuns()).find((x) => x.runId === cur.runId)
const manifest = async (cur) => w.workspaceById(cur.workspaceId)
const bodies = (item) => item.comments.map((x) => x.body)
const comment = (item, login, body) => {
  later(5000)
  item.comments.push({ user: { login }, created_at: stamp(), body })
  later(5000)
}
/** The run promoted, the lane's ending of it on GitHub, and whatever that started. */
async function settled() {
  await routines.tick()
  await idle()
  await build.tick()
  await idle()
}
/** A build going for issue 1, its chat made. */
async function building(more = {}) {
  const r = await repo(more)
  ready(r, 'a')
  const cur = await look(r)
  assert.equal(cur?.issue, 1, await held(r))
  await prepared(cur.workspaceId)
  return { r, cur }
}
/** Between a run's `routine_end` and its settling: what `during` does comes as the run is judged. */
async function duringJudging(cur, during) {
  // The runner takes a judge that throws as an unread ending, so what failed in here is kept and thrown after.
  let failed
  // `configureRoutines` takes the roster with everything it is told.
  const roster = async () => ({ threads: on.threads, workspaces: await w.listWorkspaces() })
  routines.configureRoutines({ roster, lane: { judge: async (x, ending) => (await during().catch((err) => (failed = err)), build.judge(x, ending)), settled: build.runSettled } })
  await tool(cur.workspaceId, 'routine_end', { outcome: 'done', text: 'All done.' })
  on.threads = [{ id: 't', workspace: { id: cur.workspaceId }, title: 'build', done: true, running: false }]
  await routines.tick()
  on.threads = []
  routines.configureRoutines({ roster, lane: { judge: build.judge, settled: build.runSettled } })
  if (failed) throw failed
}

test('a build taken over: a chat that asks, no lane tools, needs-you, nobody told, and the next issue started', async () => {
  const { r, cur } = await building()
  ready(r, 'blocked', { blockedBy: [1] })
  ready(r, 'free')
  await look(r)
  sent.length = 0
  const got = await press(cur)
  assert.deepEqual([got.status, got.body], [200, { ok: true, issue: 1, repo: r.id, workspaceId: cur.workspaceId }])
  await settled()
  const ws = await manifest(cur)
  assert.equal(ws.routine.promoted, true)
  assert.notEqual(ws.permissionMode, 'dontAsk')
  assert.ok(!tokenOf(cur.workspaceId)[1].groups.includes('lane'))
  assert.deepEqual(r.item(1).labels, ['agent:needs-you'])
  assert.match(bodies(r.item(1)).at(-1), /You took this over\. It is your chat now[\s\S]*No commits[\s\S]*Go on in the chat ".+"[\s\S]*take `agent:needs-you` off and put `agent:ready` on/)
  assert.deepEqual(sent.filter((e) => e.event === 'build-ended'), [], 'their own press is not told back to them')
  assert.equal((await running()).issue, 3, 'the one it does not block')
  assert.deepEqual((await needs(r)).map((n) => [n.issue, n.state, n.stage, n.workspaceId]), [[1, 'taken', '', cur.workspaceId]])
  noOwnerWrites()
})

test('pressed twice, before it has ended and after: one comment, one chat, the same answer', async () => {
  const { r, cur } = await building()
  const [a, b] = await Promise.all([press(cur), press(cur)])
  assert.deepEqual([a.status, b.status], [200, 200])
  await settled()
  const again = await press(cur)
  assert.deepEqual([again.status, again.body.workspaceId], [200, cur.workspaceId])
  await settled()
  assert.equal(bodies(r.item(1)).filter((x) => x.includes('You took this over')).length, 1)
})

test('refused where there is nothing to take: unknown, being made ready, being stopped, ended', async () => {
  assert.equal((await view.takeOverShown('nope')).status, 404)
  assert.equal((await view.takeOverShown('')).status, 404)
  const r = await repo()
  ready(r, 'a')
  const cur = await look(r)
  await prepared(cur.workspaceId)
  // As it looks while still being made ready, which holds a stop back too.
  await w.markWorkspace(cur.workspaceId, { status: 'preparing' })
  assert.match((await press(cur)).body.error, /still being made ready/)
  await stop()
  assert.match((await press(cur)).body.error, /being stopped already/)
  await w.markWorkspace(cur.workspaceId, { status: 'ready' })
  await settled()
  const late = await press(cur)
  assert.deepEqual([late.status, late.body.error], [409, 'That run has already ended, so there is nothing to take over'])
  assert.deepEqual(r.item(1).labels, ['agent:stuck'])
})

test('as the run ends: its routine_end said, or being judged, the press still takes it', async () => {
  const { r, cur } = await building()
  await works(cur)
  let stopped
  await duringJudging(cur, async () => {
    assert.equal((await press(cur)).status, 200)
    stopped = await stop()
    assert.equal((await running()).taking, true)
    assert.equal((await running()).stopping, false)
  })
  assert.deepEqual(stopped, { ok: false, error: 'You have taken it over, and it is becoming your chat' })
  assert.equal((await run(cur)).outcome, 'running', 'what it said is not acted on')
  // A restart here: the press is on disk.
  await routines.flushRoutineWrites()
  const kept = JSON.parse(fs.readFileSync(path.join(process.env.OUTPOST_DATA, 'routines', '00000001', 'runs.json'), 'utf8'))
  assert.equal(kept.runs.find((x) => x.runId === cur.runId).stop.takeOver, true)
  await rebooted(() => {})
  await settled()
  assert.equal((await manifest(cur)).routine.promoted, true)
  assert.deepEqual([r.item(1).labels, r.item(2).labels], [['agent:needs-you'], []], 'no review is asked for')
  assert.match(bodies(r.item(1)).at(-1), /Pull request #2[\s\S]*Merge #2 once it is right: the merge is yours[\s\S]*once that chat is deleted/)
  assert.deepEqual(saved().pulls.map((p) => [p.stage, p.why, p.workspaceId]), [['stuck', 'taken', cur.workspaceId]])
})

test('a fix taken over: the pull request is the owner\'s, and their comment waits for the chat that has the branch', async () => {
  const { r, cur } = await building()
  await works(cur)
  await ends(cur, 'done', 'Built.')
  await reviews('request_changes', 'Say why.')
  const fix = await running()
  assert.equal(fix.kind, 'fix')
  await prepared(fix.workspaceId)
  assert.equal((await press(fix)).status, 200)
  await settled()
  assert.deepEqual([r.item(1).labels, r.item(2).labels, await running()], [['agent:needs-you'], [], null])
  assert.deepEqual((await needs(r)).map((n) => [n.state, n.pr.number]), [['taken', 2]])
  assert.equal(git((await manifest(fix)).primary, 'branch', '--show-current'), 'outpost/the-change')

  comment(r.item(2), 'me', 'Also say when.')
  assert.equal(await look(r), null)
  const queue = (await shown()).repos[0].queue
  assert.match(queue[0].why, /^waiting: #2 waits: the chat ".*" has outpost\/the-change checked out\. Delete that chat/)
  await w.deleteWorkspace(fix.workspaceId, { force: true, endSession: async () => {} })
  assert.equal((await look(r))?.kind, 'answer', 'and with the chat gone it goes on')
})

test('a review taken over after it approved: a chat, and no approval, label or word of the lane follows', async () => {
  const { r, cur } = await building()
  await works(cur)
  await ends(cur, 'done', 'Built.')
  const review = await running()
  assert.equal(review.kind, 'review')
  await prepared(review.workspaceId)
  await tool(review.workspaceId, 'github_pull_review', { verdict: 'approve', body: 'As it should be.' })
  sent.length = writes.length = 0
  assert.equal((await press(review)).status, 200)
  await settled()
  const ws = await manifest(review)
  assert.deepEqual([ws.routine.promoted, ws.permissionMode === 'dontAsk'], [true, false])
  assert.ok(tokenOf(review.workspaceId)[1].groups.includes('work'))
  assert.ok(!tokenOf(review.workspaceId)[1].groups.includes('review'))
  assert.deepEqual([r.item(1).labels, r.item(2).labels], [['agent:needs-you'], []])
  assert.equal(r.item(2).comments.filter((x) => /approved/i.test(x.body)).length, 0)
  assert.match(bodies(r.item(1)).at(-1), /You took the review of this over[\s\S]*acts on no verdict[\s\S]*Merge #2/)
  assert.deepEqual(sent.filter((e) => e.event === 'build-ended'), [])
  assert.deepEqual(saved().pulls.map((p) => [p.stage, p.why, p.approved]), [['stuck', 'taken', '']])
  assert.equal(await look(r), null)
})

test('taken over in the middle of its first push: the pull request is still written down', async () => {
  const { r, cur } = await building()
  const ws = await manifest(cur)
  await tool(ws.id, 'start_work', { name: 'the change' })
  commit(ws.primary, { 'server/new.mjs': '1\n' })
  const real = globalThis.fetch
  let reached
  let release
  const atPost = new Promise((resolve) => (reached = resolve))
  const gate = new Promise((resolve) => (release = resolve))
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'POST' && String(url).endsWith('/pulls')) {
      reached()
      await gate
    }
    return real(url, init)
  }
  const opening = tool(ws.id, 'github_open_pull_request', { title: 't', body: 'b' })
  await atPost
  const taken = press(cur)
  assert.equal((await taken).status, 200)
  setTimeout(release, 100)
  await opening
  await settled()
  globalThis.fetch = real
  assert.deepEqual(saved().pulls.map((p) => [p.pr.number, p.why]), [[2, 'taken']])
  assert.match(bodies(r.item(1)).at(-1), /Pull request #2/)
})

test('one of Outpost\'s own docs fixes taken over: said on its issue, and it stays open', async () => {
  const r = await repo()
  await fixes.fileFix({ id: 'f-taken', repo: r.id, url: (await c.repoById(r.id)).url, baseBranch: '', commit: git(r.dir, 'rev-parse', 'main'), at: stamp(), runs: [], tasks: [{ key: 'area:app', task: 'x', doc: 'd', expected: 'e', found: 'f', reads: 3, first: { doc: 'd', expected: 'e', found: 'f', reads: 3 } }] })
  await idle()
  const cur = await running()
  await prepared(cur.workspaceId)
  assert.equal((await press(cur)).status, 200)
  await settled()
  assert.match(bodies(r.item(1)).at(-1), /You took this over[\s\S]*Outpost's own fix for a failed walk test/)
  assert.ok(r.item(1).labels.includes('agent:needs-you'))
  assert.ok(!r.item(1).labels.includes('agent:ready'))
  assert.equal(r.item(1).state, 'open')
})

test('merged by the owner while it was taken: let go, and the issue gets no label of the lane\'s', async () => {
  const { r, cur } = await building()
  await works(cur)
  Object.assign(r.item(2), { state: 'closed', merged: stamp() })
  r.item(1).state = 'closed'
  assert.equal((await press(cur)).status, 200)
  await settled()
  later(MINUTE)
  await settled()
  assert.deepEqual([r.item(1).labels, r.item(2).labels, saved().pulls.length], [[], [], 0])
  assert.equal(bodies(r.item(1)).filter((x) => x.includes('You took')).length, 0)
  assert.ok(gh[r.full])
})
