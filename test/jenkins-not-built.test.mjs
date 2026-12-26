// A push to a repo every job watches, as hearing back from Jenkins sees it (integrations-ci.md,
// *Hearing back from Jenkins*): a job that found nothing of its own in the push ends NOT_BUILT,
// which is no failure and no build of the push — it wakes nobody, answers no wait for the push's
// build, shows no row, and leaves the poller looking for the job that did build it. And
// `jenkins_wait` right after a push waits for the push's build, not an older one the chat started.
// Jenkins, the catalogue and the chats are faked; nothing calls a Jenkins.
import { test, mock, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-jenkins-not-built-'))
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_CONFIG = path.join(tmp, 'config')
process.env.OUTPOST_SECRETS = path.join(tmp, 'secrets')
process.env.OUTPOST_WORKSPACES = path.join(tmp, 'workspaces')
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const INDEX = [
  { name: 'hostlab', kind: 'folder', branches: [], repos: [] },
  { name: 'hostlab/a', kind: 'job', branches: [], repos: [] },
  { name: 'hostlab/b', kind: 'job', branches: [], repos: [] },
]
const REPOS = [
  { id: 'lab', name: 'hostlab', url: 'https://github.com/example/hostlab.git', jenkinsJobs: ['hostlab/a', 'hostlab/b'], jenkinsFailureChats: ['hostlab/a', 'hostlab/b'], jenkinsWake: 'failure' },
  { id: 'loud', name: 'loud', url: 'https://github.com/example/loud.git', jenkinsJobs: ['hostlab/a'], jenkinsWake: 'always' },
]

/** `job@commit` -> the build of that commit Jenkins has (0: none), and each build's result. */
const builds = new Map()
const results = new Map()
const lookedFor = []
/** The commits looked for, each time. */
const lookedAt = []
const integrations = await import('../server/integrations.mjs')
mock.module('../server/integrations.mjs', {
  namedExports: {
    ...integrations,
    jenkinsJobIndex: async () => INDEX,
    lastJenkinsJobIndex: () => INDEX,
    jenkinsBuildOfCommit: async (job, commit) => (lookedFor.push(job), lookedAt.push(commit), builds.get(`${job}@${commit}`) || 0),
    jenkinsBuildResult: async (job, number) => ({ job, number, result: results.get(`${job}#${number}`) || null, building: false, url: '', failed: [] }),
  },
})
const catalogue = await import('../server/workspaces/catalogue.mjs')
mock.module('../server/workspaces/catalogue.mjs', { namedExports: { ...catalogue, listRepos: async () => REPOS, repoById: async (id) => REPOS.find((r) => r.id === id) || null } })
const notified = []
const notify = await import('../server/notify/index.mjs')
mock.module('../server/notify/index.mjs', { namedExports: { ...notify, notify: async (e) => (notified.push(e), {}) } })
// No mirror: a build containing a push is never asked of git, and nothing is cloned.
const gitMod = await import('../server/workspaces/git.mjs')
/** `ancestor>commit` pairs the fake mirror has: a build of `commit` contains the push of `ancestor`. */
const ancestry = new Set()
const fakeGit = async (args) => {
  if (args[0] === 'cat-file') return ''
  if (args[0] === 'merge-base' && ancestry.has(`${args[2]}>${args[3]}`)) return ''
  throw new Error('no mirror here')
}
mock.module('../server/workspaces/git.mjs', { namedExports: { ...gitMod, ensureMirror: async () => {}, git: fakeGit } })
const datasets = await import('../server/workspaces/datasets.mjs')
mock.module('../server/workspaces/datasets.mjs', { namedExports: { ...datasets, refreshOnBuild: async () => {} } })

/** What each chat was sent: every wake is a line here. */
const sent = []
const structured = await import('../server/launchers/structured.mjs')
mock.module('../server/launchers/structured.mjs', {
  namedExports: {
    ...structured,
    allRecords: async () => ['ws1', 'ws2', 'ws3', 'ws4', 'ws5', 'ws6', 'ws7', 'ws8', 'ws9', 'ws10', 'ws11'].map((id, i) => ({ id, workspaceId: id, startedAt: i })),
    sendPrompt: async (rec, text) => (sent.push(`${rec.workspaceId}: ${text}`), { ok: true }),
  },
})

const jr = await import('../server/jenkins-results.mjs')
const { recordResult, watchCommit, watchBuild, poll, buildsFor, waitFor, describeResult } = jr
const started = []
jr.configureJenkins({ startChat: async (spec) => (started.push(spec), { id: 'wsFail' }), workspaces: async () => [] })

const push = (workspaceId, commit, repoId = 'lab') => watchCommit({ workspaceId, repoId, repoName: repoId, commit, branch: 'main', branches: ['main'] })
/** Lets a wait put itself in place before a result arrives. */
const tick = () => new Promise((r) => setTimeout(r, 20))

test('a NOT_BUILT for a push wakes nobody, under failure and always alike, starts no failure chat and sends Discord nothing', async () => {
  await push('ws1', 'aaaaaaa1111111')
  await push('ws2', 'bbbbbbb2222222', 'loud')
  const r1 = await recordResult({ job: 'hostlab/a', number: 4, result: 'NOT_BUILT', commit: 'aaaaaaa1111111' })
  const r2 = await recordResult({ job: 'hostlab/a', number: 5, result: 'NOT_BUILT', commit: 'bbbbbbb2222222' })
  assert.deepEqual([...r1.delivered, ...r2.delivered].map((d) => d.to), ['none', 'none'])
  assert.deepEqual(sent, [])
  assert.deepEqual(started, [])
  assert.deepEqual(notified, [])
  assert.equal(describeResult({ job: 'hostlab/a', number: 4, result: 'NOT_BUILT', failed: ['Checkout'] }), 'hostlab/a #4 NOT_BUILT (the job found nothing of its own to build)')
  // ABORTED and FAILURE are as they were: the push's chat is woken.
  await recordResult({ job: 'hostlab/b', number: 9, result: 'FAILURE', commit: 'aaaaaaa1111111' })
  assert.equal(sent.length, 1)
  assert.match(sent[0], /^ws1: <outpost-note tone="failure">Jenkins: hostlab\/b #9 FAILURE/)
})

test('a push that heard only NOT_BUILTs still shows as waiting, with no NOT_BUILT row', async () => {
  await push('ws3', 'ccccccc3333333')
  await recordResult({ job: 'hostlab/a', number: 6, result: 'NOT_BUILT', commit: 'ccccccc3333333' })
  const rows = await buildsFor('ws3')
  assert.deepEqual(rows.map((b) => b.result), ['WAITING'])
})

test('the poller keeps looking for the push’s build after a NOT_BUILT of another job', async () => {
  await push('ws4', 'ddddddd4444444')
  await recordResult({ job: 'hostlab/a', number: 7, result: 'NOT_BUILT', commit: 'ddddddd4444444' })
  builds.set('hostlab/b@ddddddd4444444', 3)
  results.set('hostlab/b#3', 'SUCCESS')
  await poll()
  assert.ok(lookedFor.includes('hostlab/b'), `looked under ${lookedFor.join(', ') || 'nothing'}`)
  assert.deepEqual((await buildsFor('ws4')).map((b) => `${b.job}#${b.number} ${b.result}`), ['hostlab/b#3 SUCCESS'])
})

test('jenkins_wait with a job and number right after a push waits for that build, rather than finding nothing', async () => {
  await push('ws5', 'eeeeeee5555555')
  const waiting = waitFor('ws5', { job: 'hostlab/b', number: 2 }, 2000)
  await tick()
  await recordResult({ job: 'hostlab/b', number: 2, result: 'SUCCESS', commit: 'eeeeeee5555555' })
  const r = await waiting
  assert.equal(r.error, undefined)
  assert.equal(r.result?.number, 2)
})

test('jenkins_wait with a job, after a build by hand and then a push, waits for the push’s build, past another job’s NOT_BUILT', async () => {
  const w = await watchBuild({ workspaceId: 'ws6', repoId: 'lab', repoName: 'lab', job: 'hostlab/a', number: 6 })
  await recordResult({ job: 'hostlab/a', number: 6, result: 'SUCCESS' })
  assert.ok(w.done)
  await tick()
  await push('ws6', 'fffffff6666666')
  const waiting = waitFor('ws6', { job: 'hostlab/a' }, 2000)
  await tick()
  await recordResult({ job: 'hostlab/b', number: 11, result: 'NOT_BUILT', commit: 'fffffff6666666' })
  await recordResult({ job: 'hostlab/a', number: 8, result: 'SUCCESS', commit: 'fffffff6666666' })
  const r = await waiting
  assert.equal(r.result?.number, 8)
  assert.ok(!sent.some((s) => s.startsWith('ws6:')), 'the wait took it; nobody was woken')
})

test('jenkins_wait on a push is not answered by a NOT_BUILT, and a wait that hears no build says one may never come', async () => {
  await push('ws7', '0000000777777a')
  const waiting = waitFor('ws7', {}, 150)
  await tick()
  await recordResult({ job: 'hostlab/a', number: 12, result: 'NOT_BUILT', commit: '0000000777777a' })
  const r = await waiting
  assert.equal(r.result, null)
  const text = jr.waitAnswer(r, {})
  assert.match(text, /hostlab\/a #12 found nothing of its own in it \(NOT_BUILT\)/)
  assert.match(text, /none may come/)
  // Asked for that job by name, the NOT_BUILT is its answer, said plainly.
  assert.equal(jr.waitAnswer(await waitFor('ws7', { job: 'hostlab/a' }, 50), { job: 'hostlab/a' }), 'hostlab/a #12 NOT_BUILT (the job found nothing of its own to build)')
})

test('a NOT_BUILT build is a grey "not built" on the Workspace Build line, as ABORTED is grey; a failure stays red', async () => {
  const { buildLook } = await import('../src/ui/workspace.js')
  assert.deepEqual(buildLook('NOT_BUILT'), { tone: 'off', word: 'not built' })
  assert.deepEqual(buildLook('ABORTED'), { tone: 'off', word: 'aborted' })
  assert.deepEqual(buildLook('FAILURE'), { tone: 'bad', word: 'failure' })
  assert.deepEqual(buildLook('RUNNING'), { tone: 'warn', word: 'running' })
})

// From the second review. Most hostlab jobs do not post their results: the poller is how a push
// touching several jobs' folders is heard.
const liveWatch = async (workspaceId) => (await jr.jenkinsState()).watches.find((w) => w.workspaceId === workspaceId && !w.job)

test('NOT_BUILTs do not push real results out, and a push whose NOT_BUILT has left the list still hears its slow job', async () => {
  await push('ws8', '8888888aaaaaaa')
  await recordResult({ job: 'hostlab/a', number: 40, result: 'NOT_BUILT', commit: '8888888aaaaaaa' })
  // Seven pushes to fifteen jobs' worth of NOT_BUILTs, none of them this push's.
  for (let i = 0; i < 110; i++) await recordResult({ job: 'hostlab/z', number: 1000 + i, result: 'NOT_BUILT' })
  const { results: kept } = await jr.jenkinsState()
  assert.ok(kept.some((r) => r.job === 'hostlab/b' && r.number === 9), 'a real result from before is kept')
  builds.set('hostlab/b@8888888aaaaaaa', 41)
  results.set('hostlab/b#41', 'FAILURE')
  sent.length = 0
  await poll()
  assert.ok(await liveWatch('ws8'), 'the watch is still there')
  assert.ok(sent.some((s) => s.startsWith('ws8:') && s.includes('hostlab/b #41 FAILURE')), sent.join('\n'))
})

test('a push touching two jobs’ folders hears both: the slower one’s failure after the faster one’s success', async () => {
  await push('ws9', '9999999bbbbbbb')
  builds.set('hostlab/a@9999999bbbbbbb', 50)
  results.set('hostlab/a#50', 'SUCCESS')
  builds.set('hostlab/b@9999999bbbbbbb', 51) // still running: no result yet
  await poll()
  results.set('hostlab/b#51', 'FAILURE')
  ;(await liveWatch('ws9')).polledAt = 0
  sent.length = 0
  await poll()
  assert.ok(sent.some((s) => s.startsWith('ws9:') && s.includes('hostlab/b #51 FAILURE')), sent.join('\n') || 'nobody was woken')
})

test('jenkins_wait for a job the chat started and has not heard back on is not answered by a later push’s NOT_BUILT of it', async () => {
  await watchBuild({ workspaceId: 'ws10', repoId: 'lab', repoName: 'lab', job: 'hostlab/a', number: 60 })
  await tick()
  await push('ws10', 'aaaaaaa0000000')
  await recordResult({ job: 'hostlab/a', number: 61, result: 'NOT_BUILT', commit: 'aaaaaaa0000000' })
  const r = await waitFor('ws10', { job: 'hostlab/a' }, 50)
  assert.equal(r.watch.job, 'hostlab/a')
  assert.equal(r.result, null)
})

test('past ten minutes, a push a chat is waiting on is looked for each minute', async () => {
  await push('ws11', 'bbbbbbb1111111')
  const w = await liveWatch('ws11')
  w.at = Date.now() - 20 * 60 * 1000
  w.polledAt = Date.now() - 2 * 60 * 1000
  const waiting = waitFor('ws11', {}, 300)
  await tick()
  lookedAt.length = 0
  await poll()
  assert.ok(lookedAt.includes('bbbbbbb1111111'), 'looked for while the wait stands')
  await waiting
})

// From the third review: a push whose builds all ended NOT_BUILT stays open six hours, and a
// later push from elsewhere that failed was told to its chat as "includes your push" — and,
// taken, started no failure chat.
test('a build of a later commit answers a push only in its first ten minutes and while a job has not answered it', async () => {
  // Two hours on: the failure is nobody's here, so a failure chat starts.
  await push('ws12', 'ccccccc2222222')
  ;(await liveWatch('ws12')).at = Date.now() - 2 * 60 * 60 * 1000
  ancestry.add('ccccccc2222222>ddddddd3333333')
  sent.length = 0
  started.length = 0
  const late = await recordResult({ job: 'hostlab/b', number: 70, result: 'FAILURE', commit: 'ddddddd3333333' })
  assert.deepEqual(late.delivered, [])
  assert.ok(!sent.some((x) => x.startsWith('ws12:')), 'chat A was not woken')
  assert.equal(started.length, 1, 'a failure chat started')
  // Fresh, but every job on the list has answered with NOT_BUILT: settled.
  await push('ws13', 'eeeeeee4444444')
  await recordResult({ job: 'hostlab/a', number: 71, result: 'NOT_BUILT', commit: 'eeeeeee4444444' })
  await recordResult({ job: 'hostlab/b', number: 72, result: 'NOT_BUILT', commit: 'eeeeeee4444444' })
  ;(await liveWatch('ws13')).polledAt = 0
  await poll()
  ancestry.add('eeeeeee4444444>fffffff5555555')
  const settled = await recordResult({ job: 'hostlab/b', number: 73, result: 'FAILURE', commit: 'fffffff5555555' })
  assert.deepEqual(settled.delivered, [])
  // Fresh and unanswered: a build that contains it still answers it.
  await push('ws14', '1111111aaaaaaa')
  ancestry.add('1111111aaaaaaa>2222222bbbbbbb')
  const fresh = await recordResult({ job: 'hostlab/a', number: 74, result: 'SUCCESS', commit: '2222222bbbbbbb' })
  assert.deepEqual(fresh.delivered.map((d) => d.to), ['none'])
})
