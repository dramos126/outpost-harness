// A repo's own pull request job (docs/modules/integrations-ci.md, *A pull request's own job*): started
// once for each open head, across a restart too, and the lane's review and the merge wait for its pass.
// The lane is the real one (lane/harness.mjs); Jenkins is a stub that keeps a queue and builds.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { MINUTE, add, build, c, commit, ends, gh, git, idle, label, later, look, repo, ready, running, sent, tipOf, tmp, works } from './lane/harness.mjs'

const real = await import('../server/integrations.mjs')
await real.saveIntegration('jenkins', { url: 'https://jenkins.test', user: 'outpost', token: 'jenkins-api-token' })
const pr = await import('../server/pr-builds.mjs')
const { checksOf } = await import('../server/state/lane-checks.mjs')

const JOB = 'apps/example-pr'
/** `queue` and `builds` hold `HEAD`s; `starts`, each start as it was asked for. */
let j
const params = (sha) => [{ parameters: [{ name: 'HEAD', value: sha }] }]
const github = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url)
  if (u.hostname !== 'jenkins.test') return github(url, init)
  const answer = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers })
  if (j.down) return answer({}, 503)
  if (u.pathname === '/queue/api/json') return answer({ items: j.queue.map((q) => ({ task: { url: 'https://jenkins.test/job/Apps/job/example-pr/' }, actions: params(q.sha) })) })
  const [, item] = /^\/queue\/item\/(\d+)\/api\/json$/.exec(u.pathname) || []
  if (item) return j.queue.some((q) => q.id === Number(item)) ? answer({ why: 'one at a time' }) : answer({}, 404)
  if (u.pathname === '/api/json') return answer({ jobs: [] })
  if (!u.pathname.startsWith('/job/apps/job/example-pr/')) return answer({}, 404)
  if (u.pathname.endsWith('/buildWithParameters')) {
    const sha = new URLSearchParams(init.body).get('HEAD')
    j.starts.push(sha)
    j.queue.push({ id: ++j.ids, sha })
    return answer({}, 201, { location: `https://jenkins.test/queue/item/${j.ids}/` })
  }
  const [, number] = /\/(\d+)\/api\/json$/.exec(u.pathname) || []
  if (number) return answer({ number: Number(number), result: j.builds.find((b) => b.number === Number(number)).result, building: false })
  if (/consoleText|progressiveText/.test(u.pathname)) return new Response('expected 1, got 2\nFinished: FAILURE\n')
  return answer({ name: 'example-pr', _class: 'org.jenkinsci.plugins.workflow.job.WorkflowJob', buildable: true, lastBuild: { number: 1 }, property: [{ parameterDefinitions: j.params.map((name) => ({ name })) }], builds: j.builds.map((b) => ({ number: b.number, result: b.result, building: !b.result, actions: params(b.sha) })) })
}
beforeEach(() => {
  j = { queue: [], builds: [], starts: [], ids: 0, down: false, params: ['HEAD'] }
  fs.rmSync(path.join(tmp, 'data', 'pr-builds.json'), { force: true })
  pr.forgetPrBuilds()
})
/** The queue's first runs, to `result`, or on and on. */
const runs = (result = null) => {
  const { sha } = j.queue.shift()
  j.builds.unshift({ number: j.builds.length + 1, sha, result })
  return j.builds[0]
}

/** A repo with the job, and the lane's pull request 2 built there, gitleaks alone passed on it: `{ r, pull, sha }`. */
async function built() {
  const r = await repo({ prJob: JOB })
  gh[r.full].checks = { all: [{ name: 'gitleaks', status: 'completed', conclusion: 'success' }] }
  ready(r, 'a')
  const cur = await look(r)
  await works(cur)
  await ends(cur, 'done', 'See the page.')
  return { r, pull: r.item(2), sha: tipOf(r.full, r.item(2).head) }
}
/** Minutes passing, the server's two minute ticks among them. */
async function wait(minutes) {
  for (let i = 0; i < minutes; i += 2) {
    later(2 * MINUTE)
    await pr.prBuildsTick()
    await build.tick()
    await idle()
  }
}

test('only gitleaks passed: the head waits, and is reviewed once the job has passed that commit', async () => {
  const { r, sha } = await built()
  assert.equal(await running(), null, 'nothing started yet is no pass')
  await wait(2)
  assert.deepEqual(j.starts, [sha])
  assert.equal(await running(), null)
  const other = 'e'.repeat(40)
  j.builds = [{ number: 7, sha: other, result: 'SUCCESS' }]
  await wait(2)
  assert.equal(await running(), null, 'a pass of another commit is none')
  runs()
  await wait(2)
  assert.equal(await running(), null)
  j.builds[0].result = 'SUCCESS'
  await wait(2)
  assert.equal((await running())?.kind, 'review')
  assert.deepEqual(r.item(1).labels, ['agent:review'])
  assert.deepEqual(j.starts, [sha], 'started once')
})

test('twenty minutes queued is not stuck; two hours in all is, and the owner\'s word does not skip the job', async () => {
  const { r, pull, sha } = await built()
  await wait(20)
  assert.deepEqual(r.item(1).labels, ['agent:review'])
  runs()
  await wait(90)
  assert.deepEqual(r.item(1).labels, ['agent:review'])
  await wait(14)
  assert.deepEqual(r.item(1).labels, ['agent:stuck'])
  const said = pull.comments.at(-1).body
  assert.match(said, /not over after 2 hours in the queue and running\. Still waited for:\n\n> Jenkins apps\/example-pr \(#1 is running\)/)
  assert.ok(said.includes(`run \`${JOB}\` on Jenkins with \`HEAD\` \`${sha}\``), said)
  assert.doesNotMatch(said, /without waiting/)
  assert.deepEqual(sent.map((e) => e.verdict), ['stuck'])
  label(r.item(1), 'agent:stuck', 'me', false)
  label(r.item(1), 'agent:review', 'me')
  await look(r)
  await wait(4)
  assert.equal(await running(), null)
  assert.deepEqual(r.item(1).labels, ['agent:review'], 'its two hours start again')
  j.builds[0].result = 'SUCCESS'
  await wait(2)
  assert.equal((await running())?.kind, 'review')
})

test('one stopped on Jenkins is no verdict: the owner is told after the usual wait, and a run by hand counts', async () => {
  const { r, pull, sha } = await built()
  await wait(2)
  runs('ABORTED')
  await wait(18)
  assert.deepEqual([r.item(1).labels, j.starts.length], [['agent:stuck'], 1])
  assert.match(pull.comments.at(-1).body, /15 minutes after the push .*> Jenkins apps\/example-pr \(#1 ended ABORTED\)/s)
  j.builds.unshift({ number: 2, sha, result: 'SUCCESS' })
  assert.equal((await pr.prBuildOf(JOB, sha)).verdict, 'success')
})

test('a fail starts a fix run with what failed, and the new head is built in its turn', async () => {
  const { r } = await built()
  await wait(2)
  runs('FAILURE')
  await wait(2)
  const cur = await running()
  assert.equal(cur?.kind, 'red')
  const { prepared } = await import('./lane/harness.mjs')
  const ws = await prepared(cur.workspaceId)
  assert.match(ws.prompt, /its checks failed.*Jenkins apps\/example-pr #1.*expected 1, got 2/s)
  await ends(cur, 'needs-you', 'x')
  git(r.dir, 'switch', '-q', r.item(2).head)
  commit(r.dir, { 'server/more.mjs': 'export default 2\n' })
  git(r.dir, 'switch', '-q', 'main')
  await pr.prBuildsTick()
  assert.deepEqual(j.starts.at(-1), tipOf(r.full, r.item(2).head))
  assert.equal(j.starts.length, 2)
})

test('a restart starts no second build, with its file or without', async () => {
  const { sha } = await built()
  await pr.prBuildsTick()
  await Promise.all([pr.prBuildsTick(), pr.prBuildsTick()])
  pr.forgetPrBuilds()
  await pr.prBuildsTick()
  fs.rmSync(path.join(tmp, 'data', 'pr-builds.json'))
  pr.forgetPrBuilds()
  await pr.prBuildsTick()
  runs('SUCCESS')
  fs.rmSync(path.join(tmp, 'data', 'pr-builds.json'))
  pr.forgetPrBuilds()
  await pr.prBuildsTick()
  assert.deepEqual(j.starts, [sha])
  // And what Jenkins has dropped is remembered.
  await pr.prBuildOf(JOB, sha)
  j.builds = []
  pr.forgetPrBuilds()
  assert.equal((await pr.prBuildOf(JOB, sha)).verdict, 'success')
})

test('never for a fork, nor by a job that takes no HEAD, which is said', async () => {
  const { r, sha } = await built()
  j.params = []
  await pr.prBuildsTick()
  assert.deepEqual(j.starts, [])
  assert.match((await pr.prBuildOf(JOB, sha)).why, /could not be started: apps\/example-pr takes no parameter HEAD/)
  j.params = ['HEAD']
  const refusal = await pr.prBuildRefusal({ prJob: JOB }, { number: 9, fork: true, headSha: sha })
  assert.match(refusal, /^#9 was not merged: it comes from a fork/)
  const plain = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const res = await plain(url, init)
    if (!/\/pulls$/.test(new URL(url).pathname)) return res
    return new Response(JSON.stringify((await res.json()).map((p) => ({ ...p, head: { ...p.head, repo: { full_name: 'stranger/x' } } }))))
  }
  await pr.prBuildsTick()
  globalThis.fetch = plain
  assert.deepEqual(j.starts, [])
  await pr.prBuildsTick()
  assert.deepEqual(j.starts, [sha])
  assert.ok(r)
})

test('Jenkins away is neither a pass nor a fail; with no job named nothing of it is asked', async () => {
  const { r, pull, sha } = await built()
  const about = { url: `https://github.com/${r.full}.git`, sha, branch: pull.head, base: 'main' }
  j.down = true
  const recipe = await c.repoById(r.id)
  assert.equal((await checksOf(recipe, { ...about, alone: true })).state, 'unread')
  assert.match(await pr.prBuildRefusal(recipe, { number: 2, headSha: sha }), /could not read whether its head/)
  assert.deepEqual(await checksOf({ ...recipe, prJob: '' }, about), { state: 'green', why: '', failed: [] })
  assert.equal(await pr.prBuildRefusal({ ...recipe, prJob: '' }, { number: 2, headSha: sha }), '')
  await c.saveRepo({ ...recipe, prJob: '' })
  j.down = false
  add(r.full, { title: 'x', pull: true, head: 'main', base: 'main' })
  await pr.prBuildsTick()
  assert.deepEqual(j.starts, [])
})
