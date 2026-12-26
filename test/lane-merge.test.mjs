// The server merging approved pull requests by itself (docs/modules/lane-review.md, *Merged by itself*):
// each thing that keeps one from being merged, that nothing is waited for once none does, a stack landing in one
// merge, and that a restart does not send it twice. What is real and what is not: lane/harness.mjs.
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { MINUTE, build, c, commit, ends, gh, git, idle, jenkins, label, later, look, noOwnerWrites, on, prepared, ready, rebooted, repo, reviews, running, saved, sent, stamp, tipOf, tool, works, writes } from './lane/harness.mjs'
import { view } from './lane/harness.mjs'

const { recordResult } = await import('../server/jenkins-results.mjs')

beforeEach(() => (jenkins.results = {}))

const DEV = 'outpost-dev[bot]'
const SETTING = { prJob: 'apps/pr', autoMerge: true }
const merges = () => writes.filter((x) => /^PUT .*\/pulls\/\d+\/merge$/.test(x.at))
const told = () => sent.filter((e) => e.event === 'auto-merge')
const inBooks = (r, issue) => saved().pulls.find((p) => p.repo === r.id && p.issue === issue)
const pullFor = (r, issue) => Object.values(gh[r.full].items).filter((i) => i.pull && new RegExp(`closes #${issue}\\b`, 'i').test(i.body)).at(-1)
const handed = () => sent.filter((e) => e.event === 'build-ended' && e.verdict === 'review')
const merged = () => told().filter((e) => e.merged).map((e) => [e.pr, e.merged])
const numbers = () => merges().map((x) => Number(x.at.split('/pulls/')[1].split('/')[0]))
const onMain = (r, sha) => {
  try {
    git(r.dir, 'merge-base', '--is-ancestor', sha, 'main')
    return true
  } catch {
    return false
  }
}
const says = (item, body) => {
  later(5000)
  item.comments.push({ user: { login: 'me' }, created_at: stamp(), body })
  later(5000)
}
async function wait(minutes) {
  for (let i = 0; i < minutes; i += 2) {
    later(2 * MINUTE)
    await build.tick()
    await idle()
  }
}
/** A push to the pull request's branch by somebody else. */
function push(r, pull, files) {
  git(r.dir, 'switch', '-q', pull.head)
  commit(r.dir, files)
  git(r.dir, 'switch', '-q', 'main')
}

/** One issue built and approved, and not looked at since: `{ r, pull }`. */
async function approved(more = {}, { file = 'server/new.mjs', before } = {}) {
  const r = await repo({ ...SETTING, ...more })
  before?.(r)
  ready(r, 'a')
  const cur = await look(r)
  await works(cur, { file })
  await ends(cur, 'done', 'Built.')
  await reviews('approve')
  return { r, pull: r.item(2) }
}
async function builds1(r, issue) {
  const cur = await running()
  assert.deepEqual([cur?.issue, cur?.kind], [issue, 'build'])
  const ws = await prepared(cur.workspaceId)
  assert.equal(ws.status, 'ready', ws.error)
  await tool(ws.id, 'start_work', { name: `change ${issue}` })
  commit(ws.primary, { [`server/n${issue}.mjs`]: `export default ${issue}\n` }, `change ${issue}`)
  assert.match(await tool(ws.id, 'github_open_pull_request', { title: `Change ${issue}`, body: 'What changed.' }), /^Opened #/)
  await ends(cur, 'done', 'Built.')
}
/** `n` issues, each blocked by the one before, the first `built` of them built and approved. */
async function stacked(n, { more = {}, built = n } = {}) {
  const r = await repo({ ...SETTING, ...more })
  for (let i = 1; i <= n; i++) ready(r, `issue ${i}`, i > 1 ? { blockedBy: [i - 1] } : {})
  await look(r)
  for (let i = 1; i <= built; i++) {
    await builds1(r, i)
    await reviews('approve')
  }
  return { r, pulls: Array.from({ length: built }, (_, i) => pullFor(r, i + 1)) }
}

/** Two issues, neither on the other, both approved before the server merges any: `{ r, pulls }`. */
async function both(more = {}) {
  const r = await repo({ ...SETTING, ...more, autoMerge: false })
  ready(r, 'a')
  ready(r, 'b')
  await look(r)
  for (const issue of [1, 2]) {
    await builds1(r, issue)
    await reviews('approve')
  }
  await c.editRepo(r.id, (x) => ({ ...x, autoMerge: true }))
  return { r, pulls: [pullFor(r, 1), pullFor(r, 2)] }
}

test('the setting off merges nothing', async () => {
  const { pull } = await approved({ autoMerge: false })
  await wait(60)
  assert.deepEqual([merges(), told(), pull.state], [[], [], 'open'])
  assert.match(pull.comments.at(-1).body, /Outpost merges nothing itself/)
})

test('the setting is refused with no job that tests each pull request, or with a pattern on its list', async () => {
  await assert.rejects(repo({ autoMerge: true }), /needs the job that tests each pull request/)
  await assert.rejects(repo({ ...SETTING, autoMergeHold: ['src/*.js'] }), /is a pattern, which would hold nothing/)
  const r = await repo({ ...SETTING, autoMergeHold: ['./server/', '/docs'] })
  assert.deepEqual((await c.repoById(r.id)).autoMergeHold, ['server', 'docs'])
  const imported = await c.saveRepo({ ...(await c.repoById(r.id)), prJob: '' }, { offIfRefused: true })
  assert.equal(imported.autoMerge, false)
})

test('merged at the first minute nothing keeps it, as outpost-dev, at the approved head, its issue closed; told of once, after it', async () => {
  const { r, pull } = await approved()
  assert.match(pull.comments.at(-1).body, /Outpost merges it by itself/)
  const [head, said] = [tipOf(r.full, pull.head), pull.comments.length]
  assert.deepEqual([merges(), told()], [[], []])
  await wait(2)
  assert.deepEqual(merges().map((x) => [x.by, x.body.sha]), [[DEV, head]])
  assert.ok(onMain(r, head))
  await wait(6)
  assert.deepEqual([r.item(1).state, saved().pulls, merges().length], ['closed', [], 1])
  assert.deepEqual([merged(), told().length, pull.comments.length], [[[2, [2]]], 1, said])
  noOwnerWrites()
})

test('a notice saved by an Outpost that gave one is not waited for', async () => {
  await approved()
  await rebooted((kept) => (kept.pulls[0].notice = { at: Date.now(), issues: [1], key: 'x' }))
  await wait(2)
  assert.equal(merges().length, 1)
})

/** Each is put there after the approval, with nothing else to keep it: nothing is merged. */
const STOPS = {
  'a head newer than the approved one': ({ r, pull }) => push(r, pull, { 'server/more.mjs': '1\n' }),
  'a failed check': ({ r, pull }) => (gh[r.full].checks = { [tipOf(r.full, pull.head)]: [{ name: 'lint', status: 'completed', conclusion: 'failure' }] }),
  'a check still running': ({ r, pull }) => (gh[r.full].checks = { [tipOf(r.full, pull.head)]: [{ name: 'lint', status: 'in_progress' }] }),
  'a required check that is missing': ({ r }) => (gh[r.full].rules = ['outpost/standard', 'e2e']),
  'checks that cannot be read': () => (on.silent = (method, at) => at.endsWith('/check-runs')),
  'the pull request job failing': ({ r, pull }) => (jenkins.results[tipOf(r.full, pull.head)] = 'FAILURE'),
  'the pull request job not run': ({ r, pull }) => (jenkins.results[tipOf(r.full, pull.head)] = undefined),
  'a conflict': ({ pull }) => (pull.mergeable = false),
  'GitHub not saying whether it merges': ({ pull }) => (pull.mergeable = null),
  'a draft': ({ pull }) => (pull.draft = true),
  'words of the owner nobody has answered': ({ pull }) => says(pull, 'Not yet.'),
  'the lane paused': ({ r }) => build.pauseLane({ repo: r.id, on: true }),
  'the whole lane paused': () => build.pauseLane({ on: true }),
  'a changed file put on the hold list': ({ r }) => c.editRepo(r.id, (x) => ({ ...x, autoMergeHold: ['server/new.mjs'] })),
  'a changed folder put on the hold list': ({ r }) => c.editRepo(r.id, (x) => ({ ...x, autoMergeHold: ['server'] })),
  'the setting turned off': ({ r }) => c.editRepo(r.id, (x) => ({ ...x, autoMerge: false })),
  'its issue closed': ({ r }) => (r.item(1).state = 'closed'),
  'its issue labelled to be built again': ({ r }) => label(r.item(1), 'agent:ready'),
}
for (const [what, stop] of Object.entries(STOPS)) {
  test(`nothing is merged with ${what}`, async () => {
    const got = await approved()
    await stop(got)
    await wait(40)
    assert.deepEqual([merges(), got.pull.state], [[], 'open'])
    await build.pauseLane({ on: false })
  })
}

test('a change to the repo standard’s config is never merged by itself', async () => {
  const { r, pull } = await approved()
  const config = JSON.parse(git(r.dir, 'show', 'main:.outpost/standard.json'))
  push(r, pull, { '.outpost/standard.json': JSON.stringify({ ...config, level: 2 }) })
  await look(r)
  await wait(2)
  await reviews('approve')
  assert.equal(inBooks(r, 1).approved, tipOf(r.full, pull.head))
  await wait(40)
  assert.deepEqual(merges(), [])
  assert.match(handed().at(-1).summary, /does not merge this one by itself: it changes `\.outpost\/standard\.json`, which only you merge/)
})

test('one that changes a held path is handed over as yours, with why, on the phone and the pull request, once', async () => {
  const { pull } = await approved({ autoMergeHold: ['server'] })
  await wait(40)
  assert.deepEqual([merges(), told()], [[], []])
  const why = /Outpost does not merge this one by itself: it changes `server\/new\.mjs`, which always waits for you\./
  assert.deepEqual(handed().map((e) => [Boolean(e.auto), why.test(e.summary)]), [[false, true]])
  assert.doesNotMatch(handed()[0].summary, /merges it by itself/)
  assert.match(pull.comments.at(-1).body, why)
})

test('both names of a rename are held, over the whole diff against main', async () => {
  const r = await repo({ ...SETTING, autoMergeHold: ['server/old.mjs'] })
  commit(r.dir, { 'server/old.mjs': 'export default "a file long enough to be seen as the same one when renamed"\n' })
  ready(r, 'a')
  const cur = await look(r)
  const ws = await prepared(cur.workspaceId)
  await tool(ws.id, 'start_work', { name: 'rename' })
  git(ws.primary, 'mv', 'server/old.mjs', 'server/renamed.mjs')
  git(ws.primary, 'commit', '-qm', 'renamed')
  await tool(ws.id, 'github_open_pull_request', { title: 't', body: 'b' })
  await ends(cur, 'done', 'Renamed.')
  await reviews('approve')
  await wait(40)
  assert.deepEqual(merges(), [])
})

test('a comment stops it; answered and approved again, it is merged', async () => {
  const { pull } = await approved()
  says(pull, 'Hold on, say why in the description.')
  await wait(24)
  assert.deepEqual(merges(), [])
  const cur = await running()
  assert.equal(cur?.kind, 'answer')
  await ends(cur, 'done', 'Said why.')
  await reviews('approve')
  await wait(4)
  assert.equal(merges().length, 1)
})

test('a pause stops it, and it is merged once that is over', async () => {
  const { r } = await approved()
  await build.pauseLane({ repo: r.id, on: true })
  await wait(20)
  assert.deepEqual(merges(), [])
  await build.pauseLane({ repo: r.id, on: false })
  await wait(4)
  assert.equal(merges().length, 1)
})

test('main moved since the test: brought in and tested again first, and so again where it moves meanwhile; its approval kept, merged as soon as that passed', async () => {
  const { r, pull } = await approved()
  const first = tipOf(r.full, pull.head)
  commit(r.dir, { 'server/else.mjs': 'export default 0\n' })
  // Only the approved head's build has run.
  jenkins.results = new Proxy({}, { has: () => true, get: (_, sha) => (sha === first ? 'SUCCESS' : undefined) })
  await wait(4)
  const tested = tipOf(r.full, pull.head)
  assert.notEqual(tested, first)
  assert.equal(git(r.dir, 'merge-base', '--is-ancestor', 'main', pull.head), '', 'main is in it')
  assert.deepEqual(merges(), [], 'not before its test has passed')
  commit(r.dir, { 'server/again.mjs': 'export default 0\n' })
  jenkins.results = {}
  await wait(12)
  assert.notEqual(tipOf(r.full, pull.head), tested)
  assert.deepEqual([merges().length, pull.reviews.length], [1, 1])
  assert.equal(git(r.dir, 'rev-parse', `main^{tree}`), git(r.dir, 'rev-parse', `${merges()[0].body.sha}^{tree}`), 'what landed is what was tested')
})

test('a stack of three lands in one merge, into main, and each issue is closed', async () => {
  const { r, pulls } = await stacked(3)
  const heads = pulls.map((p) => tipOf(r.full, p.head))
  await wait(4)
  assert.deepEqual(merges().map((x) => [x.at.split('/pulls/')[1], x.body.sha, x.body.merge_method]), [[`${pulls[2].number}/merge`, heads[2], 'merge']])
  await wait(6)
  assert.ok(heads.every((h) => onMain(r, h)))
  assert.deepEqual(pulls.map((p) => [p.state, p.base]), pulls.map(() => ['closed', 'main']))
  assert.deepEqual([1, 2, 3].map((i) => r.item(i).state), ['closed', 'closed', 'closed'])
  assert.deepEqual([saved().pulls, merges().length], [[], 1])
  assert.deepEqual(merged(), [[pulls[2].number, pulls.map((p) => p.number)]])
  noOwnerWrites()
})

test('a held one in the middle of a stack lets only those below it land', async () => {
  const { r, pulls } = await stacked(3, { more: { autoMergeHold: ['server/n2.mjs'] } })
  await wait(40)
  assert.deepEqual(merges().map((x) => x.at.split('/pulls/')[1]), [`${pulls[0].number}/merge`])
  await wait(70)
  assert.equal(merges().length, 1)
  assert.deepEqual(pulls.map((p) => p.state), ['closed', 'open', 'open'])
  assert.deepEqual([1, 2, 3].map((i) => r.item(i).state), ['closed', 'open', 'open'])
  assert.equal(pulls[1].base, 'main')
  assert.match(pulls[2].comments.map((x) => x.body).join('\n'), /it, or what it stands on, changes `server\/n2\.mjs`/)
})

test('"Base branch was modified" is not sent again: main, moved meanwhile, is brought in and tested first', async () => {
  const { r, pull } = await approved()
  let sends = 0
  on.silent = (method, at) => {
    if (method !== 'PUT' || !at.endsWith('/merge')) return false
    if (++sends === 1) {
      commit(r.dir, { 'server/else.mjs': 'export default 0\n' })
      gh[r.full].refuses = 'Base branch was modified. Review and try the merge again.'
    } else delete gh[r.full].refuses
    return false
  }
  await wait(2)
  assert.deepEqual([merges().length, pull.state, told()], [1, 'open', []])
  await wait(20)
  assert.deepEqual([merges().length, merged().length], [2, 1])
  assert.equal(git(r.dir, 'rev-parse', `main^{tree}`), git(r.dir, 'rev-parse', `${merges()[1].body.sha}^{tree}`), 'what landed is what was tested')
})

test('a merge not seen through after an error holds every other one of its repo', async () => {
  const { r } = await both()
  // GitHub refuses the first merge, and then does not say how that pull request stands.
  let refused = ''
  on.silent = (method, at) => {
    if (method === 'PUT' && at.endsWith('/merge')) {
      if (!refused) gh[r.full].refuses = 'Head branch was modified. Review and try the merge again.'
      else delete gh[r.full].refuses
      refused ||= at.slice(0, -'/merge'.length)
      return false
    }
    return Boolean(refused) && method === 'GET' && at.endsWith(refused)
  }
  later(MINUTE)
  await build.tick()
  await idle()
  assert.equal(merges().length, 1)
  on.silent = () => false
  delete gh[r.full].refuses
  await wait(90)
  assert.deepEqual([saved().pulls, [1, 2].map((i) => r.item(i).state)], [[], ['closed', 'closed']])
})

test('a stack with something being built on it is waited for, two hours at most', async () => {
  const { pulls } = await stacked(3, { built: 2 })
  assert.equal((await running())?.issue, 3)
  await wait(110)
  assert.deepEqual(merges(), [])
  await wait(50)
  assert.deepEqual(merges().map((x) => x.at.split('/pulls/')[1]), [`${pulls[1].number}/merge`])
})

test('an issue that starts building on top of a stack: nothing is merged until it is done, and then all of it lands', async () => {
  const { r } = await stacked(2)
  // #5, the pull requests having taken #3 and #4.
  ready(r, 'on top', { blockedBy: [2] })
  await look(r)
  assert.equal((await running())?.issue, 5)
  await wait(50)
  assert.deepEqual(merges(), [])
  await builds1(r, 5)
  await reviews('approve')
  await wait(4)
  assert.deepEqual(numbers(), [pullFor(r, 5).number])
})

test('nothing is sent while GitHub has not said that the top one merges into its new base', async () => {
  const { r, pulls } = await stacked(2)
  let based = 0
  // Not worked out for main, and known again once it is pointed back, as GitHub does.
  on.silent = (method, at) => {
    if (method === 'PATCH' && at.endsWith(`/pulls/${pulls[1].number}`)) pulls[1].mergeable = ++based % 2 ? null : true
    return false
  }
  await wait(4)
  assert.equal(based, 2, 'pointed at main and back, and not tried again at once')
  assert.deepEqual([merges(), pulls[1].base, told().filter((e) => e.refused)], [[], pulls[0].head, []])
  on.silent = () => false
  await wait(10)
  assert.deepEqual(merges().map((x) => x.at.split('/pulls/')[1]), [`${pulls[1].number}/merge`])
  assert.equal(inBooks(r, 2), undefined)
})

test('main moving between the reading of the bottom one and of the one above merges nothing, and is brought in', async () => {
  const { r, pulls } = await stacked(2)
  const bottom = tipOf(r.full, pulls[0].head)
  let read = false
  let moves = 0
  on.silent = (method, at) => {
    if (at.endsWith(`/commits/${bottom}/check-runs`)) read = true
    else if (read && !moves && at.endsWith(`/${r.full}/issues/2`)) {
      moves++
      commit(r.dir, { 'server/else.mjs': 'export default 0\n' })
    }
    return false
  }
  await wait(2)
  assert.deepEqual([moves, merges()], [1, []])
  await wait(20)
  assert.equal(merges().length, 1)
  assert.equal(git(r.dir, 'rev-parse', `main^{tree}`), git(r.dir, 'rev-parse', `${merges()[0].body.sha}^{tree}`), 'what landed is what was tested')
})

test('a repo that takes no merge commits has its stack landed one at a time, from the bottom', async () => {
  const { r, pulls } = await stacked(2)
  gh[r.full].merges = false
  await wait(2)
  assert.deepEqual(numbers(), [pulls[0].number])
  await wait(40)
  assert.deepEqual(numbers(), pulls.map((p) => p.number))
})

test('a restart with a merge whose answer was lost does not send it twice', async () => {
  const { r, pulls } = await stacked(2)
  on.lostMerge = true
  for (let i = 0; i < 20 && !merges().length; i++) await wait(2)
  assert.equal(merges().length, 1)
  assert.ok(inBooks(r, 2).merging, 'written down before it was sent')
  await rebooted(() => {})
  await wait(8)
  assert.deepEqual([merges().length, saved().pulls, [1, 2].map((i) => r.item(i).state)], [1, [], ['closed', 'closed']])
  assert.equal(pulls[1].state, 'closed')
})

test('a restart before the merge was sent: GitHub says it is open, the bases are given back, and it is merged once', async () => {
  const { r, pulls } = await stacked(2)
  // As a crash leaves it: written down, the upper one pointed at main, and nothing merged.
  await rebooted((kept) => {
    for (const [n, p] of kept.pulls.entries()) p.merging = { at: Date.now(), n, top: 2, base: p.base, head: p.approved }
  })
  pulls[1].base = 'main'
  await wait(10)
  assert.ok(writes.some((x) => x.at.startsWith('PATCH ') && x.at.endsWith(`/pulls/${pulls[1].number}`) && x.body.base === pulls[0].head), 'given back')
  assert.deepEqual([merges().length, [1, 2].map((i) => r.item(i).state)], [1, ['closed', 'closed']])
})

test('one GitHub will not merge is said once and left, the stack’s bases as they were; the one below is tried by itself', async () => {
  const { r, pulls } = await stacked(2)
  gh[r.full].refuses = 'At least 1 approving review is required'
  await wait(100)
  assert.deepEqual(merges().map((x) => x.at.split('/pulls/')[1]), [`${pulls[1].number}/merge`, `${pulls[0].number}/merge`])
  assert.equal(pulls[1].base, pulls[0].head)
  assert.deepEqual(told().filter((e) => e.refused).map((e) => e.pr), pulls.map((p) => p.number).reverse())
  assert.match(pulls[1].comments.at(-1).body, /GitHub would not[\s\S]*1 approving review/)
})

// ── the deploy after a merge ──

/** Two issues approved, on a repo whose `apps/deploy` job stands at `result`; the pull requests' job is on its list too. */
async function two(result, jenkinsJobs = ['apps/deploy', 'apps/pr']) {
  jenkins.deploy = { 'apps/deploy': result }
  return both({ jenkinsJobs })
}
const stops = () => told().filter((e) => e.stopped)
const stoppedOnPage = async () => (await view.readBuilds({ roster: async () => ({ threads: [], workspaces: [] }) })).stopped

test('a second merge waits until the first one’s deploy has passed on the merge commit', async () => {
  const { r, pulls } = await two(null)
  await wait(4)
  assert.equal(merges().length, 1)
  await wait(20)
  assert.equal(merges().length, 1)
  assert.deepEqual(saved().deploys.map((d) => [d.repo, d.sha, d.jobs, d.stopped]), [[r.id, pulls[0].mergeSha, ['apps/deploy'], null]])
  assert.deepEqual([...new Set(jenkins.asked)], [pulls[0].mergeSha])
  jenkins.deploy['apps/deploy'] = 'SUCCESS'
  await wait(50)
  assert.deepEqual([merges().length, saved().deploys, stops()], [2, [], []])
  noOwnerWrites()
})

test('a failed deploy stops it, told once with the job and what went in; builds go on, and resume lets the next one go', async () => {
  const { r, pulls } = await two('FAILURE')
  await wait(4)
  await wait(90)
  assert.equal(merges().length, 1)
  assert.deepEqual(stops().map((e) => [e.label, e.stopped, e.pulls.map((p) => p.number)]), [[r.name, ['apps/deploy #7 FAILURE'], [pulls[0].number]]])
  assert.deepEqual((await stoppedOnPage()).map((s) => [s.repo, s.jobs, s.pulls.map((p) => p.number)]), [[r.id, [{ line: 'apps/deploy #7 FAILURE', url: 'https://ci/apps/deploy/7' }], [pulls[0].number]]])
  ready(r, 'c')
  assert.equal((await look(r))?.kind, 'build')
  jenkins.deploy['apps/deploy'] = 'SUCCESS'
  await wait(20)
  assert.equal(merges().length, 1, 'a later pass does not resume it')
  assert.deepEqual([(await view.resumeShown(r.id)).status, (await view.resumeShown(r.id)).status], [200, 409])
  await wait(50)
  assert.deepEqual([merges().length, await stoppedOnPage(), stops().length], [2, [], 1])
})

test('`autoImplement` off and on again forgets no deploy, waited for or failed: only resume lets the next one go', async () => {
  const { r } = await two(null)
  const build = (autoImplement) => c.editRepo(r.id, (x) => ({ ...x, autoImplement }))
  await wait(4)
  await build(false)
  await wait(4)
  jenkins.deploy['apps/deploy'] = 'FAILURE'
  await wait(4)
  await build(true)
  await wait(50)
  assert.deepEqual([merges().length, stops().length], [1, 1])
  await build(false)
  await wait(4)
  await build(true)
  jenkins.deploy['apps/deploy'] = 'SUCCESS'
  await wait(50)
  assert.deepEqual([merges().length, stops().length, (await stoppedOnPage()).map((s) => s.repo)], [1, 1, [r.id]])
  await view.resumeShown(r.id)
  await wait(50)
  assert.equal(merges().length, 2)
})

test('no result within an hour stops it', async () => {
  await two(undefined)
  await wait(50)
  assert.deepEqual([merges().length, stops()], [1, []])
  await wait(20)
  assert.deepEqual(stops().map((e) => e.stopped), [['apps/deploy gave no result within an hour']])
  assert.equal(merges().length, 1)
})

test('a restart loses nothing: with the merge’s answer lost, while the deploy runs, or once stopped', async () => {
  const { r, pulls } = await two(null)
  on.lostMerge = true
  for (let i = 0; i < 20 && !merges().length; i++) await wait(2)
  on.lostMerge = false
  await rebooted(() => {})
  await wait(8)
  assert.deepEqual(saved().deploys.map((d) => d.sha), [pulls[0].mergeSha])
  await rebooted(() => {})
  await wait(20)
  assert.equal(merges().length, 1)
  jenkins.deploy['apps/deploy'] = 'UNSTABLE'
  await wait(2)
  await rebooted(() => {})
  await wait(40)
  assert.deepEqual([merges().length, stops().length, (await stoppedOnPage()).map((s) => s.repo)], [1, 1, [r.id]])
  await view.resumeShown(r.id)
  await rebooted(() => {})
  jenkins.deploy['apps/deploy'] = 'SUCCESS'
  await wait(50)
  assert.equal(merges().length, 2)
})

test('a repo with no job but the one that tests its pull requests has nothing to wait for', async () => {
  await two(undefined, ['apps/pr'])
  await wait(4)
  await wait(50)
  assert.deepEqual([merges().length, saved().deploys, jenkins.asked], [2, [], []])
})

test('a job that built the merge only inside a later push is judged by that build', async () => {
  const { r } = await two(undefined)
  await wait(4)
  commit(r.dir, { 'server/later.mjs': 'export default 0\n' })
  await recordResult({ job: 'apps/deploy', number: 9, result: 'SUCCESS', commit: git(r.dir, 'rev-parse', 'main') })
  await wait(2)
  assert.deepEqual([saved().deploys, stops()], [[], []])
})

// From the review: what was learnt of the first built commit was taken for every later one, so a
// later commit was never fetched, read as not containing the merge, and the hour ran out.
test('an earlier push’s build ending first does not hide the one that took the merge', async () => {
  const { r, pulls } = await two(undefined)
  await wait(4)
  await recordResult({ job: 'apps/deploy', number: 18, result: 'SUCCESS', commit: git(r.dir, 'rev-parse', `${pulls[0].mergeSha}^1`) })
  commit(r.dir, { 'server/later.mjs': 'export default 0\n' })
  await recordResult({ job: 'apps/deploy', number: 19, result: 'SUCCESS', commit: git(r.dir, 'rev-parse', 'main') })
  await wait(2)
  assert.deepEqual([saved().deploys, stops()], [[], []])
})
