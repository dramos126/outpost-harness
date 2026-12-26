// Changing Jenkins jobs from a chat (integrations-ci-jobs.md, docs/proposals/jenkins-jobs.md
// phase 3): `update`, `move` (and rename), `disable`, `enable` and `delete` through Outpost's real
// MCP handler, catalogue, secret store and saved-config store, against a Jenkins faked at the
// fetch seam. What it holds: the template check on each kind of config; an update keeps every
// field not given and carries `<properties>` and `<disabled>` byte for byte; a hand-made job's
// update and move refused naming what differs by kind, never a value; the busy refusal; a
// redirect counted only once the job list shows it; a move then a rename; the catalogue's lists
// and push steps following a move or delete, `refreshedBy` named; a hand-made job's config saved
// before it is deleted, 0700 and 0600, and no save no delete; the cards' history wording; no
// planted secret anywhere in a card, an answer or the log. Then part B (integrations-ci-jobs-hand.md):
// `rewrite` refused unless it repeats `job`, alone, on a hand-made Pipeline job; its card's three
// lists by kind; the save before the write, none on a No, no write when it fails; `restore` of
// the newest or the `saved` copy with the current properties carried, refused when changed since;
// a cron spec shown only when every line parses.
import { test, mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-jenkins-edits-'))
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
let onAsk = null
const structured = await import('../server/launchers/structured.mjs')
mock.module('../server/launchers/structured.mjs', {
  namedExports: { ...structured, awaitApproval: async (_ws, req) => (asked.push(req.input), onAsk?.(), { behavior: answer }) },
})

const { saveIntegration, MADE_BY_OUTPOST } = await import('../server/integrations.mjs')
const { configureMcp, handleMcp, mintMcpToken } = await import('../server/mcp/index.mjs')
const { SETTLE_WAITS_MS } = await import('../server/jenkins-jobs.mjs')
SETTLE_WAITS_MS.fill(0)
const { jobXml, checkJob, carry, fingerprint } = await import('../server/jenkins-job-xml.ts')
const { CONFIGS_DIR, KEEP_DAYS, saveConfig, savedFor, pruneSaved, carrySaved } = await import('../server/jenkins-configs.ts')
const { cronShown, propertiesWords } = await import('../server/jenkins-job-hand.ts')
const { saveRepo, repoById } = await import('../server/workspaces/catalogue.mjs')
const { mirrorPath } = await import('../server/workspaces/git.mjs')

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
commit('jobs/sync/Jenkinsfile', "// Plans the firewall rules to sync.\npipeline { agent any; environment { K = credentials('SYNC_KEY') } }\n")
commit('jobs/firewall-sync/Jenkinsfile', '// Plans.\npipeline { agent any }\n')
commit('jobs/firewall-read/Jenkinsfile', '// Reads.\npipeline { agent any }\n')
commit('jobs/inline/Jenkinsfile', '// Deploys.\npipeline { agent any }\n')
commit('.outpost/data.json', JSON.stringify({ datasets: [{ name: 'rules', env: 'RULES_DIR', access: 'read', refreshedBy: 'hostlab/firewall-sync' }] }))
const mirror = mirrorPath('hostlab')
execFileSync('git', ['clone', '-q', '--bare', src, mirror])
sh(mirror, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
sh(mirror, 'config', `url.${src}.insteadOf`, GH)
sh(mirror, 'fetch', '-q', 'origin')

await saveRepo({ name: 'hostlab', url: GH })
const OTHER = 'https://github.com/example/other.git'
await saveRepo({ name: 'other', url: OTHER })

// ── the configs ───────────────────────────────────────────────────────────────────────

/** Planted in every place a hand-made config can hold a secret: it must never leave. */
const MARKER = 'PLANTED-SECRET-7f3a9c'

const scm = ({ url = GH, branch = '*/main', script = 'jobs/firewall-sync/Jenkinsfile', extensions = '<extensions/>', lightweight = 'true' } = {}) => `
  <definition class="org.jenkinsci.plugins.workflow.cps.CpsScmFlowDefinition" plugin="workflow-cps@1000.v0a_1b_2c3d4e5f">
    <scm class="hudson.plugins.git.GitSCM" plugin="git@5.0.0">
      <configVersion>2</configVersion>
      <userRemoteConfigs>
        <hudson.plugins.git.UserRemoteConfig>
          <url>${url}</url>
          <credentialsId>github-checkout</credentialsId>
        </hudson.plugins.git.UserRemoteConfig>
      </userRemoteConfigs>
      <branches>
        <hudson.plugins.git.BranchSpec>
          <name>${branch}</name>
        </hudson.plugins.git.BranchSpec>
      </branches>
      <doGenerateSubmoduleConfigurations>false</doGenerateSubmoduleConfigurations>
      <submoduleCfg class="empty-list"/>
      ${extensions}
    </scm>
    <scriptPath>${script}</scriptPath>
    <lightweight>${lightweight}</lightweight>
  </definition>`

/** What a build's `properties([...])` wrote: a parameter with a default, a schedule, a discarder. Odd spacing and a CR, to be carried as they are. */
const PROPERTIES = `<properties>
    <jenkins.model.BuildDiscarderProperty>
      <strategy class="hudson.tasks.LogRotator"><daysToKeep>-1</daysToKeep><numToKeep>20</numToKeep></strategy>
    </jenkins.model.BuildDiscarderProperty>
    <hudson.model.ParametersDefinitionProperty>
      <parameterDefinitions>
        <hudson.model.StringParameterDefinition>
          <name>TARGET</name>
          <defaultValue>main</defaultValue>&#xd;
        </hudson.model.StringParameterDefinition>
      </parameterDefinitions>
    </hudson.model.ParametersDefinitionProperty>
    <org.jenkinsci.plugins.workflow.job.properties.PipelineTriggersJobProperty>
      <triggers><hudson.triggers.TimerTrigger><spec>H 3 * * *</spec></hudson.triggers.TimerTrigger></triggers>
    </org.jenkinsci.plugins.workflow.job.properties.PipelineTriggersJobProperty>
  </properties>`

/** Outpost's job as it wrote it. */
const WRITTEN = jobXml({ url: GH, credential: 'github-checkout', branch: 'main', script: 'jobs/firewall-sync/Jenkinsfile', description: `Plans.\n${MADE_BY_OUTPOST}` })

/** The same as Jenkins reads it back after a build: plugin versions, empty actions, the git plugin's defaults, properties, disabled. */
const BUILT = `<?xml version='1.1' encoding='UTF-8'?>
<flow-definition plugin="workflow-job@1000.v0a_1b_2c3d4e5f">
  <actions/>
  <description>Plans.&#xd;
Made by Outpost.</description>
  <keepDependencies>false</keepDependencies>
  ${PROPERTIES}${scm()}
  <triggers/>
  <disabled>true</disabled>
</flow-definition>`

/** Outpost's, then edited by hand with the marker kept: a build token and an extension. */
const EDITED = BUILT.replace('<triggers/>', '<triggers/>\n  <authToken>edited-token</authToken>').replace('<extensions/>', '<extensions><hudson.plugins.git.extensions.impl.CleanBeforeCheckout/></extensions>')

/** Made with Jenkins's "Copy from" a hand-made job whose description carried the marker. */
const COPIED = BUILT.replace(scm(), scm({ branch: 'refs/heads/main', lightweight: 'false' }))

/** Made by hand: a secret in every place one can sit. */
const HAND = `<?xml version='1.1' encoding='UTF-8'?>
<flow-definition plugin="workflow-job@1000.v0a_1b_2c3d4e5f">
  <actions/>
  <description>Reads with key ${MARKER}
second line</description>
  <keepDependencies>false</keepDependencies>
  <properties>
    <hudson.model.ParametersDefinitionProperty><parameterDefinitions><hudson.model.StringParameterDefinition><name>TOKEN</name><defaultValue>${MARKER}</defaultValue></hudson.model.StringParameterDefinition></parameterDefinitions></hudson.model.ParametersDefinitionProperty>
  </properties>${scm({
    url: `https://user:${MARKER}@github.com/example/firewall-scripts.git`,
    branch: '*/master',
    script: 'Jenkinsfile',
    extensions: `<extensions><hudson.plugins.git.extensions.impl.CleanBeforeCheckout/><hudson.plugins.git.extensions.impl.SparseCheckoutPaths><sparseCheckoutPaths><hudson.plugins.git.extensions.impl.SparseCheckoutPath><path>${MARKER}</path></hudson.plugins.git.extensions.impl.SparseCheckoutPath></sparseCheckoutPaths></hudson.plugins.git.extensions.impl.SparseCheckoutPaths></extensions>`,
  })}
  <triggers/>
  <authToken>${MARKER}</authToken>
  <disabled>false</disabled>
</flow-definition>`

const INLINE = `<?xml version='1.1' encoding='UTF-8'?>
<flow-definition plugin="workflow-job@1000.v0a_1b_2c3d4e5f">
  <description>Made by Outpost.</description>
  <keepDependencies>false</keepDependencies>
  <properties/>
  <definition class="org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition" plugin="workflow-cps@1000.v0a_1b_2c3d4e5f">
    <script>node {
  sh 'deploy --token ${MARKER}'
}</script>
    <sandbox>true</sandbox>
  </definition>
  <triggers/>
  <disabled>false</disabled>
</flow-definition>`

const FREESTYLE = `<?xml version='1.1' encoding='UTF-8'?>
<project>
  <description>Made by Outpost.</description>
  <properties/>
  <scm class="hudson.scm.NullSCM"/>
  <disabled>false</disabled>
  <builders><hudson.tasks.Shell><command>curl ${MARKER}</command></hudson.tasks.Shell></builders>
</project>`

const MULTIBRANCH_XML = `<?xml version='1.1' encoding='UTF-8'?>
<org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject plugin="workflow-multibranch@1000.v0a_1b_2c3d4e5f">
  <description>Made by Outpost.</description>
</org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject>`

// ── the template check ────────────────────────────────────────────────────────────────

test('the template check: Outpost’s own as written, as read back, and after a build pass; every other kind is hand-made, named by kind', () => {
  for (const xml of [WRITTEN, BUILT, BUILT.replace(/ plugin="[^"]*"/g, '')]) {
    const c = checkJob(xml)
    assert.equal(c.outposts, true, JSON.stringify(c.differs))
  }
  assert.deepEqual(checkJob(EDITED).differs, ['a token to start it by URL', '1 SCM extension (CleanBeforeCheckout)'])
  assert.equal(checkJob(EDITED).outposts, false)
  assert.deepEqual(checkJob(COPIED).differs, ['a branch spec of another form', 'a full checkout before the Jenkinsfile is read'])
  assert.equal(checkJob(COPIED).madeBy, 'outpost', 'the marker alone')
  assert.equal(checkJob(COPIED).outposts, false)
  assert.deepEqual(checkJob(HAND).differs, ['a token to start it by URL', '2 SCM extensions (CleanBeforeCheckout, SparseCheckoutPaths)'])
  assert.equal(checkJob(HAND).madeBy, 'hand')
  assert.deepEqual(checkJob(INLINE).differs, ['an inline script (3 lines)'])
  assert.equal(checkJob(INLINE).outposts, false)
  assert.deepEqual([checkJob(FREESTYLE).kind, checkJob(FREESTYLE).outposts], ['freestyle', false])
  assert.deepEqual([checkJob(MULTIBRANCH_XML).kind, checkJob(MULTIBRANCH_XML).outposts], ['multibranch', false])
  // A marker missing from an otherwise exact template is hand-made too: the owner took it back.
  assert.equal(checkJob(WRITTEN.replace(`\n${MADE_BY_OUTPOST}`, '')).outposts, false)
  for (const xml of [EDITED, COPIED, HAND, INLINE]) for (const d of checkJob(xml).differs) assert.ok(!d.includes(MARKER), d)
})

test('a list of what differs past twenty ends “and N more”', () => {
  const many = Array.from({ length: 25 }, (_, k) => `<x.Ext${k}/>`).join('')
  const d = checkJob(BUILT.replace('<extensions/>', `<extensions>${many}</extensions>`)).differs
  assert.match(d[0], /^25 SCM extensions \(Ext0, .*Ext19, and 5 more\)$/)
})

test('carry puts <properties> and <disabled> into a new config byte for byte, and the description when asked', () => {
  const next = jobXml({ url: GH, credential: 'c', branch: 'main', script: 'jobs/sync/Jenkinsfile', description: `New.\n${MADE_BY_OUTPOST}` })
  const out = carry(next, BUILT, ['properties', 'disabled'])
  assert.ok(out.includes(PROPERTIES))
  assert.ok(out.includes('<disabled>true</disabled>'))
  assert.ok(out.includes('<description>New.\nMade by Outpost.</description>'))
  assert.ok(carry(next, BUILT, ['properties', 'disabled', 'description']).includes('<description>Plans.&#xd;\nMade by Outpost.</description>'))
  assert.equal(fingerprint(BUILT), fingerprint(BUILT.replace(PROPERTIES, '<properties/>').replace('<disabled>true', '<disabled>false')), 'properties and disabled aside')
  assert.notEqual(fingerprint(BUILT), fingerprint(EDITED))
})

// ── a Jenkins ─────────────────────────────────────────────────────────────────────────

const WORKFLOW = 'org.jenkinsci.plugins.workflow.job.WorkflowJob'
const DIR = 'com.cloudbees.hudson.plugins.folder.Folder'
const MB = 'org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject'
const DAY = Date.UTC(2026, 11, 20, 12)
/** What is in Jenkins: full name → { cls, config, builds, inQueue }. */
let items
/** Per `METHOD path`, an answer instead of the fake's own: a function of the call. */
let answers
/** Run on each write, before the fake does it: what the server had done by then. */
let onWrite = null
/** Run on each read of a job's builds, by its name: a build that starts while Outpost works. */
let onActivity = null
/** Jenkins's job list answered with a sign-in page, 200, while this is set. */
let indexPage = false
const calls = []
const builds = (n, building = false) => Array.from({ length: n }, (_, k) => ({ number: n - k, building: building && k === 0, timestamp: DAY - k * 3600e3 }))
const fresh = () => {
  onWrite = null
  onActivity = null
  indexPage = false
  items = new Map([
    ['hostlab', { cls: DIR }],
    ['lab', { cls: DIR }],
    ['hostlab/firewall-sync', { cls: WORKFLOW, config: BUILT, builds: builds(48) }],
    ['hostlab/edited', { cls: WORKFLOW, config: EDITED, builds: builds(3) }],
    ['firewall-read', { cls: WORKFLOW, config: HAND, builds: builds(48) }],
    ['inline', { cls: WORKFLOW, config: INLINE, builds: [] }],
    ['freestyle', { cls: WORKFLOW, config: FREESTYLE, builds: builds(1) }],
    ['docs-site', { cls: MB, config: MULTIBRANCH_XML }],
    ['busy', { cls: WORKFLOW, config: WRITTEN, builds: builds(2, true) }],
    ['queued', { cls: WORKFLOW, config: WRITTEN, builds: builds(2), inQueue: true }],
  ])
  answers = {}
  calls.length = 0
}
const index = () => ({
  jobs: [...items]
    .filter(([n]) => !n.includes('/'))
    .map(([n, it]) => (it.cls === DIR ? { _class: DIR, name: n, jobs: [...items].filter(([c]) => c.startsWith(`${n}/`)).map(([c, x]) => ({ _class: x.cls, name: c.slice(n.length + 1) })) } : { _class: it.cls, name: n })),
})
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const moved = (to) => new Response('', { status: 302, headers: { Location: `http://jenkins.test/${to.split('/').map((p) => `job/${p}/`).join('')}` } })
const DENIED = (perm) =>
  new Response('<html><div id="main-panel"><h1>Access Denied</h1><p>outpost is missing the Job/Delete permission</p></div></html>', { status: 403, statusText: 'Forbidden', headers: { 'X-Required-Permission': perm } })

const realFetch = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url))
  if (u.hostname !== 'jenkins.test') return realFetch(url, init)
  const method = init.method || 'GET'
  const call = { method, path: u.pathname, query: u.search, type: init.headers?.['Content-Type'], body: init.body, redirect: init.redirect }
  calls.push(call)
  if (u.pathname === '/api/json') return indexPage ? new Response('<html><body>Sign in</body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }) : json(index())
  const create = /^((?:\/job\/[^/]+)*)\/createItem$/.exec(u.pathname)
  if (create && method === 'POST') {
    const folder = create[1].replace(/^\/job\//, '')
    items.set([folder, u.searchParams.get('name')].filter(Boolean).join('/'), { cls: WORKFLOW, config: String(init.body), builds: [] })
    return new Response('', { status: 200 })
  }
  const m = /^((?:\/job\/[^/]+)+)\/(config\.xml|api\/json|move\/move|confirmRename|disable|enable|doDelete)$/.exec(u.pathname)
  if (!m) return new Response('Not found', { status: 404 })
  const name = m[1].replace(/^\/job\//, '').replace(/\/job\//g, '/')
  const a = answers[`${method} ${u.pathname}`]
  if (method !== 'GET') onWrite?.(call)
  if (a) return a(name, u)
  const it = items.get(name)
  if (!it) return new Response('Not found', { status: 404 })
  if (m[2] === 'api/json') onActivity?.(name, it)
  if (m[2] === 'api/json') return json({ _class: it.cls, inQueue: Boolean(it.inQueue), builds: it.builds || [] })
  if (m[2] === 'config.xml') {
    if (method === 'GET') return new Response(it.config, { status: 200 })
    it.config = String(init.body)
    return new Response('', { status: 200 })
  }
  if (method !== 'POST') return new Response('', { status: 405 })
  if (m[2] === 'disable' || m[2] === 'enable') {
    it.config = it.config.replace(/<disabled>\w+<\/disabled>/, `<disabled>${m[2] === 'disable'}</disabled>`)
    return moved(name)
  }
  if (m[2] === 'doDelete') {
    items.delete(name)
    return new Response('', { status: 302, headers: { Location: 'http://jenkins.test/' } })
  }
  const to = m[2] === 'move/move' ? [u.searchParams.get('destination').replace(/^\/+/, ''), name.split('/').pop()].filter(Boolean).join('/') : [...name.split('/').slice(0, -1), u.searchParams.get('newName')].join('/')
  items.delete(name)
  items.set(to, it)
  return moved(to)
}

await saveIntegration('jenkins', { url: 'http://jenkins.test/', user: 'outpost', token: 'jenkins-api-token-0123456789', checkoutCredential: 'github-checkout' })

const logged = []
for (const k of ['log', 'warn', 'error', 'info']) {
  const real = console[k]
  console[k] = (...args) => (logged.push(args.map(String).join(' ')), real.apply(console, args))
}

configureMcp({
  roster: async () => ({ threads: [] }),
  routineContextFor: async () => ({ unattended: false, repos: [], model: '' }),
  jenkinsAccessFor: async () => {
    const r = await repoById('hostlab')
    return { jobs: r.jenkinsJobs || [], readable: [], repos: [r], unattended: false }
  },
})
const mcp = http.createServer(handleMcp)
await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
after(() => {
  mcp.close()
  globalThis.fetch = realFetch
  fs.rmSync(tmp, { recursive: true, force: true })
})

const chat = await mintMcpToken('wsA', ['jenkins:read', 'jenkins:jobs'])
const call = async (name, args = {}) => {
  const r = await realFetch(`http://127.0.0.1:${mcp.address().port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${chat}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }).then((x) => x.json())
  return r.error ? `RPC ${r.error.message}` : r.result.content[0].text
}
const change = (changes, summary = 'Tidy the jobs') => call('jenkins_job_change', { summary, changes })
const writes = () => calls.filter((c) => c.method !== 'GET')

beforeEach(async () => {
  fresh()
  asked.length = 0
  answer = 'allow'
  onAsk = null
  fs.rmSync(CONFIGS_DIR, { recursive: true, force: true })
  fs.rmSync(path.join(process.env.OUTPOST_DATA, 'jenkins-configs.json'), { force: true })
  const r = await repoById('hostlab')
  await saveRepo({
    ...r,
    jenkinsJobs: ['hostlab/firewall-sync', 'firewall-read'],
    jenkinsFailureChats: ['hostlab/firewall-sync'],
    push: 'custom',
    pushCustom: { sentence: 'push to main, then run the plan', steps: [{ kind: 'push', to: '$MAIN' }, { kind: 'jenkins', job: 'hostlab/firewall-sync', params: {} }] },
  })
})

// ── update ────────────────────────────────────────────────────────────────────────────

test('an update keeps every field not given and carries <properties>, <disabled> and the description byte for byte', async () => {
  const text = await change([{ do: 'update', job: 'hostlab/firewall-sync', script: 'jobs/sync/Jenkinsfile' }])
  assert.equal(asked.length, 1)
  assert.deepEqual(asked[0].card.files, [
    'Update hostlab/firewall-sync: script jobs/firewall-sync/Jenkinsfile → jobs/sync/Jenkinsfile',
    '  It says: Plans the firewall rules to sync.',
    '  Credentials its Jenkinsfile names (a hint: a shared step can name others): SYNC_KEY',
    'A job can use any credential Jenkins lets its folder use: a yes trusts this Jenkinsfile with them.',
  ])
  assert.equal(asked[0].yes, 'update hostlab/firewall-sync')
  const w = writes()
  assert.deepEqual(
    w.map((c) => [c.method, c.path, c.type, c.redirect]),
    [['POST', '/job/hostlab/job/firewall-sync/config.xml', 'application/xml', 'manual']]
  )
  const body = w[0].body
  assert.ok(body.includes(PROPERTIES), 'properties byte for byte')
  assert.ok(body.includes('<disabled>true</disabled>'), 'disabled as it was')
  assert.ok(body.includes('<description>Plans.&#xd;\nMade by Outpost.</description>'), 'the description as it was')
  assert.match(body, /<scriptPath>jobs\/sync\/Jenkinsfile<\/scriptPath>/)
  assert.match(body, /<url>https:\/\/github\.com\/example\/hostlab\.git<\/url>/)
  assert.match(body, /<name>\*\/main<\/name>/)
  assert.equal(text, 'Done.\n1. Update hostlab/firewall-sync: updated')
})

test('an update of the description alone reads no repo, and says the new one', async () => {
  answer = 'deny'
  await change([{ do: 'update', job: 'hostlab/firewall-sync', description: 'Plans the rules.' }])
  assert.deepEqual(asked[0].card.files.slice(0, 1), ['Update hostlab/firewall-sync: description → "Plans the rules."'])
  assert.deepEqual(writes(), [])
})

test('an update of a hand-made job is refused before anyone is asked, naming what differs by kind and no value', async () => {
  const cases = [
    ['firewall-read', /firewall-read was made by hand, or edited by hand since Outpost made it: it has a token to start it by URL; 2 SCM extensions \(CleanBeforeCheckout, SparseCheckoutPaths\), which Outpost's template does not\. Outpost updates only its own jobs/],
    ['hostlab/edited', /it has a token to start it by URL; 1 SCM extension \(CleanBeforeCheckout\)/],
    ['inline', /it has an inline script \(3 lines\)/],
    ['freestyle', /freestyle is a freestyle job, not a Pipeline job — Jenkins will not change a job's kind through its config: create its replacement, then delete it/],
    ['docs-site', /docs-site is a multibranch job, which is not changed from a chat/],
    ['hostlab', /hostlab is a folder — Outpost never renames, moves, reconfigures or deletes a folder/],
    ['nothing-here', /Jenkins has no nothing-here/],
    ['shouty', /Jenkins names it Shouty, which is not a name Outpost's rule takes/],
  ]
  items.set('Shouty', { cls: WORKFLOW, config: WRITTEN, builds: [] })
  for (const [job, refusal] of cases) {
    const text = await change([{ do: 'update', job, description: 'New.' }])
    assert.match(text, refusal, job)
    assert.ok(!text.includes(MARKER), text)
  }
  assert.match(await change([{ do: 'update', job: 'hostlab/firewall-sync', script: 'jobs/firewall-sync/Jenkinsfile' }]), /the update changes nothing/)
  assert.match(await change([{ do: 'update', job: 'hostlab/firewall-sync' }]), /an update names what changes/)
  assert.match(await change([{ do: 'update', job: 'hostlab/firewall-sync', branch: 'dev' }]), /base branch, main, and no other/)
  assert.equal(asked.length, 0)
  assert.deepEqual(writes(), [])
})

test('an update whose job changed between the question and the run writes nothing', async () => {
  onAsk = () => (items.get('hostlab/firewall-sync').config = EDITED)
  const text = await change([{ do: 'update', job: 'hostlab/firewall-sync', description: 'New.' }])
  assert.match(text, /^Stopped at change 1 of 1: nothing changed\.\n1\. Update hostlab\/firewall-sync: refused — hostlab\/firewall-sync changed in Jenkins since this plan was asked/)
  assert.deepEqual(writes(), [])
})

// ── move and rename ───────────────────────────────────────────────────────────────────

test('a move to another folder and name is a move then a rename, each confirmed; the catalogue follows and refreshedBy is named', async () => {
  const text = await change([{ do: 'move', job: 'hostlab/firewall-sync', to: 'lab/sync' }])
  assert.deepEqual(asked[0].card.files, ["Move hostlab/firewall-sync → lab/sync: keeps its 48 builds and their numbers; renamed on hostlab's Jenkins jobs and failure chats and custom push"])
  assert.deepEqual(
    writes().map((c) => [c.method, c.path, c.query, c.redirect]),
    [
      ['POST', '/job/hostlab/job/firewall-sync/move/move', '?destination=/lab', 'manual'],
      ['POST', '/job/lab/job/firewall-sync/confirmRename', '?newName=sync', 'manual'],
    ]
  )
  assert.ok(items.has('lab/sync'))
  assert.match(text, /^Done\.\n1\. Move hostlab\/firewall-sync → lab\/sync: moved, keeping its builds; renamed on hostlab's Jenkins jobs and failure chats and custom push\n/, 'said once, though the lists followed it twice')
  assert.match(text, /\n\nStill saying hostlab\/firewall-sync, which Outpost does not rewrite: hostlab's \.outpost\/data\.json \(refreshedBy of rules\): change it through git\.$/)
  const r = await repoById('hostlab')
  assert.deepEqual(r.jenkinsJobs, ['lab/sync', 'firewall-read'])
  assert.deepEqual(r.jenkinsFailureChats, ['lab/sync'])
  assert.equal(r.pushCustom.steps[1].job, 'lab/sync')
})

test('a rename in its folder, and a move to the top level', async () => {
  await change([{ do: 'move', job: 'hostlab/firewall-sync', to: 'hostlab/sync' }])
  assert.match(asked[0].card.files[0], /^Rename hostlab\/firewall-sync → hostlab\/sync: keeps its 48 builds/)
  assert.deepEqual(writes().map((c) => c.path + c.query), ['/job/hostlab/job/firewall-sync/confirmRename?newName=sync'])
  calls.length = 0
  await change([{ do: 'move', job: 'hostlab/sync', to: 'sync' }])
  assert.deepEqual(writes().map((c) => c.path + c.query), ['/job/hostlab/job/sync/move/move?destination=/'])
  assert.ok(items.has('sync'))
})

test('a move of a hand-made job, a busy one, or to a name or folder that cannot be is refused before anyone is asked', async () => {
  const cases = [
    [{ job: 'firewall-read', to: 'hostlab/firewall-read' }, /firewall-read was made by hand.*and Outpost moves and renames only its own jobs/],
    [{ job: 'hostlab/edited', to: 'hostlab/kept' }, /edited by hand since Outpost made it \(it has a token to start it by URL/],
    [{ job: 'busy', to: 'hostlab/busy' }, /busy is building now — a move waits until it is done/],
    [{ job: 'queued', to: 'hostlab/queued' }, /queued is waiting in the queue now — a move waits/],
    [{ job: 'hostlab/firewall-sync', to: 'firewall-read' }, /firewall-read is already a job in Jenkins/],
    [{ job: 'hostlab/firewall-sync', to: 'nowhere/sync' }, /Jenkins has no folder nowhere — Outpost makes a folder only for a create/],
    [{ job: 'hostlab/firewall-sync', to: 'freestyle/sync' }, /freestyle is a job in Jenkins, not a folder/],
    [{ job: 'hostlab/firewall-sync', to: 'a/b/c' }, /more than one folder deep/],
    [{ job: 'hostlab/firewall-sync', to: 'hostlab/firewall-sync' }, /to is the name hostlab\/firewall-sync has already/],
  ]
  for (const [c, refusal] of cases) {
    const text = await change([{ do: 'move', ...c }])
    assert.match(text, refusal, JSON.stringify(c))
    assert.ok(!text.includes(MARKER))
  }
  items.set('lab/firewall-sync', { cls: WORKFLOW, config: WRITTEN, builds: [] })
  assert.match(await change([{ do: 'move', job: 'hostlab/firewall-sync', to: 'lab/sync' }]), /a move to another folder and name is a move, then a rename, and lab\/firewall-sync is taken/)
  assert.equal(asked.length, 0)
  assert.deepEqual(writes(), [])
})

test('a move half done says where the job is, and the catalogue says the same', async () => {
  answers['POST /job/lab/job/firewall-sync/confirmRename'] = () => DENIED('hudson.model.Item.Configure')
  const text = await change([{ do: 'move', job: 'hostlab/firewall-sync', to: 'lab/sync' }, { do: 'disable', job: 'firewall-read' }])
  assert.match(text, /^Stopped at change 1 of 2: moved hostlab\/firewall-sync → lab\/firewall-sync, 1 not tried\.\n1\. Move hostlab\/firewall-sync → lab\/sync: refused — moved to lab\/firewall-sync, then the rename: Jenkins 403: Forbidden — Jenkins says: Access Denied: outpost is missing the Job\/Delete permission\. Outpost's Jenkins user needs Job\/Configure on lab\/firewall-sync; Jenkins names hudson\.model\.Item\.Configure as missing — the job is lab\/firewall-sync now; renamed on hostlab's/)
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, ['lab/firewall-sync', 'firewall-read'])
  assert.ok(!writes().some((c) => c.path.endsWith('/disable')), 'the next change was not tried')
})

test('a refused folder move names Job/Move, the right this Jenkins checks for it, and the one Jenkins names', async () => {
  answers['POST /job/hostlab/job/firewall-sync/move/move'] = () => DENIED('hudson.model.Item.Move')
  const text = await change([{ do: 'move', job: 'hostlab/firewall-sync', to: 'lab/firewall-sync' }])
  assert.match(text, /refused — Jenkins 403: Forbidden — Jenkins says: Access Denied: outpost is missing the Job\/Delete permission\. Outpost's Jenkins user needs Job\/Move on hostlab\/firewall-sync, and on lab; Jenkins names hudson\.model\.Item\.Move as missing(\n|$)/)
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, ['hostlab/firewall-sync', 'firewall-read'])
})

test('a redirect is not a success: a move the job list does not show is unknown, and the old name leaves the lists', async () => {
  answers['POST /job/hostlab/job/firewall-sync/move/move'] = () => new Response('', { status: 302, headers: { Location: 'http://jenkins.test/login?from=x' } })
  const text = await change([{ do: 'move', job: 'hostlab/firewall-sync', to: 'lab/firewall-sync' }])
  assert.match(text, /1\. Move hostlab\/firewall-sync → lab\/firewall-sync: unknown, check Jenkins — Jenkins answered 302 \(to http:\/\/jenkins\.test\/login\?from=x\), but its job list does not show lab\/firewall-sync; taken off hostlab's Jenkins jobs and failure chats and custom push all the same, as whether hostlab\/firewall-sync is still there is not known\n/)
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, ['firewall-read'])
})

test('a move carries the saved configs to the new name, files and all', async () => {
  const rec = await saveConfig({ job: 'hostlab/firewall-sync', bytes: Buffer.from(BUILT), chat: 'wsA', why: 'rewrite', after: 'x' })
  await change([{ do: 'move', job: 'hostlab/firewall-sync', to: 'lab/sync' }])
  assert.deepEqual(await savedFor('hostlab/firewall-sync'), [])
  const [moved] = await savedFor('lab/sync')
  assert.equal(moved.at, rec.at)
  assert.equal(fs.readFileSync(path.join(CONFIGS_DIR, moved.file), 'utf8'), BUILT)
  assert.ok(moved.file.startsWith(path.join('lab', 'sync')))
  assert.ok(!fs.existsSync(path.join(CONFIGS_DIR, 'hostlab')), 'the old folder tidied')
})

// ── disable and enable ────────────────────────────────────────────────────────────────

test('disable and enable: any job, made by hand said on the card, confirmed by its config', async () => {
  const text = await change([{ do: 'disable', job: 'firewall-read' }, { do: 'enable', job: 'hostlab/firewall-sync' }])
  assert.deepEqual(asked[0].card.files, ['Disable firewall-read (made by hand): stops its schedule and webhook; its 48 builds stay', 'Enable hostlab/firewall-sync: its schedule and webhook start again; its 48 builds stay'])
  assert.equal(asked[0].yes, 'do all 2')
  assert.deepEqual(writes().map((c) => [c.method, c.path, c.redirect]), [['POST', '/job/firewall-read/disable', 'manual'], ['POST', '/job/hostlab/job/firewall-sync/enable', 'manual']])
  assert.equal(text, 'All 2 done.\n1. Disable firewall-read: disabled\n2. Enable hostlab/firewall-sync: enabled')
  assert.ok(!asked[0].card.files.some((l) => l.includes('trusts')), 'no trust line without a create or update')
  // Already as asked: a line on the card, skipped at the run, and the rest of the plan goes on.
  calls.length = 0
  const again = await change([{ do: 'disable', job: 'firewall-read' }, { do: 'disable', job: 'inline' }])
  assert.deepEqual(asked.at(-1).card.files, ['Disable firewall-read (made by hand): already disabled: nothing to do', 'Disable inline (made by hand): stops its schedule and webhook; it has no builds'])
  assert.equal(again, 'All 2 done.\n1. Disable firewall-read: already disabled: nothing done\n2. Disable inline: disabled')
  assert.deepEqual(writes().map((c) => c.path), ['/job/inline/disable'])
  items.get('inline').config = INLINE
  answers['POST /job/inline/disable'] = () => new Response('', { status: 302, headers: { Location: 'http://jenkins.test/job/inline/' } })
  assert.match(await change([{ do: 'disable', job: 'inline' }]), /unknown, check Jenkins — Jenkins answered 302 \(to http:\/\/jenkins\.test\/job\/inline\/\), but its config read after does not show it disabled/)
})

// ── delete ────────────────────────────────────────────────────────────────────────────

test('a delete of a hand-made job saves its config first, bytes unchanged, 0700 and 0600; the card names what it loses; the lists are cleared', async () => {
  let savedBefore = null
  onWrite = (c) => c.path.endsWith('/doDelete') && (savedBefore = fs.existsSync(CONFIGS_DIR) ? fs.readdirSync(path.join(CONFIGS_DIR, 'firewall-read')) : [])
  const text = await change([{ do: 'delete', job: 'firewall-read' }])
  assert.deepEqual(asked[0].card.files, ["Delete firewall-read (made by hand): loses its 48 builds and their logs (last 2026-12-20). Cannot be undone. Its config is saved first", "  Taken off hostlab's Jenkins jobs"])
  assert.equal(asked[0].yes, 'delete firewall-read')
  assert.equal(savedBefore?.length, 1, 'saved before the delete was posted')
  const [rec] = await savedFor('firewall-read')
  assert.deepEqual([rec.why, rec.chat, rec.after], ['delete', 'wsA', ''])
  const file = path.join(CONFIGS_DIR, rec.file)
  assert.equal(fs.readFileSync(file, 'utf8'), HAND)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.join(process.env.OUTPOST_DATA, 'jenkins-configs.json')).mode & 0o777, 0o600)
  for (const d of [CONFIGS_DIR, path.dirname(file)]) assert.equal(fs.statSync(d).mode & 0o777, 0o700, d)
  assert.equal(fs.readdirSync(path.dirname(file)).length, 1, 'no temporary file left')
  assert.equal(text, `Done.\n1. Delete firewall-read: deleted; its config was saved first (${rec.at}, kept ${KEEP_DAYS} days); taken off hostlab's Jenkins jobs`)
  assert.ok(!text.includes(CONFIGS_DIR) && !text.includes('.xml'), 'never the path')
  assert.ok(!items.has('firewall-read'))
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, ['hostlab/firewall-sync'])
})

test('a delete of Outpost’s own job saves nothing; a never-built one loses no builds; the custom push step goes', async () => {
  items.set('hostlab/firewall-sync', { ...items.get('hostlab/firewall-sync'), builds: [] })
  const text = await change([{ do: 'delete', job: 'hostlab/firewall-sync' }])
  assert.deepEqual(asked[0].card.files, ["Delete hostlab/firewall-sync: it has no builds to lose. Cannot be undone.", "  Taken off hostlab's Jenkins jobs and failure chats and custom push"])
  assert.ok(!fs.existsSync(CONFIGS_DIR))
  assert.match(text, /deleted; taken off hostlab's Jenkins jobs and failure chats and custom push\n\nStill saying hostlab\/firewall-sync, which Outpost does not rewrite: hostlab's \.outpost\/data\.json/)
  const r = await repoById('hostlab')
  assert.deepEqual([r.jenkinsJobs, r.jenkinsFailureChats, r.pushCustom.steps.length], [['firewall-read'], [], 1])
})

test('a save that fails makes no delete; a No saves nothing; a busy job is refused', async () => {
  // A file where the job's folder would go: the save cannot be written.
  fs.mkdirSync(CONFIGS_DIR, { recursive: true })
  fs.writeFileSync(path.join(CONFIGS_DIR, 'firewall-read'), 'in the way')
  const text = await change([{ do: 'delete', job: 'firewall-read' }])
  assert.match(text, /1\. Delete firewall-read: refused — its config could not be saved first \(E[A-Z]+\), so nothing was written to Jenkins$/)
  assert.ok(!text.includes(CONFIGS_DIR))
  assert.deepEqual(writes(), [])
  assert.ok(items.has('firewall-read'))
  fs.rmSync(CONFIGS_DIR, { recursive: true, force: true })
  answer = 'deny'
  assert.match(await change([{ do: 'delete', job: 'firewall-read' }]), /The owner said no/)
  assert.ok(!fs.existsSync(CONFIGS_DIR))
  answer = 'allow'
  assert.match(await change([{ do: 'delete', job: 'busy' }]), /busy is building now — a delete waits until it is done/)
  assert.deepEqual(writes(), [])
})

test('a 403 on a delete stops the plan, naming the right; the save stays and is said', async () => {
  answers['POST /job/firewall-read/doDelete'] = () => DENIED('hudson.model.Item.Delete')
  const text = await change([{ do: 'delete', job: 'firewall-read' }])
  assert.match(text, /refused — Jenkins 403: Forbidden — Jenkins says: Access Denied: outpost is missing the Job\/Delete permission\. Outpost's Jenkins user needs Job\/Delete on firewall-read; Jenkins names hudson\.model\.Item\.Delete as missing; its config was saved before \(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\)$/)
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, ['hostlab/firewall-sync', 'firewall-read'], 'not cleared')
})

test('no value leaks: the planted secret is nowhere in a card, an answer or the log', async () => {
  logged.length = 0
  const texts = []
  for (const changes of [[{ do: 'update', job: 'firewall-read', description: 'x' }], [{ do: 'move', job: 'inline', to: 'hostlab/inline' }], [{ do: 'disable', job: 'firewall-read' }], [{ do: 'update', job: 'freestyle', description: 'x' }], [{ do: 'delete', job: 'inline' }], [{ do: 'delete', job: 'firewall-read' }]]) {
    texts.push(await change(changes))
  }
  const seen = JSON.stringify([texts, asked, logged])
  assert.ok(seen.includes('firewall-read'), 'the run did happen')
  assert.ok(!seen.includes(MARKER), seen)
  // It is in the saved copy, which is what the save is for.
  assert.ok(fs.readFileSync(path.join(CONFIGS_DIR, (await savedFor('firewall-read'))[0].file), 'utf8').includes(MARKER))
})

// ── a plan of several ─────────────────────────────────────────────────────────────────

test('a create and the old job’s disable on one card, as moving a job by hand does', async () => {
  const text = await change([{ do: 'create', job: 'hostlab/firewall-read' }, { do: 'disable', job: 'firewall-read' }], 'Move firewall-read')
  assert.equal(asked[0].yes, 'do all 2')
  assert.equal(asked[0].card.files.at(-2), 'Disable firewall-read (made by hand): stops its schedule and webhook; its 48 builds stay')
  assert.equal(asked[0].card.files.at(-1), 'A job can use any credential Jenkins lets its folder use: a yes trusts this Jenkinsfile with them.')
  assert.match(text, /^All 2 done\.\n1\. Create hostlab\/firewall-read: made, added to hostlab's Jenkins jobs\n2\. Disable firewall-read: disabled\n\nA job made here is inert/)
})

test('one change per job in a plan', async () => {
  assert.match(await change([{ do: 'disable', job: 'firewall-read' }, { do: 'delete', job: 'firewall-read' }]), /Change 2: firewall-read is in this plan twice/)
  assert.match(await change([{ do: 'move', job: 'hostlab/firewall-sync', to: 'sync' }, { do: 'disable', job: 'sync' }]), /Change 2: sync is in this plan twice/)
  assert.equal(asked.length, 0)
})

// ── the store ─────────────────────────────────────────────────────────────────────────

test('a saved config past 90 days is pruned at the next save and at start; an unrecorded old file too', async () => {
  const DAY_MS = 24 * 3600e3
  const old = await saveConfig({ job: 'firewall-read', bytes: Buffer.from('old'), chat: 'wsA', why: 'delete' }, Date.now() - (KEEP_DAYS + 1) * DAY_MS)
  const kept = await saveConfig({ job: 'firewall-read', bytes: Buffer.from('newer'), chat: 'wsA', why: 'delete' }, Date.now() - (KEEP_DAYS - 1) * DAY_MS)
  const now = await saveConfig({ job: 'firewall-read', bytes: Buffer.from('now'), chat: 'wsA', why: 'delete' })
  assert.deepEqual((await savedFor('firewall-read')).map((r) => r.at), [now.at, kept.at], 'the old one went at the next save')
  assert.ok(!fs.existsSync(path.join(CONFIGS_DIR, old.file)))
  const stray = path.join(CONFIGS_DIR, 'firewall-read', 'stray.xml')
  fs.writeFileSync(stray, 'x')
  const then = new Date(Date.now() - (KEEP_DAYS + 1) * DAY_MS)
  fs.utimesSync(stray, then, then)
  assert.equal(await pruneSaved(Date.now() + 2 * DAY_MS), 2, 'the stray file and the record now past 90 days')
  assert.deepEqual((await savedFor('firewall-read')).map((r) => r.at), [now.at])
  assert.equal(await pruneSaved(Date.now() + (KEEP_DAYS + 1) * DAY_MS), 1)
  assert.deepEqual(fs.readdirSync(CONFIGS_DIR), [], 'empty folders tidied')
  assert.equal(await carrySaved('nothing', 'else'), 0)
})

// ── rewrite (part B) ──────────────────────────────────────────────────────────────────

const REWRITE_CARD = [
  "Rewrite firewall-read (made by hand) as Outpost's job: runs jobs/firewall-read/Jenkinsfile from hostlab (GitHub example/hostlab), branch main",
  '  It drops: a token to start it by URL; 2 SCM extensions (CleanBeforeCheckout, SparseCheckoutPaths); its description (2 lines)',
  '  It changes: repo firewall-scripts → hostlab; branch master → main; script Jenkinsfile → jobs/firewall-read/Jenkinsfile',
  '  It keeps: its 48 builds; its properties as Jenkins has them: 1 parameter (TOKEN)',
  '  Its config as it is now is saved first and can be put back (90 days)',
  '  It says: Reads.',
  '  Credentials its Jenkinsfile names (a hint: a shared step can name others): none',
  'A job can use any credential Jenkins lets its folder use: a yes trusts this Jenkinsfile with them.',
]

test('a rewrite is refused before anyone is asked: without rewrite, with another name, beside another change, on Outpost’s own job, on freestyle and multibranch', async () => {
  const cases = [
    [[{ do: 'update', job: 'firewall-read', description: 'x' }], /to rewrite it as Outpost's, dropping those, set rewrite to its name — only if the person asked in this chat for this job by name/],
    [[{ do: 'update', job: 'firewall-read', rewrite: 'Firewall-read' }], /rewrite is the job's name again, exactly as job gives it/],
    [[{ do: 'update', job: 'firewall-read', rewrite: 'hostlab/firewall-read' }], /rewrite is the job's name again/],
    [[{ do: 'update', job: 'firewall-read', rewrite: 'firewall-read' }, { do: 'disable', job: 'inline' }], /Change 1: a rewrite is asked alone — a plan holding one holds nothing else/],
    [[{ do: 'disable', job: 'inline' }, { do: 'update', job: 'firewall-read', rewrite: 'firewall-read' }], /Change 2: a rewrite is asked alone/],
    [[{ do: 'update', job: 'hostlab/firewall-sync', rewrite: 'hostlab/firewall-sync' }], /hostlab\/firewall-sync is Outpost's own job, as Outpost wrote it — update it without rewrite/],
    [[{ do: 'update', job: 'freestyle', rewrite: 'freestyle' }], /freestyle is a freestyle job, not a Pipeline job — Jenkins will not change a job's kind/],
    [[{ do: 'update', job: 'docs-site', rewrite: 'docs-site' }], /docs-site is a multibranch job, which is not changed from a chat/],
    [[{ do: 'restore', job: 'firewall-read' }, { do: 'disable', job: 'inline' }], /Change 1: a restore is asked alone/],
  ]
  for (const [changes, refusal] of cases) assert.match(await change(changes), refusal, JSON.stringify(changes))
  assert.equal(asked.length, 0)
  assert.deepEqual(writes(), [])
})

test('the rewrite’s card: what it drops, changes and keeps, by kind; a No saves and writes nothing', async () => {
  answer = 'deny'
  assert.match(await change([{ do: 'update', job: 'firewall-read', rewrite: 'firewall-read' }]), /The owner said no/)
  assert.equal(asked[0].question, "In Jenkins: rewrite firewall-read, made by hand, as Outpost's job; it drops what is listed. Go ahead?")
  assert.equal(asked[0].yes, 'rewrite firewall-read')
  assert.deepEqual(asked[0].card.files, REWRITE_CARD)
  assert.deepEqual(writes(), [])
  assert.ok(!fs.existsSync(CONFIGS_DIR), 'nothing saved')
  // The drop list for the other fixtures: a Pipeline script job, and Outpost's own edited by hand.
  asked.length = 0
  await change([{ do: 'update', job: 'inline', rewrite: 'inline' }])
  // Its description is the marker alone, so nothing of it is dropped, but the header line goes in:
  // named, never shown (a hand-made one is not a safe value to show).
  assert.deepEqual(asked[0].card.files.slice(1, 4), ['  It drops: an inline script (3 lines)', '  It changes: its description', '  It keeps: nothing more: no builds, no properties'])
  asked.length = 0
  await change([{ do: 'update', job: 'hostlab/edited', rewrite: 'hostlab/edited', script: 'jobs/firewall-sync/Jenkinsfile' }])
  assert.deepEqual(asked[0].card.files.slice(1, 3), ['  It drops: a token to start it by URL; 1 SCM extension (CleanBeforeCheckout); its description (1 line)', '  It keeps: its 3 builds; its properties as Jenkins has them: a build discarder, 1 parameter (TARGET), a schedule (H 3 * * *); its disabled state'])
})

test('a yes saves the config first, bytes unchanged, then writes the template with <properties> and <disabled> carried; the answer carries the card’s lines', async () => {
  let savedBefore = null
  onWrite = (c) => c.path.endsWith('/config.xml') && (savedBefore = fs.existsSync(path.join(CONFIGS_DIR, 'firewall-read')) ? fs.readdirSync(path.join(CONFIGS_DIR, 'firewall-read')).length : 0)
  const text = await change([{ do: 'update', job: 'firewall-read', rewrite: 'firewall-read' }])
  assert.equal(savedBefore, 1, 'saved before the write')
  const [rec] = await savedFor('firewall-read')
  assert.deepEqual([rec.why, rec.chat], ['rewrite', 'wsA'])
  const file = path.join(CONFIGS_DIR, rec.file)
  assert.equal(fs.readFileSync(file, 'utf8'), HAND)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const [w] = writes()
  assert.deepEqual([w.method, w.path, w.type], ['POST', '/job/firewall-read/config.xml', 'application/xml'])
  const props = HAND.slice(HAND.indexOf('<properties>'), HAND.indexOf('</properties>') + '</properties>'.length)
  assert.ok(w.body.includes(props), 'properties byte for byte')
  assert.ok(w.body.includes('<disabled>false</disabled>'))
  assert.ok(!w.body.replace(props, '').includes(MARKER), 'nothing of the hand-made fields outside what is carried')
  const now = checkJob(w.body)
  assert.equal(now.outposts, true)
  assert.deepEqual(now.fields, { url: GH, credential: 'github-checkout', branch: 'main', script: 'jobs/firewall-read/Jenkinsfile' })
  assert.match(w.body, /<description>Reads\.\nMade by Outpost\.<\/description>/)
  assert.equal(rec.after, fingerprint(w.body))
  assert.equal(text, `Done.\n1. Rewrite firewall-read: rewritten as Outpost's job; its config as it was is saved (${rec.at}, kept ${KEEP_DAYS} days)\n${REWRITE_CARD.slice(1, 5).join('\n')}`)
  // Its first build after: Jenkins writes its own defaults and versions back, and new properties.
  const built = w.body.replace('<flow-definition>', '<flow-definition plugin="workflow-job@1">\n  <actions/>').replace('<extensions/>', '<doGenerateSubmoduleConfigurations>false</doGenerateSubmoduleConfigurations><submoduleCfg class="empty-list"/><extensions/>').replace(props, PROPERTIES)
  assert.equal(fingerprint(built), rec.after, 'a build since is no change')
})

test('a rewrite whose save fails writes nothing to Jenkins', async () => {
  fs.mkdirSync(CONFIGS_DIR, { recursive: true })
  fs.writeFileSync(path.join(CONFIGS_DIR, 'firewall-read'), 'in the way')
  const text = await change([{ do: 'update', job: 'firewall-read', rewrite: 'firewall-read' }])
  assert.match(text, /1\. Rewrite firewall-read: refused — its config could not be saved first \(E[A-Z]+\), so nothing was written to Jenkins$/)
  assert.deepEqual(writes(), [])
  assert.equal(items.get('firewall-read').config, HAND)
})

// ── restore ───────────────────────────────────────────────────────────────────────────

test('restore puts the newest saved config back with the current <properties> and <disabled>; asked alone; `saved` picks another', async () => {
  await change([{ do: 'update', job: 'firewall-read', rewrite: 'firewall-read' }])
  // A build since wrote new properties, and the owner disabled it: both stay.
  const it = items.get('firewall-read')
  it.config = it.config.replace(/<properties>[^]*?<\/properties>/, PROPERTIES).replace('<disabled>false</disabled>', '<disabled>true</disabled>')
  asked.length = 0
  calls.length = 0
  const text = await change([{ do: 'restore', job: 'firewall-read' }])
  const [rec] = await savedFor('firewall-read')
  assert.equal(asked[0].question, `In Jenkins: put firewall-read's config saved ${rec.at} back; it is a hand-made job again. Go ahead?`)
  assert.equal(asked[0].yes, 'restore firewall-read')
  assert.deepEqual(asked[0].card.files, [
    `Restore firewall-read to its config saved ${rec.at}, before its rewrite`,
    '  It brings back: a token to start it by URL; 2 SCM extensions (CleanBeforeCheckout, SparseCheckoutPaths); its description (2 lines)',
    '  It changes: repo hostlab → firewall-scripts; branch main → master; script jobs/firewall-read/Jenkinsfile → Jenkinsfile',
    '  It keeps: its 48 builds; its properties as Jenkins has them: a build discarder, 1 parameter (TARGET), a schedule (H 3 * * *); its disabled state',
    '  It is a hand-made job again: an update or move of it needs a rewrite first',
    'A job can use any credential Jenkins lets its folder use: a yes trusts the saved config with them — it may hold anything the old job did.',
  ])
  const [w] = writes()
  assert.equal(w.path, '/job/firewall-read/config.xml')
  const props = HAND.slice(HAND.indexOf('<properties>'), HAND.indexOf('</properties>') + '</properties>'.length)
  assert.equal(w.body, HAND.replace(props, PROPERTIES).replace('<disabled>false</disabled>', '<disabled>true</disabled>'), 'the saved bytes, the current properties and disabled')
  assert.match(text, /^Done\.\n1\. Restore firewall-read: put back as saved \d{4}-.*Z: a hand-made job again\n  It brings back: /)
  assert.ok(!JSON.stringify([text, asked]).includes(MARKER))
  assert.equal((await savedFor('firewall-read')).length, 1, 'the record stays until pruned')
})

test('restore: only the newest copy, and it is refused when the job changed since, for a delete’s copy, or for a time it does not hold', async () => {
  // Two rewrites' records of a job that is now Outpost's template.
  items.set('firewall-read', { cls: WORKFLOW, config: WRITTEN, builds: builds(2) })
  const after = fingerprint(WRITTEN)
  const older = await saveConfig({ job: 'firewall-read', bytes: Buffer.from(HAND.replace('second line', 'older')), chat: 'wsA', why: 'rewrite', after }, Date.now() - 3600e3)
  const newer = await saveConfig({ job: 'firewall-read', bytes: Buffer.from(HAND), chat: 'wsA', why: 'rewrite', after })
  await change([{ do: 'restore', job: 'firewall-read' }])
  assert.ok(writes()[0].body.includes('second line'), 'the newest')
  assert.ok(asked[0].card.files[0].endsWith(`saved ${newer.at}, before its rewrite`))
  items.set('firewall-read', { cls: WORKFLOW, config: WRITTEN, builds: builds(2) })
  calls.length = 0
  asked.length = 0
  // An older copy could go over an edit made between two rewrites whose templates are the same.
  assert.match(await change([{ do: 'restore', job: 'firewall-read', saved: older.at }]), new RegExp(`only the newest saved config of firewall-read \\(${newer.at}\\) is put back from a chat — the one saved at ${older.at} the owner puts back by hand`))
  items.set('firewall-read', { cls: WORKFLOW, config: EDITED, builds: builds(2) })
  assert.match(await change([{ do: 'restore', job: 'firewall-read' }]), /firewall-read changed in Jenkins since its rewrite at .*, so putting that config back would drop the change too — the owner puts it back by hand/)
  items.set('firewall-read', { cls: WORKFLOW, config: WRITTEN, builds: builds(2) })
  assert.match(await change([{ do: 'restore', job: 'firewall-read', saved: '2020-01-01T00:00:00Z' }]), new RegExp(`no config saved at 2020-01-01T00:00:00Z — the ones Outpost holds: ${newer.at}, ${older.at}`))
  await saveConfig({ job: 'inline', bytes: Buffer.from(INLINE), chat: 'wsA', why: 'delete' })
  assert.match(await change([{ do: 'restore', job: 'inline' }]), /Outpost holds no config of inline it can put back from a chat/)
  assert.equal(asked.length, 0)
  assert.deepEqual(writes(), [])
})

test('restore refuses at the run when the job changed after the question', async () => {
  items.set('firewall-read', { cls: WORKFLOW, config: WRITTEN, builds: [] })
  await saveConfig({ job: 'firewall-read', bytes: Buffer.from(HAND), chat: 'wsA', why: 'rewrite', after: fingerprint(WRITTEN) })
  onAsk = () => (items.get('firewall-read').config = EDITED)
  assert.match(await change([{ do: 'restore', job: 'firewall-read' }]), /refused — firewall-read changed in Jenkins since this plan was asked/)
  assert.deepEqual(writes(), [])
})

test('no value leaks from a rewrite or restore: the planted secret is nowhere in a card, an answer or the log', async () => {
  logged.length = 0
  const texts = [await change([{ do: 'update', job: 'firewall-read', rewrite: 'firewall-read' }]), await change([{ do: 'update', job: 'inline', rewrite: 'inline' }])]
  texts.push(await change([{ do: 'restore', job: 'firewall-read' }]), await change([{ do: 'restore', job: 'inline' }]))
  assert.equal(asked.length, 4)
  assert.ok(!JSON.stringify([texts, asked, logged]).includes(MARKER), JSON.stringify(texts))
})

test('a cron spec is shown only when every line parses; a parameter only by an identifier name', () => {
  assert.equal(cronShown('H 3 * * *'), 'H 3 * * *')
  assert.equal(cronShown('# nightly, token abc\nH 3 * * 1-5\n'), 'H 3 * * 1-5', 'a comment line is left out')
  assert.equal(cronShown('TZ=Europe/London\nH H(0-7) * * *'), null, 'parentheses are not in the grammar')
  assert.equal(cronShown('TZ=Europe/London\n0 3 * JAN MON'), 'TZ=Europe/London, 0 3 * JAN MON')
  assert.equal(cronShown('@daily'), '@daily')
  for (const bad of ['H 3 * * * extra', 'H 3 * *', `TZ=${MARKER}\nH 3 * * *`, `H 3 * * *\n${MARKER}`, 'H 3 * * tok3n']) assert.equal(cronShown(bad), null, bad)
  const props = (spec, names) =>
    `<flow-definition><properties><hudson.model.ParametersDefinitionProperty><parameterDefinitions>${names.map((n) => `<x><name>${n}</name><defaultValue>${MARKER}</defaultValue></x>`).join('')}</parameterDefinitions></hudson.model.ParametersDefinitionProperty><org.jenkinsci.plugins.workflow.job.properties.PipelineTriggersJobProperty><triggers><hudson.triggers.TimerTrigger><spec>${spec}</spec></hudson.triggers.TimerTrigger><com.cloudbees.jenkins.GitHubPushTrigger/></triggers></org.jenkinsci.plugins.workflow.job.properties.PipelineTriggersJobProperty></properties></flow-definition>`
  assert.deepEqual(propertiesWords(props(`H 3 * * *\n${MARKER}`, ['HOST', 'has space', 'DRY_RUN'])), ['3 parameters (HOST, DRY_RUN, 1 not shown)', 'a schedule (not shown)', 'a GitHub push trigger'])
})

// ── the review of part A ──────────────────────────────────────────────────────────────

const SIGN_IN = () => new Response('', { status: 302, headers: { Location: 'http://jenkins.test/login?from=x' } })

test('a description-only update, disable or delete sent to the sign-in page is unknown, never done', async () => {
  answers['POST /job/hostlab/job/firewall-sync/config.xml'] = SIGN_IN
  assert.match(await change([{ do: 'update', job: 'hostlab/firewall-sync', description: 'New words.' }]), /1\. Update hostlab\/firewall-sync: unknown, check Jenkins — Jenkins answered 302 \(to http:\/\/jenkins\.test\/login\?from=x\), but its config read after does not show it updated$/)
  answers['POST /job/firewall-read/disable'] = SIGN_IN
  assert.match(await change([{ do: 'disable', job: 'firewall-read' }]), /1\. Disable firewall-read: unknown, check Jenkins — Jenkins answered 302 \(to http:\/\/jenkins\.test\/login\?from=x\)/)
  answers['POST /job/hostlab/job/firewall-sync/doDelete'] = SIGN_IN
  assert.match(await change([{ do: 'delete', job: 'hostlab/firewall-sync' }]), /1\. Delete hostlab\/firewall-sync: unknown, check Jenkins — Jenkins answered 302 .*, but its job list still shows hostlab\/firewall-sync/)
  assert.ok(items.has('hostlab/firewall-sync'))
})

test('a job list answered with a page that is not the list is not read, never read as empty: a delete is unknown', async () => {
  onWrite = (c) => c.path.endsWith('/doDelete') && (indexPage = true)
  const text = await change([{ do: 'delete', job: 'hostlab/firewall-sync' }])
  assert.match(text, /1\. Delete hostlab\/firewall-sync: unknown, check Jenkins — Jenkins answered 302 .*, but its job list could not be read after to confirm it \(Jenkins answered with something that is not its job list\)/)
  assert.doesNotMatch(text, /: deleted/)
})

test('an update to another repo takes the job off the old repo’s lists, and the card says so', async () => {
  items.set('hostlab/moving', { cls: WORKFLOW, config: jobXml({ url: OTHER, credential: 'github-checkout', branch: 'main', script: 'jobs/firewall-sync/Jenkinsfile', description: `M.\n${MADE_BY_OUTPOST}` }), builds: builds(1) })
  const other = await repoById('other')
  await saveRepo({ ...other, jenkinsJobs: ['hostlab/moving'], jenkinsFailureChats: ['hostlab/moving'] })
  try {
    const text = await change([{ do: 'update', job: 'hostlab/moving', repo: 'hostlab' }])
    assert.deepEqual(asked[0].card.files.filter((l) => !l.startsWith('  It says') && !l.startsWith('  Credentials') && !l.startsWith('A job can')), [
      'Update hostlab/moving: repo other → hostlab (GitHub example/hostlab)',
      "  Added to hostlab's Jenkins jobs, so a push to hostlab waits on it",
      "  Taken off other's Jenkins jobs and failure chats: it no longer runs other's Jenkinsfile",
    ])
    assert.equal(text, "Done.\n1. Update hostlab/moving: updated, added to hostlab's Jenkins jobs; taken off other's Jenkins jobs and failure chats")
    const after = await repoById('other')
    assert.deepEqual([after.jenkinsJobs, after.jenkinsFailureChats], [[], []])
  } finally {
    await saveRepo({ ...(await repoById('other')), jenkinsJobs: [], jenkinsFailureChats: [] })
  }
})

test('a move to a name a repo’s list already names is refused before anyone is asked, saying which', async () => {
  const r = await repoById('hostlab')
  await saveRepo({ ...r, jenkinsFailureChats: [...r.jenkinsFailureChats, 'lab/sync'] })
  assert.match(await change([{ do: 'move', job: 'hostlab/firewall-sync', to: 'lab/sync' }]), /Change 1: lab\/sync is already on hostlab's failure chats — a stale name there would tie that repo's pushes to this job: take it off on the repo's page first/)
  await saveRepo({ ...r, jenkinsJobs: [...r.jenkinsJobs, 'lab/firewall-sync'] })
  assert.match(await change([{ do: 'move', job: 'hostlab/firewall-sync', to: 'lab/sync' }]), /lab\/firewall-sync is already on hostlab's Jenkins jobs/, 'the name it passes through')
  assert.equal(asked.length, 0)
  assert.deepEqual(writes(), [])
})

test('a repo’s pull request job follows a move and outlives a delete, which would let untested pull requests through', async () => {
  await saveRepo({ ...(await repoById('other')), prJob: 'hostlab/firewall-sync' })
  try {
    const moved = await change([{ do: 'move', job: 'hostlab/firewall-sync', to: 'lab/sync' }])
    assert.match(asked[0].card.files[0], /other's pull request job/)
    assert.match(moved, /renamed on .*other's pull request job/)
    assert.equal((await repoById('other')).prJob, 'lab/sync')
    asked.length = 0
    const text = await change([{ do: 'delete', job: 'lab/sync' }])
    assert.ok(!asked[0].card.files.join().includes('pull request job'))
    assert.match(text, /other's pull request job: its pull requests wait for it until the owner changes it/)
    assert.equal((await repoById('other')).prJob, 'lab/sync')
  } finally {
    await saveRepo({ ...(await repoById('other')), prJob: '' })
  }
})

test('a build that starts after the save stops the delete before it is posted; one that starts mid-move stops the rename', async () => {
  let reads = 0
  onActivity = (name, it) => name === 'firewall-read' && ++reads === 3 && (it.builds = builds(49, true))
  const text = await change([{ do: 'delete', job: 'firewall-read' }])
  assert.match(text, /1\. Delete firewall-read: refused — firewall-read is building now — a delete waits until it is done; its config was saved before \(.*Z\)$/)
  assert.deepEqual(writes(), [])
  fresh()
  reads = 0
  onActivity = (name, it) => name.endsWith('firewall-sync') && ++reads === 3 && (it.inQueue = true)
  assert.match(await change([{ do: 'move', job: 'hostlab/firewall-sync', to: 'lab/sync' }]), /refused — moved to lab\/firewall-sync, then the rename: lab\/firewall-sync is waiting in the queue now/)
  assert.deepEqual(writes().map((c) => c.path), ['/job/hostlab/job/firewall-sync/move/move'])
})

test('an unknown delete or rename takes the old name off the lists anyway, and says where the job may be', async () => {
  answers['POST /job/hostlab/job/firewall-sync/doDelete'] = SIGN_IN
  const text = await change([{ do: 'delete', job: 'hostlab/firewall-sync' }])
  assert.match(text, /unknown, check Jenkins — .*still shows hostlab\/firewall-sync; taken off hostlab's Jenkins jobs and failure chats and custom push all the same, as whether hostlab\/firewall-sync is still there is not known/)
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, ['firewall-read'])
  fresh()
  await saveRepo({ ...(await repoById('hostlab')), jenkinsJobs: ['hostlab/firewall-sync'] })
  answers['POST /job/lab/job/firewall-sync/confirmRename'] = SIGN_IN
  const moved = await change([{ do: 'move', job: 'hostlab/firewall-sync', to: 'lab/sync' }])
  assert.match(moved, /unknown, check Jenkins — moved to lab\/firewall-sync, then the rename: .*; taken off hostlab's Jenkins jobs all the same, as whether lab\/firewall-sync is still there is not known — the job is lab\/firewall-sync, or lab\/sync if the rename went through/)
  assert.doesNotMatch(moved, /the job is lab\/firewall-sync now/)
  assert.deepEqual((await repoById('hostlab')).jenkinsJobs, [])
})

test('a delete that empties a custom push says the push reverts to the default; the push sentence naming the job is named in the answer', async () => {
  const r = await repoById('hostlab')
  await saveRepo({ ...r, pushCustom: { sentence: 'run hostlab/firewall-sync', steps: [{ kind: 'jenkins', job: 'hostlab/firewall-sync', params: {} }] } })
  answer = 'deny'
  await change([{ do: 'delete', job: 'hostlab/firewall-sync' }])
  assert.ok(asked[0].card.files.includes("  hostlab's push reverts to the default: its custom push has no other step"), asked[0].card.files.join('\n'))
  answer = 'allow'
  await saveRepo({ ...r, pushCustom: { sentence: 'push to main, then run hostlab/firewall-sync', steps: [{ kind: 'push', to: '$MAIN' }, { kind: 'jenkins', job: 'hostlab/firewall-sync', params: {} }] } })
  const text = await change([{ do: 'delete', job: 'hostlab/firewall-sync' }])
  assert.ok(!asked[1].card.files.some((l) => l.includes('reverts')), 'a push left with a step does not revert')
  assert.match(text, /Still saying hostlab\/firewall-sync, which Outpost does not rewrite: .*hostlab's custom push sentence: the owner edits its words on the repo's page/)
})

test('the run reads the job again for a disable, a delete and a move: gone, changed or its name taken since the question stops it', async () => {
  onAsk = () => items.delete('firewall-read')
  assert.match(await change([{ do: 'disable', job: 'firewall-read' }]), /1\. Disable firewall-read: refused — firewall-read is not a job in Jenkins now — changed since this plan was asked$/)
  fresh()
  onAsk = () => items.delete('firewall-read')
  assert.match(await change([{ do: 'delete', job: 'firewall-read' }]), /1\. Delete firewall-read: refused — firewall-read is not a job in Jenkins now/)
  assert.ok(!fs.existsSync(CONFIGS_DIR), 'nothing saved')
  fresh()
  onAsk = () => (items.get('hostlab/firewall-sync').config = EDITED)
  assert.match(await change([{ do: 'move', job: 'hostlab/firewall-sync', to: 'lab/sync' }]), /refused — hostlab\/firewall-sync changed in Jenkins since this plan was asked/)
  fresh()
  onAsk = () => items.set('lab/sync', { cls: WORKFLOW, config: WRITTEN, builds: [] })
  assert.match(await change([{ do: 'move', job: 'hostlab/firewall-sync', to: 'lab/sync' }]), /refused — lab\/sync is in Jenkins now — made since this plan was asked/)
  assert.deepEqual(writes(), [])
})

test('a save that fails without an error code says so in a fixed phrase', async () => {
  fs.writeFileSync(path.join(process.env.OUTPOST_DATA, 'jenkins-configs.json'), '{ not json')
  assert.match(await change([{ do: 'delete', job: 'firewall-read' }]), /its config could not be saved first \(the save failed\), so nothing was written to Jenkins$/)
  assert.deepEqual(writes(), [])
})

// ── the review of part B ──────────────────────────────────────────────────────────────

/** What a Declarative Pipeline's build saves into `<actions>`: Jenkins's own state, not an edit. */
const DECLARATIVE_ACTIONS = `<actions>
    <org.jenkinsci.plugins.pipeline.modeldefinition.actions.DeclarativeJobAction plugin="pipeline-model-definition@2.1000"/>
    <org.jenkinsci.plugins.pipeline.modeldefinition.actions.DeclarativeJobPropertyTrackerAction plugin="pipeline-model-definition@2.1000">
      <jobProperties><string>jenkins.model.BuildDiscarderProperty</string></jobProperties>
      <triggers/>
      <parameters><string>TARGET</string></parameters>
      <options/>
    </org.jenkinsci.plugins.pipeline.modeldefinition.actions.DeclarativeJobPropertyTrackerAction>
  </actions>`
const DECLARED = BUILT.replace('<actions/>', DECLARATIVE_ACTIONS)

test('a Declarative build’s <actions> is Jenkins’s own: Outpost’s job stays Outpost’s, its fingerprint holds, and an update carries it byte for byte', async () => {
  assert.equal(checkJob(DECLARED).outposts, true, JSON.stringify(checkJob(DECLARED).differs))
  assert.equal(fingerprint(DECLARED), fingerprint(BUILT))
  assert.equal(fingerprint(DECLARED), fingerprint(WRITTEN.replace('Plans.\n', 'Plans.&#xd;\n')))
  assert.ok(!checkJob(HAND.replace('<actions/>', DECLARATIVE_ACTIONS)).differs.some((d) => /actions/i.test(d)))
  items.get('hostlab/firewall-sync').config = DECLARED
  assert.equal(await change([{ do: 'update', job: 'hostlab/firewall-sync', description: 'New words.' }]), 'Done.\n1. Update hostlab/firewall-sync: updated')
  assert.ok(writes()[0].body.includes(DECLARATIVE_ACTIONS), 'actions carried')
})

test('a rewrite of a job whose top level repeats an element is refused, naming it; so is a restore of such a copy', async () => {
  items.get('firewall-read').config = HAND.replace('<keepDependencies>', '<properties/>\n  <keepDependencies>')
  assert.match(await change([{ do: 'update', job: 'firewall-read', rewrite: 'firewall-read' }]), /firewall-read's config has two or more <properties> at its top: Jenkins reads the last and Outpost the first, so the owner tidies it by hand first/)
  items.set('firewall-read', { cls: WORKFLOW, config: WRITTEN, builds: [] })
  await saveConfig({ job: 'firewall-read', bytes: Buffer.from(HAND.replace('<disabled>false</disabled>', '<disabled>false</disabled><disabled>true</disabled>')), chat: 'wsA', why: 'rewrite', after: fingerprint(WRITTEN) })
  assert.match(await change([{ do: 'restore', job: 'firewall-read' }]), /the config saved at .* has two or more <disabled> at its top/)
  assert.equal(asked.length, 0)
})

test('a restore of a copy without <properties> or <disabled> puts the current ones in, as the card says', async () => {
  items.set('firewall-read', { cls: WORKFLOW, config: BUILT.replace(scm(), scm({ script: 'jobs/firewall-read/Jenkinsfile' })), builds: [] })
  const bare = INLINE.replace('  <properties/>\n', '').replace('  <disabled>false</disabled>\n', '')
  await saveConfig({ job: 'firewall-read', bytes: Buffer.from(bare), chat: 'wsA', why: 'rewrite', after: fingerprint(items.get('firewall-read').config) })
  await change([{ do: 'restore', job: 'firewall-read' }])
  const [w] = writes()
  assert.ok(w.body.includes(PROPERTIES), 'the current properties')
  assert.ok(w.body.includes('<disabled>true</disabled>'), 'still disabled')
  assert.ok(w.body.includes('<actions/>'), 'and the actions')
})

test('a copy whose file changed on disk since it was saved is not restored', async () => {
  items.set('firewall-read', { cls: WORKFLOW, config: WRITTEN, builds: [] })
  const rec = await saveConfig({ job: 'firewall-read', bytes: Buffer.from(HAND), chat: 'wsA', why: 'rewrite', after: fingerprint(WRITTEN) })
  fs.writeFileSync(path.join(CONFIGS_DIR, rec.file), HAND.replace('second line', 'edited on disk'))
  assert.match(await change([{ do: 'restore', job: 'firewall-read' }]), new RegExp(`the config saved at ${rec.at} changed on disk since it was saved — the owner puts it back by hand`))
  assert.equal(asked.length, 0)
})

test('a delete or a create of a job retires its saved copies: a restore then refuses them', async () => {
  items.set('firewall-read', { cls: WORKFLOW, config: WRITTEN, builds: [] })
  await saveConfig({ job: 'firewall-read', bytes: Buffer.from(HAND), chat: 'wsA', why: 'rewrite', after: fingerprint(WRITTEN) })
  assert.match(await change([{ do: 'delete', job: 'firewall-read' }]), /deleted/)
  items.set('firewall-read', { cls: WORKFLOW, config: WRITTEN, builds: [] })
  assert.match(await change([{ do: 'restore', job: 'firewall-read' }]), /Outpost holds no config of firewall-read it can put back from a chat/)
  const made = jobXml({ url: GH, credential: 'github-checkout', branch: 'main', script: 'jobs/firewall-read/Jenkinsfile', description: `Reads.\n${MADE_BY_OUTPOST}` })
  await saveConfig({ job: 'hostlab/firewall-read', bytes: Buffer.from(HAND), chat: 'wsA', why: 'rewrite', after: fingerprint(made) })
  assert.match(await change([{ do: 'create', job: 'hostlab/firewall-read' }]), /made/)
  assert.match(await change([{ do: 'restore', job: 'hostlab/firewall-read' }]), /Outpost holds no config of hostlab\/firewall-read it can put back from a chat/)
  assert.equal(asked.length, 2, 'the delete and the create only')
  assert.ok((await savedFor('firewall-read')).length >= 1, 'kept on disk until pruned')
})

test('a secret-shaped value is never shown: a credential id, a parameter name, a repo, an element name', async () => {
  const GHP = `ghp_${'a1'.repeat(15)}`
  items.get('firewall-read').config = HAND.replace('<credentialsId>github-checkout</credentialsId>', `<credentialsId>${GHP}</credentialsId>`)
    .replace('<name>TOKEN</name>', `<name>${GHP}</name>`)
    .replace(`https://user:${MARKER}@github.com/example/firewall-scripts.git`, `https://github.com/example/${GHP}.git`)
    .replace('<triggers/>', `<triggers/>\n  <${GHP}/>`)
  answer = 'deny'
  await change([{ do: 'update', job: 'firewall-read', rewrite: 'firewall-read' }])
  const card = asked[0].card.files.join('\n')
  assert.ok(!card.includes('ghp_') && !card.includes('[redacted]'), card)
  assert.match(card, /It drops: an element Outpost cannot name; a token to start it by URL;/)
  assert.match(card, /repo \(not shown\) → hostlab/)
  assert.match(card, /checkout credential \(not shown\) → github-checkout/)
  assert.match(card, /1 parameter \(1 not shown\)/)
  answer = 'allow'
  assert.ok(!(await change([{ do: 'update', job: 'firewall-read', description: 'x' }])).includes('ghp_'))
})
