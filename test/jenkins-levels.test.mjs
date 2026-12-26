// A Jenkins job's level (integrations-ci-levels.md): free, ask or off, through Outpost's real MCP
// handler, store, catalogue, mirror and custom push, against a Jenkins faked at the fetch seam and
// a repo on disk standing in for GitHub. What it holds: which starts and stops go ahead, are asked
// or are refused, watched and not; that a free job whose script moved asks; that nothing unread —
// the store, Jenkins, a fetch, a name — ends at free; what a Confirm and a Decline do; a move and
// a delete; a custom push and its Test; who is told, and how often; the page's rows.
import { test, mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-jenkins-levels-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
for (const d of ['home', 'data', 'workspaces', 'mirrors']) fs.mkdirSync(path.join(tmp, d))

const GH = 'https://github.com/example/hostlab.git'
const remote = path.join(tmp, 'hostlab.git')
fs.writeFileSync(path.join(tmp, 'home', '.gitconfig'), `[user]\n name = t\n email = t@t\n[url "${remote}"]\n insteadOf = ${GH}\n`)

// Outpost's git, with a hand on its fetches. In `knobs`: `log` gets a line as each starts and ends;
// `slow` makes one last; `lock` fails one as another fetch in the mirror would; `swap` puts
// main's ref back to the commit it names once the fetch is done, as a chat could.
const knobs = path.join(tmp, 'knobs')
fs.mkdirSync(knobs)
fs.mkdirSync(path.join(tmp, 'bin'))
const realGit = execFileSync('sh', ['-c', 'command -v git']).toString().trim()
fs.writeFileSync(
  path.join(tmp, 'bin', 'git'),
  `#!/bin/sh
case " $* " in *" fetch "*) ;; *) exec ${realGit} "$@" ;; esac
[ -f ${knobs}/log ] && echo start >> ${knobs}/log
[ -f ${knobs}/slow ] && sleep 0.2
if [ -f ${knobs}/lock ]; then rm ${knobs}/lock; echo "error: cannot lock ref 'refs/remotes/origin/main'" >&2; exit 1; fi
${realGit} "$@"; code=$?
[ -f ${knobs}/swap ] && ${realGit} update-ref refs/remotes/origin/main "$(cat ${knobs}/swap)"
[ -f ${knobs}/log ] && echo end >> ${knobs}/log
exit $code
`,
  { mode: 0o755 }
)
process.env.PATH = `${path.join(tmp, 'bin')}:${process.env.PATH}`

const asked = []
let answer = 'allow'
let onAsk = null
const structured = await import('../server/launchers/structured.mjs')
mock.module('../server/launchers/structured.mjs', {
  namedExports: { ...structured, awaitApproval: async (_ws, req) => (asked.push(req.input), await onAsk?.(), { behavior: answer }) },
})
const told = []
let notifyAnswer = { ok: true }
let onTell = null
const realNotify = await import('../server/notify/index.mjs')
mock.module('../server/notify/index.mjs', { namedExports: { ...realNotify, notify: async (e) => (told.push(e), await onTell?.(), notifyAnswer) } })

const { saveIntegration, forgetJenkinsJobIndex, jobSegments } = await import('../server/integrations.mjs')
const { TOOL_GROUPS, configureMcp, handleMcp, mintMcpToken } = await import('../server/mcp/index.mjs')
const { SETTLE_WAITS_MS } = await import('../server/jenkins-jobs.mjs')
SETTLE_WAITS_MS.fill(0)
const { discoverJobs } = await import('../server/jenkins-results.mjs')
const { followLevel, levelLine, levelRow, levelRows, pushRefusal, saveLevel, startLevel } = await import('../server/jenkins-levels.ts')
const { jobXml } = await import('../server/jenkins-job-xml.ts')
const { checkSteps } = await import('../server/workspaces/custom-push.mjs')
const { repoById, saveRepo } = await import('../server/workspaces/catalogue.mjs')
const { ensureMirror } = await import('../server/workspaces/git.mjs')
const work = await import('../server/workspaces/index.mjs')
const { LevelsList, levelsHtml } = await import('../src/ui/settings/jenkins-levels.ts')

// ── the repo ──────────────────────────────────────────────────────────────────────────

const src = path.join(tmp, 'src')
const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim()
const push = (file, text) => {
  fs.mkdirSync(path.dirname(path.join(src, file)), { recursive: true })
  if (text === null) fs.rmSync(path.join(src, file))
  else if (text.linkTo) fs.symlinkSync(text.linkTo, path.join(src, file))
  else fs.writeFileSync(path.join(src, file), text)
  git(src, 'add', '-A')
  git(src, 'commit', '-qm', file)
  git(src, 'push', '-q', 'origin', 'main')
}
const FREE = '// Reads the router.\n// level: free — reads one page; changes nothing\npipeline { agent any }\n'
const PLAIN = '// Deploys.\npipeline { agent any }\n'
const scriptOf = (job) => `jobs/${job}/Jenkinsfile`
fs.mkdirSync(src)
git(tmp, 'init', '-q', '--bare', '-b', 'main', remote)
git(src, 'init', '-q', '-b', 'main')
git(src, 'remote', 'add', 'origin', remote)
push('jobs/shared/notify.groovy', 'def call() {}\n')
push('README.md', '# hostlab\n')
await saveRepo({ name: 'hostlab', url: GH })
// The page makes no mirror; the hourly pass and a start do.
await ensureMirror(await repoById('hostlab'))

// ── Jenkins ───────────────────────────────────────────────────────────────────────────

const JOB = 'org.jenkinsci.plugins.workflow.job.WorkflowJob'
const MULTI = 'org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject'
const FOLDER = 'com.cloudbees.hudson.plugins.folder.Folder'
const pipeline = (job, more = {}) => jobXml({ url: GH, credential: 'github-checkout', branch: 'main', script: scriptOf(job), description: 'x', ...more })
const inline = (script) => `<flow-definition><definition class="org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition"><script>${script}</script></definition></flow-definition>`
const freestyle = (scm = '<scm class="hudson.scm.NullSCM"/>') => `<project>${scm}<builders/></project>`

let jobs = {}
let down = false
/** Run as a job's config is read. */
let onConfig = null
const posts = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url))
  if (u.hostname !== 'jenkins.test') return realFetch(url, init)
  if (down) throw new TypeError('fetch failed')
  const json = (body) => new Response(JSON.stringify(body), { status: 200 })
  const parts = [...u.pathname.matchAll(/\/job\/([^/]+)/g)].map((m) => decodeURIComponent(m[1]))
  const name = parts.join('/')
  const last = u.pathname.split('/').at(-1)
  if (init.method === 'POST') {
    posts.push(`${u.pathname}${init.body ? ` ${init.body}` : ''}`)
    if (last === 'doDelete') delete jobs[name]
    if (last === 'confirmRename') {
      const to = [...parts.slice(0, -1), u.searchParams.get('newName')].join('/')
      jobs[to] = jobs[name]
      delete jobs[name]
    }
    return new Response('', { status: /doDelete|confirmRename/.test(last) ? 302 : 201, headers: { Location: 'http://jenkins.test/queue/item/7/' } })
  }
  if (u.pathname === '/api/json') {
    const entry = (n, at) => ({ _class: at.cls || JOB, name: n, ...(at.builds ? { lastBuild: { actions: [{ remoteUrls: [GH] }] } } : {}) })
    const top = Object.entries(jobs).filter(([n]) => !n.includes('/')).map(([n, at]) => ({ ...entry(n, at), jobs: Object.entries(jobs).filter(([k]) => k.startsWith(`${n}/`)).map(([k, x]) => entry(k.split('/')[1], x)) }))
    return json({ jobs: top })
  }
  if (!jobs[name]) return new Response('', { status: 404 })
  if (last === 'config.xml') await onConfig?.(name)
  if (last === 'config.xml') return typeof jobs[name].config === 'number' ? new Response('', { status: jobs[name].config }) : new Response(jobs[name].config, { status: 200 })
  return json({ _class: jobs[name].cls || JOB, name, buildable: true, inQueue: false, builds: [], lastBuild: { number: 3, timestamp: 1 }, number: 3, result: 'ABORTED', building: false, url: 'x', timestamp: 1 })
}
await saveIntegration('jenkins', { url: 'http://jenkins.test/', user: 'outpost', token: 'jenkins-api-token-0123456789', checkoutCredential: 'github-checkout' })

// ── the chats ─────────────────────────────────────────────────────────────────────────

configureMcp({
  roster: async () => ({ threads: [] }),
  routineContextFor: async (id) => ({ unattended: id === 'run', repos: [], model: '' }),
  jenkinsAccessFor: async () => ({ repos: [await repoById('hostlab')] }),
})
const mcp = http.createServer(handleMcp)
await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
after(() => {
  mcp.close()
  globalThis.fetch = realFetch
  fs.rmSync(tmp, { recursive: true, force: true })
})
const tokens = { chat: await mintMcpToken('chat', ['jenkins:read', 'jenkins:build', 'jenkins:jobs']), run: await mintMcpToken('run', ['jenkins:read', 'jenkins:build']) }
const call = async (who, name, args) => {
  const r = await realFetch(`http://127.0.0.1:${mcp.address().port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const body = await r.json()
  return body.error ? `RPC ${body.error.message}` : body.result.content[0].text
}
const build = (job, who = 'chat', params) => call(who, 'jenkins_build', { job, ...(params ? { params } : {}) })

const STORE = path.join(tmp, 'data', 'jenkins-levels.json')
const allRows = () => levelRows({ look: true })
const row = async (name) => (await allRows()).jobs.find((j) => j.name === name)
const setFree = async (name) => saveLevel({ job: name, level: 'free', print: (await row(name)).print })
const set = (name, level) => saveLevel({ job: name, level })
/** A pipeline job and its folder on main. */
const make = (name, text, more = {}) => {
  push(scriptOf(name), text)
  jobs[name] = { config: pipeline(name), ...more }
  forgetJenkinsJobIndex()
}
let n = 0
const fresh = (text = PLAIN, more) => {
  const name = `job${++n}`
  make(name, text, more)
  return name
}

beforeEach(() => {
  fs.rmSync(STORE, { force: true })
  for (const f of fs.readdirSync(path.dirname(STORE))) if (f.includes('unreadable')) fs.rmSync(path.join(path.dirname(STORE), f), { recursive: true })
  jobs = {}
  down = false
  forgetJenkinsJobIndex()
  asked.length = 0
  told.length = 0
  posts.length = 0
  answer = 'allow'
  onAsk = null
  notifyAnswer = { ok: true }
  onTell = onConfig = null
  for (const f of fs.readdirSync(knobs)) fs.rmSync(path.join(knobs, f))
})

// ── the level line ────────────────────────────────────────────────────────────────────

test('the level line: free, ask or off, any of three dashes, only in the comments before code', () => {
  assert.deepEqual(levelLine(FREE), { level: 'free', what: 'reads one page; changes nothing' })
  assert.equal(levelLine('#!/usr/bin/env groovy\n\n/* a\n * b */\n// level: off - reboots a VM\n').level, 'off')
  assert.equal(levelLine('// level: ask – deploys\r\n').level, 'ask')
  for (const none of [
    'pipeline {}\n// level: free — x\n',
    '@Library("x") _ // level: free — x',
    '/* a */ node {}\n// level: free — x',
    '// level: free',
    '// level: free —',
    '// level: Free — x',
    '// level: free: x',
    '// the level: free — x',
    `// level: free — ${'x'.repeat(201)}`,
    '// level: free — x\u202ey',
    '/*\n// level: free — x\n*/\n',
    '',
  ])
    assert.equal(levelLine(none), null, JSON.stringify(none))
  assert.equal(levelLine(`// level: free — ${'x'.repeat(200)}`).what.length, 200)
})

// ── starting and stopping, by level ───────────────────────────────────────────────────

test('ask is the default: asked every time, naming the job, the parameters and what it changes; nothing is remembered', async () => {
  const job = fresh(PLAIN.replace('// Deploys.', '// level: ask — deploys the site'))
  await allRows()
  assert.match(await build(job, 'chat', { TARGET: 'prod', NOTE: 'y'.repeat(500) }), /^Queued a build/)
  assert.match(asked[0].question, new RegExp(`^This chat wants to start the Jenkins job ${job} with “TARGET” = “prod”, “NOTE” = “y+… \\(\\d+ more characters\\)\\. Its Jenkinsfile, which a chat can edit, says it changes: “deploys the site”\\. Go ahead\\?$`))
  assert.ok(asked[0].question.length < 700)
  await build(job)
  await call('chat', 'jenkins_abort', { job, number: 3 })
  assert.equal(asked.length, 3, 'a yes lasts for no other start, nor for a stop')
  assert.match(asked[2].question, new RegExp(`^This chat wants to stop build #3 of the Jenkins job ${job}\\.`))
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs ?? null, null, 'no repo list grew')
  assert.equal(posts.length, 3)

  answer = 'deny'
  posts.length = 0
  assert.match(await build(job), /The owner said no/)
  assert.deepEqual(posts, [])
})

test('many parameters are bounded on the bar, saying how many are not shown', async () => {
  const job = fresh()
  await build(job, 'chat', Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`P${i}`, 'v'.repeat(30)])))
  assert.match(asked[0].question, /and \d+ more parameters not shown\./)
  assert.ok(asked[0].question.length < 700)
})

test('params that are not an object, and a build to stop with no number, are refused before anyone is asked', async () => {
  const job = fresh()
  for (const params of ['a=1', [['a', '1']]]) assert.match(await build(job, 'chat', params), /params is an object/)
  assert.match(await call('chat', 'jenkins_abort', { job, number: '3/../4' }), /by its number/)
  assert.deepEqual([asked.length, posts.length], [0, 0])
})

test('a run nobody watches: free goes ahead, ask and off are refused at once and never put on a bar', async () => {
  const job = fresh()
  assert.match(await build(job, 'run'), /Nobody is watching this chat to ask, and .* asks every time, so nothing was started/)
  await set(job, 'off')
  assert.match(await build(job, 'run'), /is off/)
  assert.deepEqual([asked.length, posts.length], [0, 0])
  await setFree(job)
  assert.match(await build(job, 'run'), /^Queued a build/)
  assert.match(await call('run', 'jenkins_abort', { job, number: 3 }), /ABORTED/)
  assert.deepEqual([asked.length, posts.length], [0, 2])
})

test('off is refused in a chat, start and stop, and one turned off while the question stood', async () => {
  const job = fresh()
  await set(job, 'off')
  assert.match(await build(job.toUpperCase()), new RegExp(`^(Error: )?${job} is off: it is started only from Jenkins's own page`), 'in any case')
  assert.match(await call('chat', 'jenkins_abort', { job, number: 3 }), /is off: it is stopped only/)
  assert.equal(asked.length, 0)
  await set(job, 'ask')
  onAsk = () => set(job, 'off')
  assert.match(await build(job), /is off/)
  assert.deepEqual(posts, [])
})

test('the file’s ask and off apply once read; a level the owner set wins over it', async () => {
  const job = fresh('// level: off — reboots the host\nnode {}\n')
  await discoverJobs()
  assert.match(await build(job), /is off/)
  await set(job, 'ask')
  assert.match(await build(job), /^Queued/)
  push(scriptOf(job), FREE)
  await discoverJobs()
  assert.equal((await row(job)).level, 'ask')
  assert.equal((await row(job)).waiting, '', 'the owner has said')
})

test('reading any job is any chat’s, whatever its level and with no repo of it', async () => {
  jobs.other = { config: inline('node {}') }
  await set('other', 'off')
  for (const tool of ['jenkins_job_info', 'jenkins_job_status']) assert.doesNotMatch(await call('run', tool, { job: 'other' }), /Error|is off/)
  assert.equal(asked.length, 0)
})

// ── free, and what it is tied to ──────────────────────────────────────────────────────

test('a file’s free is only a suggestion: asked until confirmed, then free', async () => {
  const job = fresh(FREE)
  await discoverJobs()
  const r = await row(job)
  assert.deepEqual([r.level, r.waiting, r.what], ['ask', 'file', 'reads one page; changes nothing'])
  assert.match(await build(job, 'run'), /Nobody is watching/)
  await saveLevel({ job, level: 'free', print: r.print })
  assert.deepEqual([(await row(job)).level, (await row(job)).waiting], ['free', ''])
  assert.match(await build(job, 'run'), /^Queued/)
})

test('a free job whose folder or the shared one changed asks, waits, and tells the owner once; another folder’s change is nothing', async () => {
  for (const file of [(j) => scriptOf(j), (j) => `jobs/${j}/helper.sh`, () => 'jobs/shared/notify.groovy']) {
    jobs = {}
    const job = fresh(FREE)
    await setFree(job)
    push('jobs/elsewhere/Jenkinsfile', `// ${job}\n`)
    assert.match(await build(job, 'run'), /^Queued/, 'nothing it runs moved')
    push(file(job), `${FREE}// changed for ${job}\n`)
    posts.length = told.length = asked.length = 0
    assert.match(await build(job, 'run'), /Nobody is watching.*It was free until what it runs changed/)
    assert.deepEqual(posts, [])
    await build(job)
    assert.match(asked[0].question, /It was free until what it runs changed\. Go ahead\?$/)
    await allRows()
    await discoverJobs()
    assert.deepEqual(told.filter((e) => e.event === 'jenkins-confirm').map((e) => e.jobs.map((j) => [j.job, j.why])), [[[job, 'changed']]])
    assert.deepEqual([(await row(job)).level, (await row(job)).waiting], ['ask', 'changed'])
    await setFree(job)
    assert.match(await build(job, 'run'), /^Queued/)
  }
})

test('a job pointed at another branch or script is no longer what was confirmed', async () => {
  const job = fresh(FREE)
  const other = fresh(PLAIN)
  await setFree(job)
  jobs[job].config = pipeline(other)
  assert.match(await build(job, 'run'), /It was free until/)
  assert.deepEqual(posts, [])
})

test('a free set by hand and an inline or freestyle job’s are tied the same way', async () => {
  jobs.inline = { config: inline('echo 1') }
  jobs.free = { config: freestyle() }
  for (const job of ['inline', 'free']) {
    await setFree(job)
    assert.match(await build(job, 'run'), /^Queued/)
    jobs[job].config = jobs[job].config.replace('echo 1', 'echo 2').replace('<builders/>', '<builders><x/></builders>')
    assert.match(await build(job, 'run'), /It was free until/)
  }
})

test('a confirm of what the page showed is refused once it has moved', async () => {
  const job = fresh(FREE)
  const { print } = await row(job)
  push(scriptOf(job), `${FREE}// more\n`)
  await assert.rejects(saveLevel({ job, level: 'free', print }), /has changed since this page read it/)
  await assert.rejects(saveLevel({ job, level: 'free' }), /has changed since/, 'no print is not a confirm')
  assert.equal((await row(job)).level, 'ask')
  await setFree(job)
})

test('free is refused, saying why, where what the job runs cannot be followed', async () => {
  const job = fresh(FREE)
  const good = jobs[job].config
  const cases = [
    [{ cls: MULTI, config: `<${MULTI}/>` }, /multibranch job, and a chat can push a branch/],
    [{ config: 403 }, /its config is/],
    [{ config: pipeline(job, { url: 'https://github.com/someone/hostlab.git' }) }, /not in Settings › Repos/],
    [{ config: pipeline(job, { url: 'https://git.example/example/hostlab.git' }) }, /not in Settings › Repos/],
    [{ config: freestyle('<scm class="hudson.plugins.git.GitSCM"/>') }, /freestyle job that checks a repo out/],
    [{ config: pipeline(job, { branch: 'gone' }) }, /has no branch gone/],
    [{ config: pipeline(job, { script: 'jobs/none/Jenkinsfile' }) }, /is not a file on/],
    [{ config: good.replace('</hudson.plugins.git.UserRemoteConfig>', '<refspec>+refs/pull/*:refs/x/*</refspec></hudson.plugins.git.UserRemoteConfig>') }, /set by hand to build more/],
  ]
  for (const [at, why] of cases) {
    jobs[job] = at
    forgetJenkinsJobIndex()
    const r = await row(job)
    assert.equal(r.print, '')
    assert.match(r.why, why)
    await assert.rejects(saveLevel({ job, level: 'free', print: r.print }), (e) => why.test(e.message) && /cannot be free/.test(e.message))
    await set(job, 'off')
    await set(job, 'ask')
  }
  jobs[job] = { config: good }
  forgetJenkinsJobIndex()
  push(`jobs/${job}/link`, { linkTo: '../../README.md' })
  assert.match((await row(job)).why, /a link or a submodule/)
})

// ── the owner’s answers ───────────────────────────────────────────────────────────────

test('declining a suggestion keeps it ask with no mark until the file leaves free and comes back', async () => {
  const job = fresh(FREE)
  await discoverJobs()
  await saveLevel({ job, decline: true, print: (await row(job)).print })
  push(scriptOf(job), `${FREE}// still free\n`)
  await discoverJobs()
  assert.deepEqual([(await row(job)).level, (await row(job)).waiting], ['ask', ''])
  push(scriptOf(job), PLAIN)
  await discoverJobs()
  assert.equal((await row(job)).waiting, '')
  push(scriptOf(job), FREE)
  told.length = 0
  await discoverJobs()
  assert.equal((await row(job)).waiting, 'file')
  assert.equal(told.filter((e) => e.event === 'jenkins-confirm').length, 1)
  await assert.rejects(saveLevel({ job: 'nobody', decline: true }), /no such job/)
})

test('declining a job that had been free keeps it ask until what it runs changes again', async () => {
  const job = fresh(FREE)
  await setFree(job)
  push(scriptOf(job), `${FREE}// 1\n`)
  await saveLevel({ job, decline: true, print: (await row(job)).print })
  await discoverJobs()
  assert.deepEqual([(await row(job)).level, (await row(job)).waiting], ['ask', ''])
  assert.match(await build(job, 'run'), /Nobody is watching/)
  push(scriptOf(job), `${FREE}// 2\n`)
  await discoverJobs()
  assert.equal((await row(job)).waiting, 'changed')
  await set(job, 'ask')
  assert.equal((await row(job)).waiting, '', 'a level chosen ends it')
  await assert.rejects(saveLevel({ job, decline: true }), /not waiting/)
})

// ── every doubt ───────────────────────────────────────────────────────────────────────

test('with Jenkins or the repo not answering, a free job asks and the mark is left alone', async () => {
  const job = fresh(FREE)
  await setFree(job)
  told.length = 0
  down = true
  forgetJenkinsJobIndex()
  assert.equal((await startLevel(job)).level, 'ask')
  assert.match(await build(job, 'run'), /Nobody is watching/)
  down = false
  forgetJenkinsJobIndex()
  fs.renameSync(remote, `${remote}.away`)
  try {
    assert.match(await build(job, 'run'), /It is free, but what it runs could not be checked: hostlab could not be fetched/)
  } finally {
    fs.renameSync(`${remote}.away`, remote)
  }
  assert.match(await build(job, 'run'), /^Queued/)
  assert.deepEqual(told, [])
})

test('an off holds with Jenkins down, over a multibranch job’s branches too', async () => {
  jobs.site = { cls: MULTI, config: `<${MULTI}/>` }
  await set('site', 'off')
  assert.equal((await startLevel('site/feature%2Fx')).level, 'off')
  down = true
  forgetJenkinsJobIndex()
  assert.equal((await startLevel('site')).level, 'off')
  assert.equal((await startLevel('SITE/main')).level, 'off')
})

test('a name Jenkins does not list is ask, never free, whatever the store holds', async () => {
  const job = fresh(FREE)
  await setFree(job)
  delete jobs[job]
  forgetJenkinsJobIndex()
  assert.equal((await startLevel(job)).level, 'ask')
  assert.equal((await startLevel('never/heard/of')).level, 'ask')
})

test('odd names are refused before Jenkins or anyone is asked; none reaches a job under another’s level', async () => {
  const off = fresh()
  await set(off, 'off')
  jobs.inline = { config: inline('echo 1') }
  forgetJenkinsJobIndex()
  await setFree('inline')
  posts.length = 0
  for (const name of ['', ' ', '/', 'a//b', `inline/../${off}`, `inline/./x`, '..', `inline%2F..%2F${off}`, `inline/%2e%2e/${off}`, `inline%252F..%252F${off}`, `${off}%2F`, '%6aob1', `inline/${off}%2Fx`, 'a\u0000b', 'x\u202ey', 'x'.repeat(2000)]) {
    assert.throws(() => (jobSegments(name), assert.ok(!/[%\u0000\u202e]/.test(name))), undefined, JSON.stringify(name))
    assert.doesNotMatch(await build(name), /^Queued/, JSON.stringify(name))
  }
  assert.deepEqual([posts.length, asked.length], [0, 0])
  // The name's own spelling is what the call goes out with; slashes at the ends are nobody's.
  assert.match(await build('/INLINE/', 'run'), /^Queued a build of inline\./)
  assert.deepEqual(posts.map((p) => p.split(' ')[0]), ['/job/inline/build'])
  // The case fold is Jenkins's: a letter whose upper case is S names the job with an s.
  jobs.stop = { config: inline('echo 1') }
  forgetJenkinsJobIndex()
  await set('stop', 'off')
  assert.match(await build('\u017ftop'), /is off/)
})

test('a store that does not parse is set aside, every job asks, and a custom push is refused until its level is set again', async () => {
  const [free, off] = [fresh(FREE), fresh()]
  await setFree(free)
  await set(off, 'off')
  for (const bad of ['{ not json', '[]', '{"jobs":{"x":{"name":"x","set":"yes"}}}']) {
    fs.writeFileSync(STORE, bad)
    assert.equal((await startLevel(free)).level, 'ask')
    assert.equal((await startLevel(off)).level, 'ask')
    assert.match(await pushRefusal(off), /could not be read, so whether .* is off is not known/)
    const { lost } = await allRows()
    assert.equal(fs.readFileSync(lost, 'utf8'), bad, 'kept')
  }
  await set(free, 'ask')
  assert.equal(await pushRefusal(free), '')
  assert.notEqual(await pushRefusal(off), '')
  await saveLevel({ found: true })
  assert.deepEqual([(await allRows()).lost, await pushRefusal(off)], ['', ''])
})

test('a store that cannot be read at all is ask, a refused custom push, and an error on the page', async () => {
  const job = fresh(FREE)
  await setFree(job)
  told.length = 0
  fs.rmSync(STORE)
  fs.mkdirSync(STORE)
  try {
    assert.equal((await startLevel(job)).level, 'ask')
    assert.match(await pushRefusal(job), /could not be read/)
    await assert.rejects(levelRows())
    await assert.rejects(set(job, 'off'))
    assert.deepEqual(told, [])
  } finally {
    fs.rmdirSync(STORE)
  }
})

// ── a job made, moved or deleted ──────────────────────────────────────────────────────

const change = (changes) => call('chat', 'jenkins_job_change', { summary: 'Tidy', changes })

test('a rename carries the level, a delete drops it, and a job made later under the name inherits nothing', async () => {
  const job = fresh()
  const free = fresh(FREE)
  // Only a job Outpost made is renamed from a chat.
  for (const j of [job, free]) jobs[j].config = pipeline(j, { description: 'x\nMade by Outpost.' })
  await set(job, 'off')
  await setFree(free)
  assert.match(await change([{ do: 'move', job, to: 'renamed' }]), /renamed, keeping/)
  assert.match(await change([{ do: 'move', job: free, to: 'still-free' }]), /renamed, keeping/)
  assert.equal((await startLevel('renamed')).level, 'off')
  assert.equal((await startLevel(job)).level, 'ask')
  assert.equal((await startLevel('still-free')).level, 'free')
  assert.match(await change([{ do: 'delete', job: 'still-free' }]), /deleted/)
  jobs['still-free'] = { config: pipeline(free) }
  forgetJenkinsJobIndex()
  assert.equal((await startLevel('still-free')).level, 'ask')
})

test('where a move may or may not have happened, off stands under both names and free under neither', async () => {
  const [off, free] = [fresh(), fresh(FREE)]
  await set(off, 'off')
  await setFree(free)
  assert.equal(await followLevel(off, 'off2', false), '')
  assert.equal(await followLevel(free, 'free2', false), '')
  for (const j of ['off2', 'free2']) jobs[j] = jobs[off]
  forgetJenkinsJobIndex()
  assert.deepEqual([(await startLevel(off)).level, (await startLevel('off2')).level], ['off', 'off'])
  assert.deepEqual([(await startLevel(free)).level, (await startLevel('free2')).level], ['ask', 'ask'])
})

// ── a custom push ─────────────────────────────────────────────────────────────────────

test('a custom push starts its job unasked at any level but off, which the push and its Test refuse', async () => {
  const job = fresh()
  const steps = [{ kind: 'push', to: '$MAIN' }, { kind: 'jenkins', job, params: {} }]
  await saveRepo({ ...(await repoById('hostlab')), jenkinsJobs: [job], push: 'custom', pushCustom: { sentence: 'main, then build', steps } })
  const repo = await repoById('hostlab')
  const dir = path.join(tmp, 'workspaces', 'cp', 'hostlab')
  git(path.join(tmp, 'mirrors', 'hostlab.git'), 'worktree', 'add', '-q', '-b', 'outpost/cp', dir, 'origin/main')
  fs.writeFileSync(path.join(tmp, 'workspaces', 'cp', 'workspace.json'), JSON.stringify({ id: 'cp', name: 'cp', status: 'ready', createdAt: 1, permissionMode: 'acceptEdits', repos: [{ id: 'hostlab', name: 'hostlab', url: GH, path: dir, base: 'main', branch: 'outpost/cp', work: 'work' }] }))
  const commit = (text) => {
    fs.writeFileSync(path.join(dir, 'a.txt'), text)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-qm', text)
  }
  commit('1')
  await work.pushWork('cp')
  assert.deepEqual([posts.map((p) => p.split(' ')[0]), asked.length], [[`/job/${job}/build`], 0])

  const testRow = async () => (await checkSteps([steps[1]], [repo]))[0]
  assert.equal((await testRow()).ok, true, (await testRow()).why)
  await set(job, 'off')
  posts.length = 0
  commit('2')
  await assert.rejects(work.pushWork('cp'), /is off: it is started only from Jenkins's own page/)
  assert.deepEqual(posts, [])
  const refused = await testRow()
  assert.equal(refused.ok, false)
  assert.match(refused.why, /is off/)
  git(src, 'pull', '-q', 'origin', 'main')
  await saveRepo({ ...repo, jenkinsJobs: [], push: '', pushCustom: undefined })
})

// ── who is told ───────────────────────────────────────────────────────────────────────

test('the first pass tells of every suggestion in one message, and the next says nothing', async () => {
  const names = [fresh(FREE, { builds: true }), fresh(FREE, { builds: true }), fresh(PLAIN), fresh('// level: off — x\nnode {}\n')]
  await discoverJobs()
  assert.deepEqual(told.map((e) => [e.event, e.jobs?.map((j) => j.job)]), [['jenkins-confirm', names.slice(0, 2)], ['jenkins-lists', names.slice(0, 2)]], 'and the two that build the repo are put on its list')
  told.length = 0
  await discoverJobs()
  assert.deepEqual(told, [])
})

// ── the page, and who may set one ─────────────────────────────────────────────────────

test('the list has a row per job and none for a folder, the waiting first; a folder or unknown name takes no level', async () => {
  jobs.dir = { cls: FOLDER, config: '<x/>' }
  jobs['dir/a'] = { config: inline('echo') }
  jobs.site = { cls: MULTI, config: `<${MULTI}/>` }
  const job = fresh(FREE)
  assert.deepEqual((await allRows()).jobs.map((j) => j.name), [job, 'dir/a', 'site'])
  for (const name of ['dir', 'nope', '']) await assert.rejects(set(name, 'ask'), /no such job/)
  await assert.rejects(set(job, 'always'), /free, ask or off/)
})

test('no tool sets a level', () => {
  assert.deepEqual(Object.values(TOOL_GROUPS).flat().filter((t) => /level/.test(t)), [])
})

test('the rows escape what Jenkins and a repo say, mark a waiting job, and offer no free where it cannot be', () => {
  const evil = '"><img src=x onerror=alert(1)>'
  const base = { name: 'a', level: 'ask', set: false, what: '', says: '', waiting: '', move: [], runs: '', canDecline: true, print: 'p', why: '', note: '' }
  const html = levelsHtml({ jobs: [{ ...base, name: evil, what: evil, runs: evil, why: evil, note: evil, print: '', waiting: 'file', says: 'free' }], lost: evil })
  assert.ok(!html.includes('<img'), html)
  assert.match(html, /data-waiting/)
  assert.match(html, /data-level="confirm" disabled/)
  assert.match(html, /<option value="free" disabled>/)
  const plain = levelsHtml({ jobs: [{ ...base, level: 'off', set: true }] })
  assert.match(plain, /<option value="off" selected>/)
  assert.doesNotMatch(plain, /data-waiting|data-level|disabled/)
})

test('an “always” sent for a start answers that one alone: the same start queued behind it still stands', async () => {
  const ask = () => structured.awaitApproval('ws-always', { toolName: structured.OUTPOST_ASK, input: { question: 'Start x?', yes: 'start x' } })
  const [first, second] = [ask(), ask()]
  assert.deepEqual(structured.answer('ws-always', 'always'), { ok: true, chose: 'Yes', more: 1 })
  assert.equal((await first).behavior, 'allow')
  structured.answer('ws-always', 'deny')
  assert.equal((await second).behavior, 'deny')
})

// ── what a review found ───────────────────────────────────────────────────────────────

test('a level changed while a start is looking at the job is the one it goes by', async () => {
  const job = fresh(FREE)
  for (const [level, says] of [['off', /is off/], ['ask', /asks every time/]]) {
    await setFree(job)
    let once = true
    onConfig = async () => once && ((once = false), await set(job, level))
    assert.match(await build(job, 'run'), says)
    onConfig = null
  }
  assert.deepEqual(posts, [])
  assert.equal((await row(job)).waiting, '', 'and the owner’s ask is not marked')
  // Turned off while its repo could not be read, too.
  await setFree(job)
  let once = true
  onConfig = async () => once && ((once = false), await set(job, 'off'))
  fs.renameSync(remote, `${remote}.away`)
  try {
    assert.equal((await startLevel(job)).level, 'off')
  } finally {
    fs.renameSync(`${remote}.away`, remote)
  }
})

test('a multibranch job says its Jenkinsfile’s level line is not read', async () => {
  jobs.site = { cls: MULTI, config: `<${MULTI}/>` }
  const r = await row('site')
  assert.match(r.note, /not read: only the level set here counts/)
  assert.ok(levelsHtml({ jobs: [r] }).includes(r.note))
  assert.equal((await row(fresh())).note, '')
})

test('İ is an i, as Jenkins compares names; a name with other letters that is not listed is refused', async () => {
  jobs.build = { config: inline('echo') }
  jobs.site = { cls: MULTI, config: `<${MULTI}/>` }
  jobs['site/größe'] = { config: inline('echo') }
  jobs['café'] = { config: inline('echo') }
  forgetJenkinsJobIndex()
  await set('build', 'off')
  assert.match(await build('bu\u0130ld'), /is off/)
  assert.match(await build('bu\u00efld'), /Jenkins lists no job/)
  assert.match(await call('chat', 'jenkins_abort', { job: 'bu\u00efld', number: 3 }), /Jenkins lists no job/)
  await assert.rejects(pushRefusal('bu\u00efld'), /Jenkins lists no job/)
  assert.equal(asked.length, 0)
  assert.match(await build('CAFÉ'), /^Queued a build of café/)
  assert.match(await build('site/größe'), /^Queued/)
  await set('site', 'off')
  assert.match(await build('s\u0130te/größe'), /is off/)
  down = true
  forgetJenkinsJobIndex()
  assert.match(await build('bu\u0130ld'), /Jenkins is not answering/)
})

test('fetches of one mirror go one at a time, and a start never uses one that began before it', async () => {
  const names = [fresh(FREE), fresh(FREE), fresh(FREE)]
  for (const n of names) await setFree(n)
  fs.writeFileSync(path.join(knobs, 'log'), '')
  fs.writeFileSync(path.join(knobs, 'slow'), '')
  const log = () => fs.readFileSync(path.join(knobs, 'log'), 'utf8').split('\n').filter(Boolean)
  const first = startLevel(names[0])
  for (let i = 0; i < 400 && !log().length; i++) await new Promise((r) => setTimeout(r, 5))
  // The first has asked the remote by now; what is pushed after it is for the next to see.
  push(scriptOf(names[1]), `${FREE}// changed\n`)
  const rest = [startLevel(names[1]), startLevel(names[2]), allRows()]
  assert.equal((await first).level, 'free')
  assert.equal((await rest[1]).level, 'free')
  assert.equal((await rest[0]).level, 'ask')
  await rest[2]
  const seen = log()
  assert.deepEqual(seen, seen.map((_, i) => (i % 2 ? 'end' : 'start')), 'none overlaps')
  assert.ok(seen.length <= 6, `those waiting share one: ${seen.length / 2} fetches`)
})

test('a fetch another part of Outpost holds the lock on is tried again', async () => {
  const job = fresh(FREE)
  await setFree(job)
  fs.writeFileSync(path.join(knobs, 'lock'), '')
  assert.match(await build(job, 'run'), /^Queued/)
  assert.ok(!fs.existsSync(path.join(knobs, 'lock')), 'it did fail once')
})

test('a ref a chat puts back after the fetch does not hide a changed script', async () => {
  const job = fresh(FREE)
  await setFree(job)
  const was = git(src, 'rev-parse', 'HEAD')
  push(scriptOf(job), `${FREE}// changed\n`)
  fs.writeFileSync(path.join(knobs, 'swap'), was)
  assert.match(await build(job, 'run'), /It was free until/)
  assert.equal(git(path.join(tmp, 'mirrors', 'hostlab.git'), 'rev-parse', 'refs/remotes/origin/main'), was, 'it was put back')
})

test('a job that was free cannot be declined unread; a suggestion can', async () => {
  const job = fresh(FREE)
  await setFree(job)
  push(scriptOf(job), `${FREE}// 1\n`)
  await allRows()
  const good = jobs[job].config
  jobs[job].config = 403
  const r = await row(job)
  assert.deepEqual([r.waiting, r.print, r.canDecline], ['changed', '', false])
  assert.match(levelsHtml({ jobs: [r] }), /data-level="decline" disabled/)
  await assert.rejects(saveLevel({ job, decline: true, print: '' }), /nothing to decline yet/)
  assert.equal((await row(job)).waiting, 'changed')
  jobs[job].config = good
  assert.equal((await row(job)).canDecline, true)

  const other = fresh(FREE)
  await discoverJobs()
  jobs[other].config = 403
  assert.equal((await row(other)).canDecline, true)
  assert.equal((await saveLevel({ job: other, decline: true, print: '' })).waiting, '')
  jobs[other].config = pipeline(other)
  await discoverJobs()
  assert.equal((await row(other)).waiting, '', 'and it holds')
})

test('a message that did not go is sent again by the hourly pass, and one that went is not', async () => {
  const job = fresh(FREE)
  const confirms = () => told.filter((e) => e.event === 'jenkins-confirm').length
  notifyAnswer = { ok: false, error: 'down' }
  await discoverJobs()
  await allRows()
  assert.equal(confirms(), 1, 'the page does not try again')
  await discoverJobs()
  assert.equal(confirms(), 2)
  notifyAnswer = { ok: true }
  await Promise.all([discoverJobs(), discoverJobs(), allRows()])
  await discoverJobs()
  assert.equal(confirms(), 3, 'once it went')
  // A wait that is new is told of again.
  await setFree(job)
  push(scriptOf(job), `${FREE}// 1\n`)
  await startLevel(job)
  await discoverJobs()
  assert.equal(confirms(), 4)
  // Nowhere to send one: there is nothing to try again.
  await setFree(job)
  push(scriptOf(job), `${FREE}// 2\n`)
  notifyAnswer = { ok: false, unconfigured: true }
  await discoverJobs()
  await discoverJobs()
  assert.equal(confirms(), 5)
})

test('the list as saved reads no config and fetches nothing; a save looks at its own job alone; no page read clones', async () => {
  const [job, other] = [fresh(FREE), fresh(FREE)]
  await discoverJobs()
  const read = []
  onConfig = (name) => void read.push(name)
  fs.writeFileSync(path.join(knobs, 'log'), '')
  const plain = (await levelRows()).jobs.find((j) => j.name === job)
  assert.deepEqual([plain.waiting, plain.print, read.length, fs.readFileSync(path.join(knobs, 'log'), 'utf8')], ['file', '', 0, ''])
  const saved = await set(job, 'off')
  assert.deepEqual([saved.name, saved.level, saved.waiting, Boolean(saved.print)], [job, 'off', '', true])
  assert.equal((await levelRow(job)).level, 'off')
  assert.deepEqual([...new Set(read)], [job])

  const mirror = path.join(tmp, 'mirrors', 'hostlab.git')
  fs.renameSync(mirror, `${mirror}.away`)
  try {
    assert.match((await row(other)).why, /no copy of hostlab yet/)
    assert.ok(!fs.existsSync(mirror))
  } finally {
    fs.renameSync(`${mirror}.away`, mirror)
  }
})

const line = (name, more = {}) => ({ name, level: 'ask', set: false, what: '', says: '', waiting: '', move: [], canDecline: false, runs: '', print: '', why: '', note: '', ...more })
/** The page's list with its server and its drawing faked. */
const page = (api) => {
  const drawn = []
  const said = []
  return { drawn, said, list: new LevelsList(api, { all: () => drawn.push('all'), one: (job, html) => drawn.push([job, html]), hold: (job) => drawn.push(`hold ${job}`), say: (text) => said.push(text) }) }
}

test('the page draws the saved rows at once, fills the looks in, and never over a row saved meanwhile', async () => {
  let look
  const p = page({
    list: (looking) => (looking ? new Promise((r) => (look = r)) : Promise.resolve({ ok: true, jobs: [line('a'), line('b')] })),
    save: async () => ({ ok: true, row: line('a', { level: 'off', set: true, print: 'P' }) }),
  })
  const loading = p.list.load()
  while (!look) await new Promise((r) => setImmediate(r))
  assert.deepEqual(p.drawn, ['all'])
  await p.list.send('a', { level: 'off' })
  look({ ok: true, jobs: [line('b', { print: 'B' }), line('a', { print: 'P' })] })
  await loading
  assert.deepEqual(p.list.rows.map((r) => [r.name, r.level, r.print]), [['a', 'off', 'P'], ['b', 'ask', 'B']])
  assert.deepEqual(p.drawn.slice(1).map((d) => (Array.isArray(d) ? d[0] : d)), ['hold a', 'a', 'b'], 'one row at a time')
  assert.equal(p.said.at(-1), '')
})

test('a save that fails, and the read after it, leave the row usable and at the saved level', async () => {
  const p = page({
    list: async () => ({ ok: true, jobs: [line('a', { print: 'P' })] }),
    one: async () => { throw new Error('offline') },
    save: async () => { throw new Error('Failed to fetch') },
  })
  await p.list.load()
  await p.list.send('a', { level: 'off' })
  const [name, html] = p.drawn.at(-1)
  assert.equal(name, 'a')
  assert.match(html, /<option value="ask" selected>/)
  assert.doesNotMatch(html, /disabled/)
  assert.equal(p.said.at(-1), 'Failed to fetch')
  assert.equal(p.list.busy.size, 0)
})
