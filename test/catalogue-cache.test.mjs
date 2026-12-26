// The catalogue's cache: a read under way across a save must not be kept, or with both files of
// one mtime (two writes in one tick of the file system's clock) the save stays hidden. Here the
// read is held open and the mtime pinned, so neither is left to chance.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-catalogue-'))
process.env.OUTPOST_CONFIG = tmp
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const { listRepos, repoById, saveRepo } = await import('../server/workspaces/catalogue.mjs')

const STAMP = new Date(Date.UTC(2026, 0, 1))
const save = (finish) => saveRepo({ name: 'a', url: 'https://github.com/o/a.git', finish })

test('a read begun before a save never hides it, whatever the two mtimes', async (t) => {
  const { rename, readFile } = fsp
  t.mock.method(fsp, 'rename', async (from, to) => {
    await rename(from, to)
    await fsp.utimes(to, STAMP, STAMP)
  })
  await save('push')

  // The next read takes the old text, then waits for the test.
  let release, held
  const holding = new Promise((r) => (held = r))
  const released = new Promise((r) => (release = r))
  let first = true
  t.mock.method(fsp, 'readFile', async (...args) => {
    const hold = first
    first = false
    const text = await readFile(...args)
    if (hold) {
      held()
      await released
    }
    return text
  })
  const early = listRepos()
  await holding
  await save('pr')
  release()

  assert.equal((await early)[0].finish, 'push', 'the early read answers what it read')
  assert.equal((await repoById('a')).finish, 'pr')
})
