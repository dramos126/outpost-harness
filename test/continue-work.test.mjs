// `start_work` with `branch`: a chat goes on from a branch another chat pushed, so its commits land on
// the pull request already open (docs/modules/workspaces-git.md, *Starting work*). Real git, a remote on disk.
import { test, mock, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-continue-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
for (const d of ['home', 'workspaces', 'mirrors']) fs.mkdirSync(path.join(tmp, d))
fs.writeFileSync(path.join(tmp, 'home', '.gitconfig'), '[user]\n name = t\n email = t@t\n')
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const remote = path.join(tmp, 'remote.git')
const real = await import('../server/integrations.mjs')
mock.module('../server/integrations.mjs', { namedExports: { ...real, remoteFor: async () => ({ url: remote, env: {}, via: 'machine' }) } })
const w = await import('../server/workspaces/index.mjs')
const c = await import('../server/workspaces/catalogue.mjs')

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } }).toString().trim()
const commit = (dir, file) => {
  fs.writeFileSync(path.join(dir, file), file)
  sh(dir, 'add', file)
  sh(dir, 'commit', '-qm', file)
  return sh(dir, 'rev-parse', 'HEAD')
}
const src = path.join(tmp, 'src')
fs.mkdirSync(src)
sh(src, 'init', '-q', '-b', 'main')
commit(src, 'a.txt')
sh(src, 'branch', 'develop')
sh(src, 'clone', '-q', '--bare', src, remote)
const url = 'https://github.com/o/r.git'
await c.saveRepo({ name: 'r', url, push: 'remote' })
const mirror = path.join(process.env.OUTPOST_MIRRORS, 'r.git')
sh(tmp, 'clone', '-q', '--bare', remote, mirror)
sh(mirror, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
sh(mirror, 'fetch', '-q')

/** A ready chat on main's latest with no branch. All are made before the manifests are read, once. */
function chat(id) {
  const dir = path.join(process.env.OUTPOST_WORKSPACES, id, 'r')
  sh(mirror, 'worktree', 'add', '-q', '--detach', dir, 'origin/main')
  fs.writeFileSync(path.join(process.env.OUTPOST_WORKSPACES, id, 'workspace.json'), JSON.stringify({ id, name: id, status: 'ready', createdAt: 1, permissionMode: 'acceptEdits', repos: [{ id: 'r', name: 'r', url, path: dir, base: 'main', branch: '' }] }))
  return dir
}
const first = chat('first')
const second = chat('second')
const onRemote = (ref) => sh(remote, 'rev-parse', `refs/heads/${ref}`)

test('a second chat goes on from the branch the first pushed, and its push lands there', async () => {
  assert.deepEqual((await w.startWork('first', { name: 'weekly' })).branches[0].branch, 'outpost/weekly')
  const one = commit(first, 'one.txt')
  await w.pushWork('first')
  assert.equal(onRemote('outpost/weekly'), one)

  await assert.rejects(w.startWork('second', { name: 'weekly', branch: 'outpost/weekly' }), /checked out in another chat/, 'one checkout at a time')
  assert.equal(sh(second, 'branch', '--show-current'), '', 'and the second is left where it was')
  // The first chat is deleted, as a finished run is.
  sh(mirror, 'worktree', 'remove', '--force', first)

  fs.writeFileSync(path.join(second, 'loose.txt'), 'x')
  await assert.rejects(w.startWork('second', { name: 'weekly', branch: 'outpost/weekly' }), /1 uncommitted change/)
  fs.rmSync(path.join(second, 'loose.txt'))
  // Told to commit first, a chat with no work started commits on no branch: those commits keep a name.
  const stray = commit(second, 'stray.txt')

  const [b] = (await w.startWork('second', { name: 'weekly', branch: 'outpost/weekly' })).branches
  assert.deepEqual([b.branch, b.continued], ['outpost/weekly', true])
  assert.equal(sh(second, 'rev-parse', 'HEAD'), one)
  assert.equal(sh(mirror, 'rev-parse', 'refs/heads/outpost/stray-txt'), stray)
  const two = commit(second, 'two.txt')
  await w.pushWork('second')
  assert.equal(onRemote('outpost/weekly'), two)
  assert.throws(() => onRemote('outpost/weekly-2'))
})

test('only a pushed work branch: not the base, not another long-lived branch, not one that is gone', async () => {
  for (const branch of ['main', 'develop', 'outpost/a..b']) await assert.rejects(w.startWork('second', { name: 'x', branch }), /is not a work branch of r: those start with outpost\//, branch)
  await assert.rejects(w.startWork('second', { name: 'x', branch: 'outpost/never' }), /r has no branch "outpost\/never" on its remote/)
  assert.equal(sh(second, 'branch', '--show-current'), 'outpost/weekly')
})
