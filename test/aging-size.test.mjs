// The disk budget's size of the workspaces (docs/modules/aging.md): one folder that cannot be read
// makes `du` exit 1 with the rest's total, and that total is the size, never 0.
import { test, mock, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-aging-size-'))
const workspaces = path.join(tmp, 'workspaces')
process.env.OUTPOST_DATA = path.join(tmp, 'data')
after(() => {
  fs.chmodSync(path.join(workspaces, 'locked'), 0o755)
  fs.rmSync(tmp, { recursive: true, force: true })
})

mock.module('../server/config.mjs', { namedExports: { readSettings: async () => ({ aging: { endIdleHours: 0, idleDays: 0, deleteDays: 7, diskBudgetGB: 1 } }) } })
mock.module('../server/workspaces/git.mjs', { namedExports: { MIRRORS_DIR: path.join(tmp, 'mirrors') } })
mock.module('../server/state/routines.mjs', { namedExports: { logRunEvent: () => {}, routineIdsOnDisk: async () => new Set() } })
mock.module('../server/workspaces/index.mjs', {
  namedExports: { WORKSPACES_DIR: workspaces, deleteWorkspace: async () => ({ ok: true }), markWorkspace: async () => {}, promoteRun: async () => {}, sweepWorktrees: async () => [] },
})

const { agingStatus } = await import('../server/state/aging.mjs')

// Root reads through any mode, so the folder cannot be made unreadable to it.
test('a folder du cannot read leaves the rest counted, not the whole budget at 0', { skip: process.getuid?.() === 0 }, async () => {
  fs.mkdirSync(path.join(workspaces, 'open'), { recursive: true })
  fs.writeFileSync(path.join(workspaces, 'open', 'big'), Buffer.alloc(2 * 1024 * 1024, 1))
  fs.mkdirSync(path.join(workspaces, 'locked', 'inner'), { recursive: true })
  fs.chmodSync(path.join(workspaces, 'locked'), 0o000)
  const s = await agingStatus()
  assert.ok(s.workspacesBytes >= 2 * 1024 * 1024, `counted ${s.workspacesBytes}`)
})
