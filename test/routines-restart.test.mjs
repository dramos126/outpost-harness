// A restart while a workspace is preparing (docs/modules/workspaces.md, *Preparation*): the first
// read of the manifests marks it failed, so its routine runs again and a chat can be tried again,
// and a preparation this process started is left alone. The workspace layer and the routine store
// run for real on a temp folder; nothing is started.
import { test, mock, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-restart-'))
process.env.HOME = path.join(tmp, 'home')
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_SESSIONS = path.join(tmp, 'sessions')
process.env.OUTPOST_WORKSPACES = path.join(tmp, 'workspaces')
process.env.OUTPOST_CONFIG = path.join(tmp, 'config')
process.env.OUTPOST_DATASETS = path.join(tmp, 'datasets')
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

// No command runs: podman is "missing", so a preparation fails. While `held`, it waits there.
let held = null
mock.module('node:child_process', {
  namedExports: {
    execFile: (file, args, opts, cb) => {
      const done = typeof opts === 'function' ? opts : cb
      const fail = () => done(Object.assign(new Error(`${file} is not run in this test`), { code: 'ENOENT' }), { stdout: '', stderr: '' })
      if (held) held.push(fail)
      else setImmediate(fail)
    },
    spawn: () => {
      throw new Error('nothing is spawned in this test')
    },
  },
})

const put = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
}
const manifest = (id) => JSON.parse(fs.readFileSync(path.join(tmp, 'workspaces', id, 'workspace.json'), 'utf8'))

// What the server before this one left: a chat and a routine's run, both caught preparing.
const ROUTINE = 'bbbb0001'
const left = { status: 'preparing', step: 'Making its container', error: '', repos: [], tools: [], sessionIds: [], createdAt: 1, updatedAt: 1, launch: null, model: 'haiku', permissionMode: 'dontAsk', prompt: '' }
for (const [id, routine] of [['aaaa0001', null], ['aaaa0002', { id: ROUTINE, name: 'Nightly', runId: 'cccc0001' }]]) {
  put(path.join(tmp, 'workspaces', id, 'workspace.json'), { ...left, id, name: id, primary: path.join(tmp, 'workspaces', id), routine })
}
put(path.join(tmp, 'config', 'routines', `${ROUTINE}.json`), { id: ROUTINE, name: 'Nightly', enabled: true, triggers: [{ kind: 'time', cron: '* * * * *', tz: 'UTC' }], prompt: 'look', repos: [], model: 'haiku' })
put(path.join(tmp, 'data', 'routines', ROUTINE, 'runs.json'), { version: 1, runs: [{ runId: 'cccc0001', at: Date.now() - 120_000, slotAt: Date.now() - 120_000, workspaceId: 'aaaa0002', outcome: 'running', reason: 'due', steps: [] }] })
put(path.join(tmp, 'data', 'routines', 'state.json'), { version: 1, lastTickAt: Date.now() - 90_000, done: {} })

const ws = await import('../server/workspaces/index.mjs')
const routines = await import('../server/state/routines.mjs')
routines.configureRoutines({ roster: async () => ({ threads: [], workspaces: await ws.listWorkspaces() }), endSession: async () => {} })

const status = async (id) => (await ws.listWorkspaces()).find((w) => w.id === id).status
/**
 * Wait out a preparation a test started, so none is writing when the folder goes. Its last act is
 * the log line: `status` reads `failed` before the manifest is written.
 */
async function over(id) {
  const log = path.join(tmp, 'workspaces', id, 'prepare.log')
  while (!(fs.existsSync(log) && /Preparing "[\s\S]*FAILED: /.test(fs.readFileSync(log, 'utf8')))) await new Promise((r) => setTimeout(r, 10))
}

test('a routine’s run left preparing from before the restart settles as failed and its next run starts', async () => {
  await routines.tick()
  await routines.flushRoutineWrites()
  const [next, old] = await routines.runsOf(ROUTINE)
  assert.deepEqual([old.runId, old.outcome, old.reason, old.text], ['cccc0001', 'failed', 'preparation', 'Outpost restarted while it was preparing'])
  assert.equal(next.outcome, 'running')
  assert.notEqual(next.workspaceId, 'aaaa0002')
  assert.equal(manifest('aaaa0002').routine.promoted, true)
  await over(next.workspaceId)
})

test('a chat left preparing can be tried again, and one preparing now is untouched', async () => {
  await ws.listWorkspaces()
  assert.deepEqual([manifest('aaaa0001').status, manifest('aaaa0001').step, manifest('aaaa0001').error], ['failed', '', 'Outpost restarted while it was preparing'])
  held = []
  const again = await ws.retryWorkspace('aaaa0001')
  assert.equal(again.ok, true)
  const made = await ws.createWorkspace({ repos: [] }, {})
  assert.deepEqual([await status('aaaa0001'), await status(made.id)], ['preparing', 'preparing'])
  assert.equal(manifest('aaaa0001').cutOff, undefined)
  assert.deepEqual(await ws.retryWorkspace('aaaa0001'), { ok: false, error: 'Only a failed preparation can be tried again' })
  const waiting = held
  held = null
  for (const fail of waiting) fail()
  await over('aaaa0001')
  await over(made.id)
})
