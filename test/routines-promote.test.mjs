// A routine's run promoted to a chat is watched from then on (docs/modules/routines.md): it ran
// `dontAsk`, and the person answering it must get the approval bar, not every call refused. The
// workspace layer and the launcher run for real on a temp folder; only the processes they would
// start (systemctl, systemd-run, mkfifo) are stood in for, so nothing starts on this machine.
import { test, mock, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-promote-'))
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_SESSIONS = path.join(tmp, 'sessions')
process.env.OUTPOST_WORKSPACES = path.join(tmp, 'workspaces')
process.env.OUTPOST_CONFIG = path.join(tmp, 'config')
process.env.OUTPOST_DATASETS = path.join(tmp, 'datasets')
delete process.env.OUTPOST_PERMISSION_MODE
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const sid = '0b7f2c1e-1111-4222-8333-944455556666'
const sdir = path.join(process.env.OUTPOST_SESSIONS, 'a0a0a0a0')
fs.mkdirSync(sdir, { recursive: true })
fs.mkdirSync(path.join(tmp, 'workspaces', 'w1'), { recursive: true })
fs.writeFileSync(
  path.join(tmp, 'workspaces', 'w1', 'workspace.json'),
  JSON.stringify({ id: 'w1', name: 'Docs · 15 Oct', status: 'ready', repos: [], tools: [], sessionIds: [sid], permissionMode: 'dontAsk', routine: { id: 'dddd0004', name: 'Docs', runId: 'rrrr0001' } })
)
// Two runs of a routine that says `changesMonarchInChat`: one whose token was minted for it, and
// one whose manifest alone says so, as a run that wrote its own manifest would.
for (const id of ['w3', 'w4']) {
  fs.mkdirSync(path.join(tmp, 'workspaces', id), { recursive: true })
  fs.writeFileSync(
    path.join(tmp, 'workspaces', id, 'workspace.json'),
    JSON.stringify({ id, name: 'Budget · 27 Dec', status: 'ready', repos: [], tools: [], sessionIds: [], permissionMode: 'dontAsk', routine: { id: 'dddd0005', name: 'Budget', runId: `rrrr000${id.slice(1)}`, readsMonarch: true, changesMonarchInChat: true } })
  )
}
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })
// A walk test's run, and its session.
const walkDir = path.join(tmp, 'workspaces', 'w5')
const walkSession = path.join(process.env.OUTPOST_SESSIONS, 'b1b1b1b1')
for (const d of [walkDir, walkSession]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(
  path.join(walkDir, 'workspace.json'),
  JSON.stringify({ id: 'w5', name: 'Walk · 27 Dec', status: 'ready', repos: [], tools: [], primary: walkDir, sessionIds: [], permissionMode: 'dontAsk', routine: { id: 'dddd0006', name: 'Walk', runId: 'rrrr0005', walkTest: true } })
)
const session = (id, dir, cwd, workspaceId, sessionId) => ({ id, dir, unit: `outpost-session-${id}`, cwd, workspaceId, sessionId, model: 'claude-sonnet-4-5', startedAt: 1, args: ['--mcp-config', 'mcp.json', '--permission-mode', 'dontAsk', '--model', 'sonnet'], env: {}, approvalTool: 'mcp__outpost__approve', rules: '' })
fs.writeFileSync(
  path.join(process.env.OUTPOST_DATA, 'structured.json'),
  JSON.stringify({
    version: 1,
    sessions: {
      a0a0a0a0: session('a0a0a0a0', sdir, path.join(tmp, 'workspaces', 'w1'), 'w1', sid),
      b1b1b1b1: session('b1b1b1b1', walkSession, walkDir, 'w5', 'walk-sid'),
    },
  })
)

// Which units are up, and every command the launcher ran.
const up = new Set(['outpost-session-a0a0a0a0'])
const ran = []
mock.module('node:child_process', {
  namedExports: {
    execFile: (file, args, opts, cb) => {
      const done = typeof opts === 'function' ? opts : cb
      ran.push([file, ...args])
      let stdout = ''
      if (file === 'systemctl' && args[1] === 'is-active') stdout = up.has(args[2]) ? 'active' : 'inactive'
      if (file === 'systemctl' && args[1] === 'stop') up.delete(args[2])
      if (file === 'mkfifo') fs.writeFileSync(args[args.length - 1], '')
      if (file === 'systemd-run') up.add(args.find((a) => a.startsWith('--unit=')).slice(7))
      setImmediate(() => done(null, { stdout, stderr: '' }))
    },
    spawn: () => {
      throw new Error('nothing is spawned in this test')
    },
  },
})

const { promoteRun, routineContextFor } = await import('../server/workspaces/index.mjs')
const { mintMcpToken } = await import('../server/mcp/index.mjs')
const groupsOf = (id) => Object.values(JSON.parse(fs.readFileSync(path.join(process.env.OUTPOST_DATA, 'mcp-tokens.json'), 'utf8')).tokens).find((t) => t.workspaceId === id).groups
const structured = await import('../server/launchers/structured.mjs')

test('a run nobody watched is unattended until promoted', async () => {
  assert.equal((await routineContextFor('w1')).unattended, true)
})

test('promoted: the manifest says so, its mode is a chat’s, and its dontAsk session is ended', async () => {
  const r = await promoteRun('w1', { outcome: 'needs-you', endedAt: 5 })
  assert.deepEqual(r, { mode: 'acceptEdits', ended: 1 })
  const m = JSON.parse(fs.readFileSync(path.join(tmp, 'workspaces', 'w1', 'workspace.json'), 'utf8'))
  assert.equal(m.permissionMode, 'acceptEdits')
  assert.deepEqual(m.routine, { id: 'dddd0004', name: 'Docs', runId: 'rrrr0001', outcome: 'needs-you', endedAt: 5, promoted: true })
  assert.ok(ran.some((c) => c[0] === 'systemctl' && c[2] === 'stop' && c[3] === 'outpost-session-a0a0a0a0'))
  assert.equal(up.has('outpost-session-a0a0a0a0'), false)
  // Watched now: it may ask the person (a Jenkins job, a routine of its own).
  assert.equal((await routineContextFor('w1')).unattended, false)
})

test('the person’s next message resumes it in that mode, with the approval bar, never dontAsk', async () => {
  // What `/api/send` with `resume` does (launchers/index.mjs `resumeOnce`).
  const rec = await structured.latestForSession(sid)
  const r = await structured.restart(rec)
  assert.equal(r.ok, true)
  const script = fs.readFileSync(path.join(r.record.dir, 'run.sh'), 'utf8')
  assert.match(script, /'--permission-mode' 'acceptEdits'/)
  assert.doesNotMatch(script, /dontAsk/)
  assert.match(script, /'--permission-prompt-tool' 'mcp__outpost__approve'/)
  assert.match(script, new RegExp(`'--resume' '${sid}'`))
  // Once only: the flag is replaced, never stacked.
  assert.equal(r.record.args.filter((a) => a === '--permission-mode').length, 1)
})

test('a workspace that is not a run is not promoted', async () => {
  fs.mkdirSync(path.join(tmp, 'workspaces', 'w2'), { recursive: true })
  assert.equal(await promoteRun('w2'), null)
})

test('promoted: a token minted to change Monarch in its chat gains Monarch, and the manifest alone grants nothing', async () => {
  await mintMcpToken('w3', ['work', 'routine', 'monarch:read'], { monarchInChat: true })
  await mintMcpToken('w4', ['work', 'routine', 'monarch:read'])
  assert.ok(!groupsOf('w3').includes('monarch:write'), 'nothing while the run goes')
  await promoteRun('w3', { outcome: 'needs-you', endedAt: 6 })
  assert.deepEqual(groupsOf('w3'), ['work', 'routine', 'monarch:read', 'monarch:write'])
  await promoteRun('w4', { outcome: 'needs-you', endedAt: 6 })
  assert.deepEqual(groupsOf('w4'), ['work', 'routine', 'monarch:read'])
})

test('promoted: a build run’s own tools go as its chat gets a chat’s', async () => {
  const { promoteMcpToken } = await import('../server/mcp/index.mjs')
  await mintMcpToken('w6', ['lane', 'github', 'approval'], { workInChat: true })
  await promoteMcpToken('w6')
  assert.deepEqual(groupsOf('w6'), ['github', 'approval', 'work', 'homeassistant:read'])
})

test('a walk test’s run is denied writes and commands; promoted, its chat has what any chat has', async () => {
  const denied = async () => {
    await structured.restart(await structured.latestForSession('walk-sid'))
    return JSON.parse(fs.readFileSync(path.join(walkDir, '.claude', 'settings.local.json'), 'utf8')).permissions.deny
  }
  await mintMcpToken('w5', ['routine'], { workInChat: true })
  const before = await denied()
  for (const tool of ['Edit', 'Write', 'Bash', 'Agent']) assert.ok(before.includes(tool), tool)
  await promoteRun('w5', { outcome: 'needs-you', endedAt: 7 })
  assert.deepEqual(groupsOf('w5'), ['routine', 'work', 'homeassistant:read'])
  const after = await denied()
  for (const tool of ['Edit', 'Write', 'Bash', 'Agent']) assert.ok(!after.includes(tool), tool)
  assert.ok(after.includes('Bash(git push)'), 'the floor stays')
})
