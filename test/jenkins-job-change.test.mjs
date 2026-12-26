// Making Jenkins jobs from a chat (integrations-ci-jobs.md): `jenkins_job_change` with
// `create`, through Outpost's real MCP handler, catalogue, secret store and git, against a Jenkins
// faked at the fetch seam and a repo's mirror fetched from a local repo standing in for GitHub.
// What it holds: the template escapes every value and is the five fields and a description, the
// checkout credential from Settings alone; every refusal comes before anyone is asked; a run
// nobody watches is refused before Jenkins is called, and a No calls nothing; the calls' path,
// method, content type and body; only a 200 made, and listed only once the job list shows it; a
// 403 stops the plan with Jenkins's words and the right; the card; `jenkins_build`'s never-built
// refusal; the group never reaching a repo's tools or a run; plans one at a time.
import { test, mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-jenkins-change-'))
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_CONFIG = path.join(tmp, 'config')
process.env.OUTPOST_SECRETS = path.join(tmp, 'secrets')
process.env.OUTPOST_SESSIONS = path.join(tmp, 'sessions')
process.env.OUTPOST_WORKSPACES = path.join(tmp, 'workspaces')
process.env.OUTPOST_MIRRORS = path.join(tmp, 'repos')
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })
fs.mkdirSync(process.env.OUTPOST_MIRRORS, { recursive: true })

const asked = []
let answer = 'allow'
/** Run while the person is being asked: what changes in Jenkins between the question and the calls. */
let onAsk = null
const structured = await import('../server/launchers/structured.mjs')
mock.module('../server/launchers/structured.mjs', {
  namedExports: { ...structured, awaitApproval: async (_ws, req) => (asked.push(req.input), onAsk?.(), { behavior: answer }) },
})

const { saveIntegration, readJobConfig, jenkinsJobIndex, MADE_BY_OUTPOST, jenkinsSays, githubRepoOf } = await import('../server/integrations.mjs')
const { configureMcp, handleMcp, mintMcpToken } = await import('../server/mcp/index.mjs')
const { jobXml, folderXml, checkDescription, headerLine, credentialIds, xmlText, SETTLE_WAITS_MS } = await import('../server/jenkins-jobs.mjs')
// The job list is read again over 30 s after a create that may still be going on: no waits here.
SETTLE_WAITS_MS.fill(0)
const { saveRepo, repoById, listRepos, CONFIG_DIR } = await import('../server/workspaces/catalogue.mjs')
const { mirrorPath } = await import('../server/workspaces/git.mjs')
const { sessionToolGroups } = await import('../server/workspaces/index.mjs')

// ── the repo, standing in for GitHub ─────────────────────────────────────────────────

const GH = 'https://github.com/example/hostlab.git'
const src = path.join(tmp, 'hostlab-src')
const sh = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' }).toString()
const commit = (file, text) => {
  fs.mkdirSync(path.dirname(path.join(src, file)), { recursive: true })
  fs.writeFileSync(path.join(src, file), text)
  sh(src, 'add', file)
  sh(src, 'commit', '-q', '-m', file)
}
fs.mkdirSync(src)
sh(src, 'init', '-q', '-b', 'main')
const READ_FILE = `#!groovy
// GETs one page of the firewall's API with read-bot's key and prints the answer.
// More about it.
pipeline {
  agent any
  environment { RO = credentials("GITHUB_RO") }
  stages { stage('read') { steps { withCredentials([string(credentialsId: 'FIREWALL_READ_BOT', variable: 'K')]) { sh 'curl -H "$K" …' } } } }
}
`
commit('jobs/firewall-read/Jenkinsfile', READ_FILE)
commit('jobs/backup/Jenkinsfile', '/*\n * Backs up the firewall config nightly.\n */\npipeline { agent any }\n')
commit('jobs/plain/Jenkinsfile', 'pipeline { agent any }\n')
commit('jobs/angled/Jenkinsfile', '// Says a < b & c\npipeline { agent any }\n')
// Header lines a chat wrote that the card must not quote as they are: a terminal escape, and a
// line past what a description may hold.
commit('jobs/odd/Jenkinsfile', '// Backs up \u001b[2Jquietly\npipeline { agent any }\n')
commit('jobs/tabbed/Jenkinsfile', '// Backs up\tnightly.\npipeline { agent any }\n')
commit('jobs/long/Jenkinsfile', `// ${'Long words. '.repeat(70)}\npipeline { agent any }\n`)
// A chat's work branch: the Jenkinsfile is there too, and a job must never run from it.
sh(src, 'branch', 'outpost/chat-work')
// The mirror Outpost would have cloned; its fetch of GitHub's address lands on the local repo.
const mirror = mirrorPath('hostlab')
execFileSync('git', ['clone', '-q', '--bare', src, mirror])
sh(mirror, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
sh(mirror, 'config', `url.${src}.insteadOf`, GH)

await saveRepo({ name: 'hostlab', url: GH })
await saveRepo({ name: 'lab-gitlab', url: 'https://gitlab.example/lab/x.git' })
await saveRepo({ name: 'lookalike', url: 'https://mygithub.com/example/hostlab.git' })

// ── a Jenkins ─────────────────────────────────────────────────────────────────────────

const WORKFLOW = 'org.jenkinsci.plugins.workflow.job.WorkflowJob'
const DIR = 'com.cloudbees.hudson.plugins.folder.Folder'
/** What is in Jenkins: full name → { cls, built }. */
let items
/** Per createItem path, an answer instead of making the item: a function of the call, or undefined to make it. */
let answers
/** Jenkins's job list answers 503 while this is set: a re-read after a create that cannot be had. */
let indexDown = false
/** Called on each read of the job list: a job Jenkins finishes making while Outpost reads. */
let onIndex = null
const calls = []
const fresh = () => {
  indexDown = false
  onIndex = null
  items = new Map([
    ['hostlab', { cls: DIR }],
    ['hostlab/firewall-sync', { cls: WORKFLOW, built: true }],
    ['nightly', { cls: WORKFLOW, built: true }],
    ['fresh', { cls: WORKFLOW, built: false }],
  ])
  answers = {}
  calls.length = 0
}
const lastBuild = (it) => (it.built ? { number: 1, actions: [{ remoteUrls: [GH] }] } : null)
const index = () => ({
  jobs: [...items]
    .filter(([n]) => !n.includes('/'))
    .map(([n, it]) =>
      it.cls === DIR ? { _class: DIR, name: n, jobs: [...items].filter(([c]) => c.startsWith(`${n}/`)).map(([c, x]) => ({ _class: x.cls, name: c.slice(n.length + 1), lastBuild: lastBuild(x) })) } : { _class: it.cls, name: n, lastBuild: lastBuild(it) }
    ),
})
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const DENIED = (perm) =>
  new Response('<html><head><title>Access Denied [Jenkins]</title></head><body><div id="page-header">Jenkins</div><div id="main-panel"><h1>Access Denied</h1><p>outpost is missing the Job/Create permission</p></div><footer>REST API</footer></body></html>', {
    status: 403,
    statusText: 'Forbidden',
    headers: { 'Content-Type': 'text/html', 'X-Required-Permission': perm },
  })

const realFetch = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url))
  if (u.hostname !== 'jenkins.test') return realFetch(url, init)
  const method = init.method || 'GET'
  calls.push({ method, path: u.pathname, name: u.searchParams.get('name'), type: init.headers?.['Content-Type'], body: init.body, redirect: init.redirect })
  if (u.pathname === '/api/json') onIndex?.()
  if (u.pathname === '/api/json') return indexDown ? new Response('down', { status: 503, statusText: 'Service Unavailable' }) : json(index())
  const create = /^((?:\/job\/[^/]+)*)\/createItem$/.exec(u.pathname)
  if (create && method === 'POST') {
    const folder = create[1].replace(/^\/job\//, '')
    const full = folder ? `${folder}/${u.searchParams.get('name')}` : u.searchParams.get('name')
    const a = answers[u.pathname]?.(full)
    if (a) return a
    if (items.has(full)) return new Response('<div id="main-panel"><h1>Error</h1><p>A job already exists with the name ‘x’</p></div>', { status: 400, statusText: 'Bad Request' })
    items.set(full, { cls: String(init.body).includes('<com.cloudbees.hudson.plugins.folder.Folder>') ? DIR : WORKFLOW, built: false })
    return new Response('', { status: 200 })
  }
  const job = /^((?:\/job\/[^/]+)+)\/api\/json$/.exec(u.pathname)
  if (job) {
    const name = job[1].replace(/^\/job\//, '').replace(/\/job\//g, '/')
    const it = items.get(name)
    return it ? json({ _class: it.cls, lastBuild: it.built ? { number: 1 } : null, property: it.params ? [{}, { parameterDefinitions: it.params.map((name) => ({ name })) }] : [] }) : new Response('Not found', { status: 404 })
  }
  const start = /^((?:\/job\/[^/]+)+)\/(build|buildWithParameters)$/.exec(u.pathname)
  // Jenkins's own answer to a plain /build of a job that takes parameters.
  if (start?.[2] === 'build' && items.get(start[1].replace(/^\/job\//, '').replace(/\/job\//g, '/'))?.params) return new Response('<html><body>This page expects a form submission</body></html>', { status: 400, statusText: 'Bad Request' })
  if (start) return new Response('', { status: 201, headers: { Location: 'http://jenkins.test/queue/item/7/' } })
  return new Response('Not found', { status: 404 })
}

await saveIntegration('jenkins', { url: 'http://jenkins.test/', user: 'outpost', token: 'jenkins-api-token-0123456789', checkoutCredential: 'github-checkout' })

// ── Outpost's MCP endpoint ────────────────────────────────────────────────────────────

const unattended = new Set(['wsRun'])
/** The chat's catalogue repos; `wsTwo` has two, so it must name one. */
const chatRepos = { wsA: ['hostlab'], wsTwo: ['hostlab', 'lab-gitlab'], wsRun: ['hostlab'], wsNone: [] }
configureMcp({
  roster: async () => ({ threads: [] }),
  routineContextFor: async (id) => ({ unattended: unattended.has(id), repos: [], model: '' }),
  jenkinsAccessFor: async (id) => {
    const repos = (await listRepos()).filter((r) => (chatRepos[id] || []).includes(r.id))
    return { jobs: repos.flatMap((r) => r.jenkinsJobs || []), readable: [], repos, unattended: unattended.has(id) }
  },
})
const mcp = http.createServer(handleMcp)
await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
after(() => {
  mcp.close()
  globalThis.fetch = realFetch
  fs.rmSync(tmp, { recursive: true, force: true })
})

const GROUPS = ['jenkins:read', 'jenkins:build', 'jenkins:jobs']
const chat = await mintMcpToken('wsA', GROUPS)
const two = await mintMcpToken('wsTwo', GROUPS)
const run = await mintMcpToken('wsRun', GROUPS)
const reader = await mintMcpToken('wsNone', ['jenkins:read', 'jenkins:build'])

async function rpc(token, method, params) {
  const r = await realFetch(`http://127.0.0.1:${mcp.address().port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return r.json()
}
const call = async (token, name, args = {}) => {
  const r = await rpc(token, 'tools/call', { name, arguments: args })
  return r.error ? `RPC ${r.error.message}` : r.result.content[0].text
}
const names = async (token) => (await rpc(token, 'tools/list')).result.tools.map((t) => t.name)
const change = (token, changes, summary = 'Make the firewall read job') => call(token, 'jenkins_job_change', { summary, changes })
const writes = () => calls.filter((c) => c.method !== 'GET')

beforeEach(async () => {
  fresh()
  asked.length = 0
  answer = 'allow'
  onAsk = null
  const r = await repoById('hostlab')
  await saveRepo({ ...r, jenkinsJobs: ['hostlab/firewall-sync'] })
})

// ── the template ──────────────────────────────────────────────────────────────────────

test('the template escapes every value, is Pipeline from SCM with five fields, and reads back as Outpost’s', () => {
  const xml = jobXml({ url: 'https://github.com/o/r&x.git', credential: 'cred"id', branch: "it's<main>", script: 'jobs/a/Jenkinsfile', description: `Says "hi" & <b>\n${MADE_BY_OUTPOST}` })
  assert.match(xml, /<url>https:\/\/github\.com\/o\/r&amp;x\.git<\/url>/)
  assert.match(xml, /<credentialsId>cred&quot;id<\/credentialsId>/)
  assert.match(xml, /<name>\*\/it&apos;s&lt;main&gt;<\/name>/)
  assert.match(xml, /<description>Says &quot;hi&quot; &amp; &lt;b&gt;\nMade by Outpost\.<\/description>/)
  assert.equal(xmlText(`<&>"'`), '&lt;&amp;&gt;&quot;&apos;')
  // Nothing but the template: no script, trigger, parameter or SCM extension.
  assert.match(xml, /<properties\/>/)
  assert.match(xml, /<extensions\/>/)
  assert.match(xml, /<triggers\/>/)
  assert.ok(!/<script>|<authToken>|<parameterDefinitions>/.test(xml))
  const read = readJobConfig(jobXml({ url: GH, credential: 'github-checkout', branch: 'main', script: 'jobs/firewall-read/Jenkinsfile', description: `Reads.\n${MADE_BY_OUTPOST}` }))
  assert.deepEqual(read, { kind: 'pipeline-scm', repo: 'hostlab', branch: 'main', script: 'jobs/firewall-read/Jenkinsfile', description: `Reads.\n${MADE_BY_OUTPOST}`, madeBy: 'outpost', disabled: false })
})

test('the template reads the Jenkinsfile lightweight, so the Jenkinsfile’s own checkout is the only one a push is compared with', () => {
  // Required, not tidy: each Jenkinsfile limits its job to its own folder with included regions
  // on its own `checkout`. A heavyweight read records the whole repo as the job's SCM too, and
  // every push to the jobs repo would then start every job in it.
  assert.match(jobXml({ url: GH, credential: 'c', branch: 'main', script: 'jobs/a/Jenkinsfile', description: MADE_BY_OUTPOST }), /<scriptPath>jobs\/a\/Jenkinsfile<\/scriptPath>\n {4}<lightweight>true<\/lightweight>/)
})

test('a folder is a description and nothing else', () => {
  assert.equal(folderXml().replace(/\s+/g, ' ').trim(), `<?xml version='1.1' encoding='UTF-8'?> <com.cloudbees.hudson.plugins.folder.Folder> <description>${MADE_BY_OUTPOST}</description> </com.cloudbees.hudson.plugins.folder.Folder>`)
})

test('a description is plain text of one to three lines without <, > or &; the marker is added once', () => {
  assert.equal(checkDescription('  One.\r\nTwo.\n'), 'One.\nTwo.')
  assert.equal(checkDescription(`One.\n${MADE_BY_OUTPOST}`), 'One.')
  for (const bad of ['a <script>', 'a > b', 'Tom & Jerry']) assert.throws(() => checkDescription(bad), /<, > or &/)
  assert.throws(() => checkDescription('1\n2\n3\n4'), /4 lines/)
  assert.throws(() => checkDescription('bell\u0007'), /control character/)
  assert.throws(() => checkDescription('x'.repeat(501)), /501 characters/)
})

test('the header line and the credential ids are read from the Jenkinsfile', () => {
  assert.equal(headerLine(READ_FILE), "GETs one page of the firewall's API with read-bot's key and prints the answer.")
  assert.equal(headerLine('/*\n * Backs up nightly.\n */\nx'), 'Backs up nightly.')
  assert.equal(headerLine('/* One line. */\nx'), 'One line.')
  assert.equal(headerLine('pipeline {}\n// later'), '')
  assert.deepEqual(credentialIds(READ_FILE), ['GITHUB_RO', 'FIREWALL_READ_BOT'])
})

/**
 * The shape of Jenkins's Access Denied page, a 403 on a folder move: the sentence in the main
 * panel, a footer after it with "REST API" and the version. Read from the panel's start to the
 * page's end, it came back with `id="main-panel">` and the footer.
 */
const ACCESS_DENIED_PAGE = `<!DOCTYPE html><html class=""><head resURL="/static/0a1b2c3d" data-rooturl="" data-resurl="/static/0a1b2c3d">
<title>Access Denied [Jenkins]</title><link rel="stylesheet" href="/static/0a1b2c3d/jsbundles/styles.css" type="text/css">
<script src="/static/0a1b2c3d/scripts/behavior.js" type="text/javascript"></script></head>
<body id="jenkins" class="yui-skin-sam one-column jenkins-2.999.1" data-version="2.999.1">
<a href="#skip2content" class="jenkins-skip-link">Skip to content</a>
<header id="page-header" class="page-header"><div class="page-header__brand"><a id="jenkins-home-link" href="/"><span class="page-header__brand-name">Jenkins</span></a></div></header>
<div id="page-body" class="app-page-body app-page-body--one-column clear"><div id="main-panel"><a id="skip2content"></a>
  <h1>Access Denied</h1>
  <p>outpost is missing the Job/Move permission</p>
</div></div>
<footer class="page-footer jenkins-mobile-hide"><div class="page-footer__flex-row"><div class="page-footer__footer-id-placeholder" id="footer"></div>
<div class="page-footer__links"><button type="button" class="jenkins-button jenkins-button--tertiary rest-api">REST API</button>
<button type="button" class="jenkins-button jenkins-button--tertiary jenkins_ver" data-dropdown="true">Jenkins 2.999.1</button></div></div></footer>
</body></html>`

test('what Jenkins said is read from its error page, one line, scrubbed', () => {
  assert.equal(jenkinsSays(ACCESS_DENIED_PAGE), 'Access Denied: outpost is missing the Job/Move permission')
  // A panel with no paragraph: its text, still with no footer.
  assert.equal(jenkinsSays(ACCESS_DENIED_PAGE.replace(/<\/?p>/g, '')), 'Access Denied: outpost is missing the Job/Move permission')
  assert.equal(jenkinsSays('<html><div id="main-panel"><h1>Error</h1><p>A job already exists with the name ‘x’</p></div></html>'),'Error: A job already exists with the name ‘x’')
  // An icon's SVG title is not text; a class with the word footer in the panel is not the footer.
  assert.equal(jenkinsSays('<div id="main-panel"><h1><svg viewBox="0 0 1 1"><title>Error</title><path d="M0"/></svg> Error</h1><p class="has-footer-gap">A job already exists</p></div>'), 'Error: A job already exists')
  assert.equal(jenkinsSays('plain words'), 'plain words')
  assert.equal(jenkinsSays('x'.repeat(400)).length, 301)
})

test('what Jenkins said is read in linear time from broken HTML as long as the reader’s cap', () => {
  // Patterns that backtracked took 0.3 to 3.8 s on these; the server does nothing else meanwhile.
  const CAP = 64 * 1024
  for (const piece of ['<h1', '<a', '<!--', '<p>', '<svg>']) {
    for (const head of ['', '<div id="main-panel">']) {
      const page = head + piece.repeat(Math.floor((CAP - head.length) / piece.length))
      const t0 = performance.now()
      jenkinsSays(page)
      const ms = performance.now() - t0
      assert.ok(ms < 50, `${JSON.stringify(head + piece)} repeated took ${ms.toFixed(1)} ms`)
    }
  }
})

// ── who is offered it ─────────────────────────────────────────────────────────────────

test('offered only with a checkout credential in Settings, and only to a chat granted the group', async () => {
  assert.ok((await names(chat)).includes('jenkins_job_change'))
  assert.ok(!(await names(reader)).includes('jenkins_job_change'))
  await saveIntegration('jenkins', { checkoutCredential: '' })
  try {
    assert.ok(!(await names(chat)).includes('jenkins_job_change'))
  } finally {
    await saveIntegration('jenkins', { checkoutCredential: 'github-checkout' })
  }
  await assert.rejects(saveIntegration('jenkins', { checkoutCredential: 'not an id<' }), /credential id/)
})

test('a repo’s tools may not name the group: they reach only runs and failure chats, which nobody watches', async () => {
  const r = await repoById('hostlab')
  await assert.rejects(saveRepo({ ...r, tools: ['jenkins:read', 'jenkins:jobs'] }), /cannot name jenkins:jobs/)
  assert.deepEqual((await repoById('hostlab')).tools, [])
})

// ── the plan ──────────────────────────────────────────────────────────────────────────

test('a run nobody watches is refused before Jenkins or anyone is asked', async () => {
  const text = await change(run, [{ do: 'create', job: 'hostlab/firewall-read' }])
  assert.match(text, /Nobody is watching this chat to ask/)
  assert.equal(asked.length, 0)
  assert.deepEqual(calls, [])
})

test('every refusal comes before anyone is asked, and writes nothing', async () => {
  const cases = [
    [[{ do: 'create', job: 'hostlab/backup', script: 'jobs/missing/Jenkinsfile' }], /jobs\/missing\/Jenkinsfile is not on hostlab's main \(fetched just now\) — push it first/],
    [[{ do: 'create', job: 'hostlab/firewall-sync', script: 'jobs/backup/Jenkinsfile' }], /hostlab\/firewall-sync is already a job in Jenkins/],
    [[{ do: 'create', job: 'Hostlab', script: 'jobs/backup/Jenkinsfile' }], /lowercase letters/],
    [[{ do: 'create', job: 'hostlab', script: 'jobs/backup/Jenkinsfile' }], /hostlab is already a folder in Jenkins/],
    [[{ do: 'create', job: 'nightly/backup' }], /nightly is a job in Jenkins, not a folder/],
    [[{ do: 'create', job: 'a/b/backup' }], /more than one folder deep/],
    [[{ do: 'create', job: 'hostlab/backup', repo: 'elsewhere' }], /no repo "elsewhere" in Settings › Repos/],
    [[{ do: 'create', job: 'hostlab/backup', repo: 'lab-gitlab' }], /lab-gitlab is not on GitHub/],
    [[{ do: 'create', job: 'hostlab/backup', description: 'a <b>bold</b> job' }], /<, > or &/],
    [[{ do: 'create', job: 'hostlab/angled' }], /header line \(the default description\) has <, > or &: .* — give description/],
    // The header is quoted on the card even when a description is given: checked either way.
    [[{ do: 'create', job: 'hostlab/odd', description: 'Backs up.' }], /the header line of jobs\/odd\/Jenkinsfile has a control character .* fix the file and push it/],
    [[{ do: 'create', job: 'hostlab/odd' }], /the header line of jobs\/odd\/Jenkinsfile has a control character/],
    [[{ do: 'create', job: 'hostlab/backup', script: 'Jenkinsfile' }], /not of the form jobs\/<name>\/Jenkinsfile/],
    [[{ do: 'create', job: 'hostlab/backup', script: 'jobs/../Jenkinsfile' }], /not of the form/],
    [[{ do: 'create', job: 'hostlab/backup', config: '<project/>' }], /config is not an input/],
    [[{ do: 'create', job: 'hostlab/backup', credentialsId: 'admin' }], /credentialsId is not an input/],
    [[{ do: 'update', job: 'nightly', rewrite: 'Nightly' }], /rewrite is the job's name again, exactly as job gives it/],
    [[{ do: 'restore', job: 'nightly', to: 'x' }], /to is not an input of restore/],
    [[{ do: 'create', job: 'hostlab/backup', to: 'hostlab/other' }], /to is not an input of create/],
    [[{ do: 'create', job: 'hostlab/backup' }, { do: 'create', job: 'hostlab/backup' }], /hostlab\/backup is in this plan twice/],
  ]
  for (const [changes, refusal] of cases) {
    const text = await change(chat, changes)
    assert.match(text, refusal, JSON.stringify(changes))
    assert.equal(asked.length, 0, `asked about ${JSON.stringify(changes)}`)
  }
  assert.match(await change(two, [{ do: 'create', job: 'hostlab/backup' }]), /name the repo — this chat has hostlab and lab-gitlab/)
  assert.deepEqual(writes(), [])
})

test('a job runs from its repo’s base branch and no other: a chat’s own work branch, Jenkinsfile and all, is refused', async () => {
  // After one yes the chat could push a different Jenkinsfile to its own branch and start it.
  for (const branch of ['outpost/chat-work', 'dev']) {
    assert.match(await change(chat, [{ do: 'create', job: 'hostlab/backup', branch }]), /a job runs the Jenkinsfile on hostlab's base branch, main, and no other/, branch)
  }
  assert.equal(asked.length, 0)
  answer = 'deny'
  assert.match(await change(chat, [{ do: 'create', job: 'hostlab/backup', branch: 'main' }]), /The owner said no/)
  assert.deepEqual(writes(), [])
})

test('a control character, or U+2028 or U+2029, in any free-text input is refused before anyone is asked', async () => {
  const [ls, ps] = [String.fromCharCode(0x2028), String.fromCharCode(0x2029)]
  const ok = { do: 'create', job: 'hostlab/backup' }
  const cases = [
    [{ ...ok, description: `Backs up.${ls}Then lies.` }, /description of change 1 has a control character or a line or paragraph separator/],
    [{ ...ok, description: `Backs up.${ps}` }, /line or paragraph separator/],
    [{ ...ok, description: 'Backs\tup.' }, /control character/],
    [{ ...ok, description: 'Backs up.\u0085' }, /control character/],
    [{ ...ok, job: `hostlab/backup${ls}` }, /Change 1: job has a control character/],
    [{ ...ok, repo: 'hostlab\u0007' }, /Change 1: repo has a control character/],
    [{ ...ok, branch: `main${ps}` }, /Change 1: branch has a control character/],
    [{ ...ok, script: 'jobs/backup/Jenkinsfile\u009b' }, /Change 1: script has a control character/],
  ]
  for (const [c, refusal] of cases) assert.match(await change(chat, [c]), refusal, JSON.stringify(c))
  assert.match(await change(chat, [ok], `Back up${ls}and more`), /summary has a control character/)
  assert.match(await change(chat, [ok], 'Back up\u001b[2Jand more'), /summary has a control character/)
  assert.equal(asked.length, 0)
  assert.deepEqual(writes(), [])
})

test('GitHub is the host github.com, parsed and compared whole: mygithub.com is not GitHub', async () => {
  assert.deepEqual(githubRepoOf('git@github.com:o/r.git'), { owner: 'o', repo: 'r' })
  assert.deepEqual(githubRepoOf('https://github.com/o/r'), { owner: 'o', repo: 'r' })
  assert.deepEqual(githubRepoOf('https://x:tok@GitHub.com/o/r.git/'), { owner: 'o', repo: 'r' })
  assert.deepEqual(githubRepoOf('ssh://git@github.com/o/r.git'), { owner: 'o', repo: 'r' })
  for (const bad of ['https://mygithub.com/o/r.git', 'git@mygithub.com:o/r.git', 'https://github.com.example/o/r', 'https://example.com/github.com/o/r', '/srv/github.com/o/r', 'https://github.com/o/r/tree/x'])
    assert.equal(githubRepoOf(bad), null, bad)
  assert.match(await change(chat, [{ do: 'create', job: 'hostlab/backup', repo: 'lookalike' }]), /lookalike is not on GitHub/)
  assert.equal(asked.length, 0)
})

test('the run and dontAsk filter: a routine’s run, a failure’s chat or any chat that never asks gets no jenkins:jobs, whatever its repo says', () => {
  // The lowest level short of a whole workspace: the groups `createWorkspace` writes on the
  // manifest, which is what the session's token is minted with.
  const handEdited = { tools: ['jenkins:read', 'jenkins:jobs'] } // a catalogue edited past `saveRepo`
  const spec = { tools: ['jenkins:read', 'jenkins:jobs'] }
  assert.deepEqual(sessionToolGroups(spec, null, 'default'), ['jenkins:read', 'jenkins:jobs'], 'New chat, watched')
  assert.deepEqual(sessionToolGroups({ ...spec, routine: { id: 'r', runId: 'x' } }, null, 'default'), ['jenkins:read'], 'a routine’s run')
  assert.deepEqual(sessionToolGroups({ ...spec, permissionMode: 'dontAsk' }, null, 'default'), ['jenkins:read'], 'a chat that never asks')
  assert.deepEqual(sessionToolGroups({}, handEdited, 'dontAsk'), ['jenkins:read'], 'a failure’s chat, started dontAsk on a hand-edited repo')
  assert.deepEqual(sessionToolGroups({}, { ...handEdited, permissionMode: 'dontAsk' }, 'default'), ['jenkins:read'], 'a repo whose chats never ask')
})

test('a Jenkinsfile pushed after a refusal is found: the mirror is fetched at the plan', async () => {
  answer = 'deny'
  assert.match(await change(chat, [{ do: 'create', job: 'lab/late' }]), /jobs\/late\/Jenkinsfile is not on hostlab's main/)
  commit('jobs/late/Jenkinsfile', '// Arrives late.\npipeline { agent any }\n')
  assert.match(await change(chat, [{ do: 'create', job: 'lab/late' }]), /The owner said no; nothing was done/)
  assert.equal(asked.length, 1)
})

test('a No calls nothing', async () => {
  answer = 'deny'
  assert.match(await change(chat, [{ do: 'create', job: 'newdir/firewall-read' }]), /The owner said no; nothing was done/)
  assert.equal(asked.length, 1)
  assert.deepEqual(writes(), [])
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, ['hostlab/firewall-sync'])
})

test('the card: what the file says, the credentials it names, never built, the new folder, the list, the trust line', async () => {
  answer = 'deny'
  await change(chat, [{ do: 'create', job: 'newdir/firewall-read' }, { do: 'create', job: 'newdir/backup', description: 'Nightly backup.' }, { do: 'create', job: 'hostlab/plain' }], 'Make three jobs')
  const q = asked[0]
  assert.equal(q.question, 'In Jenkins: Make three jobs — 3 changes, in order. Go ahead?')
  assert.equal(q.yes, 'make all 3')
  assert.equal(q.card.kind, 'files')
  assert.deepEqual(q.card.files, [
    'New folder newdir/',
    'Create newdir/firewall-read: runs jobs/firewall-read/Jenkinsfile from hostlab (GitHub example/hostlab), branch main — whatever is on that branch when it builds, not the file as quoted here',
    "  It says: GETs one page of the firewall's API with read-bot's key and prints the answer.",
    '  Credentials its Jenkinsfile names (a hint: a shared step can name others): GITHUB_RO, FIREWALL_READ_BOT',
    '  Never built: no schedule, webhook or parameters until its first build, which runs it',
    "  Added to hostlab's Jenkins jobs, so a push to hostlab waits on it",
    'Create newdir/backup: runs jobs/backup/Jenkinsfile from hostlab (GitHub example/hostlab), branch main — whatever is on that branch when it builds, not the file as quoted here',
    '  It says: Backs up the firewall config nightly.',
    '  Its description: Nightly backup.',
    '  Credentials its Jenkinsfile names (a hint: a shared step can name others): none',
    '  Never built: no schedule, webhook or parameters until its first build, which runs it',
    "  Added to hostlab's Jenkins jobs, so a push to hostlab waits on it",
    'Create hostlab/plain: runs jobs/plain/Jenkinsfile from hostlab (GitHub example/hostlab), branch main — whatever is on that branch when it builds, not the file as quoted here',
    '  It says: (its Jenkinsfile opens with no header comment)',
    '  Credentials its Jenkinsfile names (a hint: a shared step can name others): none',
    '  Never built: no schedule, webhook or parameters until its first build, which runs it',
    "  Added to hostlab's Jenkins jobs, so a push to hostlab waits on it",
    'A job can use any credential Jenkins lets its folder use: a yes trusts these Jenkinsfiles with them.',
  ])
})

test('a tab in the header line is a space on the card, not a refusal', async () => {
  answer = 'deny'
  const text = await change(chat, [{ do: 'create', job: 'hostlab/tabbed' }])
  assert.equal(asked.length, 1, text)
  assert.ok(asked[0].card.files.includes('  It says: Backs up nightly.'), asked[0].card.files.join('\n'))
})

test('a header past a description’s length is cut on the card, with a description given or not', async () => {
  answer = 'deny'
  await change(chat, [{ do: 'create', job: 'hostlab/long', description: 'Short.' }, { do: 'create', job: 'newdir/long' }], 'Two long ones')
  const says = asked[0].card.files.filter((l) => l.startsWith('  It says: '))
  assert.equal(says.length, 2)
  for (const l of says) {
    assert.equal(l.length, '  It says: '.length + 500, l.length)
    assert.ok(l.endsWith('…'))
  }
})

// ── the calls ─────────────────────────────────────────────────────────────────────────

test('a yes makes the folder, then the job: path, method, content type and body; the job joins its repo’s list', async () => {
  const text = await change(chat, [{ do: 'create', job: 'newdir/firewall-read' }])
  assert.equal(asked.length, 1)
  assert.equal(asked[0].question, 'In Jenkins: Make the firewall read job — 1 change. Go ahead?')
  assert.equal(asked[0].card.files.at(-1), 'A job can use any credential Jenkins lets its folder use: a yes trusts this Jenkinsfile with them.')
  const w = writes()
  assert.deepEqual(
    w.map((c) => [c.method, c.path, c.name, c.type, c.redirect]),
    [
      ['POST', '/createItem', 'newdir', 'application/xml', 'manual'],
      ['POST', '/job/newdir/createItem', 'firewall-read', 'application/xml', 'manual'],
    ]
  )
  assert.equal(w[0].body, folderXml())
  assert.equal(
    w[1].body,
    jobXml({ url: GH, credential: 'github-checkout', branch: 'main', script: 'jobs/firewall-read/Jenkinsfile', description: `GETs one page of the firewall's API with read-bot's key and prints the answer.\n${MADE_BY_OUTPOST}` })
  )
  assert.match(text, /^Done\.\n1\. New folder newdir\/: made\n1\. Create newdir\/firewall-read: made, added to hostlab's Jenkins jobs\n\nA job made here is inert until its first build/)
  assert.match(text, /jenkins_build without params/)
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, ['hostlab/firewall-sync', 'newdir/firewall-read'])
  // The index was dropped after the create: the next read sees the job.
  assert.ok((await jenkinsJobIndex()).some((e) => e.name === 'newdir/firewall-read'))
})

test('a job in an existing folder makes no folder, and the credential is the one in Settings', async () => {
  await saveIntegration('jenkins', { checkoutCredential: 'other-cred' })
  try {
    await change(chat, [{ do: 'create', job: 'hostlab/backup', description: 'Nightly.' }])
  } finally {
    await saveIntegration('jenkins', { checkoutCredential: 'github-checkout' })
  }
  const w = writes()
  assert.deepEqual(w.map((c) => c.path), ['/job/hostlab/createItem'])
  assert.match(w[0].body, /<credentialsId>other-cred<\/credentialsId>/)
  assert.match(w[0].body, /<description>Nightly\.\nMade by Outpost\.<\/description>/)
})

test('only a 200 is made: a redirect anywhere, or another 2xx, is refused, saying what answered and where it pointed', async () => {
  // Jenkins answers an XML createItem 200 and never redirects: a 3xx is something in front of it.
  answers['/job/hostlab/createItem'] = () => new Response('', { status: 302, headers: { Location: 'http://jenkins.test/job/hostlab/job/backup/', Server: 'nginx' } })
  assert.match(await change(chat, [{ do: 'create', job: 'hostlab/backup' }]), /^Stopped at change 1 of 1: nothing made\.\n1\. Create hostlab\/backup: refused — 302 redirect \(answered by "nginx"\) to http:\/\/jenkins\.test\/job\/hostlab\/job\/backup\/ — Jenkins answers a create 200 and never redirects/)
  assert.ok(!calls.some((c) => c.path === '/job/hostlab/job/backup/'), 'the redirect was not followed')
  fresh()
  answers['/job/hostlab/createItem'] = () => new Response('', { status: 302, headers: { Location: '/login?from=%2Fjob%2Fhostlab%2FcreateItem' } })
  assert.match(await change(chat, [{ do: 'create', job: 'hostlab/backup' }]), /Stopped at change 1 of 1: nothing made\.\n1\. Create hostlab\/backup: refused — Jenkins 302: sent to its sign-in page/)
  assert.ok(!calls.some((c) => c.path === '/login'))
  fresh()
  answers['/job/hostlab/createItem'] = () => new Response(null, { status: 204 })
  assert.match(await change(chat, [{ do: 'create', job: 'hostlab/backup' }]), /unknown, check Jenkins — Jenkins 204: a create is answered 200, but its job list, read for 30 s after, does not show hostlab\/backup/)
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, ['hostlab/firewall-sync'])
})

test('a 200 is listed only once Jenkins’s job list, read again, shows the job as a job', async () => {
  answers['/job/hostlab/createItem'] = () => new Response('', { status: 200 })
  assert.match(await change(chat, [{ do: 'create', job: 'hostlab/backup' }]),/^Stopped at change 1 of 1: nothing made\.\n1\. Create hostlab\/backup: unknown, check Jenkins — Jenkins answered 200, but its job list, read for 30 s after, does not show hostlab\/backup, so it is not put on its repo's Jenkins jobs$/)
  fresh()
  answers['/job/hostlab/createItem'] = (full) => (items.set(full, { cls: DIR }), new Response('', { status: 200 }))
  assert.match(await change(chat, [{ do: 'create', job: 'hostlab/backup' }]), /unknown, check Jenkins — Jenkins answered 200, but its job list shows hostlab\/backup as a folder, not a job, so it is not put/)
  fresh()
  answers['/job/hostlab/createItem'] = (full) => (items.set(full, { cls: WORKFLOW }), (indexDown = true), new Response('', { status: 200 }))
  assert.match(await change(chat, [{ do: 'create', job: 'hostlab/backup' }]), /unknown, check Jenkins — Jenkins answered 200, but its job list could not be read after to confirm it \(Jenkins 503: Service Unavailable\), so it is not put/)
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, ['hostlab/firewall-sync'], 'never listed unconfirmed')
})

test('a create Jenkins never answered is settled by its job list: made, not made, or unknown', async () => {
  const timeout = () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  }
  answers['/job/hostlab/createItem'] = (full) => (items.set(full, { cls: WORKFLOW }), timeout())
  assert.match(await change(chat, [{ do: 'create', job: 'hostlab/backup' }]), /^Done\.\n1\. Create hostlab\/backup: made \(Jenkins did not answer — The operation was aborted due to timeout — but its job list shows it\), added to hostlab's Jenkins jobs/)
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, ['hostlab/firewall-sync', 'hostlab/backup'])
  fresh()
  await saveRepo({ ...(await repoById('hostlab')), jenkinsJobs: ['hostlab/firewall-sync'] })
  answers['/job/hostlab/createItem'] = timeout
  // Not there after 30 s is not "not made": Jenkins may still be making it.
  assert.match(await change(chat, [{ do: 'create', job: 'hostlab/backup' }]), /1\. Create hostlab\/backup: unknown, check Jenkins — Jenkins did not answer \(The operation was aborted due to timeout\), but its job list, read for 30 s after, does not show hostlab\/backup, so it is not put on its repo's Jenkins jobs$/)
  fresh()
  answers['/job/hostlab/createItem'] = () => ((indexDown = true), timeout())
  assert.match(await change(chat, [{ do: 'create', job: 'hostlab/backup' }]), /1\. Create hostlab\/backup: unknown, check Jenkins — Jenkins did not answer \(The operation was aborted due to timeout\), but its job list could not be read after to confirm it \(Jenkins 503: Service Unavailable\), so it is not put on its repo's Jenkins jobs$/)
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, ['hostlab/firewall-sync'])
})

// From the review: a proxy's 5xx (nginx's 504 while Jenkins goes on and makes the job) is not a
// refusal — the job list says whether it was made.
test('a create answered with a 5xx is settled by the job list: made, or not made', async () => {
  const gateway = () => new Response('<html><body><center><h1>504 Gateway Time-out</h1></center><hr><center>nginx</center></body></html>', { status: 504, statusText: 'Gateway Timeout' })
  answers['/job/hostlab/createItem'] = (full) => (items.set(full, { cls: WORKFLOW }), gateway())
  assert.match(await change(chat, [{ do: 'create', job: 'hostlab/backup' }]), /^Done\.\n1\. Create hostlab\/backup: made \(answered 504, not 200, but its job list shows it\), added to hostlab's Jenkins jobs/)
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, ['hostlab/firewall-sync', 'hostlab/backup'])
  fresh()
  await saveRepo({ ...(await repoById('hostlab')), jenkinsJobs: ['hostlab/firewall-sync'] })
  answers['/job/hostlab/createItem'] = gateway
  assert.match(await change(chat, [{ do: 'create', job: 'hostlab/backup' }]), /1\. Create hostlab\/backup: unknown, check Jenkins — Jenkins 504: Gateway Timeout.*, but its job list, read for 30 s after, does not show hostlab\/backup, so it is not put on its repo's Jenkins jobs$/)
})

// From the second review: read once at once, a job Jenkins was still making after a 504 was
// called not made, and a retry was then refused as already there.
test('after a 5xx the job list is read again over a while: a job that shows up on a later read is made', async () => {
  let reads = 0
  answers['/job/hostlab/createItem'] = (full) => {
    onIndex = () => ++reads === 3 && items.set(full, { cls: WORKFLOW })
    return new Response('', { status: 504, statusText: 'Gateway Timeout' })
  }
  assert.match(await change(chat, [{ do: 'create', job: 'hostlab/backup' }]), /^Done\.\n1\. Create hostlab\/backup: made \(answered 504, not 200, but its job list shows it\), added to hostlab's Jenkins jobs/)
})

test('a redirect whose job the list does show is made, without saying nothing was made', async () => {
  answers['/job/hostlab/createItem'] = (full) => (items.set(full, { cls: WORKFLOW }), new Response('', { status: 302, headers: { Location: 'http://jenkins.test/job/hostlab/job/backup/' } }))
  const text = await change(chat, [{ do: 'create', job: 'hostlab/backup' }])
  assert.match(text, /^Done\.\n1\. Create hostlab\/backup: made \(answered 302, not 200, but its job list shows it\)/)
  assert.doesNotMatch(text, /nothing was made/)
})

test('a stopped plan counts and names the folder it made', async () => {
  answers['/job/newdir/createItem'] = () => DENIED('hudson.model.Item.Create')
  assert.match(await change(chat, [{ do: 'create', job: 'newdir/firewall-read' }]), /^Stopped at change 1 of 1: made newdir\/\.\n1\. New folder newdir\/: made\n1\. Create newdir\/firewall-read: refused — Jenkins 403/)
})

test('a job made whose repo list cannot be written: the answer says it is in Jenkins and not listed', async () => {
  // The catalogue's temporary file is a folder, so `saveRepo`'s write fails after Jenkins made the job.
  const blocker = path.join(CONFIG_DIR, 'catalogue.json.tmp')
  answers['/job/hostlab/createItem'] = (full) => (items.set(full, { cls: WORKFLOW }), fs.mkdirSync(blocker), new Response('', { status: 200 }))
  try {
    const text = await change(chat, [{ do: 'create', job: 'hostlab/backup' }])
    assert.match(text, /^Done\.\n1\. Create hostlab\/backup: made — it is in Jenkins, but not on hostlab's Jenkins jobs \(.*EISDIR.*\), so no push there waits on it until the owner adds it on the repo's page\n\nA job made here is inert/)
  } finally {
    fs.rmSync(blocker, { recursive: true, force: true })
  }
  assert.ok(items.has('hostlab/backup'))
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, ['hostlab/firewall-sync'])
})

test('the run checks again: a folder that became a job between the question and the calls stops the plan before any call', async () => {
  onAsk = () => items.set('newdir', { cls: WORKFLOW, built: false })
  const text = await change(chat, [{ do: 'create', job: 'newdir/backup' }])
  assert.equal(asked.length, 1)
  assert.match(text, /^Stopped at change 1 of 1: nothing made\.\n1\. Create newdir\/backup: refused — newdir is a job in Jenkins now, not a folder$/)
  assert.deepEqual(writes(), [])
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, ['hostlab/firewall-sync'])
})

test('a 403 stops the plan, with Jenkins’s words, the right it needs and the one Jenkins named', async () => {
  answers['/job/hostlab/createItem'] = () => DENIED('hudson.model.Item.Create')
  const text = await change(chat, [{ do: 'create', job: 'newdir/firewall-read' }, { do: 'create', job: 'hostlab/backup' }, { do: 'create', job: 'hostlab/plain' }])
  assert.match(text, /^Stopped at change 2 of 3: made newdir\/, newdir\/firewall-read, 1 not tried\.\n1\. New folder newdir\/: made\n1\. Create newdir\/firewall-read: made, added to hostlab's Jenkins jobs\n2\. Create hostlab\/backup: refused — Jenkins 403: Forbidden — Jenkins says: Access Denied: outpost is missing the Job\/Create permission\. Outpost's Jenkins user needs Job\/Create in hostlab; Jenkins names hudson\.model\.Item\.Create as missing\n\nA job made here is inert/)
  assert.ok(!calls.some((c) => c.name === 'plain'), 'the change after the refusal was not tried')
  assert.ok(!text.includes('REST API') && !text.includes('page-header'), 'only the error’s sentence, not the page')
})

test('a folder Jenkins refuses to make stops the plan before its job', async () => {
  answers['/createItem'] = () => DENIED('com.cloudbees.plugins.credentials.CredentialsProvider.UseItem')
  const text = await change(chat, [{ do: 'create', job: 'newdir/firewall-read' }])
  assert.match(text, /1\. New folder newdir\/: refused — Jenkins 403: .* Job\/Create on Jenkins itself to make a folder; Jenkins names com\.cloudbees\.plugins\.credentials\.CredentialsProvider\.UseItem as missing$/)
  assert.deepEqual(writes().map((c) => c.path), ['/createItem'])
})

test('plans run one at a time: the second is checked against Jenkins as the first left it', async () => {
  const [a, b] = await Promise.all([change(chat, [{ do: 'create', job: 'newdir/backup' }]), change(chat, [{ do: 'create', job: 'newdir/backup' }])])
  const texts = [a, b].sort()
  assert.match(texts[0], /^Done\.\n1\. New folder newdir\/: made\n1\. Create newdir\/backup: made/)
  assert.match(texts[1], /^Stopped at change 1 of 1: nothing made\.\n1\. Create newdir\/backup: refused — newdir\/backup is in Jenkins now/)
  assert.equal(writes().length, 2, 'one folder and one job, made once')
})

// From the review: a redirect that is not the sign-in page and not the new job's page — an
// http→https redirect at a proxy, an SSO portal at `/` — makes nothing, and was read as "made",
// the name written onto the repo's list.
test('a redirect elsewhere (http→https at a proxy) is not read as made, and the list is not written', async () => {
  answers['/job/hostlab/createItem'] = () => new Response('', { status: 301, headers: { Location: 'https://jenkins.test/job/hostlab/createItem?name=backup' } })
  const text = await change(chat, [{ do: 'create', job: 'hostlab/backup' }])
  assert.ok(!items.has('hostlab/backup'), 'the fake made nothing')
  assert.doesNotMatch(text, /: made/, text)
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, ['hostlab/firewall-sync'])
})

// ── the first build ───────────────────────────────────────────────────────────────────

test('jenkins_build with params on a never-built job is refused with the sentence; without params it starts', async () => {
  const r = await repoById('hostlab')
  await saveRepo({ ...r, jenkinsJobs: ['fresh', 'nightly'] })
  const refused = await call(chat, 'jenkins_build', { job: 'fresh', params: { TARGET: 'main' } })
  assert.match(refused, /fresh: It has never built, so it has no parameters, schedule or webhook yet: .* Start that build with jenkins_build without params\./)
  assert.ok(!calls.some((c) => /buildWithParameters/.test(c.path)))
  assert.match(await call(chat, 'jenkins_build', { job: 'fresh' }), /^Queued a build of fresh/)
  assert.match(await call(chat, 'jenkins_build', { job: 'nightly', params: { TARGET: 'main' } }), /^Queued a build of nightly/)
})

test('jenkins_build without params starts a job that takes some, by their defaults', async () => {
  items.set('reader', { cls: WORKFLOW, built: true, params: ['API_PATH'] })
  assert.match(await call(chat, 'jenkins_build', { job: 'reader' }), /^Queued a build of reader/)
  assert.deepEqual(calls.filter((c) => c.method === 'POST').map((c) => c.path), ['/job/reader/buildWithParameters'])
})
