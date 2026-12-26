// A write dataset's copy, publish and sync against a real rsync (docs/modules/workspaces-data.md):
// the source is a folder here, and `ssh` is a stand-in on PATH that drops the host and runs the
// command locally, so every listing, pull and send is rsync's own. Nothing leaves the machine.
import { test, mock, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-dslocal-')))
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_CONFIG = path.join(tmp, 'config')
process.env.OUTPOST_DATASETS = path.join(tmp, 'datasets')
process.env.HOME = tmp
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const bin = path.join(tmp, 'bin')
fs.mkdirSync(bin)
fs.writeFileSync(
  path.join(bin, 'ssh'),
  `#!/bin/sh
# Options and the host dropped; the command run here.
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
const { saveEnvironment } = await import('../server/config.mjs')
await saveEnvironment({ name: 'nas', user: 'u', host: 'nas.lan', key: 'k' })

const source = path.join(tmp, 'source')
const repo = { id: 'r', name: 'r', dataSources: [{ dataset: 'runs', host: 'nas', path: source }] }

/** A file with its time set apart from now, so a listing's second can tell versions apart. */
function put(root, rel, text, secondsAgo = 0) {
  const p = path.join(root, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, text)
  const t = new Date(Date.now() - secondsAgo * 1000)
  fs.utimesSync(p, t, t)
}
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8')
const there = (root, rel) => fs.existsSync(path.join(root, rel))
const seedOf = (ws) => JSON.parse(fs.readFileSync(path.join(ws, 'data', 'r', '.seed-runs.json'), 'utf8')).files

function fresh(name) {
  fs.rmSync(source, { recursive: true, force: true })
  put(source, 'a/one.txt', 'one', 600)
  put(source, 'b/two.txt', 'two', 600)
  const ws = path.join(tmp, 'workspaces', name)
  fs.mkdirSync(ws, { recursive: true })
  return { ws, copy: path.join(ws, 'data', 'r', 'runs') }
}

test('one turn per source: the second waits for the first, and a failure does not hold up the next', async () => {
  const order = []
  let release
  const first = ds.inTurn('k', () => new Promise((r) => (release = r)).then(() => order.push('first')))
  const second = ds.inTurn('k', async () => order.push('second'))
  const failing = ds.inTurn('k', async () => {
    throw new Error('boom')
  })
  const third = ds.inTurn('k', async () => order.push('third'))
  const elsewhere = ds.inTurn('other', async () => order.push('elsewhere'))
  await elsewhere
  assert.deepEqual(order, ['elsewhere'])
  release()
  await Promise.all([first, second, third, assert.rejects(failing, /boom/)])
  assert.deepEqual(order, ['elsewhere', 'first', 'second', 'third'])
})

test('the first copy holds the source, and its seed holds only what the copy holds', async () => {
  const { ws, copy } = fresh('w1')
  const r = await ds.provisionData(repo, ws)
  assert.deepEqual(r.vars, { RUNS_DIR: copy })
  assert.equal(read(copy, 'a/one.txt'), 'one')
  assert.deepEqual(Object.keys(seedOf(ws)).sort(), ['a/one.txt', 'b/two.txt'])
})

test('a setup run again brings the copy up to date and never copies over what the chat did', async () => {
  const { ws, copy } = fresh('w2')
  await ds.provisionData(repo, ws)
  put(copy, 'a/one.txt', 'one, edited here')
  fs.rmSync(path.join(copy, 'b/two.txt'))
  put(source, 'c/three.txt', 'three, new there', 300)
  await ds.provisionData(repo, ws)
  assert.equal(read(copy, 'a/one.txt'), 'one, edited here')
  assert.ok(!there(copy, 'b/two.txt'), 'what the chat deleted stays deleted')
  assert.equal(read(copy, 'c/three.txt'), 'three, new there')
  assert.equal(read(source, 'a/one.txt'), 'one', 'nothing was sent')
})

test('a routine that needs no write data gets no folder and no variable', async () => {
  const { ws, copy } = fresh('w3')
  const r = await ds.provisionData(repo, ws, async () => {}, { write: false })
  assert.deepEqual(r.vars, {})
  assert.ok(!fs.existsSync(copy))
})

test('a send-only publish sends what is new here, pulls nothing, keeps a behind file off the source, and names a clash', async () => {
  const { ws, copy } = fresh('w4')
  put(source, 'c/clash.txt', 'base', 600)
  put(source, 'd/behind.txt', 'base', 600)
  await ds.provisionData(repo, ws)
  // New here: sent.
  put(copy, 'e/new-here.txt', 'mine')
  // New there: not pulled into a copy about to go.
  put(source, 'f/new-there.txt', 'theirs', 300)
  // Changed both sides: a clash, never sent; their version saved beside the copy.
  put(copy, 'c/clash.txt', 'mine')
  put(source, 'c/clash.txt', 'theirs, longer', 300)
  // Changed there to an older time than the copy's: without the pull, --update alone would send
  // the copy's stale version over it.
  put(source, 'd/behind.txt', 'theirs, older time', 1200)
  // Removed here: pending, left on the source.
  fs.rmSync(path.join(copy, 'b/two.txt'))
  const r = await ds.publishWrite(repo, 'runs', ws, '', { sendOnly: true })
  assert.deepEqual(r.sent, ['e/new-here.txt'])
  assert.deepEqual(r.pulled, [])
  assert.deepEqual(r.clashes, ['c/clash.txt'])
  assert.deepEqual(r.behind, ['d/behind.txt'])
  assert.deepEqual(r.pending, ['b/two.txt'])
  assert.equal(read(source, 'e/new-here.txt'), 'mine')
  assert.equal(read(source, 'c/clash.txt'), 'theirs, longer')
  assert.equal(read(source, 'd/behind.txt'), 'theirs, older time')
  assert.ok(there(source, 'b/two.txt'))
  assert.ok(!there(copy, 'f/new-there.txt'))
  assert.equal(read(path.join(ws, 'data', 'r', '.theirs-runs'), 'c/clash.txt'), 'theirs, longer')
})

test('two publishes of one file at once: the second plans after the first sent, so it is a clash, not an overwrite', async () => {
  const a = fresh('w5')
  put(source, 'idx.jsonl', 'base\n', 600)
  await ds.provisionData(repo, a.ws)
  const b = { ws: path.join(tmp, 'workspaces', 'w6'), copy: path.join(tmp, 'workspaces', 'w6', 'data', 'r', 'runs') }
  await ds.provisionData(repo, b.ws)
  put(a.copy, 'idx.jsonl', 'base\nfrom a\n', 120)
  put(b.copy, 'idx.jsonl', 'base\nfrom b, later\n', 60)
  const [ra, rb] = await Promise.all([ds.publishWrite(repo, 'runs', a.ws), ds.publishWrite(repo, 'runs', b.ws)])
  // Either may win: each reads the manifest and the host before taking its turn (`inTurn`), and
  // which read ends first is the disk's to say — assuming `a` failed once in CI (build #436). What
  // holds is that exactly one sends and the other, planning after that send, clashes.
  const [won, lost, text] = ra.sent.length ? [ra, rb, 'base\nfrom a\n'] : [rb, ra, 'base\nfrom b, later\n']
  assert.deepEqual(won.sent, ['idx.jsonl'])
  assert.deepEqual(won.clashes, [])
  assert.deepEqual(lost.sent, [])
  assert.deepEqual(lost.clashes, ['idx.jsonl'])
  assert.equal(read(source, 'idx.jsonl'), text)
})
