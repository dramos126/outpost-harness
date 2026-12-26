// Jobs in a Jenkins folder, as hearing back from Jenkins sees them (integrations-ci.md, *A failure
// no chat owns can start one* and *Hearing back from Jenkins*): a failure chat is kept per job,
// less a multibranch job's branch, so two jobs in one folder never share one; a store keyed the old
// way, by folder, still reaches the chat it started; and the poller never looks for a pushed commit
// under `<folder>/<branch>`. Jenkins's index, the catalogue and the chats are faked; nothing calls
// a Jenkins.
import { test, mock, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-jenkins-results-'))
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_CONFIG = path.join(tmp, 'config')
process.env.OUTPOST_SECRETS = path.join(tmp, 'secrets')
process.env.OUTPOST_WORKSPACES = path.join(tmp, 'workspaces')
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const STORE = path.join(process.env.OUTPOST_DATA, 'jenkins-builds.json')
// A store from before jobs in a folder were told apart: its failure chat is keyed by the folder.
fs.writeFileSync(STORE, JSON.stringify({ version: 1, watches: [], results: [], announced: {}, failureChats: { 'web\u0000hostlab': { workspaceId: 'wsOld', at: 1, build: 'hostlab/firewall-old#3' } } }))

const INDEX = [
  { name: 'hostlab', kind: 'folder', branches: [], repos: [] },
  { name: 'hostlab/firewall-read', kind: 'job', branches: [], repos: [] },
  { name: 'hostlab/firewall-sync', kind: 'job', branches: [], repos: [] },
  { name: 'hostlab/firewall-old', kind: 'job', branches: [], repos: [] },
  { name: 'docs-site', kind: 'multibranch', branches: ['main', 'dev'], repos: [] },
  { name: 'nightly', kind: 'job', branches: [], repos: [] },
  { name: 'api', kind: 'multibranch', branches: ['main', 'dev'], repos: [] },
  { name: 'site2', kind: 'multibranch', branches: ['main'], repos: [] },
]
/** While true, a fresh read of the index rejects; `lastIndex` is the last read that did not. */
let indexFails = false
let lastIndex = INDEX
const REPOS = [
  {
    id: 'web',
    name: 'web',
    url: 'https://github.com/example/web.git',
    // `hostlab` was saved before a folder was refused on the list.
    jenkinsJobs: ['hostlab', 'docs-site', 'nightly'],
    jenkinsFailureChats: ['hostlab/firewall-read', 'hostlab/firewall-sync', 'hostlab/firewall-old', 'docs-site', 'api', 'site2', 'late'],
  },
  // Its failure-chat list names the folder, from before a folder was refused: it covers no job in it.
  { id: 'ops', name: 'ops', url: 'https://github.com/example/ops.git', jenkinsJobs: [], jenkinsFailureChats: ['hostlab'] },
]

const lookedFor = []
const integrations = await import('../server/integrations.mjs')
mock.module('../server/integrations.mjs', {
  namedExports: {
    ...integrations,
    jenkinsJobIndex: async () => {
      if (indexFails) throw new Error('Jenkins 502: Bad Gateway')
      return INDEX
    },
    lastJenkinsJobIndex: () => lastIndex,
    jenkinsBuildOfCommit: async (job) => (lookedFor.push(job), job === 'nightly' ? 7 : 0),
    jenkinsBuildResult: async (job, number) => ({ job, number, result: 'SUCCESS', building: false, url: '', failed: [] }),
  },
})
const catalogue = await import('../server/workspaces/catalogue.mjs')
mock.module('../server/workspaces/catalogue.mjs', { namedExports: { ...catalogue, listRepos: async () => REPOS, repoById: async (id) => REPOS.find((r) => r.id === id) || null } })
const notify = await import('../server/notify/index.mjs')
/** What Discord was sent. */
const notified = []
mock.module('../server/notify/index.mjs', { namedExports: { ...notify, notify: async (e) => (notified.push(e), {}) } })
const datasets = await import('../server/workspaces/datasets.mjs')
mock.module('../server/workspaces/datasets.mjs', { namedExports: { ...datasets, refreshOnBuild: async () => {} } })

/** Every chat there is, each with one session; `told` the ones a failure was sent to. */
const chats = ['wsOld']
const told = []
const structured = await import('../server/launchers/structured.mjs')
mock.module('../server/launchers/structured.mjs', {
  namedExports: {
    ...structured,
    allRecords: async () => chats.map((id, i) => ({ id, workspaceId: id, startedAt: i })),
    sendPrompt: async (rec) => (told.push(rec.workspaceId), { ok: true }),
  },
})

const { configureJenkins, deployOf, recordResult, watchCommit, poll } = await import('../server/jenkins-results.mjs')
configureJenkins({
  startChat: async () => {
    const id = `ws${chats.length}`
    chats.push(id)
    return { id }
  },
  workspaces: async () => chats.map((id) => ({ id, status: 'ready' })),
})

const fail = async (job, number) => (await recordResult({ job, number, result: 'FAILURE' })).started.map(({ how, workspaceId, repo }) => `${how} ${workspaceId || repo}`)

test('two jobs in one folder each get a failure chat; a multibranch job’s branches share one', async () => {
  assert.deepEqual(await fail('hostlab/firewall-read', 1), ['started ws1'])
  assert.deepEqual(await fail('hostlab/firewall-sync', 1), ['started ws2'])
  assert.deepEqual(await fail('hostlab/firewall-read', 2), ['told ws1'])
  assert.deepEqual(await fail('docs-site/main', 4), ['started ws3'])
  assert.deepEqual(await fail('docs-site/dev', 5), ['told ws3'])
  const keys = Object.keys(JSON.parse(fs.readFileSync(STORE, 'utf8')).failureChats)
  assert.deepEqual(keys.sort(), ['web\u0000docs-site', 'web\u0000hostlab', 'web\u0000hostlab/firewall-read', 'web\u0000hostlab/firewall-sync'])
})

test('a failure chat kept under its folder’s key still hears its own job, and no other', async () => {
  assert.deepEqual(await fail('hostlab/firewall-old', 4), ['told wsOld'])
  assert.ok(!told.slice(0, -1).includes('wsOld'), 'the other jobs in hostlab/ were not sent to the old chat')
})

test('a folder on a failure-chat list starts no chat for a job in it', async () => {
  assert.deepEqual(await fail('hostlab/made-later', 1), [])
})

test('a multibranch branch’s failure starts a chat while the index read fails: by the last good index, or by the multibranch jobs the store remembers', async () => {
  indexFails = true
  try {
    // (a) An earlier read said `api` is a multibranch job: the chat is `api`'s, shared by its branches.
    const [started] = await fail('api/main', 1)
    assert.match(started, /^started ws\d+$/)
    assert.deepEqual(await fail('api/dev', 2), [`told ${started.split(' ')[1]}`])
    // (b) No read since the start: the store remembers `site2` as a multibranch job from the last one.
    lastIndex = null
    assert.match((await fail('site2/main', 3)).join(), /^started ws\d+$/)
    const store = JSON.parse(fs.readFileSync(STORE, 'utf8'))
    assert.ok(store.multibranch.includes('site2'))
    const keys = Object.keys(store.failureChats)
    assert.ok(keys.includes('web\u0000api') && keys.includes('web\u0000site2'), keys.join(', '))
  } finally {
    indexFails = false
    lastIndex = INDEX
  }
})

// From the review: with no index read since the start, a name covered anything under it, so a
// folder left on a failure-chat list (`ops`'s `hostlab`) started a chat for every job in it.
test('with no index read, a folder on a failure-chat list starts no chat for a job in it', async () => {
  indexFails = true
  lastIndex = null
  try {
    // Held for `ops` (its list names `hostlab`), not a chat: whether that is a folder waits for a list.
    assert.deepEqual(await fail('hostlab/made-while-down', 1), ['held ops'])
    // A job named on a list is still its own (and held for `ops` as well, until a list says).
    assert.match((await fail('hostlab/firewall-sync', 9)).join(), /^told ws\d+,held ops$/)
  } finally {
    indexFails = false
    lastIndex = INDEX
  }
})

test('the poller looks for a pushed commit under a job and a multibranch job’s branch, never under a folder', async () => {
  await watchCommit({ workspaceId: 'wsPush', repoId: 'web', repoName: 'web', commit: 'abcdef1234567', branch: 'main', branches: ['main'] })
  await poll()
  assert.deepEqual(lookedFor, ['docs-site/main', 'nightly'])
})

// Included regions keep most jobs on a list from building a given push, so a watch that hears
// nothing was looked for under every job each minute for six hours. Every minute for the first
// ten, then every ten minutes.
test('a pushed commit is looked for each minute for its first ten, then every ten minutes', async () => {
  const { jenkinsState } = await import('../server/jenkins-results.mjs')
  const w = await watchCommit({ workspaceId: 'wsLate', repoId: 'web', repoName: 'web', commit: 'fedcba9876543', branch: 'main', branches: ['main'] })
  const live = (await jenkinsState()).watches.find((x) => x.id === w.id)
  const minute = 60 * 1000
  const looked = async (age, last) => {
    live.at = Date.now() - age
    live.polledAt = Date.now() - last
    lookedFor.length = 0
    await poll()
    return lookedFor.length > 0
  }
  assert.equal(await looked(5 * minute, 2 * minute), true, 'young: each minute')
  assert.equal(await looked(20 * minute, 2 * minute), false, 'past ten minutes: not two minutes on')
  assert.equal(await looked(20 * minute, 11 * minute), true, 'past ten minutes: ten minutes on')
})

// From the second review: with no list ever read, a failure of a branch of a multibranch job the
// store does not remember reached no chat and nothing else. It is held, Discord is told, and it
// is routed once a list can be read: to a chat for a multibranch job's branch, to none for a
// job in a folder.
test('a failure that cannot be routed without a job list is held, told to Discord, and routed once the list answers', async () => {
  indexFails = true
  lastIndex = null
  INDEX.push({ name: 'late', kind: 'multibranch', branches: ['main'], repos: [] })
  try {
    notified.length = 0
    assert.deepEqual(await fail('late/main', 1), ['held web'])
    assert.deepEqual(notified.map((e) => [e.job, e.label, e.held]), [['late/main', 'web', true]])
    indexFails = false
    await poll()
    const store = JSON.parse(fs.readFileSync(STORE, 'utf8'))
    assert.ok(store.failureChats['web\u0000late'], Object.keys(store.failureChats).join(', '))
    assert.ok(!Object.keys(store.failureChats).some((k) => k.startsWith('ops\u0000')), 'the folder on ops’s list started nothing')
    assert.deepEqual(store.held, [])
  } finally {
    indexFails = false
    lastIndex = INDEX
  }
})

test('a merge’s deploy is asked job by job: a multibranch job under the branch, a folder skipped, one passed not again', async () => {
  const commit = 'a1'.repeat(20)
  await recordResult({ job: 'docs-site/main', number: 40, result: 'FAILURE', commit })
  lookedFor.length = 0
  const got = await deployOf(REPOS[0], { jobs: ['hostlab', 'docs-site', 'nightly', 'hostlab/firewall-read'], commit, branch: 'main', since: Date.now(), passed: ['hostlab/firewall-read'] })
  assert.deepEqual(got.map((j) => [j.job, j.number, j.result]), [['docs-site/main', 40, 'FAILURE'], ['nightly', 7, 'SUCCESS']])
  assert.deepEqual(lookedFor, ['nightly'], 'what was posted is not asked for')
  await assert.rejects(deployOf(REPOS[0], { jobs: ['nightly'], commit: '', branch: 'main', since: 0 }), /no merge commit/)
})
