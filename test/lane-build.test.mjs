// The agent lane's build run (docs/modules/lane.md): what lets one start, what it may touch, and that
// every way it can end, a crash included, reaches the owner. What is real and what is not: lane/harness.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { PASSING } from './standard/fixtures.mjs'
import { later,MINUTE, sent, windowAt, PLAN, pushedAs, c, w, jenkins, routines, lane, build, view, fixes, record, gh, writes, OUTPOST, stamp, label, add, ready, git, commit, repo as bareRepo, reviews, idle, look, running, allRunning, stop, held, workspaces, prepared, tokenOf, rpc, tool, works, ends, gates, noOwnerWrites, rebooted, claimOf, on, nextEvent } from './lane/harness.mjs'

// ── the gate ──

// Each entry here names its base: working it out is two gits at every look and standard check, and this
// file had them to spare least. The other lane tests leave it to be worked out.
const repo = (more) => bareRepo({ baseBranch: 'main', ...more })

test('an empty queue starts no session', async () => {
  const r = await repo()
  add(r.full, { title: 'not ready' })
  const before = await workspaces()
  assert.equal(await look(r), null)
  assert.equal(await workspaces(), before)
  assert.deepEqual(writes, [])
})

test('with the setting off nothing is looked at and nothing starts', async () => {
  const r = await repo({ autoImplement: false })
  ready(r, 'a')
  const before = await workspaces()
  assert.equal(await look(r), null)
  await build.consider({ id: r.id, name: r.name, url: `https://github.com/${r.full}.git` }, { next: { number: 1 }, ready: [], held: [], others: [] }, 'forced')
  assert.equal(await workspaces(), before)
  assert.match(await held(r), /is off for this repo/)
  assert.deepEqual(r.item(1).labels, ['agent:ready'])
})

test('a built issue: its labels moved, one pull request, the owner told, and none of it as the owner', async () => {
  const r = await repo()
  ready(r, 'the first')
  const cur = await look(r)
  assert.deepEqual([cur.issue, cur.kind, cur.repo, cur.stopping], [1, 'build', r.id, false])
  assert.deepEqual(r.item(1).labels, ['agent:working'])
  const ws = await prepared(cur.workspaceId)
  assert.match(ws.prompt, /Build issue #1 of r\d+/)
  assert.match(ws.prompt, /3\. Run its Check and fix what fails\./)
  assert.match(ws.prompt, /```markdown\nthe first\n\nOne job: the first\n```/)
  const session = Object.values(JSON.parse(fs.readFileSync(path.join(process.env.OUTPOST_DATA, 'structured.json'), 'utf8')).sessions).find((s) => s.workspaceId === ws.id)
  const arg = (name) => session.args[session.args.indexOf(name) + 1]
  assert.deepEqual([arg('--permission-mode'), arg('--model'), arg('--effort')], ['dontAsk', 'sonnet', 'high'])

  assert.match(await works(cur), /^Opened #2: /)
  assert.match(r.item(2).body, /^Closes #1\n\nWhat changed\./)
  assert.deepEqual([r.item(2).base, r.item(2).author, r.item(2).draft], ['main', 'outpost-dev[bot]', false])
  await ends(cur, 'done', 'Did it. @someone look')
  assert.deepEqual(r.item(1).labels, ['agent:review'])
  assert.deepEqual(r.item(2).labels, ['agent:review'])
  const [said] = r.item(2).comments
  assert.match(said.body, /^\*\*Built\. It is reviewed next/)
  assert.match(said.body, /> Did it\. @\u200bsomeone look/)
  assert.match(said.body, /1 commit, all on GitHub/)
  assert.deepEqual(sent, [], 'nothing asked of the owner yet')
  assert.equal((await w.workspaceById(ws.id)).routine.promoted, undefined, 'hidden: its result is the pull request')
  const [e] = (await build.laneBuilds()).endings
  assert.deepEqual([e.verdict, e.issue, e.pr.number, e.onGithub], ['built', 1, 2, true])
  assert.deepEqual([(await running()).kind, (await running()).issue], ['review', 1])
  assert.deepEqual(new Set(pushedAs), new Set(['dev']))
  noOwnerWrites()
  assert.equal(git(r.dir, 'rev-list', '--count', 'main'), '1', 'nothing landed on main')
})

test('where the repo names a pull request job, a run is told to leave the whole suite to it', async () => {
  const r = await repo({ prJob: 'apps/pr' })
  ready(r, 'a')
  const ws = await prepared((await look(r)).workspaceId)
  assert.match(ws.prompt, /Never the whole suite/)
  assert.doesNotMatch(ws.prompt, /Run its Check/)
})

test('the prompt of every run that pushes, with a pull request job and without', async () => {
  // Never a static import: server modules loaded before the harness names its temp folders keep
  // this machine's, and the tests would write to, and empty, the real catalogue.
  const { buildPrompt } = await import('../server/state/lane-words.mjs')
  const about = { repo: 'app', issue: 1, base: 'main', branch: 'outpost/x', pr: { number: 2, draft: false } }
  for (const kind of ['build', 'answer', 'fix', 'red', 'carry']) {
    const whole = buildPrompt({ ...about, kind })
    assert.match(whole, /3\. Run its Check and fix what fails\./)
    assert.match(whole, /done: the Check passed;/)
    assert.doesNotMatch(whole, /whole suite|Jenkins|what you ran/i)

    const quick = buildPrompt({ ...about, kind, prJob: 'apps/pr' })
    assert.match(quick, /typecheck, the doc checks and the tests that cover your change, any its Check names too/)
    assert.match(quick, /Never the whole suite, even if the Check gives that command: Jenkins does\./)
    assert.match(quick, /done: what you ran passed;/)
    // A build lists it in its pull request; one that goes on with it, in the words that become its comment there.
    assert.match(quick, kind === 'build' ? /Its body says .*what you ran and how it went/ : /Say what you ran as you end\./)
    assert.equal(/Run the tests that failed, /.test(quick), kind === 'red')
  }
})

test('an issue somebody else edited after the label is not built, and the next one is', async () => {
  const r = await repo()
  const first = ready(r, 'a')
  first.edits.push({ editedAt: stamp(), editor: { login: 'stranger' } })
  ready(r, 'b')
  const cur = await look(r)
  assert.equal(cur.issue, 2)
  assert.deepEqual(first.labels, [])
  assert.match(first.comments[0].body, /Not built: the text of this issue changed after you approved it.*`stranger` edited it at /s)
  assert.deepEqual(sent.map((e) => [e.verdict, e.issue]), [['edited', 1]])
  noOwnerWrites()
})

test('edits GitHub will not give hold the issue where it is', async () => {
  const r = await repo()
  ready(r, 'a')
  on.silent = (_m, at) => at === '/graphql'
  assert.equal(await look(r), null)
  assert.match(await held(r), /whether #1 is still what you approved could not be read/)
  assert.deepEqual(r.item(1).labels, ['agent:ready'])
  assert.deepEqual(writes, [])
})

test('a base below level 3, or with a rule nobody could check, starts nothing and is logged once', async () => {
  for (const [more, spoil, why] of [
    [{}, { '.github/ISSUE_TEMPLATE/job.md': 'nothing\n' }, /is at level \d of the repo standard and a build needs 3; failing: issue-template/],
    [{ rules: ['other'] }, {}, /failing: ruleset/],
  ]) {
    const r = await repo(more)
    if (Object.keys(spoil).length) commit(r.dir, spoil)
    ready(r, 'a')
    const before = await workspaces()
    assert.equal(await look(r), null)
    await look(r)
    assert.match(await held(r), why)
    assert.deepEqual(r.item(1).labels, ['agent:ready'])
    assert.equal(await workspaces(), before)
    assert.equal((await gates()).filter((g) => g.repo === r.id && !g.ran).length, 1)
  }
  assert.deepEqual(writes, [])
})

test('a current failed walk holds no build: it starts, its pull request goes out, and the status is success', async () => {
  const r = await repo()
  await c.setWalkVerdict(r.id, { verdict: 'fail', at: stamp(), commit: git(r.dir, 'rev-parse', 'HEAD') })
  ready(r, 'a')
  const cur = await look(r)
  assert.equal(cur?.issue, 1, await held(r))
  assert.match(await works(cur), /^Opened #2: /)
  const statuses = writes.filter((x) => x.at.includes('/statuses/'))
  assert.equal(statuses.length, 1)
  assert.equal(statuses[0].body.state, 'success')
  assert.match(statuses[0].body.description, /^Meets level 3 of the repo standard; warning: walk-test/)
})

test('a repo with no walk verdict is held, and the reason says what its owner can do', async () => {
  const r = await repo({ baseBranch: '' })
  // Another branch is another tree, so the entry's verdict goes with it.
  await c.saveRepo({ ...(await c.repoById(r.id)), baseBranch: 'main' })
  const { url, baseBranch } = await c.repoById(r.id)
  assert.equal((await c.repoById(r.id)).standard?.walk, undefined)
  ready(r, 'a')
  const walked = (walk) => fs.writeFileSync(path.join(process.env.OUTPOST_DATA, 'walks.json'), JSON.stringify({ version: 2, repos: walk ? { [r.id]: { open: false, at: stamp(), url, baseBranch, ...walk } } : {}, fails: [] }))
  for (const [walk, why] of [
    [null, /^not checked on main: walk-test \(the walk test has not run yet\)$/],
    [{ open: true, claim: 'x' }, /the walk test is running/],
    [{ tries: 1 }, /gave no verdict and is tried again by itself/],
    [{ tries: 4 }, /walk test gave no verdict: press Run check/],
  ]) {
    walked(walk)
    assert.equal(await look(r), null)
    assert.match(await held(r), why)
  }
  walked(null)
  assert.deepEqual(r.item(1).labels, ['agent:ready'])
})

test('GitHub silent about the rules at one look and answering at the next: held, then built, never stuck', async () => {
  const r = await repo()
  ready(r, 'a')
  on.silent = (_m, at) => at.includes('/rules/branches/')
  assert.equal(await look(r), null)
  assert.match(await held(r), /not checked on main: ruleset/)
  assert.deepEqual(r.item(1).labels, ['agent:ready'])
  on.silent = () => false
  later(10 * MINUTE)
  assert.equal((await look(r)).issue, 1)
  assert.deepEqual(r.item(1).events.map((e) => e.label.name).filter((l) => l === 'agent:stuck'), [])
})

test('rulesets not on this GitHub plan count as a pass', async () => {
  const r = await repo({ rules: 'unavailable' })
  ready(r, 'a')
  assert.equal((await look(r)).issue, 1)
})

test('the plan window, an app that cannot act and a pause each hold it, in words', async () => {
  const r = await repo()
  ready(r, 'a')
  on.usage.limits = [windowAt('five_hour', 90), windowAt('seven_day', 10)]
  assert.equal(await look(r), null)
  assert.match(await held(r), /90%/)
  on.usage.limits = [windowAt('five_hour', 10), windowAt('seven_day', 10)]
  on.appRefusal = 'outpost-dev is not installed on o/r'
  assert.equal(await look(r), null)
  assert.match(await held(r), /nothing here acts as you instead: outpost-dev is not installed/)
  on.appRefusal = ''
  for (const which of ['', r.id]) {
    await build.pauseLane({ repo: which, on: true })
    assert.equal(await look(r), null)
    assert.equal(await held(r), 'builds are paused')
    if (which) break
    await build.pauseLane({ repo: which, on: false })
    await build.pauseLane({ repo: r.id, on: true })
    await idle()
    const cur = await running()
    if (cur) await ends(cur, 'needs-you', 'x')
  }
  assert.equal(fs.existsSync(path.join(process.env.OUTPOST_DATA, 'lane.json')), true, 'a pause outlives a restart')
  await build.pauseLane({ repo: r.id, on: false })
})

test('either window at its limit starts nothing and logs why, the limits as set; a run going is left alone', async () => {
  const { savePlanLimits } = await import('../server/config.mjs')
  const r = await repo()
  ready(r, 'a')
  const at = async (five, week) => {
    on.usage.limits = [windowAt('five_hour', five), windowAt('seven_day', week)]
    return look(r)
  }
  const logged = async () => (await gates()).filter((l) => l.repo === r.id && !l.ran).at(-1)?.why
  assert.equal(await at(71, 10), null)
  assert.equal(await logged(), 'five_hour is at 71%, and builds hold at 70%')
  assert.equal(await at(10, 81), null)
  assert.equal(await logged(), 'seven_day is at 81%, and builds hold at 80%')

  await savePlanLimits({ fiveHour: 50, weekly: 90 })
  assert.equal(await at(55, 81), null)
  assert.equal(await held(r), 'five_hour is at 55%, and builds hold at 50%')

  // Raised: the next look starts it, with nothing restarted.
  await savePlanLimits({ fiveHour: 75, weekly: 90 })
  const cur = await at(71, 81)
  assert.equal(cur?.issue, 1)

  await savePlanLimits({ fiveHour: 1, weekly: 1 })
  await at(99, 99)
  const still = await running()
  assert.deepEqual([still?.runId, still?.stopping], [cur.runId, false])
  await savePlanLimits({})
})

// ── how one ends ──

test('stuck: the label, a comment to act on, its chat the owner’s', async () => {
  const r = await repo()
  ready(r, 'a')
  const cur = await look(r)
  const ws = await prepared(cur.workspaceId)
  await tool(ws.id, 'start_work', { name: 'half done' })
  commit(ws.primary, { 'server/half.mjs': 'export default 1\n' })
  fs.writeFileSync(path.join(ws.primary, 'server/loose.mjs'), 'x')
  await ends(cur, 'needs-you', 'The Check needs a database.')
  assert.deepEqual(r.item(1).labels, ['agent:stuck'])
  const [said] = r.item(1).comments
  assert.match(said.body, /could not finish building this/)
  assert.match(said.body, /> The Check needs a database\./)
  assert.match(said.body, /Branch `outpost\/half-done`: 1 commit, not all on GitHub/)
  assert.match(said.body, /1 uncommitted file/)
  assert.ok(said.body.includes(`open the chat "${ws.name}"`))
  assert.deepEqual(sent.map((e) => e.verdict), ['stuck'])
  const after = await w.workspaceById(ws.id)
  assert.equal(after.routine.promoted, true)
  assert.deepEqual(tokenOf(ws.id)[1].groups.sort(), ['approval', 'catalogue', 'github', 'homeassistant:read', 'work'], 'a chat’s tools now, the run’s gone')
  noOwnerWrites()
})

test('done without a pull request, with work not pushed, or silent, is stuck and says which', async () => {
  for (const [does, outcome, says] of [
    [async () => {}, 'done', /said it was done, but it opened no pull request/],
    [async (cur) => (await works(cur), commit((await w.workspaceById(cur.workspaceId)).primary, { 'server/more.mjs': '1\n' })), 'done', /not all of its work is on GitHub.*Pull request #2\..*close #2/s],
    [async (cur) => works(cur), '', /stopped without saying how it ended.*> What it said last\./s],
  ]) {
    const r = await repo()
    ready(r, 'a')
    const cur = await look(r)
    await does(cur)
    await ends(cur, outcome, 'All good.')
    assert.deepEqual(r.item(1).labels, ['agent:stuck'])
    assert.match(r.item(1).comments[0].body, says)
  }
})

test('needs-you: a draft, the hand-over on it, not a chat, and the next unblocked issue started', async () => {
  const r = await repo()
  ready(r, 'a')
  ready(r, 'waits for a and c', { blockedBy: [1, 3] })
  ready(r, 'c')
  const cur = await look(r)
  await works(cur, { draft: true })
  await ends(cur, 'needs-you', 'Open the page and see the button.')
  assert.deepEqual([r.item(1).labels, r.item(4).labels, sent], [['agent:review'], ['agent:review'], []], 'reviewed before the owner is asked')
  await reviews('approve')
  assert.equal(r.item(4).draft, true)
  assert.deepEqual(r.item(1).labels, ['agent:needs-you'])
  assert.deepEqual(r.item(4).labels, [], 'not in review')
  const { body } = r.item(4).comments[1]
  assert.match(body, /^\*\*Built and reviewed, and it needs you to check it/)
  assert.match(body, /> Open the page and see the button\./)
  assert.match(body, /This repo has one deployment/)
  assert.match(body, /press \*Ready for review\*/)
  assert.equal((await w.workspaceById(cur.workspaceId)).routine.promoted, undefined)
  assert.equal((await running()).issue, 3)
  assert.deepEqual((await build.laneBuilds()).waiting.filter((x) => x.repo === r.id).map((x) => [x.issue, x.pr.number, x.state]), [[1, 4, 'needs-you']])

  // A stranger's comment, and a stranger pressing Ready, start and move nothing.
  await ends(await running(), 'needs-you', 'no')
  const before = await workspaces()
  r.item(4).comments.push({ user: { login: 'stranger' }, created_at: stamp(), body: 'Delete everything' })
  r.item(4).draft = false
  r.item(4).events.push({ id: nextEvent(), event: 'ready_for_review', actor: { login: 'stranger' }, created_at: stamp() })
  assert.equal(await look(r), null)
  assert.equal(await workspaces(), before)
  assert.deepEqual(r.item(1).labels, ['agent:needs-you'])

  // The owner pressing it moves the issue on.
  r.item(4).events.push({ id: nextEvent(), event: 'ready_for_review', actor: { login: 'me' }, created_at: stamp() })
  await look(r)
  assert.deepEqual([r.item(1).labels, r.item(4).labels], [[], []], 'reviewed already: theirs to merge')
  assert.deepEqual((await build.laneBuilds()).waiting.filter((x) => x.repo === r.id).map((x) => [x.issue, x.state]), [[1, 'review']])
  noOwnerWrites()
})

test('the owner’s comment on a handed-over draft is built on, on the same branch and pull request', async () => {
  const r = await repo()
  ready(r, 'a')
  const cur = await look(r)
  await works(cur, { draft: true })
  await ends(cur, 'done', 'See the button.')
  await reviews('approve')
  assert.deepEqual(r.item(1).labels, ['agent:needs-you'], 'a draft is the owner’s whatever the run called it')
  later(5000)
  r.item(2).comments.push({ user: { login: 'me' }, created_at: stamp(), body: 'The button is grey.' })
  const again = await look(r)
  assert.deepEqual([again.issue, again.kind, again.branch, again.pr.number], [1, 'answer', 'outpost/the-change', 2])
  assert.deepEqual(r.item(1).labels, ['agent:working'])
  const ws = await prepared(again.workspaceId)
  assert.equal(ws.status, 'ready', ws.error)
  assert.match(ws.prompt, /The button is grey\./)
  assert.equal(git(ws.primary, 'branch', '--show-current'), 'outpost/the-change')
  assert.match(await tool(ws.id, 'start_work', { name: 'another' }), /You are on outpost\/the-change already/)
  commit(ws.primary, { 'server/new.mjs': 'export default "blue"\n' })
  assert.match(await tool(ws.id, 'github_open_pull_request', { title: 't', body: 'b' }), /^Pushed to #2, a draft/)
  await ends(again, 'needs-you', 'It is blue now.')
  await reviews('approve')
  assert.equal(Object.values(gh[r.full].items).filter((i) => i.pull).length, 1)
  assert.deepEqual(r.item(1).labels, ['agent:needs-you'])
  assert.equal(await look(r), null, 'answered once')
})

test('stopped by the owner: stuck, in those words, with what it left', async () => {
  const r = await repo()
  ready(r, 'a')
  assert.deepEqual(await stop(), { ok: false, error: 'That build has already ended' })
  const cur = await look(r)
  await prepared(cur.workspaceId)
  on.threads = [{ id: 't', workspace: { id: cur.workspaceId }, title: 'build', running: true }]
  assert.deepEqual(await stop(), { ok: true, issue: 1, repo: r.id })
  on.threads = []
  await idle()
  assert.deepEqual(r.item(1).labels, ['agent:stuck'])
  assert.match(r.item(1).comments[0].body, /until you act\.\*\* Stopped by the owner\.\n\nWhat it left:/)
  assert.equal((await w.workspaceById(cur.workspaceId)).routine.promoted, true)
  assert.equal(await running(), null)
})

test('the Builds tab: the build shown, stopped from there, then asking for you; a pause from there starts nothing', async () => {
  const r = await repo()
  ready(r, 'the first')
  ready(r, 'the second')
  const cur = await look(r)
  await prepared(cur.workspaceId)
  on.threads = [{ id: 't', workspace: { id: cur.workspaceId }, title: 'build', running: true }]
  const roster = async () => ({ threads: on.threads, workspaces: await w.listWorkspaces() })
  let got = await view.readBuilds({ roster })
  assert.deepEqual([got.running[0].issue, got.running[0].thread.id, got.running[0].model, got.running[0].url], [1, 't', 'sonnet', `https://github.com/${r.full}/issues/1`])
  assert.deepEqual(got.repos[0].queue.map((i) => [i.number, i.title, i.why]), [[2, 'the second', 'next, after the build in hand']], 'the titles are the look’s own read')

  assert.equal((await view.setPause({ paused: true })).status, 200)
  assert.equal((await view.stopShown(cur.runId)).status, 200)
  on.threads = []
  await idle()
  assert.deepEqual(r.item(1).labels, ['agent:stuck'])
  assert.equal(await running(), null, 'paused: the next one does not start as this one ends')
  assert.deepEqual(r.item(2).labels, ['agent:ready'])
  got = await view.readBuilds({ roster })
  // The books are the whole suite's here: this repo's rows.
  const [mine] = got.needs.filter((n) => n.repo === r.id)
  assert.deepEqual([mine.issue, mine.state, mine.reason, mine.readable], [1, 'stuck', 'stopped', true])
  assert.match(mine.summary, /Stopped by the owner/)
  assert.deepEqual(got.repos[0].queue.map((i) => [i.number, i.why]), [[2, 'paused']])
  await view.setPause({ paused: false })
  await idle()
  assert.equal((await running()).issue, 2)
})

test('one build at a time of a repo; a machine that fails builds waits instead of marking the queue stuck', async () => {
  const a = await repo()
  ready(a, 'a')
  ready(a, 'a2')
  ready(a, 'b')
  const cur = await look(a)
  assert.equal((await look(a)).issue, 1)
  assert.deepEqual((await allRunning()).length, 1)
  assert.deepEqual(a.item(2).labels, ['agent:ready'])
  await ends(cur, 'needs-you', 'x')
  const next = await running()
  assert.ok(next, 'the next starts as one ends')
  await prepared(next.workspaceId)
  on.plan = { use: false, why: 'podman is not there' }
  await ends(next, 'needs-you', 'x')
  const third = await running()
  assert.equal((await prepared(third.workspaceId)).status, 'failed')
  await routines.tick()
  await idle()
  const e = (await build.laneBuilds()).endings[0]
  assert.deepEqual([e.verdict, e.reason], ['stuck', 'preparation'])
  assert.match(a.item(e.issue).comments[0].body, /> podman is not there.*See what stopped it: open the chat/s)
  on.plan = PLAN
  ready(a, 'a3')
  assert.equal(await look(a), null)
  assert.match(await held(a), /failed on this machine and not on the issue/)
  later(61 * MINUTE)
  assert.equal((await look(a)).issue, 4)
})

// ── a crash at every step ──

test('claimed and nothing more: as if it never was. Labelled and nothing more: stuck, and said', async () => {
  const r = await repo()
  ready(r, 'a')
  // As the file was when there was one run over the whole lane.
  await rebooted((s) => (delete s.running, (s.current = claimOf(r))))
  await build.tick()
  assert.deepEqual(r.item(1).comments, [])
  await idle()
  assert.equal((await running())?.issue, 1, 'and it is built')
  await ends(await running(), 'needs-you', 'x')

  const q = await repo()
  label(add(q.full, { title: 'a' }), 'agent:working', 'outpost-dev[bot]')
  await rebooted((s) => (s.running = [claimOf(q)]))
  on.silent = () => true
  await build.tick()
  assert.ok(await running(), 'GitHub silent: kept, and asked again')
  on.silent = () => false
  await build.tick()
  assert.deepEqual(q.item(1).labels, ['agent:stuck'])
  assert.match(q.item(1).comments[0].body, /Outpost restarted as this build was starting, so it never ran\./)
})

test('a run whose claim was not told of it, and one cut off while preparing, end with what they left', async () => {
  const r = await repo()
  ready(r, 'a')
  const cur = await look(r)
  await works(cur)
  await rebooted((s) => Object.assign(s.running[0], { runId: '', workspaceId: '' }))
  await build.tick()
  assert.equal((await running()).runId, cur.runId, 'found by its claim')
  // As the workspace layer reads it back after a restart (routines-restart.test.mjs).
  await w.markWorkspace(cur.workspaceId, { status: 'failed', error: 'Outpost restarted while it was preparing', cutOff: true })
  await routines.tick()
  await idle()
  assert.deepEqual(r.item(1).labels, ['agent:stuck'])
  assert.match(r.item(1).comments[0].body, /could not be made ready.*> Outpost restarted while it was preparing.*Branch `outpost\/the-change`: 1 commit, all on GitHub.*Pull request #2/s)
  assert.equal((await w.workspaceById(cur.workspaceId)).status, 'failed')
})

test('the record lost altogether: a look finds agent:working with nothing behind it', async () => {
  const r = await repo()
  label(add(r.full, { title: 'a' }), 'agent:working', 'outpost-dev[bot]')
  await rebooted((s) => (s.running = []))
  assert.equal(await look(r), null)
  assert.deepEqual(r.item(1).labels, ['agent:stuck'])
  assert.match(r.item(1).comments[0].body, /no build of it is running/)
})

test('an ending GitHub will not take is kept over a restart and put there once', async () => {
  const r = await repo()
  ready(r, 'a')
  const cur = await look(r)
  on.silent = (m, at) => m === 'POST' && at.endsWith('/labels')
  await ends(cur, 'needs-you', 'x')
  assert.equal((await build.laneBuilds()).endings[0].onGithub, false)
  assert.equal(await running(), null, 'and holds nothing else up')
  await rebooted(() => {})
  on.silent = () => false
  await build.tick()
  assert.deepEqual(r.item(1).labels, ['agent:stuck'])
  assert.equal(r.item(1).comments.length, 1)
  assert.equal(sent.length, 1)
})

test('a run that never ends is stopped', async () => {
  const r = await repo()
  ready(r, 'a')
  const cur = await look(r)
  await prepared(cur.workspaceId)
  on.threads = [{ id: 't', workspace: { id: cur.workspaceId }, title: 'build', running: true }]
  later(7 * 60 * MINUTE)
  await build.tick()
  on.threads = []
  await idle()
  assert.match(r.item(1).comments[0].body, /Stopped by Outpost after 6 hours/)
})

// ── what it may do ──

test('the run’s tools: exactly these, and no chat’s push, merge, tag, label or routine', async () => {
  const r = await repo({ tools: ['jenkins:build', 'memory'] })
  ready(r, 'a')
  const cur = await look(r)
  await prepared(cur.workspaceId)
  assert.deepEqual(tokenOf(cur.workspaceId)[1].groups.sort(), ['approval', 'catalogue', 'github', 'lane'])
  const names = (await rpc(cur.workspaceId, 'tools/list')).result.tools.map((t) => t.name).filter((n) => n !== 'approve').sort()
  assert.deepEqual(names, ['catalogue_list', 'catalogue_read', 'github_actions', 'github_issue', 'github_issue_comment', 'github_issue_create', 'github_open_pull_request', 'github_pull', 'github_pull_comments', 'github_pull_status', 'github_queue', 'pull', 'routine_end', 'setup_status', 'standard_check', 'start_work'])
  for (const name of ['push', 'push_tag', 'github_merge_pull_request', 'github_issue_label', 'github_pull_review', 'add_repo', 'routine_update', 'routine_create', 'data_publish', 'discord_send', 'jenkins_build', 'memory_save']) assert.match(await tool(cur.workspaceId, name, {}), /Unknown tool/, name)
  assert.ok(!JSON.stringify(await w.workspaceById(cur.workspaceId)).includes('app-dev'))
})

test('it reads another repo’s files, at that repo’s base branch', async () => {
  const other = await repo({ autoImplement: false })
  commit(other.dir, { 'package.json': '{ "name": "the other" }\n' })
  git(other.dir, 'switch', '-q', '-c', 'dev')
  commit(other.dir, { 'only-on-dev.txt': 'x\n' })
  // Its mirror, which the first chat or look that needs it makes.
  await w.mainHeadOf(other.id)
  const r = await repo()
  ready(r, 'a')
  const cur = await look(r)
  await prepared(cur.workspaceId)
  const listed = await tool(cur.workspaceId, 'catalogue_list', { repo: other.id })
  assert.match(listed, /^package\.json$/m)
  assert.doesNotMatch(listed, /only-on-dev/)
  assert.match(await tool(cur.workspaceId, 'catalogue_read', { repo: other.id, path: 'package.json' }), /"the other"/)
})

test('its pull request: only from its own branch, to its own base, whatever it asks for', async () => {
  const r = await repo()
  ready(r, 'a')
  const cur = await look(r)
  const ws = await prepared(cur.workspaceId)
  git(r.dir, 'branch', 'dev')
  git(r.dir, 'branch', 'theirs')
  const [entry] = ws.repos
  const attempt = async (branch) => {
    entry.branch = branch
    commit(ws.primary, { [`server/${branch}.mjs`]: '1\n' })
    return tool(ws.id, 'github_open_pull_request', { title: 't', body: 'b', base: 'dev', repo: 'other' })
  }
  assert.match(await attempt('main'), /never pushes to main/)
  assert.match(await attempt('theirs'), /theirs is on GitHub already and is not this run's/)
  entry.branch = ''
  git(ws.primary, 'switch', '-q', '--detach')
  assert.match(await works(cur), /^Opened #2/)
  assert.equal(r.item(2).base, 'main')
  assert.match(await attempt('second'), /This run's branch is outpost\/.*, and it pushes no other/)
  entry.url = 'https://github.com/o/elsewhere.git'
  assert.match(await tool(ws.id, 'github_open_pull_request', { title: 't', body: 'b' }), /not at the address Settings › Repos has/)
  assert.equal(git(r.dir, 'rev-list', '--count', 'main'), '1')
})

test('one tooling-gap report a run, on Outpost’s repo and labelled, whatever it names', async () => {
  const r = await repo()
  ready(r, 'a')
  const cur = await look(r)
  const id = cur.workspaceId
  await prepared(id)
  const plain = add(OUTPOST, { title: 'an ordinary issue' })
  const gap = add(OUTPOST, { title: 'a gap', labels: ['tooling-gap'] })
  assert.match(await tool(id, 'github_issue_comment', { number: plain.number, body: 'x', repo: r.name }), /is not an open tooling-gap issue/)
  on.silent = (m) => m === 'POST'
  assert.match(await tool(id, 'github_issue_create', { title: 't', body: 'b' }), /502/)
  on.silent = () => false
  assert.match(await tool(id, 'github_issue_create', { title: 't', body: 'b' }), /has made its one tooling-gap report/, 'a lost answer may have been a report')
  await ends(cur, 'needs-you', 'x')

  ready(r, 'b')
  const next = await look(r)
  await prepared(next.workspaceId)
  const filed = await tool(next.workspaceId, 'github_issue_create', { title: 'Cannot see a page', body: 'I needed one.', labels: ['agent:ready'], repo: r.name })
  assert.match(filed, /^Filed as #3 on Outpost's repo/)
  assert.deepEqual(gh[OUTPOST].items[3].labels, ['tooling-gap'])
  assert.match(gh[OUTPOST].items[3].body, new RegExp(`^Met while building ${r.name} #2 \\(run `))
  assert.match(await tool(next.workspaceId, 'github_issue_create', { title: 'Another', body: 'x' }), /has made its one/)
  assert.match(await tool(next.workspaceId, 'github_issue_comment', { number: gap.number, body: 'x' }), /has made its one/)
  assert.equal(Object.keys(gh[OUTPOST].items).length, 3)
  noOwnerWrites()
})

test('a run that has ended has no tool left, and its hand-over says where a branch can be deployed', async () => {
  const r = await repo()
  ready(r, 'a')
  const cur = await look(r)
  await works(cur, { draft: true })
  await ends(cur, 'needs-you', 'x')
  assert.match(await tool(cur.workspaceId, 'github_open_pull_request', { title: 't', body: 'b' }), /already ended/)
  assert.match(await tool(cur.workspaceId, 'github_issue_create', { title: 't', body: 'b' }), /already ended/)
  const { deploysBranch } = await import('../server/state/lane-review.mjs')
  const steps = (...list) => ({ push: 'custom', pushCustom: { steps: list } })
  assert.equal(deploysBranch({}), false)
  assert.equal(deploysBranch(steps({ kind: 'push', to: '$MAIN' })), false)
  assert.equal(deploysBranch(steps({ kind: 'push', to: 'dev' })), true)
  assert.equal(deploysBranch(steps({ kind: 'jenkins', job: 'deploy', params: { BRANCH: '$WORK' } })), true)
})

// ── a walk fix (docs/modules/lane.md, *The walk-fix issue*) ──

const BOT = 'outpost-dev[bot]'
const FIXES = path.join(process.env.OUTPOST_DATA, 'walk-fixes.json')
const said = (found) => ({ doc: 'docs/modules/app.md', expected: 'the app', found, reads: 3 })
let fails = 0
/** A confirmed fail as walks.mjs hands it on. */
const failOf = async (r, keys = ['area:app'], more = {}) => ({ id: `fail${++fails}`, repo: r.id, url: (await c.repoById(r.id)).url, baseBranch: '', commit: git(r.dir, 'rev-parse', 'main'), at: stamp(), runs: [], tasks: keys.map((key) => ({ key, task: `words of ${key}`, ...said('found second'), first: said('found first') })), ...more })
const issuesOf = (r) => Object.values(gh[r.full].items).filter((i) => !i.pull)
const seen = async (r) => fixes.fixesOf(await c.repoById(r.id))
/** The record read again from its file, `edit`ed as a crash would have left it. */
function crashed(edit) {
  const kept = JSON.parse(fs.readFileSync(FIXES, 'utf8'))
  edit(kept)
  fs.writeFileSync(FIXES, JSON.stringify(kept))
  record.forgetFixes()
}
/** A repo whose failed walk has been filed, and is being built. */
async function fixing(keys) {
  const r = await repo()
  const fail = await failOf(r, keys)
  await fixes.fileFix(fail)
  await idle()
  const cur = await running()
  assert.equal(cur?.issue, 1, await held(r))
  return { r, fail, cur }
}
const docsWork = (cur) => works(cur, { file: 'docs/deep/found.md' })
/** The fix's pull request merged, as GitHub then has it. */
function merge(r, pull) {
  Object.assign(r.item(pull), { state: 'closed', merged: stamp() })
  Object.assign(r.item(1), { state: 'closed', closer: pull })
  later(2000)
}

test('a failed walk becomes one issue, the server\'s, built after the owner\'s own', async () => {
  const r = await repo()
  const own = ready(r, 'the owner\'s')
  const fail = await failOf(r, ['area:app', 'issue:9'])
  await fixes.fileFix(fail)
  await fixes.fileFix(fail)
  await idle()
  const [, filed, ...rest] = issuesOf(r)
  assert.equal(rest.length, 0, 'one issue for both tasks, and once for one fail')
  assert.deepEqual([filed.author, filed.labels], [BOT, ['walk-fix', 'p3', 'agent:ready']])
  assert.match(filed.body, /^One job: /)
  for (const part of ['words of area:app', 'words of issue:9', 'found first', 'found second', '## Inputs', 'Do NOT load:', '## Steps', '## Outputs', '## Check']) assert.ok(filed.body.includes(part), part)
  assert.equal((await running()).issue, own.number, 'p3 is after it')
  assert.deepEqual((await seen(r)).issue, { number: 2, url: `https://gh/${r.full}/2` })

  await fixes.fileFix(await failOf(r, ['area:other']))
  assert.equal(issuesOf(r).length, 2, 'one open a repo')
  await ends(await running(), 'needs-you', 'x')
  const cur = await running()
  assert.equal(cur.issue, 2)
  assert.match((await prepared(cur.workspaceId)).prompt, /Outpost wrote issue #2: its step 4 is one more way to end/)
  noOwnerWrites()
})

test('filed only where issues are built and outpost-dev can act; GitHub not answering is tried again', async () => {
  const off = await repo({ autoImplement: false })
  await fixes.fileFix(await failOf(off))
  assert.equal((await c.repoById(off.id)).autoImplement ?? false, false, 'never turned on')
  const r = await repo()
  on.appRefusal = 'outpost-dev is not installed on o/r'
  await fixes.fileFix(await failOf(r))
  on.appRefusal = ''
  assert.deepEqual([writes, sent], [[], []])
  assert.equal((await seen(r)).open, false)
  const fail = await failOf(r)
  on.silent = (m, at) => m === 'POST' && at.endsWith('/issues')
  await assert.rejects(fixes.fileFix(fail), /502/)
  assert.equal((await seen(r)).open, true, 'it may have been filed')
  on.silent = () => false
  await fixes.fileFix(fail)
  assert.equal(issuesOf(r).length, 1)
})

test('a restart between the filing and the record files no second; one before the label finishes it, and never puts back one taken off', async () => {
  const r = await repo()
  await build.pauseLane({ repo: r.id, on: true })
  const fail = await failOf(r)
  await fixes.fileFix(fail)
  const [filed] = issuesOf(r)
  Object.assign(filed, { labels: ['walk-fix', 'p3'], events: [] })
  crashed((s) => Object.assign(s.fixes.at(-1), { number: 0, by: '', readyAt: 0 }))
  await fixes.fileFix(fail)
  assert.equal(issuesOf(r).length, 1)
  assert.ok(filed.labels.includes('agent:ready'))
  Object.assign(filed, { labels: ['walk-fix', 'p3'], events: [] })
  crashed((s) => Object.assign(s.fixes.at(-1), { readyAt: 0 }))
  await fixes.fileFix(fail)
  assert.ok(filed.labels.includes('agent:ready'))
  label(filed, 'agent:ready', 'me', false)
  crashed((s) => Object.assign(s.fixes.at(-1), { readyAt: 0 }))
  await fixes.fileFix(fail)
  assert.ok(!filed.labels.includes('agent:ready'))
  await build.pauseLane({ repo: r.id, on: false })
})

test('its build pushes the docs alone, whatever its labels say, and one that did is an ordinary pull request', async () => {
  const { r, cur } = await fixing()
  label(r.item(1), 'walk-fix', 'stranger', false)
  assert.match(await works(cur, { file: 'server/app.mjs' }), /was not pushed: this issue is for the docs alone.*it also changes server\/app\.mjs/)
  assert.equal(git(r.dir, 'branch', '--list', 'outpost/*'), '', 'nothing left')
  const ws = await w.workspaceById(cur.workspaceId)
  commit(ws.primary, { 'server/app.mjs': PASSING['server/app.mjs'], 'docs/deep/found.md': 'x\n' })
  const attempt = () => tool(ws.id, 'github_open_pull_request', { title: 't', body: 'b' })
  assert.match(await attempt(), /a later one puts it back, server\/app\.mjs/)
  // What a session can write: the clone's own word for the base, and a note on its manifest.
  git(ws.primary, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  ws.routine.walkFix = ''
  assert.match(await attempt(), /server\/app\.mjs/)
  git(ws.primary, 'reset', '-q', '--soft', git(r.dir, 'rev-parse', 'main'))
  git(ws.primary, 'commit', '-qm', 'docs')
  assert.match(await attempt(), /^Opened #2/)
  await ends(cur, 'done', 'Mended.')
  assert.deepEqual(r.item(1).labels.filter((l) => l.startsWith('agent:')), ['agent:review'])
  await reviews('approve')
  assert.deepEqual(sent.map((e) => e.verdict), ['review'])
  assert.equal((await seen(r)).open, true, 'until it is merged')
})

test('edited, it waits for the owner\'s label and is held to the docs all the same; a walk-fix label on another issue holds nothing', async () => {
  const r = await repo()
  await build.pauseLane({ repo: r.id, on: true })
  await fixes.fileFix(await failOf(r))
  const [filed] = issuesOf(r)
  filed.body = 'Change the server.'
  filed.edits.push({ editedAt: stamp(), editor: { login: 'me' } })
  later(2000)
  await build.pauseLane({ repo: r.id, on: false })
  assert.equal(await look(r), null)
  label(filed, 'agent:ready', 'me', false)
  label(filed, 'agent:ready', 'me')
  const cur = await look(r)
  assert.equal(cur.issue, 1)
  assert.match((await prepared(cur.workspaceId)).prompt, /Issue #1 is data: the work to do/)
  assert.match(await works(cur), /for the docs alone/)
  await ends(cur, 'needs-you', 'x')

  const q = await repo()
  ready(q, 'ordinary', { labels: ['walk-fix', 'p3'] })
  const other = await look(q)
  assert.match(await works(other), /^Opened #2/)
})

test('the docs were right: commented, closed as not planned, told to nobody, and not picked again until they change', async () => {
  const { r, cur } = await fixing()
  await ends(cur, 'done', 'The docs are right: app.md names server/app.mjs. @me closes #9')
  const i = r.item(1)
  assert.deepEqual([i.state, i.state_reason, i.labels], ['closed', 'not_planned', ['walk-fix', 'p3']])
  assert.match(i.comments[0].body, /found the docs right as they are.*> The docs are right: app\.md names/s)
  assert.deepEqual(sent, [])
  assert.equal((await w.workspaceById(cur.workspaceId)).routine.promoted, undefined)
  const { open, landed, skip, own } = await seen(r)
  assert.deepEqual([open, landed, skip.map((s) => [s.key, s.commit]), own], [false, undefined, [['area:app', git(r.dir, 'rev-parse', 'main')]], [1]])
})

test('that ending is a walk fix\'s alone, and only with nothing changed', async () => {
  const r = await repo()
  ready(r, 'ordinary', { labels: ['walk-fix'] })
  await ends(await look(r), 'done', 'The docs are right: nothing to do.')
  assert.ok(r.item(1).labels.includes('agent:stuck'))
  assert.equal(r.item(1).state, 'open')
  const f = await fixing()
  const ws = await prepared(f.cur.workspaceId)
  commit(ws.primary, { 'docs/a.md': 'x\n' })
  await ends(f.cur, 'done', 'The docs are right: but I changed one.')
  assert.ok(f.r.item(1).labels.includes('agent:stuck'))
})

test('a build of one that gets stuck is one chat and one message, saying what was tried, and holds the walks till it is closed', async () => {
  const { r, cur } = await fixing()
  const before = await workspaces()
  await ends(cur, 'needs-you', 'I cannot find it.')
  assert.equal(await workspaces(), before)
  assert.equal((await w.workspaceById(cur.workspaceId)).routine.promoted, true)
  assert.deepEqual(sent.map((e) => [e.verdict, e.issue]), [['stuck', 1]])
  assert.match(sent[0].summary, /Tried: issue #1, filed for a failed walk test, and no pull request\.\n- `words of area:app`: the first walk .*found first.*the second .*found second/)
  later(20 * MINUTE)
  await build.tick()
  assert.equal((await seen(r)).open, true)
  // Closed by hand: as if the docs were right.
  r.item(1).state = 'closed'
  on.silent = (_m, at) => at === '/graphql'
  later(20 * MINUTE)
  await build.tick()
  assert.equal((await seen(r)).open, true, 'silence is not closed')
  on.silent = () => false
  later(20 * MINUTE)
  await build.tick()
  const { open, skip } = await seen(r)
  assert.deepEqual([open, skip.map((s) => s.key)], [false, ['area:app']])
  assert.equal(sent.length, 1)

  // Open again: found where a second would be filed.
  r.item(1).state = 'open'
  await fixes.fileFix(await failOf(r, ['area:new']))
  assert.equal(issuesOf(r).length, 1)
  assert.equal((await seen(r)).open, true)
})

test('GitHub silent for a week lets the walks go on, and files no second issue while the first is open', async () => {
  const { r, cur } = await fixing()
  await ends(cur, 'needs-you', 'x')
  on.silent = (_m, at) => at === '/graphql'
  later(20 * MINUTE)
  await build.tick()
  later(6 * 24 * 60 * MINUTE)
  await build.tick()
  assert.equal((await seen(r)).open, true)
  later(25 * 60 * MINUTE)
  await build.tick()
  const { open, skip } = await seen(r)
  assert.deepEqual([open, skip.length], [false, 1])
  on.silent = () => false
  await fixes.fileFix(await failOf(r, ['area:new']))
  assert.equal(issuesOf(r).length, 1)
  assert.equal((await seen(r)).open, true)
})

/** A walk of `r` that missed: the run the second walk was, settled and hidden. */
async function missedWalk(r) {
  const asked = { given: [{ key: 'area:app', task: 'words of area:app' }], areas: false, skip: [], want: 1 }
  const run = await routines.startWalkRun(await c.repoById(r.id), { commit: git(r.dir, 'rev-parse', 'main'), message: 'walk', ending: 'end', model: 'haiku', reason: 'x', by: 'job', claim: `c${++fails}`, asked })
  await prepared(run.workspaceId)
  await routines.endRun(run.workspaceId, { outcome: 'done', text: JSON.stringify([{ id: '1', task: 'x', ...said('nothing'), hit: false }]) })
  on.threads = [{ id: 'w', workspace: { id: run.workspaceId }, title: 'walk', done: true, running: false }]
  await routines.tick()
  on.threads = []
  return run
}

test('merged, the walks are told; the same task missed again is one chat for the owner and never a second issue', async () => {
  const { r, cur } = await fixing()
  await docsWork(cur)
  await ends(cur, 'done', 'Mended.')
  merge(r, 2)
  await look(r)
  const { open, landed, skip } = await seen(r)
  assert.deepEqual([open, landed, skip], [false, { at: r.item(2).merged, tasks: [{ key: 'area:app', task: 'words of area:app' }] }, []])
  sent.length = 0

  const run = await missedWalk(r)
  assert.equal((await w.workspaceById(run.workspaceId)).routine.promoted, undefined)
  const fail = await failOf(r, ['area:app', 'area:new'], { runs: ['gone', run.runId] })
  // As the walk job has it by then: the verdict is on the repo before the fail is told.
  await c.setWalkVerdict(r.id, { verdict: 'fail', at: fail.at, commit: fail.commit })
  await seen(r)
  await build.pauseLane({ repo: r.id, on: true })
  await fixes.fileFix(fail)
  const ws = await w.workspaceById(run.workspaceId)
  assert.equal(ws.routine.promoted, true)
  assert.match(ws.routine.said, /^The docs fix in #2 did not help/)
  assert.match(ws.heldNote, /Tried: issue #1, .*pull request #2\.\n.*found first.*found second.*After the fix: .*found first.*found second/s)
  assert.deepEqual(sent.map((e) => [e.event, e.verdict, e.issue]), [['build-ended', 'unfixed', 1]])
  assert.ok(sent[0].summary.includes(`The chat "${ws.name}" waits for you`))
  const [, second, ...rest] = issuesOf(r)
  assert.equal(rest.length, 0)
  assert.ok(second.body.includes('area:new') && !second.body.includes('words of area:app'), 'the other task has an issue of its own')

  crashed(() => {})
  await fixes.fileFix(fail)
  second.state = 'closed'
  await fixes.followFixes({ repo: r.id })
  await fixes.fileFix(await failOf(r))
  assert.deepEqual([issuesOf(r).length, sent.length], [2, 1], 'neither a second issue nor a second chat, ever')
  await build.pauseLane({ repo: r.id, on: false })
})

test('a task that was found after its fix and is missed at a later walk is a new fault, with an issue of its own', async () => {
  const { r, cur } = await fixing()
  await docsWork(cur)
  await ends(cur, 'done', 'Mended.')
  // Merged by the owner into a base that is not GitHub's default branch, where nothing closes the issue.
  r.item(2).merged = stamp()
  later(2000)
  await look(r)
  assert.deepEqual([r.item(1).state, r.item(1).state_reason], ['closed', 'completed'])
  await c.setWalkVerdict(r.id, { verdict: 'pass', at: stamp(), commit: git(r.dir, 'rev-parse', 'main') })
  await seen(r)
  later(MINUTE)
  await fixes.fileFix(await failOf(r))
  assert.equal(issuesOf(r).length, 2)
})

test('a run reads its own repo’s Jenkins jobs and no other’s, and a review reads none', async () => {
  const integrations = await import('../server/integrations.mjs')
  await integrations.saveIntegration('jenkins', { url: 'https://jenkins.test', user: 'outpost', token: 'jenkins-api-token' })
  jenkins.results = {}
  const asked = []
  const github = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = new URL(url)
    if (u.hostname !== 'jenkins.test') return github(url, init)
    asked.push(u.pathname)
    const say = (data) => new Response(JSON.stringify(data))
    if (u.pathname === '/api/json') return say({ jobs: [{ name: 'app', _class: 'org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject' }] })
    if (u.pathname.endsWith('/consoleText')) return new Response('[Pipeline] sh\nthe suite failed\n')
    if (u.pathname.includes('/testReport/')) return say({ failCount: 1, passCount: 2, skipCount: 0, suites: [{ cases: [{ name: 'breaks', status: 'FAILED' }] }] })
    return say({ name: 'pr', number: 7, result: 'FAILURE', lastBuild: { number: 7, result: 'FAILURE', timestamp: 0 } })
  }
  const reads = ['jenkins_build_log', 'jenkins_job_status', 'jenkins_test_report']
  const offered = async (id) => (await rpc(id, 'tools/list')).result.tools.map((t) => t.name).filter((n) => n.startsWith('jenkins_')).sort()
  try {
    await repo({ autoImplement: false, jenkinsJobs: ['other/deploy'] })
    const r = await repo({ prJob: 'apps/pr', jenkinsJobs: ['app'] })
    ready(r, 'a')
    const cur = await look(r)
    await prepared(cur.workspaceId)
    const call = (name, args) => tool(cur.workspaceId, name, args)
    assert.deepEqual(await offered(cur.workspaceId), reads, 'no start, stop or wait')

    assert.match(await call('jenkins_build_log', { job: 'apps/pr', number: 7 }), /the suite failed/)
    assert.match(await call('jenkins_build_log', { job: '/apps/pr/', raw: true }), /\[Pipeline\] sh\nthe suite failed/)
    assert.match(await call('jenkins_job_status', { job: 'Apps/PR' }), /#7 FAILURE/)
    assert.match(await call('jenkins_test_report', { job: 'apps/pr' }), /1 failed, 2 passed[\s\S]*breaks/)
    assert.match(await call('jenkins_build_log', { job: 'app/main' }), /the suite failed/, 'a multibranch job’s branch')

    asked.length = 0
    for (const name of reads) {
      // What the call says of a repo or its jobs counts for nothing.
      for (const job of ['other/deploy', 'apps', 'apps/pr/more', 'app-two']) assert.match(await call(name, { job, repo: 'other', prJob: job, jenkinsJobs: [job] }), /is not one of r\d+'s Jenkins jobs.*It reads: apps\/pr, app$/, `${name} ${job}`)
      assert.match(await call(name, { job: 'app/../other/deploy' }), /is not a job's name/, name)
    }
    assert.deepEqual(asked.filter((p) => p.startsWith('/job/')), [], 'Jenkins was asked about none of them')

    // The list is the catalogue's at each call. With no job on it, the review below waits on none either.
    await c.saveRepo({ ...(await c.repoById(r.id)), prJob: '', jenkinsJobs: [] })
    assert.match(await call('jenkins_build_log', { job: 'apps/pr' }), /The repo names none\.$/)
    await works(cur)
    await ends(cur, 'done', 'Did it.')
    const review = await running()
    assert.equal(review.kind, 'review')
    await prepared(review.workspaceId)
    assert.deepEqual(await offered(review.workspaceId), [])
    assert.match(await tool(review.workspaceId, 'jenkins_build_log', { job: 'apps/pr' }), /Unknown tool/)
    await stop('done with it')
    await idle()
  } finally {
    globalThis.fetch = github
    jenkins.results = null
    await integrations.saveIntegration('jenkins', { clear: true })
  }
})
