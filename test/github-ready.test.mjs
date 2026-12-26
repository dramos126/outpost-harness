// agent:ready on the owner's Yes (integrations-ci.md, *agent:ready from a chat*): the card read
// from GitHub and answered on the real approval bar, nothing labelled on a No or from a run, an
// issue edited in between left out, and a refusal part way said issue by issue. GitHub is a
// stubbed fetch; settings, the token, the catalogue and the bar are real, in a temp folder.
// `agent:review` goes on the same way (*agent:review from a chat*), offered where the lane's books,
// written here, say it starts something.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-ghr-'))
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })

const { saveIntegration } = await import('../server/integrations.mjs')
const { saveRepo } = await import('../server/workspaces/catalogue.mjs')
const { configureMcp, handleMcp, mintMcpToken, readyDecision } = await import('../server/mcp/index.mjs')
const structured = await import('../server/launchers/structured.mjs')
const { reviewStart } = await import('../server/state/lane-review.mjs')
const { forgetBooks } = await import('../server/state/lane-books.mjs')

await saveIntegration('github', { token: 'tok' })
// The fetch below says it is private, as building its issues needs.
let repo
/** A chat that is still there, which a chat's pull request is reviewed for. */
fs.mkdirSync(path.join(process.env.OUTPOST_WORKSPACES, 'wsChat'), { recursive: true })
fs.writeFileSync(path.join(process.env.OUTPOST_WORKSPACES, 'wsChat', 'workspace.json'), '{}')

/** The lane's books: each pull request stuck unless said. */
function books(...pulls) {
  forgetBooks()
  fs.writeFileSync(path.join(process.env.OUTPOST_DATA, 'lane.json'), JSON.stringify({ pulls }))
}
const built = (issue, number, more) => ({ repo: repo.id, url: repo.url, issue, pr: { number }, stage: 'stuck', ...more })
const chats = (number, more) => built(number, number, { chat: 'wsChat', ...more })

const R = '/repos/o/r'
/** The repo's issues by number, and what GitHub refuses: `'METHOD /path'` to `[status, message]`. */
let issues = new Map()
let refuses = {}
const calls = []
const real = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  if (!String(url).startsWith('https://api.github.com')) return real(url, init)
  const method = init.method || 'GET'
  const at = String(url).replace('https://api.github.com', '')
  const key = `${method} ${at}`
  calls.push({ key, body: init.body ? JSON.parse(init.body) : undefined })
  const answer = (status, data) => new Response(JSON.stringify(data), { status })
  if (refuses[key]) return answer(refuses[key][0], { message: refuses[key][1] })
  if (at === R) return answer(200, { private: true })
  const found = /^\/repos\/o\/r\/issues\/(\d+)(\/labels(\/.+)?)?$/.exec(at)
  const issue = found && issues.get(Number(found[1]))
  if (!issue) return answer(404, { message: 'Not Found' })
  if (method === 'GET') return answer(200, issue)
  if (method === 'DELETE') issue.labels = issue.labels.filter((l) => l.name !== decodeURIComponent(found[3].slice(1)))
  else issue.labels = [...issue.labels, ...JSON.parse(init.body).labels.map((name) => ({ name }))]
  return answer(200, issue.labels)
}

function issue(number, { title = `T${number}`, body = 'Do it', labels = [], state = 'open', pull } = {}) {
  return [number, { number, title, body, state, labels: labels.map((name) => ({ name })), ...(pull ? { pull_request: {} } : {}) }]
}

let unattended = false
configureMcp({ githubRepoFor: async () => ({ name: 'r', url: 'https://github.com/o/r.git', branch: 'work', pr: 7 }), routineContextFor: async () => ({ unattended }), reviewStart })
repo = await saveRepo({ name: 'r', url: 'https://github.com/o/r.git', autoImplement: true, reviewChatPulls: true })
const mcp = http.createServer(handleMcp)
await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
after(() => {
  mcp.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})
const token = await mintMcpToken('wsChat', ['work'])

async function call(args) {
  const r = await real(`http://127.0.0.1:${mcp.address().port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'github_issue_label', arguments: args } }),
  })
  return (await r.json()).result.content[0].text
}

const bar = () => structured.describePrompt({ workspaceId: 'wsChat' })

/** Call the tool, wait for its card, and `answer` it after `before` has run: `{ card, said }`. */
async function ask(args, answer, before = () => {}) {
  const said = call(args)
  let done = false
  said.then(() => (done = true))
  while (!bar().asking) {
    if (done) assert.fail(`no card: ${await said}`)
    await new Promise((r) => setTimeout(r, 5))
  }
  const card = bar()
  before()
  structured.answer('wsChat', answer, { id: card.id })
  return { card, said: await said }
}

const writes = () => calls.filter((c) => !c.key.startsWith('GET')).map((c) => c.key)
const names = (n) => issues.get(n).labels.map((l) => l.name)

beforeEach(() => {
  refuses = {}
  calls.length = 0
  unattended = false
  books()
  issues = new Map([issue(1, { title: 'Add a toast', labels: ['p1'] }), issue(2, { title: 'Fix the queue' })])
})

test('a Yes labels each, off a card of what GitHub says', async () => {
  const { card, said } = await ask({ ready: [1, 2, 1] }, 'allow')
  assert.equal(card.head, 'Outpost is asking you')
  assert.equal(card.question, 'Label these 2 issues on r agent:ready, so they get built?')
  assert.deepEqual(card.options.map((o) => o.text), ['Yes — label 2 ready', 'No'])
  assert.deepEqual(card.card, { kind: 'files', title: 'To be labelled agent:ready', files: ['#1 p1 Add a toast', '#2 p2 Fix the queue'] })
  assert.equal(said, 'Labelled agent:ready on r: #1, #2')
  assert.deepEqual(names(1), ['p1', 'agent:ready'])
  assert.deepEqual(names(2), ['agent:ready'])
})

test('a No, and a chat ended with the card up, label none', async () => {
  const { said } = await ask({ ready: [1, 2] }, 'deny')
  assert.equal(said, 'The owner said no; nothing was done.')
  const waiting = call({ ready: [1] })
  while (!bar().asking) await new Promise((r) => setTimeout(r, 5))
  structured.denyAll('wsChat', 'The session was ended')
  assert.equal(await waiting, 'The owner said no; nothing was done.')
  assert.deepEqual(writes(), [])
})

test('a run nobody watches is refused with no card', async () => {
  unattended = true
  assert.equal(await call({ ready: [1, 2] }), 'A run with nobody watching cannot ask the owner, so nothing was done.')
  assert.equal(bar().asking, false)
  assert.deepEqual(writes(), [])
})

test('an issue edited, closed or taken between the card and the Yes is left out, a comment is not an edit', async () => {
  issues = new Map([1, 2, 3, 4, 5, 6].map((n) => issue(n)))
  const { said } = await ask({ ready: [1, 2, 3, 4, 5, 6] }, 'allow', () => {
    issues.get(1).title = 'Something else'
    issues.get(2).body = 'Do something else'
    issues.get(3).state = 'closed'
    issues.get(4).labels = [{ name: 'agent:working' }]
    issues.get(5).labels = [{ name: 'agent:stuck' }]
    Object.assign(issues.get(6), { updated_at: '2030-01-01', comments: 9 })
  })
  assert.equal(
    said,
    'Labelled agent:ready on r: #6\nNot labelled:\n#1 — edited since the card was made\n#2 — edited since the card was made\n#3 — closed\n#4 — held by agent:working\n#5 — given agent:stuck since the card was made'
  )
  assert.deepEqual(writes(), [`POST ${R}/issues/6/labels`])
})

test('what cannot be labelled is listed with why; a stuck or needs-you one is sent back, and the card says so', async () => {
  issues = new Map([
    issue(1, { state: 'closed' }),
    issue(2, { pull: true }),
    issue(3, { labels: ['agent:working'] }),
    issue(4, { labels: ['Agent:Review', 'agent:stuck'] }),
    issue(5, { labels: ['agent:ready'] }),
    issue(6, { labels: ['agent:stuck'] }),
    issue(7, { labels: ['agent:ready', 'Agent:Needs-You'] }),
  ])
  const { card, said } = await ask({ ready: [1, 2, 3, 4, 5, 6, 7, 8] }, 'allow')
  assert.deepEqual(card.card.files, [
    '#6 p2 T6 — also removes agent:stuck',
    '#7 p2 T7 — also removes Agent:Needs-You',
    'Left out: #1 T1 — closed',
    'Left out: #2 T2 — a pull request',
    'Left out: #3 T3 — held by agent:working',
    'Left out: #4 T4 — held by agent:review',
    'Left out: #5 T5 — already labelled agent:ready',
    'Left out: #8 — there is no such issue',
  ])
  assert.match(said, /^Labelled agent:ready on r: #6 \(removed agent:stuck\), #7 \(removed Agent:Needs-You\)\nNot labelled:\n#1 — closed\n/)
  assert.deepEqual(writes(), [`DELETE ${R}/issues/6/labels/agent%3Astuck`, `POST ${R}/issues/6/labels`, `DELETE ${R}/issues/7/labels/Agent%3ANeeds-You`, `POST ${R}/issues/7/labels`])

  calls.length = 0
  assert.equal(await call({ ready: [1] }), 'Nobody was asked: none of these can be labelled.\nNot labelled:\n#1 — closed')
  assert.equal(bar().asking, false)
})

test('GitHub refusing one part way says which were labelled and which were not', async () => {
  issues = new Map([issue(1), issue(2), issue(3, { labels: ['agent:stuck'] }), issue(4), issue(5)])
  refuses[`POST ${R}/issues/3/labels`] = [500, 'Server Error']
  refuses[`POST ${R}/issues/4/labels`] = [403, 'Resource not accessible by personal access token']
  const { said } = await ask({ ready: [1, 2, 3, 4, 5] }, 'allow')
  assert.match(said, /^Labelled agent:ready on r: #1, #2, #5\nNot labelled:\n#3 — GitHub 500: Server Error; agent:stuck was already removed\n#4 — GitHub 403: .*needs the Issues permission set to Read and write[^\n]*$/)
})

test('`ready` goes alone, 1 to 20 issues, and agent:ready is still never removed', async () => {
  for (const extra of [{ number: 1 }, { add: ['bug'] }, { remove: ['agent:ready'] }]) assert.match(await call({ ready: [1], ...extra }), /^Error: `ready` goes with no/)
  for (const ready of [[], 1, Array.from({ length: 21 }, (_, i) => i + 1)]) assert.match(await call({ ready }), /^Error: ready is a list of 1 to 20 issue numbers/)
  assert.match(await call({ number: 1, remove: ['Agent:Ready'] }), /^Error: agent:ready is the owner's label/)
  assert.equal(calls.length, 0)
})

test("a subagent's call is refused by the hook, the chat's own and other calls are not", () => {
  const payload = { hook_event_name: 'PreToolUse', agent_id: 'a1b2c3d4', tool_name: 'mcp__outpost__github_issue_label', tool_input: { ready: [1] } }
  assert.equal(readyDecision(payload).permissionDecision, 'deny')
  assert.equal(readyDecision({ ...payload, tool_input: { review: [1] } }).permissionDecision, 'deny')
  for (const other of [{ agent_id: undefined }, { tool_input: { number: 1, add: ['bug'] } }, { tool_name: 'mcp__outpost__github_issue_create' }, { hook_event_name: 'PostToolBatch' }]) {
    assert.equal(readyDecision({ ...payload, ...other }), null)
  }
})

test('agent:review on a yes: agent:stuck comes off, and the card says so', async () => {
  issues = new Map([issue(1, { title: 'Built', labels: ['p1', 'agent:stuck'] }), issue(2, { labels: ['agent:ready'] })])
  books(built(1, 8), built(2, 9))
  const { card, said } = await ask({ review: [1, 2] }, 'allow')
  assert.equal(card.question, 'Label these 2 on r agent:review, so they are reviewed?')
  assert.deepEqual(card.options.map((o) => o.text), ['Yes — label 2 for review', 'No'])
  assert.deepEqual(card.card, { kind: 'files', title: 'To be labelled agent:review', files: ['#1 Built — also removes agent:stuck', '#2 T2 — also removes agent:ready'] })
  assert.equal(said, 'Labelled agent:review on r: #1 (removed agent:stuck), #2 (removed agent:ready)')
  assert.deepEqual(writes(), [`DELETE ${R}/issues/1/labels/agent%3Astuck`, `POST ${R}/issues/1/labels`, `DELETE ${R}/issues/2/labels/agent%3Aready`, `POST ${R}/issues/2/labels`])
  assert.deepEqual(names(1), ['p1', 'agent:review'])
})

test('agent:ready comes off before a held label, and refused, nothing else does', async () => {
  issues = new Map([issue(1, { labels: ['agent:stuck', 'agent:review', 'agent:ready'] })])
  books(built(1, 8))
  refuses[`DELETE ${R}/issues/1/labels/agent%3Aready`] = [500, 'Server Error']
  const { card, said } = await ask({ review: [1] }, 'allow')
  assert.deepEqual(card.card.files, ['#1 T1 — also removes agent:ready and agent:stuck — agent:review is on it, and is put on again'])
  assert.equal(said, 'Nothing was labelled on r.\nNot labelled:\n#1 — GitHub 500: Server Error')
  assert.deepEqual(writes(), [`DELETE ${R}/issues/1/labels/agent%3Aready`])
  assert.deepEqual(names(1), ['agent:stuck', 'agent:review', 'agent:ready'])
})

test('a No to agent:review changes nothing, and a run nobody watches is refused with no card', async () => {
  issues = new Map([issue(1, { labels: ['agent:stuck'] })])
  books(built(1, 8))
  assert.equal((await ask({ review: [1] }, 'deny')).said, 'The owner said no; nothing was done.')
  unattended = true
  assert.equal(await call({ review: [1] }), 'A run with nobody watching cannot ask the owner, so nothing was done.')
  assert.equal(bar().asking, false)
  assert.deepEqual(writes(), [])
  assert.deepEqual(names(1), ['agent:stuck'])
})

test('a pull request keeping the label from last time has it put on again, for a new event', async () => {
  issues = new Map([issue(4, { pull: true, labels: ['agent:review'] })])
  books(chats(4))
  const { card, said } = await ask({ review: [4] }, 'allow')
  assert.equal(card.question, 'Label #4 on r agent:review, so it is reviewed?')
  assert.deepEqual(card.card.files, ['#4 T4 — agent:review is on it, and is put on again'])
  assert.equal(said, 'Labelled agent:review on r: #4')
  assert.deepEqual(writes(), [`DELETE ${R}/issues/4/labels/agent%3Areview`, `POST ${R}/issues/4/labels`])
})

test('agent:review goes only where it starts a review', async () => {
  issues = new Map([
    issue(1, { labels: ['agent:stuck'] }),
    issue(2),
    issue(3, { pull: true }),
    issue(4, { labels: ['agent:working'] }),
    issue(5, { pull: true, state: 'closed' }),
    ...[10, 11, 12, 13, 14].map((n) => issue(n, { pull: true })),
    issue(15),
  ])
  // #3 is the lane's, whatever its text says; #10 is in no books; #14's chat is gone.
  books(built(1, 3), built(4, 7), chats(11, { stage: 'waiting' }), chats(12, { stage: 'told' }), chats(13, { stage: 'review' }), chats(14, { chat: 'wsGone' }), built(15, 16, { stage: 'waiting' }))
  const { card, said } = await ask({ review: [1, 2, 3, 4, 5, 6, 10, 11, 12, 13, 14, 15] }, 'allow')
  assert.deepEqual(card.card.files, [
    '#1 T1 — also removes agent:stuck',
    "Left out: #2 T2 — the lane has no pull request for it (a chat's is named by its own number)",
    'Left out: #3 T3 — the lane built it: name its issue, #1',
    'Left out: #4 T4 — held by agent:working',
    'Left out: #5 T5 — closed',
    'Left out: #6 — there is no such issue',
    'Left out: #10 T10 — the lane does not have this pull request, so the label would start nothing',
    'Left out: #11 T11 — it is approved and waits for you, so it is not reviewed again',
    'Left out: #12 T12 — its chat has what to change, and a new push is reviewed',
    'Left out: #13 T13 — its review is already to come',
    'Left out: #14 T14 — its chat is gone, so nothing more is done with it',
    'Left out: #15 T15 — it is approved and waits for you, so it is not reviewed again',
  ])
  assert.match(said, /^Labelled agent:review on r: #1 \(removed agent:stuck\)\nNot labelled:\n#2 — /)
})

test("with its repo's reviews or building off, agent:review is not asked about", async () => {
  issues = new Map([issue(1, { labels: ['agent:stuck'] }), issue(4, { pull: true })])
  books(built(1, 8), chats(4))
  await saveRepo({ ...repo, autoImplement: false, reviewChatPulls: false })
  try {
    assert.equal(await call({ review: [1, 4] }), "Nobody was asked: none of these can be labelled.\nNot labelled:\n#1 — its repo has building turned off\n#4 — its repo has reviews of chats' pull requests turned off")
    assert.equal(bar().asking, false)
  } finally {
    await saveRepo(repo)
  }
})

test('`review` goes alone, 1 to 20 numbers', async () => {
  for (const extra of [{ number: 1 }, { add: ['bug'] }, { ready: [1] }]) assert.match(await call({ review: [1], ...extra }), /goes with no/)
  assert.match(await call({ review: [] }), /^Error: review is a list of 1 to 20 issue numbers/)
  assert.match(await call({ number: 1, add: ['Agent:Review'] }), /^Error: agent:review is how the owner/)
  assert.equal(calls.length, 0)
})
