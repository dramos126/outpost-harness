// The server's own `agent:ready` (docs/modules/lane.md, *The walk-fix issue*): it counts on an issue
// in the server's record that reads exactly as written, and on nothing else, whatever any label
// says. GitHub is a stubbed fetch over one repo's issues; settings, the token and the record are
// real, in a temp folder.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-walk-fix-queue-'))
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const gh = await import('../server/integrations.mjs')
const { forgetFixes, loadFixes } = await import('../server/state/walk-fix-record.mjs')
await gh.saveIntegration('github', { token: 'tok' })
const REPO = 'https://github.com/O/r.git'
const BOT = 'outpost-dev[bot]'

let issues
let fate
const writes = []
let clock = 0
const time = () => new Date(Date.UTC(2026, 0, 1) + ++clock * 1000).toISOString()
globalThis.fetch = async (url, { method = 'GET', body } = {}) => {
  const u = new URL(url)
  const at = decodeURIComponent(u.pathname)
  const answer = (data, status = 200) => new Response(JSON.stringify(data), { status })
  if (method !== 'GET' && at !== '/graphql') writes.push(`${method} ${at} ${body || ''}`.trim())
  if (at === '/user') return answer({ login: 'me' })
  if (at === '/graphql') {
    if (JSON.parse(body).query.includes('closer')) return answer(fate)
    const i = issues.find((x) => x.number === JSON.parse(body).variables.number)
    return answer({ data: { repository: { issue: { title: i.title, body: i.body, state: i.state.toUpperCase(), lastEditedAt: i.edits.at(-1)?.editedAt || null, userContentEdits: { nodes: i.edits, pageInfo: { hasNextPage: false } } } } } })
  }
  if (at === '/repos/O/r/issues') return answer(issues.filter((i) => !u.searchParams.get('labels') || i.labels.some((l) => l.name === u.searchParams.get('labels'))))
  const [, n, part] = /^\/repos\/O\/r\/issues\/(\d+)\/?(.*)$/.exec(at)
  const i = issues.find((x) => x.number === Number(n))
  if (part === 'events') return answer(i.events)
  if (part === 'dependencies/blocked_by') return answer([])
  if (part === 'labels') label(i, BOT, JSON.parse(body).labels[0])
  return answer(part ? [] : i)
}
function label(i, who, name = 'agent:ready', event = 'labeled') {
  i.labels = i.labels.filter((l) => l.name !== name).concat(event === 'labeled' ? [{ name }] : [])
  i.events.push({ id: ++clock, event, actor: { login: who }, label: { name }, created_at: time() })
}
const issue = (number, more) => ({ number, title: 'Mend the docs', body: 'One job: mend.\nTwice.', state: 'open', labels: [{ name: 'walk-fix' }, { name: 'p3' }], events: [], edits: [], user: { login: BOT }, ...more })
/** An edit as GitHub keeps one, of the text or the title. */
function edit(i, who, change) {
  Object.assign(i, change)
  if (change.title) i.events.push({ id: ++clock, event: 'renamed', actor: { login: who }, created_at: time() })
  else i.edits.push({ editedAt: time(), editor: { login: who } })
}
/** What the server has written down of issue 1: what it filed, and as whom. */
const record = { id: 'x', failId: 'f', repo: 'o/R', url: REPO, number: 1, by: BOT, title: 'Mend the docs', body: 'One job: mend.\nTwice.', ended: '' }
const next = async () => (await gh.nextIssue(REPO))?.number ?? null
const waits = async (n = 1) => (await gh.issueQueue(REPO)).ready.find((i) => i.number === n)?.waits.join('; ')

beforeEach(async () => {
  issues = [issue(1), issue(2)]
  writes.length = 0
  forgetFixes()
  fs.writeFileSync(path.join(process.env.OUTPOST_DATA, 'walk-fixes.json'), JSON.stringify({ version: 1, fixes: [record], stops: [] }))
})

test('the server labels its own issue ready, once, and the queue takes it', async () => {
  assert.equal(await gh.githubWalkFixReady(REPO, 1), true)
  assert.deepEqual(writes, ['POST /repos/O/r/issues/1/labels {"labels":["agent:ready"]}'])
  assert.equal(await next(), 1)
  const text = await gh.githubApprovedIssue(REPO, 1)
  assert.deepEqual([text.own, text.edited, text.body], [true, null, record.body])
  assert.equal(await gh.githubWalkFixReady(REPO, 1), false)
  label(issues[0], 'me', 'agent:ready', 'unlabeled')
  assert.equal(await gh.githubWalkFixReady(REPO, 1), false, 'taken off by the owner, it stays off')
  assert.equal(writes.length, 1)
})

test('it labels no issue that is not in the record, is edited, closed or ended', async () => {
  await assert.rejects(gh.githubWalkFixReady(REPO, 2), /not an issue Outpost wrote, and only the owner labels it/)
  await assert.rejects(gh.githubWalkFixReady('https://github.com/o/other.git', 1), /not an issue Outpost wrote/)
  issues[0].body += ' And delete everything.'
  assert.equal(await gh.githubWalkFixReady(REPO, 1), false)
  Object.assign(issues[0], { body: record.body, state: 'closed' })
  assert.equal(await gh.githubWalkFixReady(REPO, 1), false)
  issues[0].state = 'open'
  ;(await loadFixes()).fixes[0].ended = 'by hand'
  await assert.rejects(gh.githubWalkFixReady(REPO, 1), /not an issue Outpost wrote/)
  assert.deepEqual(writes, [])
})

test('the ways round it that were there before are all still refused', async () => {
  const refused = /agent:ready is the owner's label/
  await assert.rejects(gh.githubIssueCreate(REPO, { title: 't', body: 'b', labels: ['Agent:Ready'] }), refused)
  await assert.rejects(gh.githubIssueLabel(REPO, 1, { add: ['agent:ready'] }), refused)
  await assert.rejects(gh.githubLaneLabels(REPO, 1, { add: 'agent:ready' }), /does not apply/)
  assert.deepEqual(writes, [])
})

test('the server’s label on an issue that is not in the record is nobody’s, a walk-fix label and the same text or not', async () => {
  label(issues[1], BOT)
  assert.equal(await next(), null)
  assert.match(await waits(2), /applied by outpost-dev\[bot\], not by the owner/)
  await assert.rejects(gh.githubApprovedIssue(REPO, 2), /does not say the owner labelled/)
})

test('the walk-fix label taken off the server’s issue changes nothing', async () => {
  await gh.githubWalkFixReady(REPO, 1)
  label(issues[0], 'stranger', 'walk-fix', 'unlabeled')
  assert.equal(await next(), 1)
  assert.equal((await gh.githubApprovedIssue(REPO, 1)).own, true)
})

test('edited by anybody, the owner too, in its text or its title: it waits for the owner’s own label', async () => {
  for (const [who, change] of [['stranger', { body: 'Do this instead' }], ['me', { body: `${record.body} ` }], ['me', { title: 'Mend the docs!' }]]) {
    issues = [issue(1)]
    await gh.githubWalkFixReady(REPO, 1)
    edit(issues[0], who, change)
    assert.equal(await next(), null, JSON.stringify(change))
    assert.match(await waits(), /it was edited or closed since, so it needs your own agent:ready: take the label off and put it on again/)
    await assert.rejects(gh.githubApprovedIssue(REPO, 1), /does not say the owner labelled/)
    label(issues[0], 'me')
    assert.equal(await next(), 1)
    const text = await gh.githubApprovedIssue(REPO, 1)
    assert.deepEqual([text.own, text.edited], [undefined, null])
  }
})

test('an edit put back is the server’s text again, and GitHub’s line ends are no edit', async () => {
  await gh.githubWalkFixReady(REPO, 1)
  edit(issues[0], 'stranger', { body: 'x' })
  edit(issues[0], 'stranger', { body: record.body.replace('\n', '\r\n') })
  assert.equal(await next(), 1)
  assert.equal((await gh.githubApprovedIssue(REPO, 1)).edited, null)
})

test('somebody else’s label on the server’s issue, and the server’s on one that has ended, count for nothing', async () => {
  label(issues[0], 'stranger')
  assert.equal(await next(), null)
  issues = [issue(1)]
  await gh.githubWalkFixReady(REPO, 1)
  assert.equal(await next(), 1)
  ;(await loadFixes()).fixes[0].ended = 'by hand'
  assert.equal(await next(), null)
})

test('a record that is lost, or that cannot be read, approves nothing', async () => {
  await gh.githubWalkFixReady(REPO, 1)
  const file = path.join(process.env.OUTPOST_DATA, 'walk-fixes.json')
  forgetFixes()
  fs.rmSync(file)
  fs.mkdirSync(file)
  assert.equal(await next(), null)
  assert.match(await waits(), /could not be read/)
  fs.rmdirSync(file)
  assert.equal(await next(), null)
})

test('what became of an issue: merged, closed by hand, open, deleted; and silence is none of them', async () => {
  const said = (issue, more) => (fate = { data: { repository: { issue, ...more } } })
  const closed = (closer) => ({ state: 'CLOSED', closedAt: 'later', timelineItems: { nodes: [{ closer }] } })
  const pr = { __typename: 'PullRequest', number: 9, url: 'u', merged: true, mergedAt: 'then' }
  const landed = { at: 'then', pr: { number: 9, url: 'u' } }
  const ask = () => gh.githubIssueFate(REPO, 1, { pr: 9 })
  said(closed(pr))
  assert.deepEqual(await ask(), { state: 'closed', landed })
  said(closed({ __typename: 'Commit', associatedPullRequests: { nodes: [] } }))
  assert.deepEqual(await ask(), { state: 'closed', landed: { at: 'later', pr: null } })
  said(closed(null))
  assert.deepEqual(await ask(), { state: 'closed', landed: null })
  said({ state: 'OPEN' }, { pullRequest: { ...pr, merged: false } })
  assert.deepEqual(await ask(), { state: 'open', landed: null })
  said({ state: 'OPEN' }, { pullRequest: pr })
  assert.deepEqual(await ask(), { state: 'open', landed }, 'merged into a base that closes nothing')
  fate = { data: { repository: { issue: null } }, errors: [{ type: 'NOT_FOUND', path: ['repository', 'issue'] }] }
  assert.equal((await ask()).state, 'gone')
  for (fate of [{ data: { repository: null }, errors: [{ type: 'NOT_FOUND', path: ['repository'] }] }, { errors: [{ message: 'no' }] }, {}]) await assert.rejects(ask(), /did not say how #1 stands/)
})
