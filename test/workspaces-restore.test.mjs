// Bringing back a chat aging deleted (docs/modules/workspaces.md *Restore*): which deleted chats
// are offered, and that a restore finds the conversation by the cwd its transcript records.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-restore-')))
process.env.HOME = path.join(tmp, 'home')
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_MIRRORS = path.join(tmp, 'repos')
process.env.OUTPOST_WORKSPACES = path.join(tmp, 'workspaces')
process.env.OUTPOST_SECRETS = path.join(tmp, 'secrets')
fs.mkdirSync(process.env.OUTPOST_WORKSPACES, { recursive: true })
const w = await import('../server/workspaces/index.mjs')

const SESSION = '11111111-2222-3333-4444-555555555555'
/** A transcript the CLI would have kept for a session run in `<workspace>/<sub>`. */
function transcript(id, sub, session = SESSION) {
  const cwd = path.join(process.env.OUTPOST_WORKSPACES, id, sub)
  const dir = path.join(process.env.HOME, '.claude', 'projects', cwd.replace(/[/.]/g, '-'))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${session}.jsonl`), JSON.stringify({ type: 'queue-operation' }) + '\n' + JSON.stringify({ type: 'user', cwd, sessionId: session }) + '\n')
}
const line = (event, workspace, at = new Date().toISOString()) => JSON.stringify({ at, event, workspace, name: `chat ${workspace}` })

transcript('aaaa0001', 'r')
transcript('aaaa0003', 'r')
transcript('aaaa0004', 'r')
fs.mkdirSync(path.join(process.env.OUTPOST_WORKSPACES, 'aaaa0003'))

test('offered: deleted or budgeted away lately, folder gone, conversation on disk; newest line wins', async () => {
  const lines = [
    line('kept', 'aaaa0001'),
    line('budget', 'aaaa0001'),
    line('deleted', 'aaaa0002'), // no transcript
    line('budget', 'aaaa0003'), // folder still there
    line('deleted', 'aaaa0004', new Date(Date.now() - 30 * 86400000).toISOString()), // too old
    'not json',
  ]
  const got = await w.restorableWorkspaces(lines)
  assert.deepEqual(got.map((c) => [c.id, c.event, c.name]), [['aaaa0001', 'budget', 'chat aaaa0001']])
})

test('a restore refuses a chat still here, and one with nothing left on disk', async () => {
  await assert.rejects(w.restoreWorkspace('aaaa0003'), /still here/)
  await assert.rejects(w.restoreWorkspace('aaaa0002'), /Nothing of that chat/)
})

test('a restore takes the repo from the cwd the transcript records', async () => {
  // No catalogue here, so it stops at the recipe — after deciding which repo to bring back.
  await assert.rejects(w.restoreWorkspace('aaaa0001'), /No repo "r" in the catalogue/)
  assert.equal(fs.existsSync(path.join(process.env.OUTPOST_WORKSPACES, 'aaaa0001')), false, 'nothing made for a restore that failed')
})
