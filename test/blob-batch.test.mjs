// The repo standard's reader of many files (docs/modules/workspaces-git.md, *The push gate*): what it
// answers is what `git show` answers, and what it cannot give it says so, to be asked of git() instead.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-blob-batch-')))
process.env.OUTPOST_MIRRORS = path.join(tmp, 'mirrors')
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const { blobBatch, git } = await import('../server/workspaces/git.mjs')

const src = path.join(tmp, 'src')
const run = (...args) => execFileSync('git', ['-C', src, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' }).toString().trim()
const FILES = {
  'a.md': 'one\ntwo\n',
  'empty': '',
  'no newline at the end': 'x',
  // Over many reads of the pipe, with characters of several bytes across them.
  'long.txt': 'é→ø\n'.repeat(60_000),
  'over.txt': 'x'.repeat(8 * 1024 * 1024 + 1),
}
fs.mkdirSync(src)
run('init', '-q', '-b', 'main')
for (const [file, text] of Object.entries(FILES)) fs.writeFileSync(path.join(src, file), text)
run('add', '-A')
run('commit', '-qm', 'x')
const mirror = path.join(tmp, 'mirrors', 'r.git')
execFileSync('git', ['clone', '-q', '--bare', src, mirror], { stdio: 'pipe' })
const oid = (file) => run('rev-parse', `HEAD:${file}`)

test('each file is answered as `git show` answers it, in the order asked', async () => {
  const batch = await blobBatch(mirror)
  const names = Object.keys(FILES).filter((f) => f !== 'over.txt')
  const got = await Promise.all(names.map((f) => batch.read(oid(f))))
  batch.close()
  assert.deepEqual(got, await Promise.all(names.map((f) => git(['-C', mirror, 'show', `HEAD:${f}`]))))
})

test('an object that is not there is null, and the next is still answered', async () => {
  const batch = await blobBatch(mirror)
  assert.equal(await batch.read('0'.repeat(40)), null)
  assert.equal(await batch.read(oid('a.md')), FILES['a.md'])
  batch.close()
})

test('one too big is null, as is all after it, for git() to answer', async () => {
  const batch = await blobBatch(mirror)
  assert.equal(await batch.read(oid('over.txt')), null)
  assert.equal(await batch.read(oid('a.md')), null)
  batch.close()
})

test('a folder git may not run in gives a reader that answers nothing', async () => {
  const batch = await blobBatch(src)
  assert.equal(await batch.read(oid('a.md')), null)
  batch.close()
})
