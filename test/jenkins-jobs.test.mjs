// Reading Jenkins jobs (integrations-ci.md, *Jenkins calls* and *The job index*): a job's
// `config.xml` read into its fields and never answered whole, `jenkins_job_info`'s lines on what a
// job runs, who made it and whether it ever built, a config the login may not read said in a line,
// a folder told from a multibranch job, and Settings' Test warning on a login that can administer.
// Jenkins is faked at the fetch seam; the token is a real one in a scratch secret store. Every call
// is a GET: nothing here writes to Jenkins.
import { test, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-jenkins-jobs-'))
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_CONFIG = path.join(tmp, 'config')
process.env.OUTPOST_SECRETS = path.join(tmp, 'secrets')
process.env.OUTPOST_SESSIONS = path.join(tmp, 'sessions')
process.env.OUTPOST_WORKSPACES = path.join(tmp, 'workspaces')
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })

const { saveIntegration, readJobConfig, jenkinsJobSource, jenkinsJobIndex, listJenkinsJobs, jenkinsFolders, jenkinsListRefusal, jobAllowed, testJenkins } = await import('../server/integrations.mjs')
const { configureMcp, handleMcp, mintMcpToken } = await import('../server/mcp/index.mjs')

// ── the configs ───────────────────────────────────────────────────────────────────────

const scm = (url, branch, script, extensions = '<extensions/>') => `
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
    <lightweight>true</lightweight>
  </definition>`

/** Outpost's template as Jenkins reads it back: plugin versions on the elements. */
const OUTPOST_MADE = `<?xml version='1.1' encoding='UTF-8'?>
<flow-definition plugin="workflow-job@1000.v0a_1b_2c3d4e5f">
  <description>GETs one page of the firewall&apos;s API &amp; prints it.
Made by Outpost.</description>
  <keepDependencies>false</keepDependencies>
  <properties/>${scm('https://github.com/example/hostlab.git', '*/main', 'jobs/firewall-read/Jenkinsfile')}
  <triggers/>
  <disabled>false</disabled>
</flow-definition>`

/**
 * The same after its first build: the Jenkinsfile's `properties([...])` wrote parameters (one
 * with a description of its own), a schedule and a discarder; the description was saved once
 * from Jenkins's page, whose form sends CRLF.
 */
const OUTPOST_BUILT = `<?xml version='1.1' encoding='UTF-8'?>
<flow-definition plugin="workflow-job@1000.v0a_1b_2c3d4e5f">
  <actions/>
  <description>Plans the firewall rules.&#xd;
Made by Outpost.&#xd;
</description>
  <keepDependencies>false</keepDependencies>
  <properties>
    <jenkins.model.BuildDiscarderProperty>
      <strategy class="hudson.tasks.LogRotator"><daysToKeep>-1</daysToKeep><numToKeep>20</numToKeep></strategy>
    </jenkins.model.BuildDiscarderProperty>
    <hudson.model.ParametersDefinitionProperty>
      <parameterDefinitions>
        <hudson.model.StringParameterDefinition>
          <name>TARGET</name>
          <description>Which firewall. Made by Outpost.</description>
          <defaultValue>main</defaultValue>
          <trim>false</trim>
        </hudson.model.StringParameterDefinition>
      </parameterDefinitions>
    </hudson.model.ParametersDefinitionProperty>
    <org.jenkinsci.plugins.workflow.job.properties.PipelineTriggersJobProperty>
      <triggers><hudson.triggers.TimerTrigger><spec>H 3 * * *</spec></hudson.triggers.TimerTrigger></triggers>
    </org.jenkinsci.plugins.workflow.job.properties.PipelineTriggersJobProperty>
  </properties>${scm('https://github.com/example/hostlab.git', '*/main', 'jobs/firewall-sync/Jenkinsfile')}
  <triggers/>
  <disabled>false</disabled>
</flow-definition>`

/**
 * Made by hand from the jobs README's steps: an ssh remote, an SCM extension and a build token
 * set on the page. Its description once ended with the marker; it no longer does.
 */
const HAND_SCM = `<?xml version='1.1' encoding='UTF-8'?>
<flow-definition plugin="workflow-job@1000.v0a_1b_2c3d4e5f">
  <actions/>
  <description>Made by Outpost.
Taken back by hand.</description>
  <keepDependencies>false</keepDependencies>
  <properties>
    <org.jenkinsci.plugins.workflow.job.properties.DisableConcurrentBuildsJobProperty/>
  </properties>${scm(
    'git@github.com:example/firewall-sync.git',
    'refs/heads/dev',
    'Jenkinsfile',
    '<extensions><hudson.plugins.git.extensions.impl.PathRestriction><includedRegions>sync/.*</includedRegions></hudson.plugins.git.extensions.impl.PathRestriction></extensions>'
  )}
  <triggers/>
  <authToken>trigger-token-hand-set-0001</authToken>
  <disabled>false</disabled>
</flow-definition>`

/** A freestyle job, disabled, whose shell step carries a secret. */
const FREESTYLE = `<?xml version='1.1' encoding='UTF-8'?>
<project>
  <actions/>
  <description>Nightly backup</description>
  <keepDependencies>false</keepDependencies>
  <properties/>
  <scm class="hudson.scm.NullSCM"/>
  <canRoam>true</canRoam>
  <disabled>true</disabled>
  <triggers><hudson.triggers.TimerTrigger><spec>@midnight</spec></hudson.triggers.TimerTrigger></triggers>
  <builders>
    <hudson.tasks.Shell>
      <command>curl -H &quot;Authorization: Bearer sk-live-freestyle-secret&quot; https://backup.example/run</command>
    </hudson.tasks.Shell>
  </builders>
  <publishers/>
  <buildWrappers/>
</project>`

/** An inline pipeline: the script is the job, and it holds a secret. */
const INLINE = `<?xml version='1.1' encoding='UTF-8'?>
<flow-definition plugin="workflow-job@1000.v0a_1b_2c3d4e5f">
  <description></description>
  <keepDependencies>false</keepDependencies>
  <properties/>
  <definition class="org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition" plugin="workflow-cps@1000.v0a_1b_2c3d4e5f">
    <script>node { sh &apos;deploy --token inline-script-secret-42&apos; }</script>
    <sandbox>true</sandbox>
  </definition>
  <triggers/>
  <disabled>false</disabled>
</flow-definition>`

const MULTIBRANCH = `<?xml version='1.1' encoding='UTF-8'?>
<org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject plugin="workflow-multibranch@1000.v0a_1b_2c3d4e5f">
  <actions/>
  <description>Docs site, every branch</description>
  <properties/>
  <folderViews class="jenkins.branch.MultiBranchProjectViewHolder" plugin="branch-api@2.1000.v0a_1b_2c3d4e5f"/>
  <sources class="jenkins.branch.MultiBranchProject$BranchSourceList" plugin="branch-api@2.1000.v0a_1b_2c3d4e5f">
    <data>
      <jenkins.branch.BranchSource>
        <source class="jenkins.plugins.git.GitSCMSource" plugin="git@5.0.0">
          <remote>https://github.com/example/docs-site.git</remote>
          <credentialsId>github-checkout</credentialsId>
        </source>
      </jenkins.branch.BranchSource>
    </data>
  </sources>
  <factory class="org.jenkinsci.plugins.workflow.multibranch.WorkflowBranchProjectFactory">
    <scriptPath>Jenkinsfile</scriptPath>
  </factory>
</org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject>`

/** A folder holding a credential of its own. */
const FOLDER = `<?xml version='1.1' encoding='UTF-8'?>
<com.cloudbees.hudson.plugins.folder.Folder plugin="cloudbees-folder@6.1000.v0a_1b_2c3d4e5f">
  <description>Hostlab jobs</description>
  <properties>
    <com.cloudbees.hudson.plugins.folder.properties.FolderCredentialsProvider_-FolderCredentialsProperty>
      <domainCredentialsMap class="hudson.util.CopyOnWriteMap$Hash">
        <entry>
          <com.cloudbees.plugins.credentials.domains.Domain><specifications/></com.cloudbees.plugins.credentials.domains.Domain>
          <java.util.concurrent.CopyOnWriteArrayList>
            <org.jenkinsci.plugins.plaincredentials.impl.StringCredentialsImpl>
              <id>FIREWALL_READ_BOT</id>
              <secret>{AQAAABAAAAAQfolder-credential-secret}</secret>
            </org.jenkinsci.plugins.plaincredentials.impl.StringCredentialsImpl>
          </java.util.concurrent.CopyOnWriteArrayList>
        </entry>
      </domainCredentialsMap>
    </com.cloudbees.hudson.plugins.folder.properties.FolderCredentialsProvider_-FolderCredentialsProperty>
  </properties>
  <folderViews class="com.cloudbees.hudson.plugins.folder.views.DefaultFolderViewHolder"/>
</com.cloudbees.hudson.plugins.folder.Folder>`

const SECRETS = ['trigger-token-hand-set-0001', 'sk-live-freestyle-secret', 'inline-script-secret-42', 'folder-credential-secret']

// ── a Jenkins ─────────────────────────────────────────────────────────────────────────

const WORKFLOW = 'org.jenkinsci.plugins.workflow.job.WorkflowJob'
const MB = 'org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject'
const DIR = 'com.cloudbees.hudson.plugins.folder.Folder'
const built = (n) => ({ number: n, result: 'SUCCESS', timestamp: Date.UTC(2026, 11, 20, 3), duration: 42000, building: false })
const remotes = (...urls) => ({ actions: [{}, { remoteUrls: urls }] })

/** Each job by its Jenkins path: what `/api/json` says of it, and its config (or the status it answers instead). */
const JOBS = {
  '/job/hostlab/job/firewall-read': { info: { _class: WORKFLOW, name: 'firewall-read', builds: [] }, config: OUTPOST_MADE },
  '/job/hostlab/job/firewall-sync': { info: { _class: WORKFLOW, name: 'firewall-sync', builds: [built(3)], property: [{ parameterDefinitions: [{ name: 'TARGET', type: 'StringParameterDefinition', defaultParameterValue: { value: 'main' } }] }] }, config: OUTPOST_BUILT },
  '/job/firewall-sync-old': { info: { _class: WORKFLOW, name: 'firewall-sync-old', builds: [built(48)] }, config: HAND_SCM },
  '/job/nightly-backup': { info: { _class: 'hudson.model.FreeStyleProject', name: 'nightly-backup', buildable: false, builds: [built(9)] }, config: FREESTYLE },
  '/job/inline': { info: { _class: WORKFLOW, name: 'inline', builds: [built(1)] }, config: INLINE },
  '/job/locked': { info: { _class: WORKFLOW, name: 'locked', builds: [built(2)] }, config: 403 },
  '/job/docs-site': { info: { _class: MB, name: 'docs-site', builds: [], jobs: [{ name: 'main' }, { name: 'dev' }] }, config: MULTIBRANCH },
  '/job/hostlab': { info: { _class: DIR, name: 'hostlab', builds: [], jobs: [{ name: 'firewall-read' }, { name: 'firewall-sync' }] }, config: FOLDER },
}

const INDEX = {
  jobs: [
    { _class: DIR, name: 'hostlab', jobs: [{ _class: WORKFLOW, name: 'firewall-read', lastBuild: null }, { _class: WORKFLOW, name: 'firewall-sync', lastBuild: remotes('https://github.com/example/hostlab.git') }] },
    { _class: MB, name: 'docs-site', jobs: [{ _class: WORKFLOW, name: 'main', lastBuild: remotes('git@github.com:example/docs-site.git') }] },
    { _class: 'hudson.model.FreeStyleProject', name: 'nightly-backup', lastBuild: null },
  ],
}

/**
 * What `/manage/` and `/credentials/` answer this login: a status (302 goes to `/login`), or
 * `{ status, location }`, or a function of the URL asked returning either.
 */
let pages = {}
const calls = []
/** Every method Jenkins was called with, never reset. */
const methods = new Set()
/** Calls that left for a host other than Jenkins's. */
const strayed = []
/** While true, Jenkins's index does not answer. */
let indexDown = false
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url))
  if (u.hostname === 'elsewhere.test') return (strayed.push(u.href), new Response('<html/>', { status: 200 }))
  if (u.hostname !== 'jenkins.test') return realFetch(url, init)
  calls.push({ method: init.method || 'GET', path: u.pathname, redirect: init.redirect, protocol: u.protocol })
  methods.add(init.method || 'GET')
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  if (u.pathname === '/api/json' && indexDown) throw new TypeError('fetch failed')
  if (u.pathname === '/api/json') return json(u.searchParams.get('tree') === 'jobs[name]' ? { jobs: INDEX.jobs.map((j) => ({ name: j.name })) } : INDEX)
  if (u.pathname in pages) {
    const p = typeof pages[u.pathname] === 'function' ? pages[u.pathname](u) : pages[u.pathname]
    const { status, location } = typeof p === 'number' ? { status: p, location: p === 302 ? '/login' : '' } : p
    return new Response('<html/>', { status, headers: location ? { Location: location } : {} })
  }
  const m = /^(.*?)\/(api\/json|config\.xml)$/.exec(u.pathname)
  const job = m && JOBS[m[1]]
  if (!job) return new Response('Not found', { status: 404 })
  if (m[2] === 'api/json') return json(job.info)
  return typeof job.config === 'number' ? new Response('', { status: job.config }) : new Response(job.config, { status: 200, headers: { 'Content-Type': 'application/xml' } })
}

await saveIntegration('jenkins', { url: 'http://jenkins.test/', user: 'outpost', token: 'jenkins-api-token-0123456789' })

configureMcp({
  roster: async () => ({ threads: [] }),
  routineContextFor: async () => ({ unattended: false, repos: [], model: '' }),
  // No repo at all: any chat reads any job.
  jenkinsAccessFor: async () => ({ repos: [] }),
})
const mcp = http.createServer(handleMcp)
await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
after(() => {
  mcp.close()
  globalThis.fetch = realFetch
  fs.rmSync(tmp, { recursive: true, force: true })
})
const token = await mintMcpToken('wsA', ['jenkins:read'])
const info = async (job) => {
  const r = await realFetch(`http://127.0.0.1:${mcp.address().port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'jenkins_job_info', arguments: { job } } }),
  })
  const body = await r.json()
  return body.error ? `RPC ${body.error.message}` : body.result.content[0].text
}

// ── the tests ─────────────────────────────────────────────────────────────────────────

test('a config Outpost wrote is read into its fields, and stays Outpost’s after a build writes properties', () => {
  assert.deepEqual(readJobConfig(OUTPOST_MADE), {
    kind: 'pipeline-scm',
    repo: 'hostlab',
    branch: 'main',
    script: 'jobs/firewall-read/Jenkinsfile',
    description: "GETs one page of the firewall's API & prints it.\nMade by Outpost.",
    madeBy: 'outpost',
    disabled: false,
  })
  const after = readJobConfig(OUTPOST_BUILT)
  // The parameter's own description is not the job's, and CRLF from Jenkins's page still ends on the marker.
  assert.equal(after.description, 'Plans the firewall rules.\nMade by Outpost.\n')
  assert.deepEqual({ ...after, description: undefined }, { kind: 'pipeline-scm', repo: 'hostlab', branch: 'main', script: 'jobs/firewall-sync/Jenkinsfile', description: undefined, madeBy: 'outpost', disabled: false })
})

test('a hand-made job is by hand even when its description once ended on the marker, and other kinds are named', () => {
  const hand = readJobConfig(HAND_SCM)
  assert.deepEqual({ kind: hand.kind, repo: hand.repo, branch: hand.branch, script: hand.script, madeBy: hand.madeBy }, { kind: 'pipeline-scm', repo: 'firewall-sync', branch: 'dev', script: 'Jenkinsfile', madeBy: 'hand' })
  const free = readJobConfig(FREESTYLE)
  assert.deepEqual(free, { kind: 'freestyle', repo: '', branch: '', script: '', description: 'Nightly backup', madeBy: 'hand', disabled: true })
  assert.equal(readJobConfig(INLINE).kind, 'pipeline-script')
  assert.deepEqual(readJobConfig(MULTIBRANCH), { kind: 'multibranch', repo: '', branch: '', script: '', description: 'Docs site, every branch', madeBy: 'hand', disabled: false })
  assert.equal(readJobConfig(FOLDER).kind, 'folder')
})

test('nothing of a config but its fields leaves the reader: no script, token, extension or credential', () => {
  for (const xml of [HAND_SCM, FREESTYLE, INLINE, FOLDER]) {
    const out = JSON.stringify(readJobConfig(xml))
    for (const s of SECRETS) assert.ok(!out.includes(s), `${s} leaked`)
    assert.ok(!out.includes('includedRegions') && !out.includes('sync/.*'))
  }
})

test('jenkins_job_info says what a job runs, who made it, and that it never built', async () => {
  const made = await info('hostlab/firewall-read')
  assert.match(made, /^firewall-read\nRuns: hostlab@main jobs\/firewall-read\/Jenkinsfile\nMade by Outpost\nNever built\nParameters:/)

  const sync = await info('hostlab/firewall-sync')
  assert.match(sync, /\nRuns: hostlab@main jobs\/firewall-sync\/Jenkinsfile\nMade by Outpost\nParameters:\n {2}TARGET \(String\) = main/)
  assert.ok(!sync.includes('Never built'))

  assert.match(await info('firewall-sync-old'), /\nRuns: firewall-sync@dev Jenkinsfile\nMade by hand\n/)
  const free = await info('nightly-backup')
  assert.match(free, /^nightly-backup \(disabled\)\nRuns: a freestyle job\nMade by hand\n/)
  assert.match(await info('inline'), /\nRuns: an inline pipeline script\n/)

  // A multibranch job and a folder have no builds of their own: never built is not said of them.
  const docs = await info('docs-site')
  assert.match(docs, /\nRuns: a multibranch job\n/)
  assert.match(docs, /\nBranches \(address one as docs-site\/<branch>\): main, dev$/)
  const dir = await info('hostlab')
  assert.match(dir, /\nRuns: a folder of jobs\n/)
  assert.match(dir, /\nJobs \(address one as hostlab\/<job>\): firewall-read, firewall-sync$/)
  for (const text of [free, docs, dir]) assert.ok(!text.includes('Never built'))

  // The description is not an answer's: a hand-made job's can say anything.
  assert.ok(!made.includes('GETs one page'))
  for (const job of ['firewall-sync-old', 'nightly-backup', 'inline', 'hostlab']) for (const s of SECRETS) assert.ok(!(await info(job)).includes(s))
})

test('a config the login may not read is a line, not a failed answer', async () => {
  assert.deepEqual(await jenkinsJobSource('locked'), { unreadable: 'not readable with this login' })
  const text = await info('locked')
  assert.match(text, /^locked\nWhat it runs, who made it: not readable with this login\nParameters:\n {2}none\nRecent builds:\n {2}#2 SUCCESS/)
})

test('the index tells a folder from a multibranch job, and a folder is offered and allowed nowhere', async () => {
  const index = await jenkinsJobIndex()
  assert.deepEqual(
    index.map((e) => [e.name, e.kind]),
    [
      ['hostlab', 'folder'],
      ['hostlab/firewall-read', 'job'],
      ['hostlab/firewall-sync', 'job'],
      ['docs-site', 'multibranch'],
      ['nightly-backup', 'job'],
    ]
  )
  assert.ok(!(await listJenkinsJobs('https://github.com/example/hostlab')).some((j) => j.name === 'hostlab'))
  assert.deepEqual(await jenkinsFolders(['hostlab', '/hostlab/', 'docs-site', 'hostlab/firewall-sync', 'gone']), ['hostlab'])
})

test('Test warns when the login can open Manage Jenkins or the credentials, and follows no redirect to say so', async () => {
  pages = { '/manage/': 403, '/credentials/': 403 }
  assert.deepEqual((await testJenkins()).opens, [])
  pages = { '/manage/': 200, '/credentials/': 403 }
  assert.deepEqual((await testJenkins()).opens, ['/manage'])
  pages = { '/manage/': 302, '/credentials/': 200 }
  calls.length = 0
  const r = await testJenkins()
  assert.equal(r.ok, true)
  assert.deepEqual(r.opens, ['/credentials'])
  assert.deepEqual(
    calls.filter((c) => c.path in pages).map((c) => c.redirect),
    ['manual', 'manual']
  )
})

// ── review of f0eed66: holes found ───────────────────────────────────────────────────

const scmJob = (url) => `<flow-definition><description>d</description>${scm(url, '*/main', 'Jenkinsfile')}<disabled>false</disabled></flow-definition>`

test('review: the repo field never carries a token, whatever shape the remote has', () => {
  for (const url of ['https://github.com/o/r.git?access_token=REVIEW-SECRET-1', 'https://user:REVIEW-SECRET-2@git.example.com', 'https://github.com/o/r#REVIEW-SECRET-3']) {
    const { repo } = readJobConfig(scmJob(url))
    assert.ok(!repo.includes('REVIEW-SECRET'), `${url} answered repo ${repo}`)
  }
})

test('review: a folder named in another case is still a folder (Jenkins item names are case-insensitive)', async () => {
  assert.deepEqual(await jenkinsFolders(['Hostlab']), ['Hostlab'])
})

test('review: a body that is not XML does not stall the server', () => {
  const t = Date.now()
  readJobConfig('<a'.repeat(2000))
  assert.ok(Date.now() - t < 500, `took ${Date.now() - t} ms`)
})

// ── the fix pass after that review ───────────────────────────────────────────────────

const CANNOT_READ_REMOTE = '(an address Outpost cannot read)'
const NOT_A_CONFIG = { unreadable: 'not read (the answer is not a job config Outpost can read)' }

/** `fn` run a minute past the index's cache, with Jenkins's index not answering. */
async function withIndexDown(fn) {
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 120_000 })
  indexDown = true
  try {
    return await fn()
  } finally {
    indexDown = false
    mock.timers.reset()
  }
}

test('a remote that does not parse to a plain repo name answers a fixed word, and jenkins_job_info answers no part of the address', async () => {
  for (const url of ['user:FIX-SECRET-1@git.example.com:o/r.git', 'not an address FIX-SECRET-2', 'https://git.example.com/o/r%3Ftoken%3DFIX-SECRET-3']) {
    assert.equal(readJobConfig(scmJob(url)).repo, CANNOT_READ_REMOTE, url)
  }
  assert.equal(readJobConfig(scmJob('ssh://git@github.com/o/r.git')).repo, 'r')
  JOBS['/job/leaky'] = { info: { _class: WORKFLOW, name: 'leaky', builds: [built(1)] }, config: scmJob('https://x:FIX-SECRET-4@github.com/o/r.git?access_token=FIX-SECRET-5#FIX-SECRET-6') }
  const text = await info('leaky')
  assert.match(text, /\nRuns: r@main Jenkinsfile\n/)
  assert.ok(!text.includes('FIX-SECRET'), text)
})

test('a body that is not a config is answered as not read, at once, whatever its shape or size', async () => {
  const bodies = {
    'unterminated tags, 8 KB': '<a'.repeat(4096),
    'an unterminated comment': `<a>${'<!--'.repeat(4000)}`,
    'comment openers that are never closed': '<!-- >'.repeat(4000),
    'an unterminated CDATA': `<a>${'<![CDATA['.repeat(2000)}`,
    'unterminated declarations': '<?'.repeat(4000),
    'nesting 20k deep': `${'<a>'.repeat(20000)}${'</a>'.repeat(20000)}`,
    'one long unterminated tag name': `<${'a'.repeat(200000)}`,
    'past the size cap': `<a>${'x'.repeat(1024 * 1024)}</a>`,
  }
  for (const [what, body] of Object.entries(bodies)) {
    const t = Date.now()
    assert.deepEqual(readJobConfig(body), NOT_A_CONFIG, what)
    assert.ok(Date.now() - t < 500, `${what} took ${Date.now() - t} ms`)
  }
  // A config just under the cap still reads, and fast.
  const t = Date.now()
  assert.equal(readJobConfig(`<project><description>${'x'.repeat(1000000)}</description></project>`).kind, 'freestyle')
  assert.ok(Date.now() - t < 500, `a large config took ${Date.now() - t} ms`)
  // Reading the body stops at the cap, and the tool says so in its line.
  JOBS['/job/proxied'] = { info: { _class: WORKFLOW, name: 'proxied', builds: [built(1)] }, config: `<html>${'<p>sign in'.repeat(300000)}</html>` }
  assert.deepEqual(await jenkinsJobSource('proxied'), NOT_A_CONFIG)
  assert.match(await info('proxied'), /^proxied\nWhat it runs, who made it: not read \(the answer is not a job config Outpost can read\)\n/)
})

test('a listed name covers its branches only when the index says it is a multibranch job, in any case, and only itself when Jenkins cannot say', async () => {
  const index = await jenkinsJobIndex()
  assert.equal(jobAllowed('hostlab/firewall-read', ['hostlab'], index), false, 'a folder covers no job in it')
  assert.equal(jobAllowed('hostlab/made-later', ['Hostlab'], index), false)
  assert.equal(jobAllowed('nightly-backup/x', ['nightly-backup'], index), false, 'a job is not a multibranch job')
  assert.equal(jobAllowed('docs-site-2', ['docs-site'], index), false, 'not a word prefix')
  assert.equal(jobAllowed('docs-site/main', ['docs-site'], index), true)
  assert.equal(jobAllowed('Docs-Site/feature', ['DOCS-SITE'], index), true)
  assert.equal(jobAllowed('NIGHTLY-BACKUP', ['nightly-backup'], index), true)
  assert.equal(jobAllowed('docs-site/main', ['docs-site'], null), false, 'no index, no cover')
  assert.equal(jobAllowed('docs-site', ['docs-site'], null), true)

})

test('a save refuses a folder it adds, in any case, and a name it cannot check while Jenkins is down', async () => {
  assert.match(await jenkinsListRefusal([['nightly-backup', 'HostLab']], [['nightly-backup']]), /^HostLab is a Jenkins folder, not a job/)
  assert.match(await jenkinsListRefusal([[], ['/hostlab/']]), /^hostlab is a Jenkins folder/)
  assert.equal(await jenkinsListRefusal([['hostlab/firewall-read', 'docs-site']]), '')
  await withIndexDown(async () => {
    assert.match(await jenkinsListRefusal([['docs-site', 'nightly-backup']], [['nightly-backup']]), /^Jenkins could not be asked whether docs-site is a job or a folder \(.+\) — save again once it answers$/)
    assert.equal(await jenkinsListRefusal([['docs-site']], [[], ['docs-site']]), '', 'a name already saved is not asked again')
    await assert.rejects(jenkinsFolders(['docs-site']), /could not be asked/)
  })
})

test('Test follows a redirect that is not to the sign-in page, once and on the same host only', async () => {
  const toHttps = (u) => (u.protocol === 'http:' ? { status: 301, location: `https://jenkins.test${u.pathname}` } : 200)
  pages = { '/manage/': toHttps, '/credentials/': { status: 302, location: 'https://elsewhere.test/credentials/' } }
  assert.deepEqual((await testJenkins()).opens, ['/manage'], 'a proxy sending http to https hid an admin login')
  assert.deepEqual(strayed, [], 'nothing carried the login to another host')

  pages = { '/manage/': (u) => (u.protocol === 'http:' ? { status: 301, location: `https://jenkins.test${u.pathname}` } : { status: 302, location: '/login?from=%2Fmanage%2F' }), '/credentials/': { status: 302, location: '/securityRealm/commenceLogin?from=%2Fcredentials%2F' } }
  calls.length = 0
  assert.deepEqual((await testJenkins()).opens, [])
  assert.ok(!calls.some((c) => /login|securityRealm/.test(c.path)), 'the sign-in page is never followed')

  pages = { '/manage/': { status: 302, location: '/manage/' }, '/credentials/': 403 }
  calls.length = 0
  assert.deepEqual((await testJenkins()).opens, [])
  assert.equal(calls.filter((c) => c.path === '/manage/').length, 2, 'followed once, not round and round')
  pages = {}
})

test('reading writes nothing to Jenkins', () => {
  assert.deepEqual([...methods], ['GET'])
})
