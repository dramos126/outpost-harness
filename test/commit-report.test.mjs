// The commit-time report (docs/modules/hooks.md): `/api/hook` answers a batch that committed with
// what the commit broke, and with nothing otherwise. Driven through a real server on a spare port,
// all of its state in a temp folder, over a checkout made as Outpost makes one.
import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONFIG, PASSING } from './standard/fixtures.mjs'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-commit-report-')))
process.env.OUTPOST_DATA = path.join(tmp, 'unit-data')
process.env.OUTPOST_WORKSPACES = path.join(tmp, 'workspaces')
process.env.OUTPOST_MIRRORS = path.join(tmp, 'mirrors')
process.env.OUTPOST_SESSIONS = path.join(tmp, 'sessions')

const SID = '3b0d5a52-1c4e-4f7a-8d21-6e5f4a3b2c1d'
const SCRATCH = '4c1e6b63-2d5f-4a8b-9e32-7f6a5b4c3d2e'
const checkout = path.join(tmp, 'workspaces', 'w1', 'r')
const git = (args, cwd = checkout) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: tmp, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
  })
const write = (dir, tree) => {
  for (const [file, text] of Object.entries(tree)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
}
const commit = (tree) => {
  write(checkout, tree)
  git(['add', '--', ...Object.keys(tree)])
  git(['commit', '-q', '-m', 'work'])
  return git(['rev-parse', '--short=7', 'HEAD']).trim()
}

let child
let port
let output = ''

before(async () => {
  const src = path.join(tmp, 'src')
  fs.mkdirSync(src)
  git(['init', '-q'], src)
  write(src, { ...PASSING, '.outpost/standard.json': JSON.stringify(CONFIG) })
  git(['add', '.'], src)
  git(['commit', '-q', '-m', 'one'], src)
  fs.mkdirSync(path.join(tmp, 'mirrors'))
  git(['clone', '-q', '--bare', src, path.join(tmp, 'mirrors', 'r.git')], tmp)
  fs.mkdirSync(path.dirname(checkout), { recursive: true })
  git(['worktree', 'add', '-q', '-b', 'work', checkout], path.join(tmp, 'mirrors', 'r.git'))
  write(path.dirname(checkout), {
    'workspace.json': JSON.stringify({ id: 'w1', name: 'w1', status: 'ready', createdAt: 1, sessionIds: [SID], repos: [{ id: 'r', name: 'r', path: checkout, base: 'main', branch: 'work' }] }),
  })

  port = await new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
  const home = path.join(tmp, 'home')
  fs.mkdirSync(home)
  child = spawn(process.execPath, [path.join(root, 'server', 'serve.mjs')], {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      OUTPOST_DATA: path.join(tmp, 'data'),
      OUTPOST_CONFIG: path.join(tmp, 'config'),
      OUTPOST_WORKSPACES: path.join(tmp, 'workspaces'),
      OUTPOST_MIRRORS: path.join(tmp, 'mirrors'),
      OUTPOST_SECRETS: path.join(tmp, 'secrets'),
      OUTPOST_SESSIONS: path.join(tmp, 'sessions'),
      OUTPOST_AUTH: path.join(tmp, 'auth.json'),
      OUTPOST_NOTIFY: path.join(tmp, 'no-notify.json'),
      OUTPOST_TOKEN: 'commit-report-token',
      OUTPOST_HOST: '127.0.0.1',
      PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stderr.on('data', (d) => (output += d))
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`server did not start:\n${output}`)), 15000)
    child.stdout.on('data', (d) => ((output += d), output.includes('Outpost →') && (clearTimeout(t), resolve())))
    child.on('exit', (code) => reject(new Error(`server exited ${code}:\n${output}`)))
  })
})

after(() => {
  child?.kill()
  fs.rmSync(tmp, { recursive: true, force: true })
})

const bash = (command) => ({ tool_name: 'Bash', tool_input: { command }, tool_use_id: 't1', tool_response: '' })
/** The hook's answer to a finished batch, as the CLI posts it. */
async function batch(command = 'git commit -q -m work', extra = {}) {
  const r = await fetch(`http://127.0.0.1:${port}/api/hook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: SID, cwd: checkout, hook_event_name: 'PostToolBatch', tool_calls: [bash(command)], ...extra }),
  })
  assert.equal(r.status, 200)
  return r.json()
}
const PLAIN = { ok: true, status: 'running' }

test('a commit that passes is answered with nothing', async () => {
  commit({ 'server/more.mjs': 'export default 2\n' })
  assert.deepEqual(await batch(), PLAIN)
})

test('a commit that fails is told, once: the commit, the rule and the path, under 1 KB', async () => {
  const sha = commit({ 'docs/modules/app.md': PASSING['docs/modules/app.md'] + 'See `gone.md`.\n' })
  // Another tool's batch does not look, so it does not use the report up either.
  assert.deepEqual(await batch('git status'), PLAIN)

  const r = await batch()
  assert.equal(r.status, 'running')
  assert.equal(r.hookSpecificOutput.hookEventName, 'PostToolBatch')
  const text = r.hookSpecificOutput.additionalContext
  assert.match(text, new RegExp(`commit ${sha} breaks`))
  assert.match(text, /- names: docs\/modules\/app\.md: gone\.md names no file/)
  assert.ok(Buffer.byteLength(text) <= 1024, text)
  // A `git commit` that made no new commit is not the old one's report again.
  assert.deepEqual(await batch(), PLAIN)
})

test("a commit clear of the fault is not told about somebody else's", async () => {
  commit({ 'server/other.mjs': 'export default 3\n' })
  assert.deepEqual(await batch(), PLAIN)
})

test('a session outside every workspace is answered with nothing', async () => {
  assert.deepEqual(await batch(undefined, { session_id: SCRATCH, cwd: tmp }), PLAIN)
})

test('a checker that throws says nothing and is logged', async () => {
  commit({ '.outpost/standard.json': '{ not json' })
  assert.deepEqual(await batch(), PLAIN)
  assert.match(output, /commit report for .*is not JSON/)
})

test('a long report is cut at whole lines, counts the rest and names every rule', async () => {
  const { REPORT_MAX, reportText } = await import('../server/state/commit-report.mjs')
  const findings = Array.from({ length: 60 }, (_, i) => ({ path: `docs/é${i}.md`, line: i, text: `docs/é${i}.md: nothing\nhere` }))
  const text = reportText(['a'.repeat(40), 'b'.repeat(40)], [{ rule: 'names', findings }, { rule: 'doc-sections', findings }])
  assert.ok(Buffer.byteLength(text) <= REPORT_MAX)
  assert.ok(Buffer.byteLength(text) > REPORT_MAX - 100)
  const lines = text.split('\n')
  assert.match(lines[0], /commits aaaaaaa, bbbbbbb break/)
  const [, left] = /^…and (\d+) more\. Failing: names, doc-sections\.$/.exec(lines.at(-1))
  assert.equal(Number(left) + lines.length - 2, 120)
})

test('only a finished batch with a git commit in it is looked at', async () => {
  const { mayHaveCommitted } = await import('../server/state/commit-report.mjs')
  const may = (command, extra = {}) => mayHaveCommitted({ hook_event_name: 'PostToolBatch', tool_calls: [bash(command)], ...extra })
  assert.equal(may('git -C /x commit -m "a" -- b'), true)
  assert.equal(may('git status'), false)
  assert.equal(may('git commit -m a', { hook_event_name: 'PreToolUse' }), false)
  assert.equal(mayHaveCommitted({ hook_event_name: 'PostToolBatch' }), false)
  assert.equal(mayHaveCommitted({ hook_event_name: 'PostToolBatch', tool_calls: [null, { tool_name: 'Bash' }] }), false)
})
