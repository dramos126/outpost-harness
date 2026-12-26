// A stack of the agent lane's pull requests (docs/modules/lane-review.md, *A stack*): what is built on top
// of what, that a change below comes up without a rebase, and that a merge, a close or a crash at any step
// leaves nothing that waits for nobody. What is real and what is not: lane/harness.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { MINUTE, add, build, c, commit, ends, fixes, gh, git, held, idle, label, later, look, merges, noOwnerWrites, on, prepared, ready, rebooted, repo, reviews, running, saved, sent, stamp, tipOf, tool, view, w, writes } from './lane/harness.mjs'

const { readSettings, writeSettings } = await import('../server/config.mjs')
const stack = await import('../server/state/lane-stack.mjs')

const DEV = 'outpost-dev[bot]'
const inBooks = (r, issue) => saved().pulls.find((p) => p.repo === r.id && p.issue === issue)
/** The pull request that builds an issue. */
const pullFor = (r, issue) => Object.values(gh[r.full].items).filter((i) => i.pull && new RegExp(`closes #${issue}\\b`, 'i').test(i.body)).at(-1)
const builds = async (r) => (await view.readBuilds({ roster: async () => ({ threads: [], workspaces: [] }) })).repos.find((x) => x.repo === r.id)
const needs = async (r) => (await view.readBuilds({ roster: async () => ({ threads: [], workspaces: [] }) })).needs.filter((x) => x.repo === r.id)
const stacks = async (r) => (await view.readBuilds({ roster: async () => ({ threads: [], workspaces: [] }) })).stacks.filter((x) => x.repo === r.id)
const has = (r, branch, commitish) => {
  try {
    git(r.dir, 'merge-base', '--is-ancestor', commitish, branch)
    return true
  } catch {
    return false
  }
}
const says = (item, body, login = 'me') => {
  later(5000)
  item.comments.push({ user: { login }, created_at: stamp(), body })
  later(5000)
}
async function wait(minutes) {
  for (let i = 0; i < minutes; i += 2) {
    later(2 * MINUTE)
    await build.tick()
    await idle()
  }
}
const TEN = Array.from({ length: 10 }, (_, i) => `line ${i}`)
const lines = (more = {}) => `${TEN.map((l, i) => more[i] ?? l).join('\n')}\n`

/** The build of `issue` that is going: a branch of its own, `files`, its pull request, and its end. */
async function builds1(r, issue, files = { [`server/n${issue}.mjs`]: `export default ${issue}\n` }, { draft = false } = {}) {
  const cur = await running()
  assert.deepEqual([cur?.issue, cur?.kind], [issue, 'build'], await held(r))
  const ws = await prepared(cur.workspaceId)
  assert.equal(ws.status, 'ready', ws.error)
  await tool(ws.id, 'start_work', { name: `change ${issue}` })
  commit(ws.primary, files, `change ${issue}`)
  assert.match(await tool(ws.id, 'github_open_pull_request', { title: `Change ${issue}`, body: 'What changed.', draft }), /^Opened #/)
  await ends(cur, draft ? 'needs-you' : 'done', 'See the page.')
  return ws
}
/** The run that goes on with a pull request, and ends. */
async function goesOn(kind, files) {
  const cur = await running()
  assert.equal(cur?.kind, kind)
  const ws = await prepared(cur.workspaceId)
  assert.equal(ws.status, 'ready', ws.error)
  if (files) {
    commit(ws.primary, files)
    assert.match(await tool(ws.id, 'github_open_pull_request', { title: 't', body: 'b' }), /^Pushed to #/)
  }
  await ends(cur, 'done', 'Changed it.')
  return ws
}
/** `n` issues, each blocked by the one before, all built and approved. */
async function stacked(n, { files = {}, draft = false } = {}) {
  const r = await repo()
  commit(r.dir, { 'server/shared.mjs': lines() })
  for (let i = 1; i <= n; i++) ready(r, `issue ${i}`, i > 1 ? { blockedBy: [i - 1] } : {})
  await look(r)
  for (let i = 1; i <= n; i++) {
    await builds1(r, i, files[i], { draft })
    await reviews('approve')
  }
  assert.equal(await running(), null)
  return { r, pulls: Array.from({ length: n }, (_, i) => pullFor(r, i + 1)) }
}

test('three in a row, none merged: each from the branch below it, in its order, and the page and the tool say so', async () => {
  const r = await repo()
  for (let i = 1; i <= 3; i++) ready(r, `issue ${i}`, i > 1 ? { blockedBy: [i - 1] } : {})
  await look(r)
  await builds1(r, 1)
  assert.match((await builds(r)).queue.find((q) => q.number === 2).why, /^blocked by #1: PR #4 is (being reviewed|not approved yet)$/)
  await reviews('approve')
  const ws = await builds1(r, 2)
  assert.match(ws.prompt, /It stands on pull request #4, which builds issue #1 and is not merged: you start from its branch/)
  const second = pullFor(r, 2)
  assert.deepEqual([second.base, pullFor(r, 1).base], [pullFor(r, 1).head, 'main'])
  assert.match(second.body, /Closes #2[\s\S]*Stacked on #4, in the order to merge them: from the bottom up, this one last\./)
  assert.ok(has(r, second.head, pullFor(r, 1).head))
  assert.match((await prepared((await running()).workspaceId)).prompt, /the diff is against that one's branch, and only that diff is under review/)
  await reviews('approve')
  assert.match(second.comments.at(-1).body, /\*\*Merge #4 first\*\*: this one stands on it/)
  assert.equal(sent.at(-1).summary, 'Merge #4 first: this one stands on it.', 'on the phone too')
  ready(r, 'on both', { blockedBy: [2, 3] })
  ready(r, 'on the first', { blockedBy: [1] })
  const queue = await tool((await prepared((await running()).workspaceId)).id, 'github_queue')
  assert.match(queue, /#6 on both — waits: blocked by #2, #3\n.*#7 on the first — can be built on top of PR #5\n/)
  assert.match(queue, /Stack, merged by the owner from the bottom up:\nPR #4, #1 issue 1 — approved; first to merge\nPR #5, #2 issue 2 — approved; after PR #4\n#3 issue 3 — being built; after PR #5\nAll of it up to PR #5: https:/)
  r.item(6).state = r.item(7).state = 'closed'
  await builds1(r, 3)
  await reviews('approve')
  assert.match(pullFor(r, 3).body, /Stacked on #4, then #5,/)
  assert.ok(!Object.values(gh[r.full].items).some((i) => i.merged))

  const [s] = await stacks(r)
  assert.deepEqual(s.rows.map((x) => [x.issue, x.pr.number, x.on, x.state]), [[1, 4, 0, 'approved'], [2, 5, 4, 'approved'], [3, 8, 5, 'approved']])
  assert.deepEqual(s.compare, [{ pr: 8, url: `https://github.com/${r.full}/compare/main...${pullFor(r, 3).head}` }])
  assert.deepEqual((await needs(r)).map((n) => [n.issue, n.first]).sort(), [[1, 0], [2, 4], [3, 4]])
  const { lines: said } = await view.stacksFor(`https://github.com/${r.full}`)
  assert.deepEqual(said, [
    'Stack, merged by the owner from the bottom up:',
    'PR #4, #1 issue 1 — approved; first to merge',
    'PR #5, #2 issue 2 — approved; after PR #4',
    'PR #8, #3 issue 3 — approved; after PR #5',
    `All of it up to PR #8: https://github.com/${r.full}/compare/main...${pullFor(r, 3).head}`,
  ])
  noOwnerWrites()
})

test('merged bottom up: the next is pointed at main and brought up to date, keeps its approval, and its issue is closed', async () => {
  const { r, pulls } = await stacked(3)
  const reviewsOf = pulls.map((p) => p.reviews.length)
  merges(r, pulls[0].number, { deletes: 'retargets' })
  r.item(1).state = 'closed'
  commit(r.dir, { 'server/else.mjs': 'export default 0\n' }, 'main moved')
  await look(r)
  assert.equal(pulls[1].base, 'main')
  assert.ok(has(r, pulls[1].head, 'main'), 'main is in it')
  assert.match(pulls[1].comments.at(-1).body, /^\*\*This goes into `main` now: it stood on #4\.\*\*/)
  await wait(6)
  assert.ok(has(r, pulls[2].head, pulls[1].head), 'and that in the one above')
  assert.deepEqual(pulls.map((p) => p.reviews.length), reviewsOf, 'none reviewed again')
  assert.deepEqual((await needs(r)).map((n) => [n.issue, n.state, n.first]).sort(), [[2, 'review', 0], [3, 'review', 5]])
  assert.equal(git(r.dir, 'rev-list', '--count', `main..${pulls[1].head}`), git(r.dir, 'rev-list', '--count', '--first-parent', `main..${pulls[1].head}`), 'its own commits, and no one else’s')

  // Its branch left: nothing on GitHub points the one above anywhere, so the lane does.
  merges(r, pulls[1].number, { squash: true })
  await look(r)
  await wait(6)
  assert.deepEqual([r.item(2).state, pulls[2].base], ['closed', 'main'], 'GitHub closes no issue for a pull request that had another base')
  assert.deepEqual((await needs(r)).map((n) => [n.issue, n.state, n.first]), [[3, 'review', 0]])
  merges(r, pulls[2].number)
  await look(r)
  await wait(2)
  assert.equal(r.item(3).state, 'closed')
  assert.deepEqual(saved().pulls.filter((p) => p.repo === r.id), [])
  noOwnerWrites()
})

test('building turned off with chat reviews left on: a pull request of the lane’s still in the books is not pushed to, pointed elsewhere or told anything', async () => {
  const { r, pulls } = await stacked(2)
  merges(r, pulls[0].number)
  r.item(1).state = 'closed'
  commit(r.dir, { 'server/else.mjs': 'export default 0\n' }, 'main moved')
  // GitHub gives no answer to the change of base, so that is still to do as building is turned off.
  on.silent = (method, at) => method === 'PATCH' && at.endsWith(`/pulls/${pulls[1].number}`)
  await look(r)
  assert.equal(inBooks(r, 1), undefined)
  await c.saveRepo({ ...(await c.repoById(r.id)), autoImplement: false, reviewChatPulls: true })
  on.silent = () => false
  const head = tipOf(r.full, pulls[1].head)
  writes.length = 0
  await look(r)
  await wait(4)
  assert.deepEqual([writes, tipOf(r.full, pulls[1].head), pulls[1].base], [[], head, pulls[0].head])
})

test('the first stack there is: an approved draft, from books written before there were any, has the next built on it', async () => {
  for (const lost of [false, true]) {
    const r = await repo()
    ready(r, 'issue 1')
    await look(r)
    await builds1(r, 1, undefined, { draft: true })
    await reviews('approve')
    assert.deepEqual(r.item(1).labels, ['agent:needs-you'])
    ready(r, 'blocked', { blockedBy: [1] })
    await rebooted((s) => {
      if (lost) s.pulls = []
      else for (const p of s.pulls) for (const k of ['head', 'under', 'on', 'own', 'ownOf', 'kept', 'clash', 'clashes', 'lifting', 'lifts', 'lift', 'turned', 'broken']) delete p[k]
    })
    const cur = await look(r)
    assert.deepEqual([cur?.issue, cur?.kind], [3, 'build'], `${lost}: ${await held(r)}`)
    await builds1(r, 3, undefined, { draft: true })
    await reviews('approve')
    assert.deepEqual((await stacks(r))[0].rows.map((x) => [x.issue, x.state, x.on]), [[1, 'approved, for you to check', 0], [3, 'approved, for you to check', 2]])
    // Kept a draft over the owner's merge of the first, and asked for again as the owner's.
    merges(r, 2, { deletes: 'retargets' })
    await look(r)
    await wait(4)
    assert.deepEqual([pullFor(r, 3).draft, r.item(3).labels], [true, ['agent:needs-you']])
  }
})

test('as many as the stack may have open: the next waits for a merge, and says which', async () => {
  assert.equal((await readSettings()).lane.stackMax, 5)
  const set = async (stackMax) => {
    const s = await readSettings()
    await writeSettings({ ...s, lane: { ...s.lane, stackMax } })
  }
  await set(2)
  try {
    const { r, pulls } = await stacked(2)
    ready(r, 'third', { blockedBy: [2] })
    ready(r, 'free')
    const cur = await look(r)
    assert.equal(r.item(cur.issue).title, 'free', 'and holds up nothing else')
    assert.match((await builds(r)).queue.find((q) => q.number === 5).why, /^blocked by #2: the stack has 2 open pull requests, the most there may be \(2\): merge PR #3 first$/)
    await ends(cur, 'needs-you', 'no')
    merges(r, pulls[0].number)
    r.item(1).state = 'closed'
    await look(r)
    await wait(4)
    assert.equal((await running())?.issue, 5)
  } finally {
    await set(5)
  }
})

test('one that is stuck, taken over or not approved is built on by nothing', async () => {
  const r = await repo()
  ready(r, 'issue 1')
  ready(r, 'issue 2', { blockedBy: [1] })
  await look(r)
  const cur = await running()
  await builds1(r, 1)
  await reviews('')
  await reviews('')
  assert.deepEqual(r.item(1).labels, ['agent:stuck'])
  assert.equal(await look(r), null)
  assert.match((await builds(r)).queue.find((q) => q.number === 2).why, /^blocked by #1: PR #3 is stuck$/)
  await rebooted((s) => Object.assign(s.pulls.find((p) => p.repo === r.id), { why: 'taken', approved: tipOf(r.full, pullFor(r, 1).head) }))
  assert.equal(await look(r), null)
  assert.match((await builds(r)).queue.find((q) => q.number === 2).why, /you took PR #3 over/)
  assert.ok(cur)
})

test('changed below by the owner’s words: merged up in order, the approval of what is the same kept', async () => {
  const { r, pulls } = await stacked(3)
  const heads = pulls.map((p) => tipOf(r.full, p.head))
  says(pulls[0], 'Add a note.')
  await look(r)
  assert.match((await builds(r)).queue.find((q) => q.number === 2).why, /stands on PR #4, and PR #4 is being built on/)
  await goesOn('answer', { 'server/note.mjs': 'export default "note"\n' })
  assert.deepEqual([(await running()).issue, (await running()).kind], [1, 'review'])
  assert.ok(!has(r, pulls[1].head, pulls[0].head), 'not before the change is approved')
  await reviews('approve')
  await look(r)
  await wait(8)
  assert.equal(await running(), null)
  for (const [i, p] of pulls.entries()) {
    if (i) assert.ok(has(r, p.head, pulls[i - 1].head), `${i}`)
    assert.ok(has(r, p.head, heads[i]), 'never rebased')
    assert.equal(inBooks(r, i + 1).approved, tipOf(r.full, p.head))
  }
  assert.deepEqual(pulls.map((p) => p.reviews.length), [2, 1, 1])
  assert.deepEqual((await needs(r)).map((n) => n.state), ['review', 'review', 'review'])
  noOwnerWrites()
})

test('changed below right beside its own lines: it merges, but is not the change that was approved, so it is reviewed again', async () => {
  const { r, pulls } = await stacked(2, { files: { 2: { 'server/shared.mjs': lines({ 5: 'two' }) } } })
  says(pulls[0], 'Change line 3 as well.')
  await look(r)
  await goesOn('answer', { 'server/shared.mjs': lines({ 3: 'one' }) })
  await reviews('approve')
  await look(r)
  await wait(2)
  assert.deepEqual([(await running())?.issue, (await running())?.kind], [2, 'review'])
  assert.equal(inBooks(r, 2).approved, '')
  await reviews('approve')
  assert.equal(inBooks(r, 2).approved, tipOf(r.full, pulls[1].head))
})

test('a conflict on the way up is a build’s, with both issues as data, then a review’s; three that do not bring it in are the owner’s', async () => {
  const { r, pulls } = await stacked(2, { files: { 2: { 'server/shared.mjs': lines({ 5: 'two' }) } } })
  says(pulls[0], 'Line 5 is one.')
  await look(r)
  await goesOn('answer', { 'server/shared.mjs': lines({ 5: 'one' }) })
  await reviews('approve')
  const cur = (await running()) || (await look(r))
  assert.deepEqual([cur?.issue, cur?.kind, cur?.stage], [2, 'carry', 'fixing'], await held(r))
  const ws = await prepared(cur.workspaceId)
  assert.match(ws.prompt, /Go on with pull request #4 .*it conflicts with its base/)
  assert.match(ws.prompt, /Issue #1, which #3 builds, data likewise:\n```markdown\n#1 issue 1\n\nOne job: issue 1/)
  assert.match(ws.prompt, /What git said of the merge, data likewise:\n```\nmerging outpost\/change-1 into it conflicts in server\/shared\.mjs/)
  assert.match(await tool(ws.id, 'pull'), /conflict/i)
  commit(ws.primary, { 'server/shared.mjs': lines({ 5: 'one and two' }) }, 'both')
  assert.match(await tool(ws.id, 'github_open_pull_request', { title: 't', body: 'b' }), /^Pushed to #4/)
  await ends(cur, 'done', 'Both hold.')
  assert.deepEqual([(await running())?.issue, (await running())?.kind], [2, 'review'])
  assert.deepEqual([inBooks(r, 2).rounds, inBooks(r, 2).reds, inBooks(r, 2).clashes], [0, 0, 0], 'counts as no round and no failed head')
  await reviews('approve')
  assert.equal(inBooks(r, 2).approved, tipOf(r.full, pulls[1].head))

  says(pulls[0], 'Line 5 is uno.')
  await look(r)
  await goesOn('answer', { 'server/shared.mjs': lines({ 5: 'uno' }) })
  await reviews('approve')
  for (let i = 0; i < 3; i++) {
    if (!(await running())) await look(r)
    await goesOn('carry')
  }
  await look(r)
  assert.deepEqual([await running(), r.item(2).labels], [null, ['agent:stuck']])
  assert.match(pulls[1].comments.at(-1).body, /3 builds in a row did not bring that into it: merging outpost\/change-1 into it conflicts in server\/shared\.mjs/)
  // Read as it stands by the owner, it is on its way again.
  label(r.item(2), 'agent:stuck', 'me', false)
  label(r.item(2), 'agent:review')
  assert.equal((await look(r))?.kind, 'carry')
})

/** One pull request that goes straight into main, approved, and changes line 5. */
async function alone({ draft = false } = {}) {
  const r = await repo()
  commit(r.dir, { 'server/shared.mjs': lines() })
  ready(r, 'issue 1')
  await look(r)
  await builds1(r, 1, { 'server/shared.mjs': lines({ 5: 'mine' }) }, { draft })
  await reviews('approve')
  assert.equal(await look(r), null)
  return { r, pull: pullFor(r, 1) }
}

test('main moves under an approved pull request that stands on none: nothing while it merges, a build and a review once it conflicts', async () => {
  for (const draft of [false, true]) {
    const { r, pull } = await alone({ draft })
    const head = tipOf(r.full, pull.head)
    commit(r.dir, { 'server/else.mjs': 'export default 0\n' }, 'main moved')
    assert.equal(await look(r), null)
    assert.deepEqual([tipOf(r.full, pull.head), inBooks(r, 1).approved, (await needs(r)).length], [head, head, 1], 'left as it was approved')

    commit(r.dir, { 'server/shared.mjs': lines({ 5: 'main' }) }, 'main took line 5')
    const cur = await look(r)
    assert.deepEqual([cur?.issue, cur?.kind, cur?.stage, cur?.on], [1, 'carry', 'fixing', 0], await held(r))
    const ws = await prepared(cur.workspaceId)
    assert.match(ws.prompt, /it conflicts with its base/)
    assert.match(ws.prompt, /merging main into it conflicts in server\/shared\.mjs/)
    assert.doesNotMatch(ws.prompt, /It stands on pull request/)
    assert.match(await tool(ws.id, 'pull'), /conflict/i)
    commit(ws.primary, { 'server/shared.mjs': lines({ 5: 'main and mine' }) }, 'both')
    assert.match(await tool(ws.id, 'github_open_pull_request', { title: 't', body: 'b' }), /^Pushed to #/)
    await ends(cur, 'done', 'Both hold.')
    assert.match(pull.comments.at(-1).body, /^\*\*It conflicted with `main`, and that is resolved in it now\. It is reviewed next/)
    assert.equal((await running())?.kind, 'review')
    await reviews('approve')
    assert.equal(await look(r), null)
    assert.ok(has(r, pull.head, 'main') && has(r, pull.head, head), 'never rebased')
    assert.deepEqual([inBooks(r, 1).approved, inBooks(r, 1).stage, inBooks(r, 1).clashes, pull.draft], [tipOf(r.full, pull.head), 'waiting', 0, draft])
    noOwnerWrites()
  }
})

test('a conflict with main: three builds that leave it are the owner’s, and one main takes back asks for nothing', async () => {
  const { r, pull } = await alone()
  commit(r.dir, { 'server/shared.mjs': lines({ 5: 'main' }) })
  for (let i = 0; i < 3; i++) {
    if (!(await running())) await look(r)
    await goesOn('carry')
  }
  await look(r)
  assert.deepEqual([await running(), r.item(1).labels], [null, ['agent:stuck']])
  assert.match(pull.comments.at(-1).body, /It conflicts with main, and 3 builds in a row did not resolve that: merging main into it conflicts in server\/shared\.mjs/)

  const { r: q, pull: two } = await alone()
  await w.promoteRun(inBooks(q, 1).workspaceId, { outcome: 'needs-you', endedAt: Date.now() })
  commit(q.dir, { 'server/shared.mjs': lines({ 5: 'main' }) })
  assert.equal(await look(q), null)
  assert.match((await builds(q)).queue.find((x) => x.number === 1).why, /the chat "Build #1 .*" has outpost\/change-1 checked out/)
  commit(q.dir, { 'server/shared.mjs': lines() })
  assert.equal(await look(q), null)
  assert.deepEqual([(await needs(q)).map((n) => n.state), inBooks(q, 1).approved], [['review'], tipOf(q.full, two.head)])
})

test('a restart at each step of carrying a change up', async () => {
  const { r, pulls } = await stacked(2)
  const before = inBooks(r, 2)
  says(pulls[0], 'Add a note.')
  await look(r)
  await goesOn('answer', { 'server/note.mjs': 'export default "note"\n' })
  // Written down and never pushed: made again.
  on.silent = (_m, at) => at.endsWith(`/pulls/${pulls[1].number}`)
  await reviews('approve')
  await rebooted((s) => Object.assign(s.pulls.find((p) => p.repo === r.id && p.issue === 2), { unread: null, lifting: { to: 'a'.repeat(40), lower: tipOf(r.full, pulls[0].head), base: pulls[0].head, same: true } }))
  on.silent = () => false
  await look(r)
  await wait(4)
  const head = tipOf(r.full, pulls[1].head)
  assert.ok(has(r, pulls[1].head, pulls[0].head))
  assert.equal(inBooks(r, 2).approved, head)
  // Pushed and not written down: ends as if it had been.
  const lifting = { to: head, lower: tipOf(r.full, pulls[0].head), base: pulls[0].head, same: true }
  await rebooted((s) => {
    const i = s.pulls.findIndex((p) => p.repo === r.id && p.issue === 2)
    s.pulls[i] = { ...before, lifting }
  })
  await look(r)
  await wait(4)
  assert.deepEqual([inBooks(r, 2).approved, inBooks(r, 2).stage, tipOf(r.full, pulls[1].head)], [head, 'waiting', head], 'and no second merge')
  assert.equal(pulls[1].reviews.length, 1)
})

test('changed below again while the first change is still going up: the last of it is what comes up', async () => {
  const { r, pulls } = await stacked(3)
  says(pulls[0], 'One.')
  await look(r)
  await goesOn('answer', { 'server/one.mjs': 'export default 1\n' })
  await reviews('approve')
  says(pulls[0], 'Two.')
  await look(r)
  await goesOn('answer', { 'server/two.mjs': 'export default 2\n' })
  await reviews('approve')
  await look(r)
  await wait(8)
  assert.equal(await running(), null)
  for (const p of pulls) assert.equal(git(r.dir, 'show', `${p.head}:server/two.mjs`), 'export default 2')
  for (const i of [1, 2, 3]) assert.equal(inBooks(r, i).approved, tipOf(r.full, pulls[i - 1].head))
})

test('merged out of order: into the one below it goes in with that; into one already merged the owner is told', async () => {
  const { r, pulls } = await stacked(2)
  merges(r, pulls[1].number)
  await look(r)
  assert.equal(inBooks(r, 2), undefined)
  assert.equal(r.item(2).state, 'open', 'not on main yet')
  await wait(2)
  await reviews('approve')
  merges(r, pulls[0].number)
  await look(r)
  await wait(2)
  assert.deepEqual([r.item(1).state, r.item(2).state], ['closed', 'closed'])

  const { r: q, pulls: two } = await stacked(2)
  merges(q, two[0].number)
  later(5000)
  merges(q, two[1].number)
  await look(q)
  await wait(2)
  assert.deepEqual([q.item(2).state, q.item(2).labels], ['open', ['agent:stuck']])
  assert.match(q.item(2).comments.at(-1).body, /^\*\*#4 was merged, but its changes are not on `main`\.\*\* It went into `outpost\/change-1`, the branch of #3/)
  assert.ok(sent.some((e) => e.issue === 2 && e.verdict === 'stuck'))
})

test('the whole stack merged in one press on GitHub, each seconds after the one below: all of it is on main, and nobody is told otherwise', async () => {
  for (const squash of [false, true]) {
    const { r, pulls } = await stacked(3)
    const told = sent.length
    for (const p of pulls) {
      p.sha = tipOf(r.full, p.head)
      git(r.dir, 'merge', '-q', ...(squash ? ['--squash'] : ['--no-ff', '-m', `Merge #${p.number}`]), p.head)
      if (squash) git(r.dir, 'commit', '-qm', `Squash #${p.number}`)
      // Its base stays the branch below, as GitHub has it.
      Object.assign(p, { state: 'closed', merged: stamp(), mergeSha: tipOf(r.full, 'main') })
      later(1000)
    }
    await look(r)
    await wait(2)
    assert.deepEqual([2, 3].map((i) => [r.item(i).state, r.item(i).labels]), [['closed', []], ['closed', []]], `${squash}`)
    assert.ok(!sent.slice(told).some((e) => e.verdict === 'stuck'))
    assert.ok(!pulls.some((p) => p.comments.some((x) => /not on `main`/.test(x.body))))
    assert.deepEqual(saved().pulls.filter((p) => p.repo === r.id), [])
  }
})

/** #1 and #2 merged bottom up, #2 into the branch below or, given main as its base first, into main. */
async function bothMerged({ main = false, squash = false } = {}) {
  const { r, pulls } = await stacked(2)
  merges(r, pulls[0].number, { squash })
  later(5000)
  if (main) pulls[1].base = 'main'
  merges(r, pulls[1].number, { squash })
  return { r, pulls }
}

test('GitHub says one went into main: git is asked, and its issue is closed only where main has it', async () => {
  for (const squash of [false, true]) {
    // Merged into the branch of the one below, which had gone in, and given the base main at that moment.
    const { r, pulls } = await bothMerged({ squash })
    pulls[1].base = 'main'
    await look(r)
    await wait(2)
    assert.deepEqual([r.item(2).state, r.item(2).labels], ['open', ['agent:stuck']], `${squash}`)
    const { body } = r.item(2).comments.at(-1)
    assert.match(body, /^\*\*#4 was merged, but its changes are not on `main`\.\*\* GitHub says it went into `main`, but neither its merge commit nor its head is there\./)
    assert.match(body, /from `outpost\/change-2` into `main`/)
    assert.ok(sent.some((e) => e.issue === 2 && e.verdict === 'stuck' && /GitHub says #4 was merged into main/.test(e.summary)))
    assert.deepEqual(saved().pulls.filter((p) => p.repo === r.id), [])

    const q = await bothMerged({ main: true, squash })
    await look(q.r)
    await wait(2)
    assert.deepEqual([q.r.item(2).state, q.r.item(2).labels], ['closed', []], `${squash}`)
  }
})

test('merged into the one below, which is then squashed: both are closed, its branch gone or not', async () => {
  for (const between of [true, false]) {
    const { r, pulls } = await stacked(2)
    merges(r, pulls[1].number)
    if (between) {
      await look(r)
      await wait(2)
      await reviews('approve')
    }
    later(5000)
    merges(r, pulls[0].number, { squash: true, deletes: 'retargets' })
    await look(r)
    await wait(2)
    // The lower one's is GitHub's to close, its base being main; the upper's is the lane's.
    assert.deepEqual([r.item(2).state, r.item(2).labels], ['closed', []], `${between}`)
  }
  const { r, pulls } = await stacked(3)
  for (const i of [2, 1, 0]) {
    merges(r, pulls[i].number, { squash: true })
    later(5000)
  }
  await look(r)
  await wait(2)
  assert.deepEqual([2, 3].map((i) => r.item(i).state), ['closed', 'closed'], 'squashed twice over')
})

test('one inside a pull request that main does not get is told with it', async () => {
  const { r, pulls } = await stacked(3)
  merges(r, pulls[2].number)
  await look(r)
  await wait(2)
  await reviews('approve')
  later(5000)
  merges(r, pulls[0].number)
  later(5000)
  merges(r, pulls[1].number)
  pulls[1].base = 'main'
  await look(r)
  await wait(2)
  assert.deepEqual([2, 3].map((i) => [r.item(i).state, r.item(i).labels]), [['open', ['agent:stuck']], ['open', ['agent:stuck']]])
  assert.match(r.item(3).comments.at(-1).body, /It went into `outpost\/change-2`, the branch of #5, whose changes are not on `main` either\./)
})

test('merged inside one that main does not get, all between two looks: told it went into that one’s branch', async () => {
  // GitHub gives the one between the main branch as its base, or still the branch of the one below it.
  for (const main of [true, false]) {
    const { r, pulls } = await stacked(3)
    merges(r, pulls[2].number)
    later(5000)
    merges(r, pulls[0].number)
    later(5000)
    merges(r, pulls[1].number)
    if (main) pulls[1].base = 'main'
    const told = sent.length
    await look(r)
    await wait(2)
    assert.deepEqual([r.item(3).state, r.item(3).labels], ['open', ['agent:stuck']], `${main}`)
    assert.match(r.item(3).comments.at(-1).body, /It went into `outpost\/change-2`, the branch of #5, whose changes are not on `main` either\./, `${main}`)
    assert.ok(sent.slice(told).some((e) => e.issue === 3 && /^#6 was merged into the branch of #5, so its changes are not on main\.$/.test(e.summary)), `${main}`)
  }
})

test('git cannot be asked: nothing is taken for landed or lost, and it is asked again', async () => {
  const { r } = await bothMerged({ main: true })
  fs.renameSync(r.dir, `${r.dir}.away`)
  await look(r)
  await wait(2)
  assert.ok(inBooks(r, 2))
  assert.deepEqual([r.item(2).state, r.item(2).labels], ['open', []])
  fs.renameSync(`${r.dir}.away`, r.dir)
  await look(r)
  await wait(2)
  assert.deepEqual([r.item(2).state, inBooks(r, 2)], ['closed', undefined])
})

test('merged as the lane is about to point it at main: its base is left as it is', async () => {
  const { r, pulls } = await stacked(2)
  merges(r, pulls[0].number)
  later(5000)
  // Merged between the look's reading of it and the lane's pointing it elsewhere.
  on.silent = (_m, at) => {
    if (at === `/repos/${r.full}/pulls` && !inBooks(r, 1) && pulls[1].state === 'open') merges(r, pulls[1].number)
    return false
  }
  await look(r)
  assert.deepEqual([pulls[1].state, pulls[1].base], ['closed', pulls[0].head])
  assert.ok(!writes.some((x) => x.at === `PATCH ${r.full}/pulls/${pulls[1].number}`))
  on.silent = () => false
  await look(r)
  await wait(2)
  assert.deepEqual(r.item(2).labels, ['agent:stuck'])
})

test('the one below merged while the one above is built: its pull request goes into main', async () => {
  for (const deletes of ['retargets', '']) {
    const r = await repo()
    ready(r, 'issue 1')
    ready(r, 'issue 2', { blockedBy: [1] })
    await look(r)
    await builds1(r, 1)
    await reviews('approve')
    await prepared((await running()).workspaceId)
    merges(r, 3, { deletes })
    r.item(1).state = 'closed'
    await builds1(r, 2)
    const pull = pullFor(r, 2)
    assert.equal(pull.base, 'main')
    assert.doesNotMatch(pull.body, /Stacked on/)
    await reviews('approve')
    assert.equal(inBooks(r, 2).approved, tipOf(r.full, pull.head))
    merges(r, pull.number)
    await look(r)
    await wait(2)
    assert.equal(r.item(2).state, 'closed')
  }
})

test('the one below merged while the one above is reviewed: the verdict counts, and it comes up to main after', async () => {
  const r = await repo()
  ready(r, 'issue 1')
  ready(r, 'issue 2', { blockedBy: [1] })
  await look(r)
  await builds1(r, 1)
  await reviews('approve')
  await builds1(r, 2)
  assert.equal((await running()).kind, 'review')
  merges(r, 3, { deletes: 'retargets' })
  r.item(1).state = 'closed'
  await reviews('approve')
  await wait(4)
  const pull = pullFor(r, 2)
  assert.deepEqual([pull.base, has(r, pull.head, 'main'), inBooks(r, 2).stage, inBooks(r, 2).approved], ['main', true, 'waiting', tipOf(r.full, pull.head)])
})

test('closed by GitHub as the branch below was deleted: opened again, pointed at main, and nothing lost', async () => {
  const { r, pulls } = await stacked(2)
  merges(r, pulls[0].number, { deletes: 'closes' })
  assert.equal(pulls[1].state, 'closed')
  await look(r)
  await wait(4)
  assert.deepEqual([pulls[1].state, pulls[1].base, inBooks(r, 2).approved], ['open', 'main', tipOf(r.full, pulls[1].head)])
  // One the owner closed is closed.
  pulls[1].state = 'closed'
  pulls[1].events.push({ id: 1e6, event: 'closed', actor: { login: 'me' }, created_at: stamp() })
  await look(r)
  assert.deepEqual([pulls[1].state, inBooks(r, 2)], ['closed', undefined])
})

test('one in the middle closed: what is above stops and says so, what is below goes on; the owner’s word takes it to main', async () => {
  const { r, pulls } = await stacked(3)
  pulls[1].state = 'closed'
  await look(r)
  await wait(2)
  assert.deepEqual([r.item(3).labels, inBooks(r, 1).stage], [['agent:stuck'], 'waiting'])
  const { body } = pulls[2].comments.at(-1)
  assert.match(body, /^\*\*Outpost has stopped with this one.*#5, which this one is built on, was closed without being merged\./)
  assert.match(body, /- Open #5 again: this one goes on by itself\./)
  assert.deepEqual(sent.at(-1).verdict, 'stuck')
  const told = pulls[2].comments.length
  await wait(4)
  assert.equal(pulls[2].comments.length, told, 'said once')
  says(pulls[2], 'Go on.', 'stranger')
  await look(r)
  assert.equal(pulls[2].base, pulls[1].head)
  says(pulls[2], 'Go on without it.')
  await look(r)
  assert.equal(pulls[2].base, 'main')
  assert.match(pulls[2].comments.at(-1).body, /^\*\*This goes into `main` now, without #5, as you asked\.\*\* The changes of #5 are in it/)
  assert.equal(inBooks(r, 3).approved, '')
  if (!(await running())) await look(r)
  await goesOn('answer', { 'server/n3.mjs': 'export default 33\n' })
  await wait(2)
  assert.equal((await running())?.kind, 'review')
})

test('closed and opened again: the one above goes on from where it was; closed and labelled to be built again, it says that', async () => {
  const { r, pulls } = await stacked(2)
  pulls[0].state = 'closed'
  await look(r)
  await wait(2)
  assert.deepEqual(r.item(2).labels, ['agent:stuck'])
  pulls[0].state = 'open'
  await look(r)
  await look(r)
  await wait(8)
  assert.deepEqual([inBooks(r, 1)?.stage, inBooks(r, 2).stage, inBooks(r, 2).approved, r.item(2).labels], ['waiting', 'waiting', tipOf(r.full, pulls[1].head), []])
  label(r.item(1), 'agent:ready')
  await look(r)
  await wait(2)
  assert.deepEqual(r.item(2).labels, ['agent:stuck'])
  assert.match(pulls[1].comments.at(-1).body, /is being built again from the start/)
  label(r.item(2), 'agent:stuck', 'me', false)
  label(r.item(2), 'agent:review')
  await look(r)
  assert.equal(pulls[1].base, 'main')
})

test('the branch of one above checked out in a chat: nothing is pushed under it, and the chat is named', async () => {
  const { r, pulls } = await stacked(2)
  // The run's own checkout of that branch, made a chat of the owner's.
  await w.promoteRun(inBooks(r, 2).workspaceId, { outcome: 'needs-you', endedAt: Date.now() })
  const chat = await w.workspaceById(inBooks(r, 2).workspaceId)
  const head = tipOf(r.full, pulls[1].head)
  says(pulls[0], 'Add a note.')
  await look(r)
  await goesOn('answer', { 'server/note.mjs': 'export default "note"\n' })
  await reviews('approve')
  await look(r)
  assert.equal(tipOf(r.full, pulls[1].head), head)
  assert.match((await builds(r)).queue.find((q) => q.number === 2).why, /the chat "Build #2 .*" has outpost\/change-2 checked out\. Delete that chat, and it goes on/)
  await w.deleteWorkspace(chat.id, { force: true, endSession: async () => {} })
  await look(r)
  assert.ok(has(r, pulls[1].head, pulls[0].head))
})

test('blocked by one low in a stack, an issue goes on its top, and waits while that one may not be built on', async () => {
  const r = await repo()
  for (let i = 1; i <= 3; i++) ready(r, `issue ${i}`, i > 1 ? { blockedBy: [i - 1] } : {})
  await look(r)
  await builds1(r, 1)
  await reviews('approve')
  await builds1(r, 2)
  await reviews('approve')
  await builds1(r, 3)
  // #3, on #2, on #1: the third is under review.
  ready(r, 'on the first', { blockedBy: [1] })
  await look(r)
  assert.match((await builds(r)).queue.find((q) => q.number === 7).why, /^blocked by #1: PR #6 is (being reviewed|not approved yet)$/)
  await reviews('approve')
  await builds1(r, 7)
  const [third, fourth] = [pullFor(r, 3), pullFor(r, 7)]
  assert.equal(fourth.base, third.head)
  assert.match(fourth.body, /Stacked on #4, then #5, then #6,/)
  // The top one stuck: it waits, and what nothing blocks starts from main.
  await reviews('')
  await reviews('')
  ready(r, 'also on the first', { blockedBy: [1] })
  ready(r, 'free')
  const cur = await look(r)
  assert.equal(r.item(cur.issue).title, 'free', await held(r))
  assert.match((await builds(r)).queue.find((q) => q.number === 9).why, new RegExp(`^blocked by #1: PR #${fourth.number} is stuck$`))
  await builds1(r, cur.issue)
  assert.equal(pullFor(r, cur.issue).base, 'main')
  assert.equal(Object.values(gh[r.full].items).filter((i) => i.pull && i.base === pullFor(r, 1).head).length, 1, 'no second line')
  noOwnerWrites()
})

test('two lines that are there already stay, and the next goes on the one opened last', async () => {
  const r = await repo()
  ready(r, 'issue 1')
  ready(r, 'issue 2', { blockedBy: [1] })
  await look(r)
  await builds1(r, 1)
  await reviews('approve')
  await builds1(r, 2)
  await reviews('approve')
  // Out of the books while the next is built, so that it too stands on the first.
  const second = pullFor(r, 2)
  second.state = 'closed'
  ready(r, 'issue 3', { blockedBy: [1] })
  await look(r)
  await builds1(r, 5)
  await reviews('approve')
  second.state = 'open'
  // Taken up again as one nobody wrote down, which is read for after a restart.
  await rebooted(() => {})
  await look(r)
  const first = pullFor(r, 1)
  assert.deepEqual([second.base, pullFor(r, 5).base], [first.head, first.head], 'nothing is moved')
  assert.deepEqual((await stacks(r))[0].compare.map((x) => x.pr), [second.number, pullFor(r, 5).number])

  ready(r, 'on the first', { blockedBy: [1] })
  await look(r)
  await builds1(r, 7)
  assert.equal(pullFor(r, 7).base, pullFor(r, 5).head)
  await reviews('approve')

  merges(r, first.number, { deletes: 'retargets' })
  r.item(1).state = 'closed'
  await look(r)
  await wait(4)
  assert.deepEqual([2, 5].map((i) => inBooks(r, i).approved === tipOf(r.full, pullFor(r, i).head) && has(r, pullFor(r, i).head, 'main')), [true, true])
  assert.equal(pullFor(r, 7).base, pullFor(r, 5).head)
})

test('a repo without merge commits is not stacked, one GitHub does not say it of neither, and the queue says why', async () => {
  const r = await repo()
  gh[r.full].merges = false
  ready(r, 'issue 1')
  ready(r, 'issue 2', { blockedBy: [1] })
  await look(r)
  await builds1(r, 1)
  await reviews('approve')
  const why = async () => (await builds(r)).queue.find((q) => q.number === 2).why
  assert.equal(await look(r), null)
  assert.match(await why(), /this repo allows only squash or rebase merges, so nothing is stacked on it/)
  gh[r.full].merges = undefined
  assert.equal(await look(r), null)
  assert.match(await why(), /whether this repo takes merge commits could not be read/)
  delete gh[r.full].merges
  on.silent = (_m, at) => at === `/repos/${r.full}`
  assert.equal(await look(r), null)
  assert.match(await why(), /could not be read/)
  on.silent = (_m, at) => at.endsWith('/dependencies/blocked_by')
  assert.equal(await look(r), null, 'unread blockers are never a reason to build')
  on.silent = () => false
  assert.equal((await look(r))?.issue, 2)
})

test('an issue above needs its own agent:ready, and its text unedited since', async () => {
  const r = await repo()
  ready(r, 'issue 1')
  add(r.full, { title: 'issue 2', body: 'b', blockedBy: [1] })
  label(r.item(2), 'agent:ready', 'stranger')
  ready(r, 'issue 3', { blockedBy: [1] })
  r.item(3).edits.push({ editedAt: stamp(), editor: { login: 'stranger' } })
  await look(r)
  await builds1(r, 1)
  await reviews('approve')
  await idle()
  assert.equal(await look(r), null)
  assert.deepEqual([r.item(2).labels, r.item(3).labels], [['agent:ready'], []])
  assert.match(r.item(3).comments.at(-1).body, /^\*\*Not built/)
})

test('what main requires is waited for on a pull request that goes into a branch', async () => {
  const r = await repo({ rules: ['outpost/standard', 'gitleaks'] })
  const passed = [{ id: 1, name: 'gitleaks', status: 'completed', conclusion: 'success', app: { slug: 'x' } }]
  gh[r.full].checks = { all: passed }
  ready(r, 'issue 1')
  ready(r, 'issue 2', { blockedBy: [1] })
  await look(r)
  await builds1(r, 1)
  await reviews('approve')
  gh[r.full].checks = {}
  await builds1(r, 2)
  await wait(2)
  assert.equal(await running(), null)
  assert.match((await builds(r)).queue.find((q) => q.number === 2).why, /waiting for its checks \(gitleaks\)/)
  gh[r.full].checks = { all: passed }
  await wait(2)
  assert.equal((await running())?.kind, 'review')
})

test('a docs fix of Outpost’s own is never the base of a stack, nor the top of one', async () => {
  const fail = async (r) => ({ id: `f-${r.id}`, repo: r.id, url: (await c.repoById(r.id)).url, baseBranch: '', commit: git(r.dir, 'rev-parse', 'main'), at: stamp(), runs: [], tasks: [{ key: 'area:app', task: 'x', doc: 'd', expected: 'e', found: 'f', reads: 3, first: { doc: 'd', expected: 'e', found: 'f', reads: 3 } }] })
  const r = await repo()
  await fixes.fileFix(await fail(r))
  ready(r, 'on top', { blockedBy: [1] })
  await look(r)
  await builds1(r, 1, { 'docs/more.md': '# More\n' })
  if ((await running())?.kind === 'review') await reviews('approve')
  assert.equal(await look(r), null)
  assert.match((await builds(r)).queue.find((q) => q.number === 2).why, /#1 is one of Outpost's own docs fixes, which nothing is stacked on/)

  const q = await repo()
  ready(q, 'issue 1')
  await look(q)
  await builds1(q, 1)
  await reviews('approve')
  await fixes.fileFix(await fail(q))
  q.item(3).blockedBy = [1]
  assert.equal(await look(q), null)
  assert.match((await builds(q)).queue.find((x) => x.number === 3).why, /goes to the main branch alone/)
})

test('paused: one above is still pointed at main, and nothing is pushed to it until it is resumed', async () => {
  const { r, pulls } = await stacked(2)
  const head = tipOf(r.full, pulls[1].head)
  await build.pauseLane({ repo: r.id, on: true })
  merges(r, pulls[0].number)
  await look(r)
  assert.deepEqual([pulls[1].base, tipOf(r.full, pulls[1].head)], ['main', head])
  await build.pauseLane({ repo: r.id, on: false })
  await idle()
  await wait(4)
  assert.equal(inBooks(r, 2).approved, tipOf(r.full, pulls[1].head))
})

test('GitHub silent about what one stands on: it waits as it is, and nothing is taken for merged or closed', async () => {
  const { r, pulls } = await stacked(2)
  merges(r, pulls[0].number)
  on.silent = (_m, at) => at.endsWith(`/pulls/${pulls[0].number}`) || at.endsWith('/pulls')
  await look(r)
  assert.deepEqual([pulls[1].base, inBooks(r, 2).stage, inBooks(r, 1)?.issue], [pulls[0].head, 'waiting', 1])
  on.silent = () => false
  await look(r)
  assert.equal(pulls[1].base, 'main')
})

test('the top of a line is what is built on, and all of the line has to be settled', () => {
  const p = (issue, base, branch) => ({ repo: 'r', issue, title: `${issue}`, pr: { number: issue + 10 }, base, branch, stage: 'waiting', approved: 'x', head: 'x', on: { base, head: 'x', lower: 'x' } })
  const [a, b, c] = [p(1, 'main', 'a'), p(2, 'a', 'b'), p(3, 'b', 'c')]
  const st = { running: [], owed: [], pulls: [a, b, c] }
  assert.deepEqual([stack.topOn(st, a), stack.topOn(st, b), stack.topOn(st, c)], [c, c, c])
  assert.equal(stack.lineWhy(st, a, 5), '')
  assert.match(stack.lineWhy(st, a, 3), /^the stack has 3 open pull requests.*merge PR #11 first$/)
  for (const x of [a, b, c]) {
    x.stage = 'stuck'
    assert.equal(stack.lineWhy(st, a, 5), `PR #${x.pr.number} is stuck`)
    x.stage = 'waiting'
  }
  st.pulls.push(p(4, 'a', 'd'))
  assert.deepEqual([stack.topOn(st, a).issue, stack.topOn(st, b).issue], [4, 3])
})

test('bases that go into each other are built on by nothing, and nothing goes round for ever', () => {
  const p = (issue, base, branch) => ({ repo: 'r', issue, title: `${issue}`, pr: { number: issue + 10 }, base, branch, stage: 'waiting', approved: 'x', head: 'x' })
  const st = { running: [], owed: [], pulls: [p(1, 'b', 'a'), p(2, 'a', 'b'), p(3, 'c', 'c')] }
  assert.match(stack.carryWhy(st, st.pulls[0], 5), /go into each other/)
  assert.equal(stack.belowOf(st, st.pulls[0]).loops, true)
  assert.equal(stack.stackOf(st, st.pulls[2]).length, 1)
  assert.deepEqual(stack.stackRows(st).length, 0)
  assert.ok(!writes.some((x) => x.by !== DEV && /pulls/.test(x.at)))
})
