// The `repo_settings` tool (docs/modules/integrations.md, *Repo settings*): every catalogue field
// has a row, nothing that could hold a secret is in the answer, a blank field says what is in use,
// and only a repo of the chat's is answered for.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-settings-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
delete process.env.OUTPOST_PERMISSION_MODE
for (const d of ['home', 'config', 'workspaces', 'mirrors']) fs.mkdirSync(path.join(tmp, d))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const w = await import('../server/workspaces/index.mjs')
const c = await import('../server/workspaces/catalogue.mjs')
const secrets = await import('../server/secrets/index.mjs')
const { FIELDS, describeRepo } = await import('../server/workspaces/repo-settings.mjs')

// The instance default is not the code's own, so an answer that shows it has read it.
fs.writeFileSync(path.join(tmp, 'config', 'settings.json'), JSON.stringify({ push: { mode: 'pr' } }))

/** Every optional field set, each place a secret could sit marked `MARK-…`. */
const FULL = {
  name: 'full',
  url: 'https://MARK-USER:MARK-PASS@git.example/o/full.git?token=MARK-QUERY#MARK-FRAGMENT',
  baseBranch: 'dev',
  branchTemplate: 'work/{slug}',
  setup: ['NPM_TOKEN=MARK-SETUP yarn install', 'yarn build'],
  allow: ['Bash(yarn:*)'],
  deny: ['Bash(rm:*)'],
  permissionMode: 'plan',
  data: [{ env: 'box', kind: 'command', to: 'data', envVar: 'DATA', from: 'MARK-DATA' }],
  auth: 'deploy-key',
  tools: ['memory'],
  finish: 'pr',
  push: 'custom',
  pushCustom: {
    sentence: 'push to MARK-SENTENCE then build',
    steps: [
      { kind: 'push', to: 'MARK-BRANCH' },
      { kind: 'jenkins', job: 'MARK-JOB', params: { KEY: 'MARK-PARAM' } },
    ],
  },
  jenkinsWake: 'never',
  jenkinsJobs: ['app/build'],
  jenkinsHand: ['app/deploy'],
  jenkinsFailureChats: ['app/nightly'],
  prJob: 'app/pr',
  hosts: ['box'],
  env: [
    { name: 'PLAIN', value: 'MARK-PLAIN', secret: false },
    { name: 'TOKEN', value: '', secret: true, locked: true },
    { name: 'REFERRED', value: '', secret: true },
    { name: 'UNSAVED', value: '', secret: true },
    { name: 'EMPTY', value: '', secret: false },
  ],
  dataSources: [{ dataset: 'runs', source: 'live', host: 'box', path: '/srv/runs' }],
  containerImage: 'MARK-LOGIN:MARK-IMAGE@registry.example/app:1',
  packages: ['jq'],
  autoImplement: false,
  reviewChatPulls: true,
  autoMerge: true,
  autoMergeChats: true,
  autoMergeHold: ['deploy'],
  ports: [{ label: 'Web', port: 3000 }],
  standard: { level: 2, claimed: 2, at: 1 },
}

const full = await c.saveRepo(FULL)
await c.saveRepo({ name: 'blank', url: 'https://git.example/o/blank.git' })
await secrets.addToken(c.envSecretName('full', 'TOKEN'), 'MARK-SECRET-VALUE')
await secrets.addRef(c.envSecretName('full', 'REFERRED'), { provider: 'infisical', project: 'MARK-PROJECT', environment: 'prod', key: 'MARK-KEY' }, { projectName: 'MARK-HINT' })

// A mirror for `blank`, so what its empty base branch resolves to can be read.
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' })
const src = path.join(tmp, 'src')
fs.mkdirSync(src)
git(src, 'init', '-q', '-b', 'trunk')
git(src, 'commit', '-q', '--allow-empty', '-m', 'x')
const mirror = path.join(tmp, 'mirrors', 'blank.git')
git(tmp, 'clone', '-q', '--bare', src, mirror)
git(mirror, 'update-ref', 'refs/remotes/origin/trunk', 'refs/heads/trunk')

/** Every chat before the first call, since the workspaces are read off disk once. */
const repo = (id, more = {}) => ({ id, name: id, url: `https://git.example/o/${id}.git`, path: path.join(tmp, 'none', id), base: 'main', branch: '', ...more })
const chat = (id, repos) => {
  fs.mkdirSync(path.join(tmp, 'workspaces', id))
  fs.writeFileSync(path.join(tmp, 'workspaces', id, 'workspace.json'), JSON.stringify({ id, name: id, status: 'ready', createdAt: 1, permissionMode: 'acceptEdits', repos }))
}
chat('one', [repo('full')])
chat('blank', [repo('blank')])
chat('two', [repo('full'), repo('blank')])
chat('outside', [repo('read', { oneOff: true })])
chat('removed', [repo('deleted')])
chat('registered', [repo('blank-0f0f', { name: 'blank', oneOff: true }), repo('blank')])

const line = (answer, field) => answer.split('\n').find((l) => l.startsWith(`${field}:`))

test('every field of a repo saved with all of them set has a row, and every row a field', () => {
  assert.deepEqual(Object.keys(FIELDS).sort(), Object.keys(full).sort())
})

test('a field with no row is named, never dropped', () => {
  const answer = describeRepo({ name: 'x', url: 'https://git.example/x', added: 'MARK-NEW' }, {})
  assert.match(answer, /^added: not described$/m)
  assert.doesNotMatch(answer, /MARK/)
})

test('no value of the Environment, no command, sentence or userinfo is in the answer', async () => {
  const answer = await w.repoSettings('one')
  assert.doesNotMatch(answer, /MARK/)
  assert.doesNotMatch(answer, /…/) // a saved secret's hint is its last characters
  assert.equal(line(answer, 'url'), 'url: https://git.example/o/full.git')
  assert.equal(line(answer, 'containerImage'), 'containerImage: registry.example/app:1 [reaches a new chat; a chat’s image is its first repo’s]')
  assert.equal(line(answer, 'setup'), 'setup: 2 entries (text not shown) [reaches a new chat]')
  assert.equal(line(answer, 'data'), 'data: 1 entry (text not shown) [reaches a new chat]')
  assert.equal(line(answer, 'pushCustom'), 'pushCustom: set, steps: push, jenkins')
  assert.match(answer, /^ {2}- PLAIN, plain, not locked, has a value$/m)
  assert.match(answer, /^ {2}- TOKEN, secret, locked, has a value$/m)
  assert.match(answer, /^ {2}- REFERRED, secret, not locked, has a value$/m)
  assert.match(answer, /^ {2}- UNSAVED, secret, not locked, no value$/m)
  assert.match(answer, /^ {2}- EMPTY, plain, not locked, no value$/m)
  assert.equal(line(answer, 'allow'), 'allow: [reaches an open chat at its session’s restart]')
  assert.match(line(answer, 'env'), /^env: \[written to \.env\.local/)
  assert.match(line(answer, 'autoMerge'), /^autoMerge: on \(as saved; /)
  assert.match(line(answer, 'standard'), /^standard: withheld /)
})

test('an image keeps its digest, and loses what is before any other @', () => {
  const digest = `@sha256:${'a'.repeat(64)}`
  const image = (containerImage) => line(describeRepo({ name: 'x', url: 'https://git.example/x', containerImage }, {}), 'containerImage').split(' [')[0]
  assert.equal(image(`registry.example/app${digest}`), `containerImage: registry.example/app${digest}`)
  assert.equal(image(`u:p@registry.example/app${digest}`), `containerImage: registry.example/app${digest}`)
  assert.equal(image('u:p@registry.example/app@sha256:short'), 'containerImage: sha256:short')
})

test('an address loses its userinfo however it is written', () => {
  const url = (u) => line(describeRepo({ name: 'x', url: u }, {}), 'url')
  assert.equal(url('git@github.com:o/r.git'), 'url: github.com:o/r.git')
  assert.equal(url('ssh://git:MARK@git.example:22/o/r'), 'url: ssh://git.example:22/o/r')
  assert.equal(url('https://u:MARK@MARK@git.example/o/r'), 'url: https://git.example/o/r')
  assert.doesNotMatch(url('https://u:MARK?MARK@git.example/o/r'), /MARK/)
  assert.equal(url('/srv/a@b/repo'), 'url: /srv/a@b/repo')
})

test('this machine’s own access is not named as a secret, and a blank auth says both fallbacks', () => {
  const auth = (value) => line(describeRepo({ name: 'x', url: 'https://git.example/x', auth: value }, {}), 'auth')
  assert.equal(auth('@machine'), 'auth: this machine’s own access')
  assert.equal(auth('deploy-key'), 'auth: the secret named deploy-key')
  assert.match(auth(''), /for a GitHub address when a token is saved, otherwise this machine’s own access/)
})

test('the repo’s own push steps are in use only where its own push is custom', () => {
  const custom = { sentence: 'MARK', steps: [{ kind: 'jenkins', job: 'MARK' }] }
  const use = { push: 'custom', pushCustom: { sentence: 'MARK', steps: [{ kind: 'push', to: 'MARK' }] } }
  const said = (repo, more) => line(describeRepo({ name: 'x', url: 'https://git.example/x', ...repo }, { ...use, ...more }), 'pushCustom')
  assert.equal(said({ push: '', pushCustom: custom }), 'pushCustom: set, steps: jenkins (not in use: the default’s steps are used: push)')
  assert.equal(said({ push: '' }), 'pushCustom: not set here; the default’s steps are used: push')
  assert.equal(said({ push: 'pr', pushCustom: custom }, { push: 'pr' }), 'pushCustom: set, steps: jenkins (not in use: push is not custom)')
  assert.equal(said({ push: 'custom', pushCustom: custom }), 'pushCustom: set, steps: jenkins')
})

test('a blank field is listed, with what is in use marked as the default', async () => {
  const answer = await w.repoSettings('blank')
  for (const name of Object.keys(FIELDS)) assert.ok(line(answer, name), `${name} is missing`)
  assert.equal(line(answer, 'push'), 'push: pr (default)')
  assert.match(line(answer, 'permissionMode'), /^permissionMode: acceptEdits \(default\)/)
  assert.match(line(answer, 'baseBranch'), /^baseBranch: trunk \(default: the remote’s HEAD\)/)
  assert.equal(line(answer, 'jenkinsWake'), 'jenkinsWake: failure (default)')
  assert.match(line(answer, 'containerImage'), /^containerImage: localhost\/outpost-base:[0-9a-f]{12} \(default/)
  assert.equal(line(answer, 'jenkinsJobs'), 'jenkinsJobs: not chosen')
  assert.equal(line(answer, 'pushCustom'), 'pushCustom: not set')
  assert.match(line(answer, 'allow'), /^allow: none /)
  assert.match(describeRepo({ ...full, jenkinsJobs: [] }, { savedSecrets: new Set(), push: 'custom' }), /^jenkinsJobs: none$/m)
})

test('a repo not open in the chat is refused, and two need one named', async () => {
  await assert.rejects(w.repoSettings('one', { repo: 'blank' }), /No repo "blank" in this chat/)
  await assert.rejects(w.repoSettings('two'), /Name the repo/)
  assert.match(await w.repoSettings('two', { repo: 'BLANK' }), /^blank in Settings › Repos/)
  assert.match(await w.repoSettings('registered', { repo: 'blank' }), /^blank in Settings › Repos/)
})

test('a one-off repo and a removed one each get their own answer', async () => {
  assert.match(await w.repoSettings('outside'), /^read is not in Settings › Repos — it was added to be read/)
  assert.match(await w.repoSettings('removed'), /^deleted was removed from Settings › Repos/)
})

/** `file` holding text that will not parse and has a marker in it, for the length of `run`. */
async function broken(file, run) {
  const kept = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, '{"value": MARK-BROKEN}')
  try {
    await run()
  } finally {
    fs.writeFileSync(file, kept)
  }
}

test('a store, catalogue or settings file that will not parse is not quoted to the chat', async () => {
  await broken(path.join(tmp, 'secrets', 'index.json'), async () => {
    const answer = await w.repoSettings('one')
    assert.doesNotMatch(answer, /MARK/)
    assert.match(answer, /^ {2}- TOKEN, secret, locked, cannot tell whether it has a value: the secret store could not be read$/m)
  })
  await broken(path.join(tmp, 'config', 'catalogue.json'), async () => {
    await assert.rejects(w.repoSettings('one'), { message: 'Settings › Repos could not be read' })
  })
  await broken(path.join(tmp, 'config', 'settings.json'), async () => {
    await assert.rejects(w.repoSettings('one'), { message: 'Outpost’s settings could not be read' })
  })
})

test('the repo_settings tool answers a chat, and goes on by offset', async (t) => {
  const { configureMcp, handleMcp, mintMcpToken } = await import('../server/mcp/index.mjs')
  configureMcp({ repoSettings: w.repoSettings })
  const server = http.createServer(handleMcp)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const token = await mintMcpToken('one', ['work'])
  const call = async (args) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'repo_settings', arguments: args } }),
    })
    return (await r.json()).result.content[0].text
  }
  const whole = await call({})
  assert.equal(whole, await w.repoSettings('one'))
  const rest = await call({ offset: 2 })
  assert.equal(rest.split('\n')[0], whole.split('\n')[1])
})
