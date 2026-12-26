// The walk test's verdict on the catalogue (docs/modules/routines.md, *The walk test*): the
// runner writes it, a save of the repo neither writes nor wipes it, and L3 reads it as `walk`.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import walkTest from '../../server/standard/rules/walk-test.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-walk-'))
process.env.OUTPOST_CONFIG = tmp
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const { recordStandard, repoById, saveRepo, setWalkVerdict } = await import('../../server/workspaces/catalogue.mjs')

const walk = { verdict: 'pass', at: '2026-12-21T08:00:00.000Z' }
const standardOf = async (id) => (await repoById(id)).standard

test('a kept verdict outlives a save of the repo, and a save over it writes none', async () => {
  const repo = await saveRepo({ name: 'docs', url: 'https://example.com/docs.git' })
  await saveRepo({ ...repo, standard: { walk } })
  assert.equal(await standardOf(repo.id), undefined)

  assert.equal(await setWalkVerdict(repo.id, walk), true)
  assert.equal(await setWalkVerdict('nope', walk), false)
  await saveRepo(repo)
  await saveRepo({ ...repo, standard: { walk: { verdict: 'fail', at: walk.at } } })
  assert.deepEqual(await standardOf(repo.id), { walk })

  assert.deepEqual(await walkTest.check({ facts: { walk: (await standardOf(repo.id)).walk, changedSinceWalk: { map: false, docs: false } } }), [])
})

test('no verdict fails: a fail warns, a pass goes stale with the map alone, a fail with the map or the docs', async () => {
  const answer = async (verdict, map, docs) => {
    const out = await walkTest.check({ facts: { walk: verdict && { verdict, at: walk.at }, changedSinceWalk: { map, docs } } })
    return out.unknown ? 'unknown' : out.warn ? 'warn' : out.length ? 'fail' : 'pass'
  }
  assert.equal(await answer('pass', false, false), 'pass')
  assert.equal(await answer('pass', false, true), 'pass', 'the docs alone do not age a pass')
  assert.equal(await answer('pass', true, false), 'warn')
  assert.equal(await answer('fail', false, false), 'warn')
  assert.equal(await answer('fail', true, false), 'warn')
  assert.equal(await answer('fail', false, true), 'warn')
  const says = async (map) => (await walkTest.check({ facts: { walk: { verdict: 'fail', at: walk.at }, changedSinceWalk: { map, docs: false } } })).warn[0].text
  assert.equal(await says(false), 'the walk test\'s last verdict is fail')
  assert.match(await says(true), /^stale: /)
  assert.equal(await answer(null, true, true), 'unknown', 'never walked')
  assert.equal((await walkTest.check({ facts: {} })).unknown, 'the walk test\'s last verdict was not given')
})

test('the commit a verdict was walked at is kept, and only a whole sha', async () => {
  const repo = await saveRepo({ name: 'sha', url: 'https://example.com/sha.git' })
  await setWalkVerdict(repo.id, { ...walk, commit: 'a'.repeat(40) })
  assert.equal((await standardOf(repo.id)).walk.commit, 'a'.repeat(40))
  await setWalkVerdict(repo.id, { ...walk, commit: 'HEAD; rm' })
  assert.deepEqual((await standardOf(repo.id)).walk, walk)
})

test('a settling run’s verdict keeps the measured level, and a measurement keeps the verdict', async () => {
  const repo = await saveRepo({ name: 'app', url: 'https://example.com/app.git' })
  await recordStandard(repo.id, { level: 2, claimed: 3 })
  await setWalkVerdict(repo.id, walk)
  const both = await standardOf(repo.id)
  assert.deepEqual([both.level, both.claimed, both.walk], [2, 3, walk])
  await recordStandard(repo.id, { level: 3, claimed: 3 })
  assert.deepEqual((await standardOf(repo.id)).walk, walk)
})

test('a new address or base branch drops the verdict with the level', async () => {
  const repo = await saveRepo({ name: 'moved', url: 'https://example.com/moved.git' })
  for (const change of [{ url: 'https://example.com/other.git' }, { baseBranch: 'dev' }]) {
    await saveRepo(repo)
    await recordStandard(repo.id, { level: 1, claimed: 1 })
    await setWalkVerdict(repo.id, walk)
    // Sent back whole, as a spread of the old entry would: the old verdict must not ride along.
    await saveRepo({ ...repo, ...change, standard: { walk } })
    assert.equal(await standardOf(repo.id), undefined)
  }
})

test('a repo arriving with none here keeps an export’s verdict, as it keeps its level', async () => {
  const standard = { level: 2, claimed: 2, at: 1, walk }
  const repo = await saveRepo({ name: 'imported', url: 'https://example.com/imported.git', standard })
  assert.deepEqual(await standardOf(repo.id), standard)
})
