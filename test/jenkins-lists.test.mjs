// Which repo's list a Jenkins job is on (integrations-ci-lists.md), through the real catalogue and
// levels store against a Jenkins faked at the fetch seam: a job goes on the repo it builds and off
// the one that only holds its Jenkinsfile; what the owner set by hand is asked, once; a yes, a no.
import { test, mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-jenkins-lists-')))
process.env.HOME = tmp
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())

const told = []
let notifyAnswer = { ok: true }
const realNotify = await import('../server/notify/index.mjs')
mock.module('../server/notify/index.mjs', { namedExports: { ...realNotify, notify: async (e) => (told.push(e), notifyAnswer) } })
const { saveIntegration, forgetJenkinsJobIndex, jenkinsJobIndex } = await import('../server/integrations.mjs')
const { answerMove, handAfter, settleAfter, settleLists } = await import('../server/jenkins-lists.ts')
const { JENKINS_JOB_TOOLS: TOOLS } = await import('../server/jenkins-jobs.mjs')
const { followLevel, levelRows } = await import('../server/jenkins-levels.ts')
const { followInCatalogue } = await import('../server/jenkins-job-names.ts')
const { jobXml } = await import('../server/jenkins-job-xml.ts')
const { repoById, saveRepo } = await import('../server/workspaces/catalogue.mjs')
const { rowHtml } = await import('../src/ui/settings/jenkins-levels.ts')

const LAB = 'https://github.com/example/lab.git'
const APP = 'https://github.com/example/app.git'
let jobs = {}
/** Jobs whose config Jenkins will not give. */
let hidden = new Set()
const realFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  const u = new URL(String(url))
  if (u.pathname === '/api/json') return new Response(JSON.stringify({ jobs: Object.entries(jobs).map(([name, urls]) => ({ _class: 'org.jenkinsci.plugins.workflow.job.WorkflowJob', name, lastBuild: { actions: urls.map((r) => ({ remoteUrls: [r] })) } })) }))
  const name = decodeURIComponent(u.pathname.split('/')[2])
  if (hidden.has(name)) return new Response('', { status: 403 })
  return new Response(jobXml({ url: LAB, credential: 'c', branch: 'main', script: `jobs/${name}/Jenkinsfile`, description: 'x' }))
}
after(() => {
  globalThis.fetch = realFetch
  fs.rmSync(tmp, { recursive: true, force: true })
})
await saveIntegration('jenkins', { url: 'http://jenkins.test/', user: 'outpost', token: 'jenkins-api-token-0123456789', checkoutCredential: 'c' })

const lists = async () => [(await repoById('lab')).jenkinsJobs || [], (await repoById('app')).jenkinsJobs || []]
const pass = async () => {
  forgetJenkinsJobIndex()
  await settleLists(await jenkinsJobIndex())
}
const setup = async (lab, app = {}) => {
  await saveRepo({ id: 'lab', name: 'lab', url: LAB, jenkinsHand: [], ...lab })
  await saveRepo({ id: 'app', name: 'app', url: APP, jenkinsHand: [], ...app })
}
const waits = async () => Object.fromEntries((await levelRows()).jobs.filter((j) => j.move.length).map((j) => [j.name, j.move]))
const MOVES = [{ id: 'app', name: 'app', on: true }, { id: 'lab', name: 'lab', on: false }]

beforeEach(() => {
  fs.rmSync(path.join(tmp, 'data', 'jenkins-levels.json'), { force: true })
  jobs = {}
  hidden = new Set()
  told.length = 0
  notifyAnswer = { ok: true }
})

test('a job that builds another repo moves to that repo; one that builds the jobs repo stays', async () => {
  await setup({ jenkinsJobs: ['deploy', 'own'] })
  jobs = { deploy: [LAB, APP], own: [LAB] }
  await pass()
  assert.deepEqual(await lists(), [['own'], ['deploy']])
  assert.deepEqual(told, [{ event: 'jenkins-lists', jobs: [{ job: 'deploy', moves: MOVES }] }])
  await pass()
  assert.equal(told.length, 1)
})

test('a build of the job settles that job alone', async () => {
  await setup({ jenkinsJobs: ['a', 'b'] })
  jobs = { a: [LAB, APP], b: [LAB, APP] }
  await settleAfter('a')
  assert.deepEqual(await lists(), [['b'], ['a']])
})

test('a build that stopped before the project, or a config not readable, moves nothing', async () => {
  await setup({}, { jenkinsJobs: ['deploy'] })
  jobs = { deploy: [LAB] }
  await pass()
  assert.deepEqual(await lists(), [[], ['deploy']])
  await setup({ jenkinsJobs: ['deploy'] })
  jobs = { deploy: [LAB, APP] }
  hidden.add('deploy')
  await pass()
  assert.deepEqual(await lists(), [['deploy'], []])
  assert.deepEqual(told, [])
})

test('the list a custom push starts its job from keeps it', async () => {
  await setup({ jenkinsJobs: ['deploy'], push: 'custom', pushCustom: { sentence: 's', steps: [{ kind: 'jenkins', job: 'deploy', params: {} }] } })
  jobs = { deploy: [LAB, APP] }
  await pass()
  assert.deepEqual(await lists(), [['deploy'], ['deploy']])
})

test('lists from before this are taken as the owner’s: asked, not changed; a job made since moves by itself', async () => {
  await setup({ jenkinsJobs: ['deploy'], jenkinsHand: undefined }, { jenkinsHand: undefined })
  jobs = { deploy: [LAB, APP] }
  await pass()
  assert.deepEqual(await lists(), [['deploy'], []])
  assert.deepEqual(await waits(), { deploy: MOVES })
  await saveRepo({ ...(await repoById('lab')), jenkinsJobs: ['deploy', 'later'] })
  jobs.later = [LAB, APP]
  await pass()
  assert.deepEqual(await lists(), [['deploy'], ['later']])
  assert.deepEqual(told.map((e) => e.event), ['jenkins-lists-confirm', 'jenkins-lists'])
})

test('a hand change is asked once, sent again only when the message did not go; yes applies it and ends the hand mark', async () => {
  await setup({}, { jenkinsHand: ['deploy'] })
  jobs = { deploy: [LAB, APP] }
  notifyAnswer = { ok: false, error: 'x' }
  await pass()
  notifyAnswer = { ok: true }
  await pass()
  await pass()
  assert.deepEqual(told.map((e) => e.event), ['jenkins-lists-confirm', 'jenkins-lists-confirm'])
  const moves = (await waits()).deploy
  assert.deepEqual(moves, [MOVES[0]])
  await assert.rejects(answerMove({ job: 'deploy', move: 'yes', moves: MOVES }), /not what waits/)
  await answerMove({ job: 'deploy', move: 'yes', moves })
  assert.deepEqual([await lists(), (await repoById('app')).jenkinsHand, await waits()], [[[], ['deploy']], [], {}])
})

test('a no leaves the lists and is not asked again, until something else is proposed', async () => {
  await setup({ jenkinsJobs: ['deploy'], jenkinsHand: ['deploy'] })
  jobs = { deploy: [LAB, APP] }
  await pass()
  await answerMove({ job: 'deploy', move: 'no', moves: MOVES })
  await pass()
  assert.deepEqual([await lists(), await waits(), told.length], [[['deploy'], []], {}, 1])
  await saveRepo({ ...(await repoById('app')), jenkinsJobs: ['deploy'] })
  await pass()
  assert.deepEqual(await waits(), { deploy: [MOVES[1]] })
})

test('a chat’s relist says what each job’s change is and applies it after the yes; one with none waiting is said', async () => {
  await setup({ jenkinsJobs: ['deploy', 'own'], jenkinsHand: ['deploy'] })
  jobs = { deploy: [LAB, APP], own: [LAB] }
  const tool = TOOLS.jenkins_job_change
  const args = { summary: 'lists', changes: [{ do: 'relist', job: 'deploy' }, { do: 'relist', job: 'own' }] }
  const plan = await tool.plan(args)
  assert.deepEqual(plan.card.files, ["deploy: put on app's jobs, taken off lab's, by what its builds check out", 'own: no change of its lists waits: nothing to do'])
  assert.match(plan.question, /^In the repos' Jenkins jobs in Settings › Repos: lists — 2 changes/)
  assert.deepEqual(await lists(), [['deploy', 'own'], []], 'nothing before the yes')
  assert.match(await tool.run(args, {}, { plan }), /1\. Relist deploy: put on app's jobs, taken off lab's\n2\. Relist own: no change/)
  assert.deepEqual([await lists(), (await repoById('lab')).jenkinsHand, await waits()], [[['own'], ['deploy']], [], {}])
  await assert.rejects(tool.plan({ summary: 'x', changes: [{ do: 'relist', job: 'nope' }] }), /Jenkins has no job nope/)
})

test('what the owner changes on the page is theirs, either way; the rest is not', () => {
  assert.deepEqual(handAfter({ jenkinsJobs: ['a', 'b'], jenkinsHand: ['z'] }, ['B', '/c/']), ['z', 'c', 'a'])
  assert.deepEqual(handAfter({ jenkinsJobs: ['a'], jenkinsHand: [] }, undefined), [])
  assert.equal(handAfter({ jenkinsJobs: ['a'] }, ['b']), undefined)
  assert.equal(handAfter(null, ['b']), undefined)
})

test('a rename carries the hand mark and what waits; a delete drops them', async () => {
  await setup({ jenkinsJobs: ['deploy'], jenkinsHand: ['deploy'] })
  jobs = { deploy: [LAB, APP] }
  await pass()
  await followInCatalogue('deploy', 'ship')
  await followLevel('deploy', 'ship')
  jobs = { ship: [LAB, APP] }
  forgetJenkinsJobIndex()
  assert.deepEqual([(await repoById('lab')).jenkinsHand, await waits()], [['ship'], { ship: MOVES }])
  await followInCatalogue('ship', null)
  assert.deepEqual((await repoById('lab')).jenkinsHand, [])
})

test('the row says what would change, escaped, with both answers', () => {
  const html = rowHtml({ name: 'a', level: 'ask', set: false, what: '', says: '', waiting: '', runs: '', canDecline: false, print: 'p', why: '', note: '', move: [{ id: 'x', name: '<img>', on: true }, { id: 'y', name: 'lab', on: false }] })
  assert.match(html, /put it on &lt;img&gt;(&#39;|')s jobs and take it off lab/)
  assert.match(html, /data-level="move-yes"[\s\S]*data-level="move-no"/)
})
