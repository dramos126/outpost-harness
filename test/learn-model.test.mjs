// A record learns its model off the stream's init line even when it was swept between the hook
// lines (which carry the session id) and the init line, and an effort change learns it on the
// click (launchers.md *registry*; the record was left with an id and no model for good).
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as childProcess from 'node:child_process'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-learn-'))
process.env.OUTPOST_DATA = path.join(root, 'data')
process.env.OUTPOST_SESSIONS = path.join(root, 'sessions')
fs.mkdirSync(process.env.OUTPOST_DATA)

const ID = '11111111-2222-4333-8444-555555555555'
const makeRec = (id, extra = {}) => {
  const dir = path.join(root, 'sessions', id)
  fs.mkdirSync(dir, { recursive: true })
  return { id, unit: `outpost-session-${id}`, dir, cwd: dir, workspaceId: '', args: [], startedAt: 1, ...extra }
}
const recA = makeRec('aaaa0001')
const recB = makeRec('aaaa0002', { sessionId: ID, args: ['--model', 'sonnet', '--effort', 'high'] })
const recC = makeRec('aaaa0003', { sessionId: '99999999-2222-4333-8444-555555555555' })
fs.writeFileSync(
  path.join(process.env.OUTPOST_DATA, 'structured.json'),
  JSON.stringify({ version: 1, sessions: { aaaa0001: recA, aaaa0002: recB, aaaa0003: recC } }),
)

mock.module('node:child_process', {
  namedExports: {
    ...childProcess,
    execFile: (cmd, args, ...rest) => {
      const cb = rest.at(-1)
      if (args[1] === 'list-units') return cb(null, { stdout: 'outpost-session-aaaa0001.service loaded active running x\n', stderr: '' })
      return cb(null, { stdout: '', stderr: '' })
    },
  },
})

const structured = await import('../server/launchers/structured.mjs')
const { activeLauncher } = await import('../server/launchers/index.mjs')

const hook = (id) => JSON.stringify({ type: 'system', subtype: 'hook_started', session_id: id }) + '\n'
const init = (id, model) => JSON.stringify({ type: 'system', subtype: 'init', session_id: id, model }) + '\n'
const stored = (id) => (structured.allRecords().then((all) => all.find((r) => r.id === id)))

test('a sweep between the hook lines and the init line learns the id, a later sweep the model', async () => {
  const out = path.join(recA.dir, 'out.jsonl')
  fs.writeFileSync(out, hook('s-1') + hook('s-1'))
  let rec = await stored('aaaa0001')
  assert.equal(rec.sessionId, 's-1')
  assert.equal(rec.model, undefined)
  fs.appendFileSync(out, init('s-1', 'claude-opus-5-6'))
  rec = await stored('aaaa0001')
  assert.equal(rec.model, 'claude-opus-5-6')
})

test('an ended unit with no model is not read again by the sweep', async () => {
  fs.writeFileSync(path.join(recB.dir, 'out.jsonl'), hook(ID))
  const rec = await stored('aaaa0002')
  assert.equal(rec.model, undefined)
  fs.appendFileSync(path.join(recB.dir, 'out.jsonl'), init(ID, 'claude-opus-5-6'))
  assert.equal((await stored('aaaa0002')).model, undefined)
})

test('setEffort learns the model off the init line before it refuses', async () => {
  const launcher = await activeLauncher()
  const r = await launcher.setEffort({ harness: 'claude-code', ref: { cliSessionId: ID } }, 'high')
  assert.equal((await stored('aaaa0002')).model, 'claude-opus-5-6')
  assert.doesNotMatch(String(r.error || ''), /speak once first/)
})

test('an effort chosen later takes the place of the one the session was launched with', async () => {
  const now = (await structured.allRecords()).filter((r) => r.sessionId === ID && r.id !== 'aaaa0002').at(-1)
  assert.ok(now, 'restarted')
  assert.ok(!now.args.includes('--effort'))
  assert.match(now.args[now.args.indexOf('--settings') + 1], /"effortLevel":"high"/)
  assert.equal(now.args[now.args.indexOf('--model') + 1], 'sonnet')
})

test('setEffort still refuses a session with no init line yet', async () => {
  fs.writeFileSync(path.join(recC.dir, 'out.jsonl'), hook(recC.sessionId))
  const launcher = await activeLauncher()
  const r = await launcher.setEffort({ harness: 'claude-code', ref: { cliSessionId: recC.sessionId } }, 'high')
  assert.deepEqual(r, { ok: false, error: 'Let the session speak once first, so its model is known' })
})
