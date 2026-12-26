// The look (docs/modules/lane.md, *The look*): who is asked, what makes the queue be read,
// one look at a time, and GitHub down then back. The catalogue and the log are real, in a temp
// folder; the two GitHub reads are stood in for and the clock is the test's.
import { test, mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-lane-'))
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

/** Every call in order, `changes <repo> <etag sent>` or `queue <repo>`. */
let calls = []
let etags
let queues
/** `'changes a'` or `'queue a'` to what that read throws. */
let down
/** Held by a test to keep a queue read open. */
let gate = null
/** Told of a queue read as it begins (`queueBegun`). */
let onQueue = null
let reading = 0
let most = 0
const nameOf = (url) => /o\/([^/.]+)/.exec(url)[1]

const entry = (number, more) => ({ number, title: `words ${number}`, body: 'more words', priority: 'p2', ready: true, held: [], blockers: 0, waits: [], ...more })
const queueOf = ({ ready = [], held = [], others = [], unchecked = 0 } = {}) => ({ next: ready.find((e) => !e.waits.length) || null, ready, held, others, unchecked, moreReady: false, moreOpen: false })

const realIntegrations = await import('../server/integrations.mjs')
mock.module('../server/integrations.mjs', {
  namedExports: {
    ...realIntegrations,
    githubChanges: async (url, etag) => {
      const name = nameOf(url)
      calls.push(`changes ${name} ${etag}`)
      if (down[`changes ${name}`]) throw new Error(down[`changes ${name}`])
      const now = etags[name] || 'e1'
      return { unchanged: etag === now, etag: now }
    },
    issueQueue: async (url) => {
      const name = nameOf(url)
      calls.push(`queue ${name}`)
      onQueue?.()
      most = Math.max(most, ++reading)
      try {
        await gate
        if (down[`queue ${name}`]) throw new Error(down[`queue ${name}`])
        return queues[name] || queueOf({ ready: [entry(1)] })
      } finally {
        reading--
      }
    },
  },
})

// Turning the setting on asks GitHub whether the repo is public; nothing else here fetches.
globalThis.fetch = async () => new Response(JSON.stringify({ private: true, visibility: 'private' }))

const { deleteRepo, saveRepo } = await import('../server/workspaces/catalogue.mjs')
const { flushRoutineWrites, readRoutineLog } = await import('../server/state/routines.mjs')
const lane = await import('../server/state/lane.mjs')
await realIntegrations.saveIntegration('github', { token: 'tok' })

const MINUTE = 60 * 1000
mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) })
const pass = (minutes) => mock.timers.tick(minutes * MINUTE)
const save = (name, more = {}) => saveRepo({ name, url: `https://github.com/o/${name}.git`, autoImplement: true, ...more })

let logged = 0
/** The log's lines since the last call, without their times. */
async function log() {
  await flushRoutineWrites()
  const lines = await readRoutineLog({ limit: 1000 })
  const fresh = lines.slice(logged).map((l) => JSON.parse(l))
  logged = lines.length
  return fresh.filter((l) => l.event.startsWith('lane')).map(({ at, ...l }) => l)
}

/**
 * Settles when the next queue read begins. Waited for, never counted out in turns of the loop:
 * the catalogue's file reads come first, and on a loaded machine they outlast any count.
 */
const queueBegun = () => new Promise((r) => (onQueue = r))

beforeEach(async () => {
  for (const id of ['a', 'b']) await deleteRepo(id)
  lane.stopLane()
  lane.onLook()
  calls = []
  etags = {}
  queues = {}
  down = {}
  gate = null
  most = 0
  await log()
})

test('a repo with the setting off is never asked, by the tick or by lookNow', async () => {
  await save('a', { autoImplement: false })
  await lane.tick()
  assert.equal(lane.lookNow('a', 'run settled'), undefined)
  lane.lookNow('nothing-by-this-name', 'run settled')
  await lane.laneIdle()
  assert.deepEqual(calls, [])
  assert.deepEqual(await lane.laneStatus(), [])
  assert.deepEqual(await log(), [])
})

test('the first look reads the queue; a 304 is one request, no queue read and nothing written', async () => {
  await save('a')
  const seen = []
  await lane.tick()
  assert.deepEqual(calls, ['changes a ', 'queue a'])
  assert.deepEqual(await log(), [{ event: 'lane', repo: 'a', reason: 'changed', decision: 'would build #1' }])

  calls = []
  lane.onLook((...args) => seen.push(args))
  pass(1)
  await lane.tick()
  assert.deepEqual(calls, ['changes a e1'])
  assert.deepEqual(seen, [])
  assert.deepEqual(await log(), [])
  const [status] = await lane.laneStatus()
  assert.equal(status.lookedAt, new Date().toISOString())
  assert.equal(status.queueAt, new Date(Date.now() - MINUTE).toISOString())
  assert.equal(status.trouble, null)
})

test('a change reads the queue, handed on with no title or body; the same decision is not written twice', async () => {
  await save('a')
  await lane.tick()
  await log()
  calls = []
  etags.a = 'e2'
  pass(1)
  await lane.tick()
  assert.deepEqual(calls, ['changes a e1', 'queue a'])
  assert.deepEqual(await log(), [])

  const seen = []
  lane.onLook((repo, queue, why) => seen.push([repo.id, queue, why]))
  queues.a = queueOf({ ready: [entry(2)], held: [entry(3, { held: ['agent:stuck'] })], others: [entry(4, { ready: false })] })
  etags.a = 'e3'
  pass(1)
  await lane.tick()
  const [[id, queue, why]] = seen
  assert.deepEqual([id, why, queue.next.number], ['a', 'changed', 2])
  assert.equal(queue.next, queue.ready[0])
  assert.doesNotMatch(JSON.stringify([queue, await lane.laneStatus()]), /words/)
})

test('what cannot be built is written with why', async () => {
  await save('a')
  queues.a = queueOf({ ready: [entry(1, { waits: ['blocked by #9'] })] })
  await lane.tick()
  assert.equal((await log())[0].decision, 'nothing to build: #1 waits: blocked by #9')
  queues.a = queueOf()
  etags.a = 'e2'
  pass(1)
  await lane.tick()
  assert.equal((await log())[0].decision, 'nothing to build: no open issue is labelled agent:ready')
  queues.a = queueOf({ held: [entry(1, { held: ['agent:working'] })] })
  etags.a = 'e3'
  pass(1)
  await lane.tick()
  assert.equal((await log())[0].decision, 'nothing to build: every agent:ready issue is held by another label')
})

test('ten minutes after the last time the queue is read again, changed or not', async () => {
  await save('a')
  await lane.tick()
  calls = []
  for (let i = 1; i <= 9; i++) {
    pass(1)
    await lane.tick()
  }
  assert.ok(!calls.includes('queue a'))
  await log()
  calls = []
  pass(1)
  await lane.tick()
  assert.deepEqual(calls, ['changes a e1', 'queue a'])
  assert.deepEqual(await log(), [])
})

test('asked during a look: one more after it, never two at once', async () => {
  await save('a')
  let open
  gate = new Promise((r) => (open = r))
  const seen = []
  lane.onLook((repo, queue, why) => seen.push(why))
  const begun = queueBegun()
  const first = lane.tick()
  await begun
  assert.equal(lane.lookNow('a', 'run settled'), undefined)
  lane.lookNow('a', 'button')
  const second = lane.tick()
  // Real time: both asks read the catalogue before they are noted.
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(calls.length, 2)
  open()
  await Promise.all([first, second])
  await lane.laneIdle()
  // The 304 does not stop a queue that was asked for.
  assert.deepEqual(calls, ['changes a ', 'queue a', 'changes a e1', 'queue a'])
  assert.equal(seen.length, 2)
  assert.equal(seen[0], 'changed')
  assert.match(seen[1], /^(run settled|button)$/)
  assert.equal(most, 1)
})

test('GitHub down then back: backed off to fifteen minutes, said once, never an empty queue', async () => {
  await save('a')
  await lane.tick()
  await log()
  const seen = []
  lane.onLook((repo, queue, why) => seen.push(why))
  down['changes a'] = 'GitHub 403: API rate limit exceeded'
  calls = []
  const at = []
  for (let minute = 1; minute <= 46; minute++) {
    pass(1)
    const before = calls.length
    await lane.tick()
    if (calls.length > before) at.push(minute)
  }
  assert.deepEqual(at, [1, 3, 7, 15, 30, 45])
  assert.deepEqual(await log(), [{ event: 'lane-error', repo: 'a', error: 'GitHub 403: API rate limit exceeded' }])
  assert.deepEqual(seen, [])
  const [status] = await lane.laneStatus()
  assert.equal(status.queue.next.number, 1)
  assert.equal(status.trouble.error, 'GitHub 403: API rate limit exceeded')

  // Asked while backed off: held for the retry, not sent at once and not lost.
  calls = []
  lane.lookNow('a', 'button')
  await lane.laneIdle()
  assert.deepEqual(calls, [])
  down = {}
  pass(14)
  await lane.tick()
  assert.deepEqual(calls, ['changes a e1', 'queue a'])
  assert.deepEqual(seen, ['button'])
  assert.deepEqual(await log(), [{ event: 'lane-back', repo: 'a' }])
  assert.equal((await lane.laneStatus())[0].trouble, null)
})

test('a queue read that fails keeps no ETag, so the change is read once GitHub answers', async () => {
  await save('a')
  down['queue a'] = 'GitHub 502: Server Error'
  await lane.tick()
  assert.equal((await lane.laneStatus())[0].queue, null)
  down = {}
  calls = []
  pass(2)
  await lane.tick()
  assert.deepEqual(calls, ['changes a ', 'queue a'])
})

test('one repo’s trouble, or a throwing handler, stops neither the others nor the next look', async () => {
  await save('a')
  await save('b')
  down['changes a'] = 'fetch failed'
  lane.onLook(() => {
    throw new Error('boom')
  })
  await lane.tick()
  assert.ok(calls.includes('queue b'))
  assert.deepEqual(
    (await log()).map((l) => `${l.repo}: ${l.error}`).sort(),
    ['a: fetch failed', 'b: what to do with the look failed: boom']
  )
  calls = []
  pass(1)
  await lane.tick()
  assert.deepEqual(calls, ['changes b e1'])
})

test('a repo turned off, removed or moved to another address drops what was kept', async () => {
  await save('a')
  await lane.tick()
  await save('a', { autoImplement: false })
  await lane.tick()
  await save('a')
  calls = []
  await lane.tick()
  assert.deepEqual(calls, ['changes a ', 'queue a'])

  await deleteRepo('a')
  await lane.tick()
  await save('a')
  calls = []
  await lane.tick()
  assert.deepEqual(calls, ['changes a ', 'queue a'])

  await save('a', { url: 'https://github.com/o/b.git' })
  assert.equal((await lane.laneStatus())[0].queue, null)
  calls = []
  await lane.tick()
  assert.deepEqual(calls, ['changes b ', 'queue b'])
})

test('turned off while its queue is read: the handler hears nothing', async () => {
  await save('a')
  let open
  gate = new Promise((r) => (open = r))
  const seen = []
  lane.onLook(() => seen.push('heard'))
  const begun = queueBegun()
  const going = lane.tick()
  await begun
  await save('a', { autoImplement: false })
  open()
  await going
  assert.deepEqual(seen, [])
})
