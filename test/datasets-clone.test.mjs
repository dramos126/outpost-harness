// A write dataset cloned from its base where the workspaces folder clones (docs/modules/
// workspaces-data.md, *Clones*; store.mjs). This disk may not clone, so `cp` is a stand-in that
// drops `--reflink=always` and copies: what is tested is Outpost's part — the base, its refresh,
// the staging, the seed and the marker — not the filesystem's, which was measured on XFS.
// `ssh` is the same stand-in as datasets-local's.
import { test, mock, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-dsclone-')))
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_CONFIG = path.join(tmp, 'config')
process.env.OUTPOST_DATASETS = path.join(tmp, 'datasets')
process.env.OUTPOST_STORE_FILE = path.join(tmp, 'store.json')
process.env.HOME = tmp
const workspaces = path.join(tmp, 'workspaces')
after(() => {
  // The base is read-only, as it is for real; made writable to be removed.
  if (fs.existsSync(workspaces)) execFileSync('chmod', ['-R', 'u+w', workspaces])
  fs.rmSync(tmp, { recursive: true, force: true })
})

const bin = path.join(tmp, 'bin')
fs.mkdirSync(bin)
fs.writeFileSync(
  path.join(bin, 'ssh'),
  `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    -p|-o|-i|-l) shift 2 ;;
    --) shift; break ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
exec sh -c "$*"
`,
  { mode: 0o755 }
)
fs.writeFileSync(
  path.join(bin, 'cp'),
  `#!/bin/sh
# --reflink=always dropped: a plain copy stands in for a clone.
for a in "$@"; do
  shift
  [ "$a" = "--reflink=always" ] || set -- "$@" "$a"
done
exec /bin/cp "$@"
`,
  { mode: 0o755 }
)
process.env.PATH = `${bin}:${process.env.PATH}`

mock.module('../server/environments.mjs', {
  namedExports: {
    sshRun: async () => '',
    sshTarget: async (env) => ({ args: ['-p', '22'], target: `${env.user}@${env.host}` }),
  },
})
mock.module('../server/workspaces/git.mjs', {
  namedExports: {
    mirrorPath: (id) => path.join(tmp, 'mirrors', id),
    defaultBranch: async () => 'main',
    git: async (args) => {
      if (args[0] === 'show') return JSON.stringify({ datasets: [{ name: 'runs', env: 'RUNS_DIR', access: 'write' }] })
      throw new Error('not here')
    },
  },
})

const ds = await import('../server/workspaces/datasets.mjs')
const store = await import('../server/workspaces/store.mjs')
const { saveEnvironment } = await import('../server/config.mjs')
await saveEnvironment({ name: 'nas', user: 'u', host: 'nas.lan', key: 'k' })

const source = path.join(tmp, 'source')
const repo = { id: 'r', name: 'r', dataSources: [{ dataset: 'runs', host: 'nas', path: source }] }
const base = path.join(workspaces, '.bases', 'r', 'runs')
const stamp = path.join(workspaces, '.bases', 'r', '.runs.json')

function put(root, rel, text, secondsAgo = 0) {
  const p = path.join(root, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, text)
  const t = new Date(Date.now() - secondsAgo * 1000)
  fs.utimesSync(p, t, t)
}
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8')
const there = (root, rel) => fs.existsSync(path.join(root, rel))
const chat = (id) => {
  const ws = path.join(workspaces, id)
  fs.mkdirSync(ws, { recursive: true })
  return { ws, copy: path.join(ws, 'data', 'r', 'runs') }
}
const seedOf = (ws) => JSON.parse(fs.readFileSync(path.join(ws, 'data', 'r', '.seed-runs.json'), 'utf8')).files
const age = (ms) => fs.writeFileSync(stamp, JSON.stringify({ ...JSON.parse(fs.readFileSync(stamp, 'utf8')), at: Date.now() - ms }))

put(source, 'a/one.txt', 'one', 600)
put(source, 'b/two.txt', 'two', 600)

test('the first chat makes the base once, read-only, and gets a writable clone seeded with what it holds', async () => {
  const { ws, copy } = chat('c1')
  const r = await ds.provisionData(repo, ws, async () => {}, { clone: true })
  assert.deepEqual(r.vars, { RUNS_DIR: copy })
  assert.equal(read(base, 'a/one.txt'), 'one')
  assert.throws(() => fs.writeFileSync(path.join(base, 'a/one.txt'), 'x'), /EACCES/)
  put(copy, 'a/one.txt', 'one, edited here')
  assert.equal(read(base, 'a/one.txt'), 'one')
  assert.deepEqual(Object.keys(seedOf(ws)).sort(), ['a/one.txt', 'b/two.txt'])
  assert.ok(there(path.join(ws, 'data', 'r'), store.clonedMarker('runs')))
  assert.ok(!fs.readdirSync(path.join(workspaces, '.bases', '.staging')).length, 'nothing left in staging')
})

test('a chat soon after clones the base as it is; a sync brings in what the source has newer', async () => {
  put(source, 'c/three.txt', 'three, new there', 300)
  const { ws, copy } = chat('c2')
  await ds.provisionData(repo, ws, async () => {}, { clone: true })
  assert.ok(!there(copy, 'c/three.txt'), 'the base was fresh, so not refreshed')
  const s = await ds.syncWrite(repo, 'runs', ws)
  assert.deepEqual(s.pulled, ['c/three.txt'])
  assert.equal(read(copy, 'c/three.txt'), 'three, new there')
})

test('a base older than its freshness is refreshed from the source, removals included, before the clone', async () => {
  age(10 * 60 * 1000)
  fs.rmSync(path.join(source, 'b/two.txt'))
  const { copy } = chat('c3')
  await ds.provisionData(repo, path.join(workspaces, 'c3'), async () => {}, { clone: true })
  assert.equal(read(copy, 'c/three.txt'), 'three, new there')
  assert.ok(!there(copy, 'b/two.txt'))
  assert.ok(!there(base, 'b/two.txt'))
})

test('a source that cannot be reached leaves the base as it was, cloned with a note', async () => {
  age(10 * 60 * 1000)
  fs.renameSync(source, `${source}.away`)
  try {
    const { ws, copy } = chat('c4')
    const r = await ds.provisionData(repo, ws, async () => {}, { clone: true })
    assert.match(r.notes.join('\n'), /could not bring the shared copy up to date/)
    assert.equal(read(copy, 'a/one.txt'), 'one')
  } finally {
    fs.renameSync(`${source}.away`, source)
  }
})

test('a clone is never put through a link the session planted in its data folder', async () => {
  const { ws } = chat('c5')
  const elsewhere = path.join(tmp, 'elsewhere')
  fs.mkdirSync(elsewhere)
  fs.symlinkSync(elsewhere, path.join(ws, 'data'))
  const r = await ds.provisionData(repo, ws, async () => {}, { clone: true })
  assert.match(r.notes.join('\n'), /not a folder/)
  assert.deepEqual(fs.readdirSync(elsewhere), [])
})

test('what a clone still shares with its base is counted apart, and a changed file is the chat’s own', async () => {
  const { ws, copy } = chat('c6')
  await ds.provisionData(repo, ws, async () => {}, { clone: true })
  const all = await store.sharedBytes(ws)
  assert.equal(all, Buffer.byteLength('one') + Buffer.byteLength('three, new there'))
  put(copy, 'a/one.txt', 'one, much longer now')
  assert.equal(await store.sharedBytes(ws), Buffer.byteLength('three, new there'))
  // A full copy is not a clone: nothing in it is shared.
  const full = chat('c7')
  await ds.provisionData(repo, full.ws, async () => {})
  assert.equal(await store.sharedBytes(full.ws), 0)
})

test('a store is expected only for the folder it was made for, and not ready without its marker', async () => {
  const dir = path.join(tmp, 'store-dir')
  fs.mkdirSync(dir)
  fs.writeFileSync(process.env.OUTPOST_STORE_FILE, JSON.stringify({ mount: path.join(tmp, 'other'), image: '/x.img' }))
  assert.equal((await store.storeState(dir)).expected, false)
  fs.writeFileSync(process.env.OUTPOST_STORE_FILE, JSON.stringify({ mount: dir, image: '/x.img' }))
  const missing = await store.storeState(dir)
  assert.deepEqual([missing.ready, missing.expected], [false, true])
  await assert.rejects(store.storeReady(dir), /not mounted/)
  fs.writeFileSync(path.join(dir, store.STORE_MARKER), '')
  assert.equal((await store.storeState(dir)).ready, true)
  fs.rmSync(process.env.OUTPOST_STORE_FILE)
})
