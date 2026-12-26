// The issue queue (integrations-ci.md, *The queue*): which issue is built next, and what
// `github_queue` says of the rest. GitHub is a stubbed fetch answering from a list of fixture
// issues; settings, the token and the catalogue are real, in a temp folder.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-ghq-'))
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })

const { nextIssue, saveIntegration } = await import('../server/integrations.mjs')
const { saveRepo } = await import('../server/workspaces/catalogue.mjs')
const { configureMcp, handleMcp, mintMcpToken } = await import('../server/mcp/index.mjs')

await saveIntegration('github', { token: 'tok' })
await saveRepo({ name: 'r', url: 'https://github.com/o/r.git' })

const REPO = 'https://github.com/o/r.git'
let issues = []
/** `'events 3'` or `'blocked_by 3'` to the `[status, body]` GitHub refuses that read with. */
let refused = {}
const calls = []
const real = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  if (!String(url).startsWith('https://api.github.com')) return real(url, init)
  const at = new URL(url)
  calls.push(at.pathname + at.search)
  const answer = (data, status = 200) => new Response(JSON.stringify(data), { status })
  if (at.pathname === '/user') return answer({ login: 'Me' })
  const page = (list) => answer(list.slice((at.searchParams.get('page') - 1) * 100, at.searchParams.get('page') * 100))
  if (at.pathname === '/repos/o/r/issues') {
    const label = at.searchParams.get('labels')?.toLowerCase()
    return page(issues.filter((i) => !label || i.labels.some((l) => l.name.toLowerCase() === label)))
  }
  const [, n, what] = /^\/repos\/o\/r\/issues\/(\d+)\/(events|dependencies\/blocked_by)$/.exec(at.pathname) || []
  const i = issues.find((x) => x.number === Number(n))
  if (!i) return answer({ message: 'Not Found' }, 404)
  const kind = what === 'events' ? 'events' : 'blocked_by'
  if (refused[`${kind} ${n}`]) return answer(refused[`${kind} ${n}`][1], refused[`${kind} ${n}`][0])
  return page(i[kind])
}

let at = 0
/** A `labeled` or `unlabeled` event, each later than the one made before it. */
const event = (kind, who, label = 'agent:ready') => ({ id: ++at, event: kind, actor: who ? { login: who } : null, label: { name: label }, created_at: new Date(Date.UTC(2026, 0, 1) + at * 1000).toISOString() })
const blocker = (number, state = 'open', repo = 'o/r') => ({ number, state, repository_url: `https://api.github.com/repos/${repo}` })

/** A fixture issue: ready and labelled by the owner unless said otherwise. */
function issue(number, { labels = ['agent:ready'], events, blocked_by = [], counted, pull, body = 'Do it' } = {}) {
  return {
    number,
    title: `T${number}`,
    body,
    labels: labels.map((name) => ({ name })),
    events: events || [event('labeled', 'me')],
    blocked_by,
    issue_dependencies_summary: { blocked_by: counted ?? blocked_by.filter((b) => b.state === 'open').length },
    ...(pull ? { pull_request: {} } : {}),
  }
}

configureMcp({ githubRepoFor: async () => ({ name: 'r', url: REPO }), routineContextFor: async () => ({ unattended: false }) })
const mcp = http.createServer(handleMcp)
await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
after(() => {
  mcp.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})
const token = await mintMcpToken('wsChat', ['github'])

async function queue() {
  const r = await real(`http://127.0.0.1:${mcp.address().port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'github_queue', arguments: {} } }),
  })
  return (await r.json()).result.content[0].text
}
const next = async () => (await nextIssue(REPO))?.number ?? null

beforeEach(() => {
  issues = []
  refused = {}
  calls.length = 0
})

test('lowest p first, none reading as p2, then lowest number', async () => {
  issues = [issue(1, { labels: ['agent:ready', 'p3'] }), issue(2), issue(3, { labels: ['agent:ready', 'P2'] }), issue(4, { labels: ['Agent:Ready', 'p1', 'p3'], body: 'the body' })]
  assert.deepEqual(await nextIssue(REPO), { number: 4, title: 'T4', priority: 'p1', body: 'the body' })
  assert.match(await queue(), /Next to build on r: #4 T4\nagent:ready, in order:\np1 #4 T4 — next\np2 #2 T2 — can be built\np2 #3 T3 — can be built\np3 #1 T1 — can be built$/)
})

test('a label applied by somebody else is nobody’s go-ahead', async () => {
  issues = [issue(1, { events: [event('labeled', 'stranger')] })]
  assert.equal(await nextIssue(REPO), null)
  assert.match(await queue(), /No issue on r can be built now.\nagent:ready, in order:\np2 #1 T1 — waits: agent:ready was applied by stranger, not by the owner/)
})

test('the label as it stands counts: the latest application after any removal, over every page', async () => {
  const noise = Array.from({ length: 100 }, () => event('labeled', 'me', 'bug'))
  // The owner's on the first page, somebody else's on the second.
  issues = [issue(1, { events: [event('labeled', 'me'), ...noise, event('unlabeled', 'stranger'), event('labeled', 'stranger')] })]
  assert.equal(await next(), null)
  issues = [issue(1, { events: [event('labeled', 'stranger'), event('unlabeled', 'me'), event('labeled', 'ME', 'Agent:Ready')] })]
  assert.equal(await next(), 1)
  // Removed last, or applied by nobody GitHub names, or never recorded.
  for (const events of [[event('labeled', 'me'), event('unlabeled', 'me')], [event('labeled', null)], []]) {
    issues = [issue(1, { events })]
    assert.equal(await next(), null)
  }
})

test('a history too long to read to its end is not the owner’s', async () => {
  issues = [issue(1, { events: [event('labeled', 'me'), ...Array.from({ length: 1000 }, () => event('labeled', 'me', 'bug'))] })]
  assert.equal(await next(), null)
  assert.match(await queue(), /cannot be read: its history is over 1000 events/)
})

test('an open blocker holds an issue back; a closed one does not', async () => {
  issues = [issue(1, { blocked_by: [blocker(2), blocker(7, 'open', 'x/y')] }), issue(3, { blocked_by: [blocker(9, 'closed')] }), issue(2, { labels: [] })]
  assert.equal(await next(), 3)
  assert.match(await queue(), /p2 #1 T1 — waits: blocked by #2, x\/y#7\np2 #3 T3 — next/)
})

test('one open blocker of this repo, and it alone, may be built on: named, and only when asked for', async () => {
  const after = async (list) => {
    const i = await nextIssue(REPO, { after: list })
    return i && [i.number, i.on]
  }
  issues = [issue(1, { blocked_by: [blocker(2)] }), issue(2, { labels: [] }), issue(3)]
  assert.deepEqual(await after([]), [3, undefined])
  assert.deepEqual(await after([2]), [1, 2], 'in its place in the order')
  assert.deepEqual(await after([9]), [3, undefined])
  for (const blocked_by of [[blocker(2), blocker(4)], [blocker(2, 'open', 'x/y')]]) {
    issues = [issue(1, { blocked_by })]
    assert.equal(await after([2, 4]), null)
  }
  issues = [issue(1, { blocked_by: [blocker(2)], counted: 2 })]
  assert.equal(await after([2]), null, 'GitHub counts one it does not list')
  issues = [issue(1, { blocked_by: [blocker(2)] })]
  refused = { 'blocked_by 1': [502, { message: 'Bad gateway' }] }
  assert.equal(await after([2]), null)
})

test('a blocker GitHub counts and does not list still blocks', async () => {
  issues = [issue(1, { counted: 1 })]
  assert.equal(await next(), null)
  assert.match(await queue(), /GitHub counts more open blockers \(1\) than it lists \(0\)/)
})

test('what cannot be read is never free to take, and the queue says why', async () => {
  issues = [issue(1), issue(2), issue(3)]
  refused = { 'events 1': [403, { message: 'Resource not accessible by personal access token' }], 'blocked_by 2': [404, { message: 'Not Found' }] }
  assert.equal(await next(), 3)
  const said = await queue()
  assert.match(said, /#1 T1 — waits: who applied agent:ready could not be read \(GitHub 403: .* needs the Issues permission, at least Read-only/)
  assert.match(said, /#2 T2 — waits: its blockers could not be read \(GitHub 404: Not Found\)/)
})

test('a held issue is named with its label, waiting on a person first; pull requests are left out', async () => {
  issues = [
    issue(1, { labels: ['agent:ready', 'Agent:Working'] }),
    issue(2, { labels: ['agent:review'] }),
    issue(3, { labels: ['agent:ready', 'agent:needs-you'] }),
    issue(4, { labels: ['agent:stuck'] }),
    issue(5, { pull: true }),
    issue(6, { labels: ['bug'] }),
  ]
  assert.equal(await next(), null)
  assert.equal(
    await queue(),
    'No issue on r can be built now.\nHeld by a label:\n#4 T4 — agent:stuck\n#3 T3 — agent:needs-you (agent:ready)\n#2 T2 — agent:review\n#1 T1 — agent:working (agent:ready)\nOpen without agent:ready: 1\n#6 T6'
  )
  assert.ok(!calls.some((c) => /events|dependencies/.test(c)), 'a held issue costs no call')
})

test('only so many are checked, and what was left out is said; blocked ones do not use them up', async () => {
  issues = Array.from({ length: 25 }, (_, k) => issue(k + 1, { events: [event('labeled', 'stranger')] }))
  assert.equal(await next(), null)
  assert.equal(calls.filter((c) => c.includes('/events')).length, 20)
  assert.match(await queue(), /…\(5 more agent:ready not checked\)/)

  calls.length = 0
  issues = [...Array.from({ length: 25 }, (_, k) => issue(k + 1, { blocked_by: [blocker(26)] })), issue(26)]
  assert.equal(await next(), 26)
  assert.equal(calls.filter((c) => c.includes('/events')).length, 1)
  const said = await queue()
  assert.match(said, /Next to build on r: #26 T26/)
  assert.match(said, /…\(6 more\)/)
})

test('many open issues: the pages read are bounded and the cuts are said', async () => {
  issues = [...Array.from({ length: 300 }, (_, k) => issue(k + 1, { labels: [] })), issue(301)]
  assert.equal(await next(), 301)
  const said = await queue()
  assert.equal(calls.filter((c) => c.startsWith('/repos/o/r/issues?') && !c.includes('labels=')).length, 3)
  assert.match(said, /Open without agent:ready: 300\n/)
  assert.match(said, /…\(290 more\)\n\(only the oldest 300 open issues/)
})
