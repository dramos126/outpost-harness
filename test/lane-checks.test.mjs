// Whether a pull request's head may be reviewed (docs/modules/lane-review.md, *Its checks*): green only
// when everything was read and passed, by GitHub and Jenkins together. Both are a stubbed fetch and a
// stubbed Jenkins; the reads and the decision are real.
import { test, mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-lane-checks-'))
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const URL_ = 'https://github.com/o/r.git'
const SHA = 'a'.repeat(40)
const TIP = 'b'.repeat(40)

const realApps = await import('../server/github-apps.mjs')
let refuse = null
mock.module('../server/github-apps.mjs', {
  namedExports: {
    ...realApps,
    githubAppAccess: async (which) => {
      if (refuse) throw refuse
      return { token: which, failed: async () => {} }
    },
  },
})
const real = await import('../server/integrations.mjs?real')
let jenkins
mock.module('../server/integrations.mjs', {
  namedExports: {
    ...real,
    jenkinsJobIndex: async () => jenkins.index,
    jenkinsBuildOfCommit: async (job) => jenkins.builds[job]?.number || 0,
    jenkinsBuildResult: async (job, number) => ({ job, number, result: jenkins.builds[job].result }),
    jenkinsBuildLog: async (job, number) => ({ job, number, sections: [{ stage: 'Test', text: 'expected 1, got 2' }], tail: '' }),
  },
})
const { checksOf, failureLog } = await import('../server/state/lane-checks.mjs')

const run = (name, conclusion = 'success', more = {}) => ({ name, status: conclusion ? 'completed' : 'in_progress', conclusion, ...more })
const status = (context, state = 'success', description = '') => ({ context, state, description })
const STANDARD = status('outpost/standard')
let gh
const asked = []
beforeEach(() => {
  gh = { runs: { [SHA]: [], [TIP]: [] }, statuses: { [SHA]: [STANDARD], [TIP]: [STANDARD] }, required: ['outpost/standard'], down: () => false }
  jenkins = { index: [], builds: {} }
  refuse = null
  asked.length = 0
})
globalThis.fetch = async (url, { headers }) => {
  const u = new URL(url)
  asked.push(headers.Authorization)
  const answer = (data, code = 200) => new Response(typeof data === 'string' ? data : JSON.stringify(data), { status: code })
  if (gh.down(u.pathname)) return answer({ message: 'Bad gateway' }, 502)
  const page = Number(u.searchParams.get('page') || 1) - 1
  const cut = (list) => list.slice(page * 100, page * 100 + 100)
  const [, sha, what] = /\/commits\/(\w+)\/(check-runs|status)$/.exec(u.pathname) || []
  if (what === 'check-runs') return answer({ check_runs: cut(gh.runs[sha]) })
  if (what === 'status') return answer({ statuses: cut(gh.statuses[sha]) })
  if (u.pathname.includes('/rules/branches/')) return answer([{ type: 'required_status_checks', parameters: { required_status_checks: gh.required.map((context) => ({ context })) } }])
  if (u.pathname.endsWith('/branches/main')) return answer({ commit: { sha: TIP }, protected: false })
  if (u.pathname.endsWith('/actions/runs')) return answer({ workflow_runs: [{ id: 5, name: 'check', head_branch: 'b', head_sha: SHA, status: 'completed', conclusion: 'failure' }] })
  if (u.pathname.endsWith('/actions/runs/5')) return answer({ id: 5, name: 'check', head_sha: SHA, status: 'completed', conclusion: 'failure' })
  if (u.pathname.endsWith('/jobs')) return answer({ jobs: [{ id: 9, name: 'test', status: 'completed', conclusion: 'failure', steps: [{ name: 'yarn test', conclusion: 'failure' }] }] })
  if (u.pathname.endsWith('/logs')) return answer('2026-01-01T00:00:00.0Z it broke\n2026-01-01T00:00:00.0Z ##[error]exit 1')
  throw new Error(`asked ${u.pathname}`)
}
const checks = (more = {}, repo = {}) => checksOf(repo, { url: URL_, sha: SHA, branch: 'outpost/x', base: 'main', ...more })

test('a repo with no CI at all is green at once, and all of it is read as the reviewer', async () => {
  assert.equal((await checks()).state, 'green')
  assert.deepEqual([...new Set(asked)], ['Bearer reviewer'])
})

test('no check yet where the base has some, or one the base requires, is waited for', async () => {
  gh.runs[TIP] = [run('scan')]
  assert.deepEqual(await checks(), { state: 'waiting', why: 'any check at all, as main has', failed: [] })
  assert.equal((await checks({ alone: true })).state, 'green', 'asked for by the owner after a silence')
  gh.required = ['outpost/standard', 'ci/build']
  gh.runs[SHA] = [run('scan')]
  assert.deepEqual(await checks(), { state: 'waiting', why: 'ci/build', failed: [] })
  gh.statuses[SHA].push(status('CI/build'))
  assert.equal((await checks()).state, 'green')
})

test('red once nothing is still to come; cancelled is no verdict', async () => {
  gh.runs[SHA] = [run('scan', 'failure', { output: { title: 'a secret' } }), run('test', null)]
  assert.deepEqual(await checks(), { state: 'waiting', why: 'test', failed: ['scan: a secret'] })
  gh.runs[SHA][1] = run('test', 'neutral')
  assert.deepEqual(await checks(), { state: 'red', why: 'scan: a secret', failed: ['scan: a secret'] })
  gh.runs[SHA][0] = run('scan', 'cancelled')
  assert.deepEqual(await checks(), { state: 'waiting', why: 'scan (cancelled)', failed: [] })
})

test('a failure past the first page is seen', async () => {
  gh.runs[SHA] = [...Array.from({ length: 100 }, (_, i) => run(`ok${i}`)), run('last', 'failure')]
  assert.equal((await checks()).state, 'red')
})

test('what cannot be read is never green: refused names the permission, silence says it is silence', async () => {
  refuse = Object.assign(new Error('outpost-reviewer lacks Checks (read) on o/r'), { githubApp: true })
  assert.deepEqual(await checks(), { state: 'refused', why: 'outpost-reviewer lacks Checks (read) on o/r', failed: [] })
  refuse = null
  for (const part of ['/check-runs', '/status', '/rules/branches/', '/branches/main']) {
    gh.down = (at) => at.includes(part)
    assert.equal((await checks()).state, 'unread', part)
  }
})

test('Jenkins counts too: a branch job not built yet is waited for, one that failed is red with its log', async () => {
  const repo = { jenkinsJobs: ['site', 'deploy'] }
  jenkins.index = [{ name: 'site', kind: 'multibranch' }, { name: 'deploy', kind: 'job' }]
  const job = 'site/outpost%2Fx'
  assert.deepEqual(await checks({}, repo), { state: 'waiting', why: `Jenkins ${job}`, failed: [] })
  jenkins.builds[job] = { number: 4, result: null }
  assert.equal((await checks({}, repo)).why, `Jenkins ${job} #4`)
  jenkins.builds[job].result = 'FAILURE'
  assert.deepEqual((await checks({}, repo)).failed, [`Jenkins ${job} #4`])
  const log = await failureLog(repo, { url: URL_, sha: SHA, branch: 'outpost/x' })
  assert.equal(log, `== check, job test, step yarn test\nit broke\n##[error]exit 1\n\n== Jenkins ${job} #4, stage Test\nexpected 1, got 2`)
  jenkins.builds[job].result = 'SUCCESS'
  assert.equal((await checks({}, repo)).state, 'green')
  gh.runs[TIP] = [run('scan')]
  assert.equal((await checks({}, repo)).state, 'waiting', 'Jenkins being first does not hide that GitHub has said nothing')
})
