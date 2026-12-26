// `jenkins_build_log` on a pipeline that catches its own error (integrations-ci.md, *Jenkins
// calls*): no stage is named from such a log, and what the job posted heads the end of it.
// Jenkins is faked at the fetch seam; the tool is called as a chat calls it.
//
// CAUGHT is a cut of a real log (2026-12-26, issue #109): a container run
// with `returnStatus: true`, `error(...)` inside `try/catch/finally`. From the failed test's line to
// the end it is as Jenkins printed it, every `[Pipeline]` line in place; the passing tests, stack
// trace and build output are cut, and the host, folder, job and commit replaced. The lines before that
// test, down from the first, were not copied: they are what the job's Jenkinsfile runs.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-jenkins-build-log-'))
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_CONFIG = path.join(tmp, 'config')
process.env.OUTPOST_SECRETS = path.join(tmp, 'secrets')
process.env.OUTPOST_SESSIONS = path.join(tmp, 'sessions')
process.env.OUTPOST_WORKSPACES = path.join(tmp, 'workspaces')
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })

const { saveIntegration, stagesOfLog } = await import('../server/integrations.mjs')
const { recordResult } = await import('../server/jenkins-results.mjs')
const { configureMcp, handleMcp, mintMcpToken } = await import('../server/mcp/index.mjs')

const CAUGHT = `[Pipeline] Start of Pipeline
[Pipeline] node
[Pipeline] {
[Pipeline] timeout
[Pipeline] {
[Pipeline] stage
[Pipeline] { (Check)
[Pipeline] sh
+ docker start -a example-pr-check
✖ this one fails on purpose (2.082679ms)
ℹ tests 1293
ℹ suites 2
ℹ pass 1291
ℹ fail 1
ℹ cancelled 0
ℹ skipped 1
ℹ todo 0
ℹ duration_ms 388435.026987

✖ failing tests:

test at test/zz-broken-on-purpose.test.mjs:5:1
✖ this one fails on purpose (2.082679ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

  1 !== 2

==== yarn test: FAILED (1)

==== yarn build
✓ built in 4.59s
==== yarn build: ok

FAILED CHECKS: yarn test
[Pipeline] sh
+ docker logs --tail 1 example-pr-check
[Pipeline] error
[Pipeline] }
[Pipeline] // stage
[Pipeline] }
[Pipeline] // timeout
[Pipeline] stage
[Pipeline] { (Clean up)
[Pipeline] sh
+ docker rm -f example-pr-install example-pr-check
+ docker rmi -f example-pr:installed
[Pipeline] dir
Running in /var/jenkins_home/workspace/example/outpost
[Pipeline] {
[Pipeline] deleteDir
[Pipeline] }
[Pipeline] // dir
[Pipeline] }
[Pipeline] // stage
[Pipeline] stage
[Pipeline] { (Tell Outpost)
[Pipeline] load
[Pipeline] { (jobs/shared/outpost.groovy)
[Pipeline] }
[Pipeline] // load
[Pipeline] writeFile
[Pipeline] withCredentials
Masking supported pattern matches of $OUTPOST_NOTIFY
[Pipeline] {
[Pipeline] sh
+ curl -fsS -m 10 --retry 5 --retry-connrefused --retry-delay 2 -H Authorization: Bearer **** -H Content-Type: application/json --data @outpost-result.json http://outpost.test/api/jenkins/notify
{"ok":true,"result":{"job":"apps/example","number":3,"result":"FAILURE","commit":"0000000000000000000000000000000000000000","branch":"","url":"https://jenkins.test/job/apps/job/example/3/","failed":["yarn test"]},"delivered":[{"watch":"00000000","to":"wait"}],"started":[]}
[Pipeline] }
[Pipeline] // withCredentials
[Pipeline] }
[Pipeline] // stage
[Pipeline] }
[Pipeline] // node
[Pipeline] End of Pipeline
ERROR: The checks failed: each one is repeated above.
Finished: FAILURE
`
/** A stage that says itself that it failed. */
const NAMED = CAUGHT.replace('FAILED CHECKS: yarn test', 'ERROR: script returned exit code 1')

/** Both again, from a build that printed a token, as one echoing its environment does. */
const TOKEN = `ghp_${'a1B2'.repeat(9)}`
const LEAKS_NAMED = NAMED.replace('FAILED CHECKS: yarn test', TOKEN)
const LEAKS = CAUGHT.replace('FAILED CHECKS: yarn test', TOKEN)

const logs = new Map([[3, CAUGHT], [4, CAUGHT], [5, NAMED], [6, LEAKS_NAMED], [7, LEAKS]])
const real = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const u = new URL(url)
  if (u.hostname !== 'jenkins.test') return real(url, init)
  const number = Number(/\/(\d+)\/(?:api\/json|consoleText)$/.exec(u.pathname)?.[1])
  if (u.pathname.endsWith('/consoleText')) return new Response(logs.get(number))
  return new Response(JSON.stringify({ number, result: 'FAILURE', building: false, url: '' }))
}
await saveIntegration('jenkins', { url: 'https://jenkins.test', user: 'outpost', token: 'jenkins-api-token' })

// No repo at all: any chat reads any job.
configureMcp({ roster: async () => ({ threads: [] }), routineContextFor: async () => ({ unattended: false, repos: [], model: '' }), jenkinsAccessFor: async () => ({ repos: [] }) })
const mcp = http.createServer(handleMcp)
await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
after(() => {
  mcp.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})
const token = await mintMcpToken('wsA', ['jenkins:read'])
async function buildLog(number, more = {}) {
  const res = await real(`http://127.0.0.1:${mcp.address().port}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'jenkins_build_log', arguments: { job: 'apps/example', number, ...more } } }),
  })
  return (await res.json()).result.content[0].text
}

test('a caught error fails no stage, and the clean-up that ran after it is not guessed', () => {
  assert.deepEqual(stagesOfLog(CAUGHT).failed, [])
})

test('what the job posted heads the end of a log that names no stage', async () => {
  await recordResult({ job: 'apps/example', number: 3, result: 'FAILURE', failed: ['yarn test'] })
  const text = await buildLog(3)
  assert.match(text, /^apps\/example #3 FAILURE — failed at yarn test\n/)
  assert.match(text, /── the end of the whole log; the job says it failed at yarn test ──\n/)
  assert.match(text, /ERROR: The checks failed: each one is repeated above\.\nFinished: FAILURE/)
})

test('with nothing posted, no stage is named', async () => {
  const text = await buildLog(4)
  assert.match(text, /^apps\/example #4 FAILURE\n/)
  assert.match(text, /── the end of the log ──\n/)
})

test('a stage the log names is kept over what the job posted', async () => {
  await recordResult({ job: 'apps/example', number: 5, result: 'FAILURE', failed: ['yarn test'] })
  const text = await buildLog(5)
  assert.match(text, /^apps\/example #5 FAILURE — failed at Check\n/)
  assert.match(text, /── Check ──\n/)
})

test('raw keeps the [Pipeline] lines, of the whole log and of a failed stage, and still hides a secret', async () => {
  const whole = await buildLog(7, { raw: true })
  assert.match(whole, /\[Pipeline\] \/\/ withCredentials\n/)
  assert.match(whole, /\[Pipeline\] End of Pipeline/)
  assert.doesNotMatch(whole, /a1B2a1B2/)
  const stage = await buildLog(6, { raw: true })
  assert.match(stage, /── Check ──\n\[Pipeline\] \{ \(Check\)\n\[Pipeline\] sh\n/)
  assert.doesNotMatch(stage, /a1B2a1B2/)
  assert.doesNotMatch(await buildLog(6), /\[Pipeline\]/, 'left out unless asked')
})

test('raw is held to the same number of lines', async () => {
  const [, body] = (await buildLog(4, { raw: true, lines: 10 })).split('── the end of the log ──\n')
  assert.match(body, /\[Pipeline\] End of Pipeline/)
  assert.match(body, /the last 10 of \d+ lines/)
  assert.equal(body.split('\n').findIndex((l) => l.startsWith('…(the last')), 10)
})
