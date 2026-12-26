/** The Builds tab's words (ui.md *Builds*): src/ui/builds.js, on a view as `GET /api/builds` answers it. */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { age, buildsHtml, chosenRepo, finishedAt, runningStatus, stageBars, stageWord, undrawable } from '../src/ui/builds.js'

const PR = { number: 8, url: 'https://github.com/o/app/pull/8' }
const URL = 'https://github.com/o/app/issues/7'

const running = (over = {}) => ({
  repo: 'app-id',
  name: 'app',
  issue: 7,
  title: 'Export as CSV',
  kind: 'build',
  startedAt: 1000,
  runId: 'run-1',
  workspaceId: 'ws-1',
  branch: 'outpost/export-as-csv',
  pr: null,
  stopping: false,
  preparing: false,
  model: 'claude-opus-4-8',
  thread: { id: 't1', running: true, activity: 'Running tests', lastActivityAt: Date.now() },
  ...over,
})

const need = (over = {}) => ({
  repo: 'app-id',
  name: 'app',
  issue: 3,
  title: 'Sign in by link',
  state: 'stuck',
  reason: 'stopped',
  summary: 'The tests need a database the container does not have.',
  at: Date.now(),
  url: URL,
  pr: PR,
  runId: 'run-3',
  workspaceId: 'ws-3',
  pending: false,
  known: true,
  readable: true,
  ...over,
})

const repo = (over = {}) => ({
  repo: 'app-id',
  name: 'app',
  paused: false,
  looking: false,
  lookedAt: new Date().toISOString(),
  queueAt: new Date().toISOString(),
  trouble: null,
  hold: null,
  queue: [],
  unchecked: 0,
  more: false,
  ...over,
})

const view = (over = {}) => ({ show: true, paused: { all: false, repos: [] }, running: [], needs: [], repos: [repo()], recent: [], ...over })

const queued = (number, over = {}) => ({ number, title: `q${number}`, priority: '', url: URL, why: 'next', ...over })
const finished = (over = {}) => ({ repo: 'app-id', name: 'app', issue: 1, title: 'Footer', verdict: 'review', outcome: 'merged', reason: '', startedAt: 1000, at: 61000, runId: 'run-0', workspaceId: '', pr: PR, url: URL, readable: true, ...over })
const site = (over = {}) => repo({ repo: 'site-id', name: 'site', ...over })

/** The list with `key`'s row open. */
const opened = (v, key, more = {}) => buildsHtml(v, { row: key, ...more })
/** What one chip holds. */
const chip = (html, id) => html.match(new RegExp(`data-repo="${id}" aria-pressed="\\w+">(.*?)</button>`))[1]
/** A chip's marks in the order drawn, each its words and its count. */
const marks = (html, id) => [...chip(html, id).matchAll(/aria-label="([^"]+)" title="[^"]+">.*?<\/i>(?:<span class="lb-n">(\d+)<\/span>)?<\/span>/g)].map((m) => (m[2] ? `${m[1]} (${m[2]})` : m[1]))

test('the order: what needs you, what is running, the stacks, up next, what finished', () => {
  const stacks = [{ repo: 'app-id', name: 'app', trunk: 'main', rows: [], compare: [] }]
  const html = buildsHtml(view({ running: [running()], needs: [need()], stacks, repos: [repo({ queue: [queued(9)] })], recent: [finished()] }))
  const at = ['Needs you · 1', '>Running<', 'Stack · app', 'Up next · 1', '>Finished<'].map((s) => html.indexOf(s))
  assert.ok(at.every((n) => n >= 0))
  assert.deepEqual(at, [...at].sort((a, b) => a - b))
  const quiet = buildsHtml(view())
  assert.doesNotMatch(quiet, /Needs you|Stack|>Finished</)
  assert.match(quiet, /Nothing is being built/)
})

test('a row is a button of two lines, one open at a time and none at first', () => {
  const v = view({ running: [running({ stage: 'building' })], needs: [need()] })
  const shut = buildsHtml(v)
  assert.equal(shut.match(/aria-expanded="false"/g).length, 3)
  assert.doesNotMatch(shut, /lb-open/)
  assert.match(shut, /<span class="lb-title">#7 Export as CSV<\/span><span class="lb-side"><span data-since="1000"><\/span><\/span>/)
  assert.match(shut, /<span class="lb-tag">app<\/span><span class="lb-words">Building<\/span><span class="lb-bars" aria-hidden="true">/)
  assert.match(shut, /<span class="lb-words">Stuck<\/span><\/span><\/button>/)
  assert.match(shut, /class="lb-item needs"/)
  const open = opened(v, 'needs:app-id#3')
  assert.equal(open.match(/lb-open/g).length, 1)
  assert.match(open, /data-key="needs:app-id#3" aria-expanded="true"/)
})

test('the five bars: past, current and to come, none for a stage that is unknown or none, and the words say it', () => {
  const bars = (stage) => [...stageBars(stage).matchAll(/<i(?: class="(\w+)")?><\/i>/g)].map((m) => m[1] || '-').join(' ')
  assert.equal(bars('building'), 'now - - - -')
  assert.equal(bars('waiting for CI'), 'past now - - -')
  assert.equal(bars('review 2 of 3'), 'past past now - -')
  assert.equal(bars('fixing'), 'past past past now -')
  assert.equal(bars('waiting for you'), 'past past past past now')
  for (const none of ['unknown', '', undefined]) assert.equal(stageBars(none), '')
  assert.equal(stageWord('review 2 of 3'), 'Review 2 of 3')
  assert.equal(stageWord('unknown'), 'Stage not known')
  assert.match(buildsHtml(view({ running: [running({ stage: 'unknown' })] })), /lb-words">Stage not known</)
  assert.match(buildsHtml(view({ needs: [need({ state: 'review', stage: 'unknown' })] })), /lb-words">For you to merge · stage not known</)
})

test('the open running row: the model, the tokens, the session’s status, the branch, Watch, Stop, and the pull request once there is one', () => {
  const open = (over) => opened(view({ running: [running(over)] }), 'running:app-id#7')
  const html = open({ stage: 'building', tokens: 1234567 })
  assert.match(html, /running <span data-since="1000"><\/span> · Opus 4\.8 · 1\.2M tokens</)
  assert.match(html, /Working · Running tests/)
  assert.match(html, /outpost\/export-as-csv/)
  assert.match(html, /data-act="read" data-run="run-1">Watch</)
  assert.match(html, /data-act="stop" data-run="run-1">Stop</)
  assert.doesNotMatch(html, /PR #/)
  assert.doesNotMatch(open({ tokens: 0 }), /tokens/)
  assert.match(open({ pr: PR }), />PR #8</)
  assert.match(open({ kind: 'carry', on: 4 }), /resolving a conflict with what it stands on/)
  assert.match(open({ kind: 'carry' }), /resolving a conflict with the branch it goes into/)
  assert.match(buildsHtml(view({ running: [running()] }), { watching: 'run-1' }), /class="lb-item" aria-current="true"/)
})

test('Take over is beside Stop, and both wait while either is under way or there is nothing left to do', () => {
  const card = (over, more) => opened(view({ running: [running(over)] }), 'running:app-id#7', more)
  assert.match(card(), /data-act="take" data-run="run-1">Take over<[\s\S]*data-act="stop" data-run="run-1">Stop</)
  assert.match(card({ preparing: true }), /data-act="take" data-run="run-1" disabled>Take over<[\s\S]*data-act="stop" data-run="run-1">Stop</)
  assert.match(card({ stopping: true }), /data-act="take" data-run="run-1" disabled>Take over<[\s\S]*data-act="stop" data-run="run-1" disabled>Stopping…</)
  assert.match(card({ taking: true }), /data-act="take" data-run="run-1" disabled>Taking over…<[\s\S]*data-act="stop" data-run="run-1" disabled>Stop</)
  assert.match(card({}, { busy: new Set(['take run-1']) }), /data-act="take" data-run="run-1" disabled>Taking over…</)
  assert.match(card({ ended: true }), /data-act="take" data-run="run-1" disabled>[\s\S]*data-act="stop" data-run="run-1" disabled>/)
  assert.equal(runningStatus(running({ taking: true })).word, 'Taking over…')
  assert.equal(runningStatus(running({ ended: true })).word, 'The run has ended')
})

test('a row for each run, and one that a limit stopped says when it goes on without being opened', () => {
  const two = [running(), running({ repo: 'site-id', name: 'site', runId: 'run-2' })]
  const busy = new Set(['stop run-2'])
  assert.match(opened(view({ running: two }), 'running:site-id#7', { busy }), /data-act="stop" data-run="run-2" disabled>Stopping…</)
  assert.equal(buildsHtml(view({ running: two })).match(/data-key="running:/g).length, 2)
  const thread = { id: 't1', stalled: true, failure: { class: 'transient', label: 'Rate limited' }, retry: { nextAt: 1000 + 130 * 60000 } }
  assert.deepEqual(runningStatus(running({ thread }), 1000).word, 'Rate limited · goes on by itself in 2h 10m')
  const later = { ...thread, retry: { nextAt: Date.now() + 130 * 60000 } }
  assert.match(buildsHtml(view({ running: [running({ stage: 'building', thread: later })] })), /lb-words">Building · Rate limited · goes on by itself in 2h/)
  assert.match(buildsHtml(view({ running: [running({ stage: 'building', stopping: true })] })), /lb-words">Building · Stopping…</)
})

test('a session’s status is the roster row’s, and before there is one the row says it is starting', () => {
  assert.equal(runningStatus(running({ thread: null })).word, 'Starting')
  assert.equal(runningStatus(running({ thread: null, preparing: true })).word, 'Making its chat ready')
  assert.equal(runningStatus(running({ stopping: true })).word, 'Stopping…')
})

test('a stuck build: its age, and open its reason, the issue and pull request, and the way into its chat or its run', () => {
  assert.match(buildsHtml(view({ needs: [need({ at: 5000 })] })), /<span data-age="5000"><\/span>/)
  const open = (chat) => opened(view({ needs: [need()] }), 'needs:app-id#3', chat && { chatOf: () => chat })
  const gone = open()
  assert.match(gone, /need a database/)
  assert.match(gone, /Issue #3/)
  assert.match(gone, /PR #8/)
  assert.match(gone, /data-run="run-3">Read run</)
  const listed = open({ id: 'chat-3', archived: false })
  assert.match(listed, /data-chat="chat-3">Open chat</)
  assert.doesNotMatch(listed, /Read run/)
  assert.match(open({ id: 'chat-3', archived: true }), />Restore chat</)
  const MIN = 60000
  assert.deepEqual([0, 20 * MIN, 3 * 60 * MIN, 50 * 60 * MIN].map(age), ['now', '20m', '3h', '2d'])
})

test('each state that needs you says what it asks, and one taken over whose the merge is', () => {
  const open = (over, more) => opened(view({ needs: [need(over)] }), `needs:app-id#${over.issue || 3}`, more)
  assert.match(open({ state: 'review', summary: '' }), /waits for you to read and merge/)
  assert.match(open({ state: 'needs-you' }), /A draft pull request waits for you to check it/)
  assert.match(open({ issue: 5, known: false, pr: null }), /Outpost has no record of its build/)
  assert.match(open({ state: 'aside', summary: 'GitHub 502: <b>' }), /Set aside[\s\S]*the rest goes on[\s\S]*close its issue[\s\S]*GitHub 502: &lt;b&gt;/)
  assert.match(open({ state: 'review', first: 11 }), /Merge PR #11 first: this one stands on it\./)
  const taken = open({ state: 'taken', summary: '', reason: 'taken' }, { chatOf: () => ({ id: 'chat-3' }) })
  assert.match(taken, /Taken over/)
  assert.match(taken, /You took this over, and it is yours in its chat\. Its pull request is yours to merge\./)
  assert.match(taken, />Open chat</)
  assert.doesNotMatch(open({ state: 'taken', summary: '', pr: null }), /yours to merge/)
})

test('a chat’s pull request the server has not merged says why', () => {
  const open = (over) => opened(view({ needs: [need({ state: 'review', summary: '', ...over })] }), 'needs:app-id#3')
  const held = open({ hold: 'it changes <b>' })
  assert.match(held, /For you to merge[\s\S]*does not merge it by itself for now: it changes &lt;b&gt;\./)
  assert.doesNotMatch(held, /waits for you to read and merge/)
})

test('a long reason is cut, with the rest a press away', () => {
  const v = view({ needs: [need({ summary: 'why '.repeat(80) })] })
  assert.match(opened(v, 'needs:app-id#3'), /lb-why cut[\s\S]*>Show all</)
  const all = opened(v, 'needs:app-id#3', { open: new Set(['app-id#3']) })
  assert.doesNotMatch(all, /lb-why cut/)
  assert.match(all, />Show less</)
})

test('a finished row is one line; open, its outcome, review rounds, why one was stuck, and both links', () => {
  const row = (over) => finished({ issue: 7, outcome: 'stuck', rounds: 3, why: 'why <b> '.repeat(40), ...over })
  const shut = buildsHtml(view({ recent: [row()] }))
  assert.doesNotMatch(shut, /lb-under|review round/)
  assert.match(shut, /aria-label="stuck" title="stuck"><i class="mark idle">/)
  const html = opened(view({ recent: [row()] }), 'done:app-id#7')
  assert.match(html, /app · stuck · 3 review rounds · /)
  assert.match(html, /lb-why cut">why &lt;b&gt;[\s\S]*data-key="done:app-id#7">Show all<[\s\S]*Issue #7<[\s\S]*PR #8</)
  assert.doesNotMatch(opened(view({ recent: [row()] }), 'done:app-id#7', { open: new Set(['done:app-id#7']) }), /lb-why cut/)
  const merged = opened(view({ recent: [row({ outcome: 'merged', rounds: 1, why: '' })] }), 'done:app-id#7')
  assert.match(merged, /class="mark done[\s\S]*app · merged · 1 review round · /)
  assert.doesNotMatch(opened(view({ recent: [row({ rounds: 0 })] }), 'done:app-id#7'), /review round/)
})

test('a finished row’s time is the clock’s today and the day’s before that', () => {
  const now = new Date(2026, 11, 26, 18, 0).getTime()
  assert.match(finishedAt(new Date(2026, 11, 26, 17, 10).getTime(), now), /^(5|17):10/)
  assert.match(finishedAt(new Date(2026, 11, 24, 17, 10).getTime(), now), /24/)
  assert.doesNotMatch(finishedAt(new Date(2026, 11, 24, 17, 10).getTime(), now), /:10/)
})

test('Finished folds from its heading, open at first', () => {
  const v = view({ recent: [finished()] })
  assert.match(buildsHtml(v), /data-act="fold" aria-expanded="true"><span>Finished<\/span><span>Hide<\/span><\/button><div class="lb-item"/)
  const folded = buildsHtml(v, { folded: true })
  assert.match(folded, /data-act="fold" aria-expanded="false"><span>Finished<\/span><span>Show</)
  assert.doesNotMatch(folded, /Footer/)
})

test('a chip for All and each repo where there is more than one, the chosen one pressed', () => {
  assert.doesNotMatch(buildsHtml(view()), /lb-chip"/)
  const html = buildsHtml(view({ repos: [repo(), site()] }))
  assert.equal(html.match(/class="lb-chip"/g).length, 3)
  assert.match(html, /data-repo="" aria-pressed="true"><span class="lb-name">All</)
  assert.equal(chip(html, 'site-id'), '<span class="lb-name">site</span>')
  assert.match(buildsHtml(view({ repos: [repo(), site()] }), { repo: 'site-id' }), /data-repo="site-id" aria-pressed="true"/)
})

test('a chip’s marks: each state, several at once worst first, counted past one, and none for a quiet repo', () => {
  const now = new Date().toISOString()
  const of = (over, repos = [repo(), site()]) => marks(buildsHtml(view({ repos, ...over })), 'app-id')
  assert.deepEqual(of({}), [])
  assert.deepEqual(of({ needs: [need()] }), ['1 build stuck or set aside'])
  assert.deepEqual(of({ needs: [need(), need({ issue: 4, state: 'aside' })] }), ['2 builds stuck or set aside (2)'])
  assert.deepEqual(of({}, [repo({ trouble: { since: now, retryAt: now, error: 'no' } }), site()]), ['GitHub could not be read'])
  assert.deepEqual(of({ needs: [need({ state: 'review' })] }), ['1 build waiting for you'])
  assert.deepEqual(of({ needs: [need({ state: 'review' }), need({ issue: 4, state: 'taken' })] }), ['2 builds waiting for you (2)'])
  assert.deepEqual(of({ running: [running()] }), ['A build is running'])
  assert.deepEqual(of({ running: [running({ ended: true })] }), [])
  assert.deepEqual(of({}, [repo({ paused: true }), site()]), ['Paused'])
  assert.deepEqual(of({ paused: { all: true, repos: [] } }), ['Paused'])
  // The owner's check: stuck and running on one chip, the stuck one first.
  assert.deepEqual(of({ needs: [need()], running: [running()] }), ['1 build stuck or set aside', 'A build is running'])
  const everything = buildsHtml(view({ running: [running()], needs: [need({ state: 'needs-you', issue: 4 }), need()], repos: [repo({ paused: true, trouble: { since: now, retryAt: now, error: 'no' } }), site()] }))
  assert.deepEqual(marks(everything, 'app-id'), ['1 build stuck or set aside', 'GitHub could not be read', '1 build waiting for you', 'A build is running', 'Paused'])
  assert.deepEqual(marks(everything, 'site-id'), [])
})

test('a chip filters every section and notice, and a repo that is gone falls back to All', () => {
  const v = view({
    running: [running(), running({ repo: 'site-id', name: 'site', title: 'site running' })],
    needs: [need(), need({ repo: 'site-id', name: 'site', title: 'site needs' })],
    stacks: [{ repo: 'app-id', name: 'app', trunk: 'main', rows: [], compare: [] }],
    repos: [repo({ paused: true, queue: [queued(9)] }), site({ queue: [queued(10)], hold: { why: 'the plan' } })],
    recent: [finished(), finished({ repo: 'site-id', name: 'site', issue: 2, title: 'site done' })],
  })
  const html = buildsHtml(v, { repo: 'site-id' })
  for (const s of ['site running', 'site needs', 'q10', 'site done', 'site is waiting', 'Needs you · 1', 'Up next · 1']) assert.match(html, new RegExp(s), s)
  for (const s of ['Export as CSV', 'Sign in by link', 'Stack · app', 'q9', 'Footer', 'app is paused']) assert.doesNotMatch(html, new RegExp(s), s)
  assert.match(buildsHtml(v, { repo: 'gone-id' }), /data-repo="" aria-pressed="true"[\s\S]*Export as CSV/)
  assert.equal(chosenRepo(v, 'gone-id'), '')
  assert.equal(chosenRepo(v, 'site-id'), 'site-id')
  // One repo has no chips, so nothing may stay filtered by one.
  assert.equal(chosenRepo(view(), 'app-id'), '')
})

test('the ⋯: pause all, then each repo with when it was looked at, Check now and Pause; there with one repo too', () => {
  assert.match(buildsHtml(view()), /data-act="menu" aria-expanded="false"/)
  assert.doesNotMatch(buildsHtml(view()), /lb-menu/)
  const html = buildsHtml(view({ repos: [repo(), site({ paused: true, looking: true })] }), { menu: true })
  assert.match(html, /All repos[\s\S]*data-repo="" data-on="1">Pause all<[\s\S]*>app<span class="lb-sub">Looked [\s\S]*data-repo="app-id">Check now<[\s\S]*data-repo="app-id" data-on="1">Pause<[\s\S]*Checking now…[\s\S]*data-repo="site-id" disabled>Check now<[\s\S]*data-repo="site-id" data-on="">Resume</)
  assert.match(buildsHtml(view({ paused: { all: true, repos: [] } }), { menu: true }), /data-on="">Resume all</)
  assert.match(buildsHtml(view(), { menu: true, busy: new Set(['check app-id', 'pause ']) }), /disabled>Pause all<[\s\S]*disabled>Check now</)
  assert.match(buildsHtml(view({ repos: [repo({ lookedAt: null })] }), { menu: true }), /Not looked yet/)
})

test('notices: all paused, a repo paused, a hold and why, and a GitHub that could not be read', () => {
  assert.doesNotMatch(buildsHtml(view()), /lb-note/)
  const all = buildsHtml(view({ paused: { all: true, repos: [] }, repos: [repo({ paused: true })] }))
  assert.match(all, /All builds are paused/)
  assert.doesNotMatch(all, /app is paused/)
  assert.match(buildsHtml(view({ repos: [repo({ paused: true })] })), /app is paused: nothing new starts there/)
  const held = buildsHtml(view({ repos: [repo({ hold: { issue: 9, why: 'the 5-hour plan window is at 91%, and builds hold at 85%' } })] }))
  assert.match(held, /app #9 is waiting: the 5-hour plan window is at 91%/)
  const now = new Date().toISOString()
  const down = buildsHtml(view({ repos: [repo({ trouble: { since: now, retryAt: now, error: 'GitHub answered 502' } })] }))
  assert.match(down, /Could not read GitHub for app since .*Outpost tries again .*The queue shown is an old one/)
  assert.match(down, /GitHub answered 502/)
  assert.ok(down.indexOf('GitHub answered 502') < down.indexOf('>Running<'))
})

test('up next is one list: pull requests on their way first, then the rest, each repo’s own order kept', () => {
  const pull = (n) => queued(n, { why: 'PR #8: its review is next', pr: PR, stage: 'review 2 of 3' })
  const html = buildsHtml(view({ repos: [repo({ queue: [pull(1), queued(2), queued(3)] }), site({ queue: [pull(4), queued(5)], unchecked: 2, more: true })] }))
  assert.deepEqual([...html.matchAll(/data-key="next:([^"]+)"/g)].map((m) => m[1]), ['app-id#1', 'site-id#4', 'app-id#2', 'app-id#3', 'site-id#5'])
  assert.match(html, /Up next · 5/)
  assert.ok(html.indexOf('site: 2 more ready, not checked yet.') > html.indexOf('next:site-id#5'))
  assert.match(html, /site: more are labelled ready than were read\./)
})

test('a queued row says its stage or why it waits, and open, its priority and both links', () => {
  const words = (i) => buildsHtml(view({ repos: [repo({ queue: [queued(7, i)] })] })).match(/lb-words">([^<]*)</)[1]
  const pull = (stage, why) => words({ pr: PR, stage, why })
  assert.equal(pull('review 2 of 3', 'PR #8: its review is next'), 'Review 2 of 3 is next')
  assert.equal(pull('waiting for CI', 'PR #8: waiting for its checks (not started)'), 'Waiting for CI (not started)')
  assert.equal(pull('fixing', 'PR #8: a fix of its failed checks is next'), 'Fixing · a fix of its failed checks is next')
  assert.equal(pull('unknown', 'paused'), 'Stage not known · paused')
  assert.equal(pull('', 'waiting: the plan'), 'Waiting: the plan')
  assert.equal(words({ why: 'after the one above' }), 'Ready to build')
  assert.equal(words({ why: 'after the one above, on top of PR #8' }), 'Ready to build, on top of PR #8')
  assert.equal(words({ why: 'next, after the build in hand' }), 'Next, after the build in hand')
  const v = view({ repos: [repo({ queue: [queued(7, { priority: 'p1', pr: PR, stage: 'waiting for CI', why: 'PR #8: waiting for its checks' })] })] })
  assert.match(buildsHtml(v), /lb-side">PR #8</)
  const html = opened(v, 'next:app-id#7')
  assert.match(html, /p1 · PR #8: waiting for its checks[\s\S]*Issue #7<[\s\S]*>PR #8</)
  const after = opened(view({ repos: [repo({ queue: [queued(2, { priority: 'p1', why: 'after the one above, on top of PR #8' })] })] }), 'next:app-id#2')
  assert.doesNotMatch(after, /the one above/)
  assert.match(after, /p1 · ready to build, on top of PR #8/)
})

test('an empty queue is said only of a queue that was read, by a GitHub that answers', () => {
  const empty = /Nothing is labelled agent:ready/
  assert.match(buildsHtml(view()), empty)
  const unread = buildsHtml(view({ repos: [repo({ queue: null, lookedAt: null, queueAt: null })] }))
  assert.doesNotMatch(unread, empty)
  assert.match(unread, /app: not read yet\./)
  // One read and empty beside one not read: nothing is said to be empty.
  assert.doesNotMatch(buildsHtml(view({ repos: [repo(), site({ queue: null })] })), empty)
  const now = new Date().toISOString()
  const trouble = { since: now, retryAt: now, error: 'GitHub answered 502' }
  assert.doesNotMatch(buildsHtml(view({ repos: [repo({ trouble })] })), empty)
  assert.match(buildsHtml(view({ repos: [repo({ trouble, queue: null })] })), /app: the queue has not been read\./)
  assert.match(buildsHtml(view({ repos: [] })), /No repo is built automatically/)
})

test('a chat’s pull request has no issue to link, and a repo only reviewed has its own empty line', () => {
  const own = queued(8, { pr: PR, stage: 'review 1 of 3', why: 'PR #8: its review is next' })
  const html = opened(view({ repos: [repo({ reviewsOnly: true, queue: [own] })] }), 'next:app-id#8')
  assert.match(html, />PR #8</)
  assert.doesNotMatch(html, /Issue #8/)
  const none = /No pull request of a chat is on its way/
  const only = buildsHtml(view({ repos: [repo({ reviewsOnly: true })] }))
  assert.match(only, none)
  assert.doesNotMatch(only, /agent:ready/)
  // Beside a repo whose issues are built, All speaks of that one’s queue; the chip of the other, of its own.
  const both = view({ repos: [repo(), site({ reviewsOnly: true })] })
  assert.doesNotMatch(buildsHtml(both), none)
  assert.match(buildsHtml(both, { repo: 'site-id' }), none)
})

test('GitHub’s and a run’s words are text, and only an https address is a link', () => {
  const bad = '<img src=x onerror=alert(1)>"'
  const v = view({
    running: [running({ name: bad, title: bad, branch: bad, thread: { running: true, activity: bad, lastActivityAt: Date.now() } })],
    needs: [need({ name: bad, title: bad, summary: bad, url: 'javascript:alert(1)', pr: { number: 8, url: 'javascript:alert(1)' } })],
    repos: [repo({ name: bad, hold: { why: bad }, queue: [queued(9, { title: bad, priority: bad, url: 'javascript:alert(1)', why: bad })] }), site()],
    recent: [finished({ name: bad, title: bad, outcome: bad, why: bad, url: 'javascript:alert(1)' })],
  })
  for (const key of ['running:app-id#7', 'needs:app-id#3', 'next:app-id#9', 'done:app-id#1']) {
    const html = opened(v, key, { menu: true })
    assert.doesNotMatch(html, /<img/, key)
    assert.doesNotMatch(html, /href="javascript:/, key)
  }
})

test('a stack in the order to merge it: which is first, what each waits for, one link for all of it, and every word text', () => {
  const bad = '<img src=x>'
  const row = (issue, pr, on, over = {}) => ({ issue, title: `t${issue}`, pr: pr ? { number: pr, url: `https://github.com/o/app/pull/${pr}` } : null, on, state: 'approved', why: '', url: URL, ...over })
  const stack = (over = {}) => ({ repo: 'app-id', name: 'app', trunk: 'main', rows: [row(1, 11, 0), row(2, 12, 11, { title: bad, why: bad, state: bad }), row(3, 0, 12, { state: 'not built yet' })], compare: [{ pr: 12, url: 'https://github.com/o/app/compare/main...b' }], ...over })
  const html = buildsHtml(view({ stacks: [stack()] }))
  assert.match(html, /Stack · app[\s\S]*<ol class="lb-stack" aria-label="Pull requests in the order to merge them">[\s\S]*#1 t1[\s\S]*PR #11 · approved[\s\S]*first to merge[\s\S]*merge after PR #11[\s\S]*#3 t3[\s\S]*not built yet[\s\S]*merge after PR #12[\s\S]*href="https:\/\/github\.com\/o\/app\/compare\/main\.\.\.b"[^>]*>All of it against main</)
  assert.equal(html.match(/first to merge/g).length, 1)
  assert.doesNotMatch(html, /<img/)
  assert.doesNotMatch(buildsHtml(view({ stacks: [stack({ compare: [{ pr: 1, url: 'javascript:alert(1)' }], name: bad, trunk: bad })] })), /javascript:|<img/)
  assert.match(buildsHtml(view({ stacks: [stack({ compare: [{ pr: 12, url: 'https://x/1' }, { pr: 13, url: 'https://x/2' }] })] })), /All up to PR #12 against main<[\s\S]*All up to PR #13 against main</)
  assert.doesNotMatch(buildsHtml(view()), /Stack/)
})

test('an answer of a server older than the page is said, not drawn as nothing', () => {
  assert.equal(undrawable(view({ running: [running()] })), '')
  for (const old of [null, running()]) assert.match(undrawable(view({ running: old })), /being updated/)
})

test('a repo a deploy stopped from merging by itself: what failed, escaped, what went in, and the way to resume', () => {
  const stopped = [{ repo: 'app-id', name: 'app', at: 1, jobs: [{ line: 'app #4 FAILURE <b>', url: 'https://ci/4' }], pulls: [PR] }]
  const html = opened(view({ stopped, needs: [need()] }), 'stopped:app-id')
  assert.match(html, /Needs you · 2[\s\S]*Merging by itself stopped[\s\S]*app #4 FAILURE &lt;b&gt;[\s\S]*data-act="resume" data-repo="app-id">Resume merging<[\s\S]*PR #8[\s\S]*Jenkins build[\s\S]*Sign in by link/)
  assert.match(opened(view({ stopped }), 'stopped:app-id', { busy: new Set(['resume app-id']) }), /disabled>Resume merging</)
  assert.doesNotMatch(buildsHtml(view()), /Needs you/)
  // Its chip says so, and another repo's chip filters it away.
  const two = view({ stopped, repos: [repo(), site()] })
  assert.deepEqual(marks(buildsHtml(two), 'app-id'), ['Merging by itself stopped'])
  assert.deepEqual(marks(buildsHtml(view({ stopped, needs: [need()], repos: [repo(), site()] })), 'app-id'), ['1 build stuck or set aside, merging by itself stopped (2)'])
  assert.doesNotMatch(buildsHtml(two, { repo: 'site-id' }), /Needs you|data-key="stopped:/)
})
