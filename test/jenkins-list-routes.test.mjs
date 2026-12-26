// Every route that saves a repo's Jenkins lists refuses a folder it adds, whatever its case, and
// a name it cannot check because Jenkins is not answering (integrations-ci.md *A repo's
// Jenkins jobs*): the repo page's save (both lists), the rescan's Update and Register. The server runs
// as a child process; Jenkins is a loopback server that answers only GETs.
import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-jenkins-lists-'))
const TOKEN = 'jenkins-lists-test-token'
process.env.OUTPOST_AUTH = path.join(tmp, 'auth.json')

const INDEX = {
  jobs: [
    { _class: 'com.cloudbees.hudson.plugins.folder.Folder', name: 'hostlab', jobs: [{ _class: 'org.jenkinsci.plugins.workflow.job.WorkflowJob', name: 'firewall-read' }] },
    { _class: 'org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject', name: 'docs-site', jobs: [] },
  ],
}
/** While true, Jenkins answers nothing but 503. */
let down = true
const methods = new Set()
const jenkins = http.createServer((req, res) => {
  methods.add(req.method)
  if (down || req.method !== 'GET' || !req.url.startsWith('/api/json')) return res.writeHead(down ? 503 : 404).end()
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(INDEX))
})

let child
let port
let output = ''

before(async () => {
  const { setPassword } = await import('../server/credentials.mjs')
  await setPassword('owner', 'correct horse battery')
  await new Promise((r) => jenkins.listen(0, '127.0.0.1', r))
  port = await new Promise((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => {
      const { port: p } = s.address()
      s.close(() => resolve(p))
    })
  })
  const home = path.join(tmp, 'home')
  fs.mkdirSync(home)
  const env = { PATH: process.env.PATH, HOME: home, OUTPOST_AUTH: process.env.OUTPOST_AUTH, OUTPOST_NOTIFY: path.join(tmp, 'no-notify.json'), OUTPOST_TOKEN: TOKEN, PORT: String(port) }
  for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
  child = spawn(process.execPath, [path.join(root, 'server', 'serve.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', (d) => (output += d))
  child.stderr.on('data', (d) => (output += d))
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`server did not start:\n${output}`)), 15000)
    child.stdout.on('data', () => output.includes('Outpost →') && (clearTimeout(t), resolve()))
    child.on('exit', (code) => reject(new Error(`server exited ${code}:\n${output}`)))
  })
  const saved = await api('PUT', '/api/integrations', { which: 'jenkins', url: `http://127.0.0.1:${jenkins.address().port}`, user: 'outpost', token: 'jenkins-api-token-0123456789' })
  assert.equal(saved.json.ok, true, JSON.stringify(saved.json))
})

after(() => {
  child?.kill()
  jenkins.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

async function api(method, p, body) {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: r.status, json: await r.json() }
}

const repo = (jobs, extra = {}) => ({ name: 'r1', url: 'https://example.invalid/r1.git', jenkinsJobs: jobs, ...extra })

// First, while the index has never answered: a failed ask is not cached, so the later tests see it up.
test('a name the save adds is refused while Jenkins cannot be asked, saying so; a save adding none does not ask', async () => {
  const r = await api('PUT', '/api/catalogue', repo(['docs-site']))
  assert.equal(r.status, 400)
  assert.match(r.json.error, /^Jenkins could not be asked whether docs-site is a job or a folder \(.*\) — save again once it answers$/)
  assert.equal((await api('PUT', '/api/catalogue', repo([]))).json.ok, true)
  down = false
})

test('the repo page refuses a folder it adds, in any case, on either list', async () => {
  const jobs = await api('PUT', '/api/catalogue', repo(['Hostlab']))
  assert.equal(jobs.status, 400)
  assert.match(jobs.json.error, /^Hostlab is a Jenkins folder, not a job/)
  const failing = await api('PUT', '/api/catalogue', repo(['docs-site'], { jenkinsFailureChats: ['HOSTLAB'] }))
  assert.equal(failing.status, 400)
  assert.match(failing.json.error, /^HOSTLAB is a Jenkins folder/)
  assert.equal((await api('PUT', '/api/catalogue', repo(['docs-site', 'hostlab/firewall-read']))).json.ok, true)
})

test('the pull request job: a folder is refused, and a page that does not send it keeps it', async () => {
  const jobs = ['docs-site', 'hostlab/firewall-read']
  assert.match((await api('PUT', '/api/catalogue', repo(jobs, { prJob: 'Hostlab' }))).json.error, /^Hostlab is a Jenkins folder/)
  assert.equal((await api('PUT', '/api/catalogue', repo(jobs, { prJob: ' /hostlab/firewall-read/ ' }))).json.repo.prJob, 'hostlab/firewall-read')
  assert.equal((await api('PUT', '/api/catalogue', repo(jobs))).json.repo.prJob, 'hostlab/firewall-read')
  assert.equal((await api('PUT', '/api/catalogue', repo(jobs, { prJob: '' }))).json.repo.prJob, '')
})

test('the rescan’s Update refuses a folder in the jobs it is sent', async () => {
  const r = await api('POST', '/api/catalogue/rescan/apply', { id: 'r1', jobsAdd: ['hostLAB'] })
  assert.equal(r.status, 400)
  assert.match(r.json.error, /^hostLAB is a Jenkins folder/)
})

test('Register refuses a folder on the card it is sent', async () => {
  const r = await api('POST', '/api/workspaces/deadbeef/register', { repo: { name: 'r2', url: 'https://example.invalid/r2.git', jenkinsJobs: ['hostlab'] } })
  assert.equal(r.status, 400)
  assert.match(r.json.error, /^hostlab is a Jenkins folder/)
})

test('nothing wrote to Jenkins', () => {
  assert.deepEqual([...methods], ['GET'])
})

test('a job’s level is read and set behind the page’s gate, a refusal answered 400', async () => {
  const bare = (method) => fetch(`http://127.0.0.1:${port}/api/jenkins/levels`, { method, headers: { 'Content-Type': 'application/json' }, ...(method === 'PUT' ? { body: JSON.stringify({ job: 'hostlab/firewall-read', level: 'off' }) } : {}) })
  for (const method of ['GET', 'PUT']) assert.ok([401, 403].includes((await bare(method)).status), method)
  const level = async () => (await api('GET', '/api/jenkins/levels')).json.jobs.find((j) => j.name === 'hostlab/firewall-read').level
  assert.equal(await level(), 'ask')
  const saved = await api('PUT', '/api/jenkins/levels', { job: 'hostlab/firewall-read', level: 'off' })
  assert.deepEqual([saved.status, saved.json.ok, saved.json.row.level], [200, true, 'off'])
  assert.equal((await api('GET', '/api/jenkins/levels?job=hostlab%2Ffirewall-read')).json.row.level, 'off')
  assert.equal((await api('GET', '/api/jenkins/levels?look=1')).json.jobs.length, 2)
  assert.equal(await level(), 'off')
  const refused = await api('PUT', '/api/jenkins/levels', { job: 'docs-site', level: 'free', print: '' })
  assert.equal(refused.status, 400)
  assert.match(refused.json.error, /^docs-site cannot be free: it is a multibranch job/)
  assert.deepEqual([...methods], ['GET'], 'nothing here writes to Jenkins')
})
