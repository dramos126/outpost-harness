// How far a build has come, as the Builds tab is told it (docs/modules/lane.md, *The page*): worked
// out from the run's kind, its round and the pull request's checks, on the lane's own stand-ins.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MINUTE, build, commit, ends, gh, idle, later, look, on, prepared, ready, repo, reviews, running, saved, stamp, stop, tool, view, works } from './lane/harness.mjs'

const pending = [{ name: 'test', status: 'in_progress' }]
const passing = [{ name: 'test', status: 'completed', conclusion: 'success' }]
const shown = (more = {}) => view.readBuilds({ roster: async () => ({ threads: [], workspaces: [] }), ...more })
/** Minutes passing, the lane's minute tick among them. */
async function wait(minutes = 2) {
  for (let i = 0; i < minutes; i += 2) {
    later(2 * MINUTE)
    await build.tick()
    await idle()
  }
}
/** The stage of the run in hand, of the queue's rows, and of what this repo asks of the owner. */
const stages = async (r) => {
  const v = await shown()
  return [v.running[0]?.stage || '', v.repos[0].queue.map((i) => i.stage || '').join(), v.needs.filter((n) => n.repo === r.id).map((n) => n.stage).join()]
}

test('each stage in turn: building, waiting for CI, review 1 of 3, fixing, review 2 of 3, waiting for you', async () => {
  const r = await repo()
  gh[r.full].checks = { all: pending }
  ready(r, 'a')
  const cur = await look(r)
  assert.deepEqual(await stages(r), ['building', '', ''])
  const thread = { id: 't', workspace: { id: cur.workspaceId }, running: true, model: 'claude-opus-5' }
  const at = await shown({ roster: async () => ({ threads: [thread], workspaces: [] }), tokens: async (t) => ({ total: t === thread ? 1234567 : 0 }) })
  assert.deepEqual([at.running[0].tokens, at.running[0].model, at.running[0].ended], [1234567, 'claude-opus-5', false])
  const unread = await shown({ roster: async () => ({ threads: [thread], workspaces: [] }), tokens: async () => Promise.reject(new Error('no transcript')) })
  assert.equal(unread.running[0].tokens, 0, 'a transcript that will not read costs the number, never the page')

  await works(cur)
  await ends(cur, 'done', 'Built.')
  await wait()
  assert.deepEqual(await stages(r), ['', 'waiting for CI', ''])

  gh[r.full].checks = { all: passing }
  await wait()
  assert.equal((await running())?.kind, 'review')
  assert.deepEqual(await stages(r), ['review 1 of 3', '', ''])

  await reviews('request_changes', 'Say why.')
  assert.deepEqual(await stages(r), ['fixing', '', ''])

  const fix = await running()
  const ws = await prepared(fix.workspaceId)
  commit(ws.primary, { 'server/why.mjs': 'export default 1\n' })
  await tool(ws.id, 'github_open_pull_request', { title: 't', body: 'b' })
  await ends(fix, 'done', 'Said why.')
  await wait()
  assert.deepEqual(await stages(r), ['review 2 of 3', '', ''])

  await reviews('approve')
  assert.deepEqual(await stages(r), ['', '', 'waiting for you'])
})

test('a fix of failed checks is fixing, and a stuck pull request is at no stage', async () => {
  const r = await repo()
  gh[r.full].checks = { all: [{ name: 'test', status: 'completed', conclusion: 'failure' }] }
  ready(r, 'a')
  const cur = await look(r)
  await works(cur)
  await ends(cur, 'done', 'Built.')
  await wait()
  const red = await running()
  assert.equal(red?.kind, 'red')
  assert.equal((await shown()).running[0].stage, 'fixing')
  await prepared(red.workspaceId)
  await stop()
  await idle()
  later(MINUTE)
  await look(r)
  const v = await shown()
  assert.deepEqual(v.needs.filter((n) => n.repo === r.id).map((n) => [n.state, n.stage]), [['stuck', '']])
})

test('where GitHub does not answer, the stage is said to be unknown and never guessed', async () => {
  const r = await repo()
  gh[r.full].checks = { all: pending }
  ready(r, 'a')
  const cur = await look(r)
  await works(cur)
  await ends(cur, 'done', 'Built.')
  await wait()
  on.silent = (method, at) => at.endsWith('/check-runs')
  await wait()
  assert.deepEqual(await stages(r), ['', 'unknown', ''])
  on.silent = () => false
  await wait()
  assert.deepEqual(await stages(r), ['', 'waiting for CI', ''], 'read again, it is said again')
  // The pull request itself not read either.
  on.silent = (method, at) => /\/pulls\/\d+$/.test(at)
  await wait()
  assert.deepEqual(await stages(r), ['', 'unknown', ''])
})

test('a review that ended and cannot be settled: the run in hand is at an unknown stage, and has ended', async () => {
  const r = await repo()
  ready(r, 'a')
  const cur = await look(r)
  await works(cur)
  await ends(cur, 'done', 'Built.')
  await wait()
  const review = await running()
  await prepared(review.workspaceId)
  await tool(review.workspaceId, 'github_pull_review', { verdict: 'approve', body: 'As it should be.' })
  on.silent = (method, at) => /\/pulls\/\d+$/.test(at)
  await ends(review, 'done', 'Reviewed.')
  const v = await shown()
  assert.deepEqual([v.running[0].kind, v.running[0].stage, v.running[0].ended], ['review', 'unknown', true])
  on.silent = () => false
  await wait()
  assert.deepEqual(await stages(r), ['', '', 'waiting for you'])
})

test('while GitHub is not answering for a repo, nothing the books say of its pull requests is passed on', async () => {
  const row = (stage) => ({ repo: 'r', name: 'r', issue: 1, title: 't', pr: { number: 2, url: 'https://github.com/o/r/pull/2', draft: false }, since: '', stage })
  const status = { repo: 'r', name: 'r', looking: false, lookedAt: '', queueAt: '', why: '', queue: { ready: [], held: [], unchecked: 0 }, trouble: { error: '502', since: '', retryAt: '' } }
  const builds = { running: [], endings: [], waiting: [{ ...row('waiting for you'), issue: 3, state: 'review' }], pulls: [{ ...row('waiting for CI'), why: 'PR #2: waiting for its checks', due: false }], aside: [{ ...row(), issue: 4, why: '502', since: Date.now() }], held: [], paused: { all: false, repos: [] } }
  const v = view.buildsView({ builds, status: [status], repos: [] })
  assert.deepEqual(v.repos[0].queue.map((i) => i.stage), ['unknown'])
  // One set aside says in its own words that it cannot be read, and draws no row.
  assert.deepEqual(v.needs.map((n) => [n.issue, n.stage]), [[4, ''], [3, 'unknown']])
})

// ── what finished ──

const finished = async (r) => (await shown()).recent.filter((e) => e.repo === r.id).map((e) => [e.issue, e.outcome, e.rounds, e.pr?.number])
/** An issue built, its review going. */
async function reviewing() {
  const r = await repo()
  ready(r, 'a')
  const cur = await look(r)
  await works(cur)
  await ends(cur, 'done', 'Built.')
  await wait()
  assert.equal((await running())?.kind, 'review')
  return r
}

test('merged after two rounds: said once, with the rounds it took and both links', async () => {
  const r = await reviewing()
  assert.deepEqual(await finished(r), [], 'under review is not finished')
  await reviews('request_changes', 'Say why.')
  const fix = await running()
  const ws = await prepared(fix.workspaceId)
  commit(ws.primary, { 'server/why.mjs': 'export default 1\n' })
  await tool(ws.id, 'github_open_pull_request', { title: 't', body: 'b' })
  await ends(fix, 'done', 'Said why.')
  await wait()
  await reviews('approve')
  assert.deepEqual(await finished(r), [], 'the merge is asked of the owner, under what needs them')
  Object.assign(r.item(2), { state: 'closed', merged: stamp() })
  r.item(1).state = 'closed'
  later(MINUTE)
  await look(r)
  assert.deepEqual(await finished(r), [[1, 'merged', 2, 2]])
  const [row] = (await shown()).recent.filter((e) => e.repo === r.id)
  assert.equal(row.url, `https://github.com/${r.full}/issues/1`)
  assert.equal(saved().pulls.length, 0)
})

test('closed without a merge, an issue closed, and one put back are each said as they are', async () => {
  for (const [change, outcome] of [
    [(r) => (r.item(2).state = 'closed'), 'pull request closed, not merged'],
    [(r) => (r.item(1).state = 'closed'), 'its issue was closed'],
  ]) {
    const r = await reviewing()
    await reviews('approve')
    change(r)
    later(MINUTE)
    await look(r)
    assert.deepEqual(await finished(r), [[1, outcome, 1, 2]])
  }
})

test('a needs-you row has the hand-over\'s words, from the books where no ending is kept', async () => {
  const r = await repo()
  ready(r, 'a')
  const cur = await look(r)
  await works(cur, { draft: true })
  await ends(cur, 'needs-you', 'Open the page.\nPress Export.\nA file should arrive.')
  await wait()
  await reviews('approve')
  const row = async () => (await shown()).needs.find((n) => n.repo === r.id)
  assert.deepEqual([(await row()).state, (await row()).summary], ['needs-you', 'Open the page.\nPress Export.\nA file should arrive.'])
  const pull = { repo: r.id, name: r.name, issue: 1, title: 'a', pr: { number: 2, url: 'u', draft: true }, since: '', state: 'needs-you', stage: 'waiting for you', check: 'Open the page.' }
  const got = view.buildsView({ builds: { running: [], endings: [], waiting: [pull], pulls: [], aside: [], held: [], paused: { all: false, repos: [] } }, status: [], repos: [] })
  assert.deepEqual(got.needs.map((n) => [n.summary, n.known]), [['Open the page.', true]])
})
