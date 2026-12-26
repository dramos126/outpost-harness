// The GitHub writes a chat makes (integrations-ci.md, *GitHub writes*): the four tools as a
// session calls them, `agent:ready` refused from both that send labels, a verdict on the token
// account's own pull request posted as a comment, and a permission refusal that names the
// permission. GitHub is a stubbed fetch; settings, the token and the catalogue are real, in a
// temp folder.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-ghw-'))
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })

const { saveIntegration } = await import('../server/integrations.mjs')
const { saveRepo } = await import('../server/workspaces/catalogue.mjs')
const { configureMcp, handleMcp, mintMcpToken } = await import('../server/mcp/index.mjs')
const structured = await import('../server/launchers/structured.mjs')
const { chatEditedSince } = await import('../server/state/owner-posts.mjs')

await saveIntegration('github', { token: 'tok' })
await saveRepo({ name: 'r', url: 'https://github.com/o/r.git' })

/** `'METHOD /path'` to what GitHub answers: a body, `[status, body]`, or a function of the call's body. */
let routes = {}
const calls = []
const real = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  if (!String(url).startsWith('https://api.github.com')) return real(url, init)
  const key = `${init.method || 'GET'} ${String(url).replace('https://api.github.com', '')}`
  const body = init.body ? JSON.parse(init.body) : undefined
  calls.push({ key, body })
  let answer = routes[key] ?? [404, { message: 'Not Found' }]
  if (typeof answer === 'function') answer = answer(body)
  const [status, data] = Array.isArray(answer) && typeof answer[0] === 'number' ? answer : [200, answer]
  return new Response(JSON.stringify(data), { status })
}

let target = { name: 'r', url: 'https://github.com/o/r.git', branch: 'work', pr: 7 }
let unattended = false
configureMcp({ githubRepoFor: async () => target, routineContextFor: async () => ({ unattended }) })
const mcp = http.createServer(handleMcp)
await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
after(() => {
  mcp.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})
const token = await mintMcpToken('wsChat', ['work', 'github'])

async function rpc(method, params) {
  const r = await real(`http://127.0.0.1:${mcp.address().port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return (await r.json()).result
}
const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).content[0].text

beforeEach(() => {
  routes = {}
  calls.length = 0
  unattended = false
  target = { name: 'r', url: 'https://github.com/o/r.git', branch: 'work', pr: 7 }
})

const WRITES = ['github_issue_create', 'github_issue_comment', 'github_issue_label', 'github_pull_review']
const R = '/repos/o/r'

test('the four are offered beside the pull request tool', async () => {
  const names = (await rpc('tools/list')).tools.map((t) => t.name)
  for (const n of ['github_open_pull_request', ...WRITES]) assert.ok(names.includes(n), n)
})

test('agent:ready is refused by both tools that send labels, in any case, before GitHub is called', async () => {
  for (const label of ['agent:ready', 'Agent:Ready', ' AGENT:READY ']) {
    for (const [name, args] of [
      ['github_issue_create', { title: 't', body: 'b', labels: ['bug', label] }],
      ['github_issue_label', { number: 3, add: [label] }],
      ['github_issue_label', { number: 3, add: ['bug'], remove: [label] }],
    ]) {
      assert.match(await call(name, args), /^Error: agent:ready is the owner's label/, `${name} ${label}`)
    }
  }
  // GitHub reads a label object too, so only names get through.
  assert.match(await call('github_issue_create', { title: 't', body: 'b', labels: [{ name: 'agent:ready' }] }), /a list of label names/)
  assert.match(await call('github_issue_label', { number: 3, add: 'agent:ready' }), /a list of label names/)
  assert.equal(calls.length, 0)
})

test('a removal cannot be turned into a removal of everything', async () => {
  assert.match(await call('github_issue_label', { number: 3, remove: [''] }), /Name a label/)
  assert.match(await call('github_issue_label', { number: 3, remove: ['..'] }), /not label names/)
  assert.equal(calls.length, 0)
})

test('an issue is filed with its labels and GitHub dependencies', async () => {
  routes[`GET ${R}/issues/4`] = { number: 4, id: 400 }
  routes[`POST ${R}/issues`] = [201, { number: 12, html_url: 'https://github.com/o/r/issues/12', labels: [{ name: 'bug' }] }]
  routes[`POST ${R}/issues/12/dependencies/blocked_by`] = [201, {}]
  const said = await call('github_issue_create', { title: 't', body: 'b', labels: ['bug'], blockedBy: [4] })
  assert.equal(said, 'Filed #12 on r: https://github.com/o/r/issues/12\nLabels: bug\nBlocked by #4')
  assert.deepEqual(calls[1].body, { title: 't', body: 'b', labels: ['bug'] })
  assert.deepEqual(calls[2].body, { issue_id: 400 })
})

test('a blocker that is not an issue files nothing; one that will not link says the issue exists', async () => {
  assert.match(await call('github_issue_create', { title: 't', body: 'b', blockedBy: [99] }), /there is no issue #99. No issue was filed/)
  assert.ok(!calls.some((c) => c.key.startsWith('POST')))

  routes[`GET ${R}/issues/4`] = { number: 4, id: 400 }
  routes[`POST ${R}/issues`] = [201, { number: 12, html_url: 'u', labels: [] }]
  routes[`POST ${R}/issues/12/dependencies/blocked_by`] = [422, { message: 'Validation Failed' }]
  const said = await call('github_issue_create', { title: 't', body: 'b', blockedBy: [4] })
  assert.match(said, /^Filed #12[\s\S]*do not file it again. Not recorded as blocking it: #4 — GitHub 422/)
})

test('comment, and labels added and removed', async () => {
  routes[`POST ${R}/issues/3/comments`] = [201, { html_url: 'c' }]
  assert.equal(await call('github_issue_comment', { number: 3, body: 'hi' }), 'Commented on #3: c')

  routes[`POST ${R}/issues/3/labels`] = [{ name: 'bug' }, { name: 'area: ui' }]
  routes[`DELETE ${R}/issues/3/labels/area%3A%20ui`] = [{ name: 'bug' }]
  const said = await call('github_issue_label', { number: 3, add: ['bug'], remove: ['area: ui', 'gone'] })
  assert.equal(said, '#3 labels now: bug\nWas not on it: gone')
})

const LINES = [{ path: 'a.js', line: 3, body: 'here' }]
const SENT = [{ path: 'a.js', line: 3, side: 'RIGHT', body: 'here' }]

test("another account's pull request takes the verdict as it is", async () => {
  routes[`POST ${R}/pulls/7/reviews`] = { html_url: 'v' }
  assert.equal(await call('github_pull_review', { verdict: 'approve', body: 'good', comments: LINES }), 'Reviewed #7 (approve), 1 line comment: v')
  assert.deepEqual(calls.map((c) => c.body), [{ event: 'APPROVE', body: 'good', comments: SENT }])
})

/** GitHub as it answers the author: a verdict is refused, a comment is taken. */
const authorOnly = (words) => (body) => (body.event === 'COMMENT' ? { html_url: 'v' } : [422, { message: 'Unprocessable Entity', errors: [words] }])

test("on its own pull request the verdict is a comment's first line, the line comments kept, and the result says so", async () => {
  for (const [verdict, words] of [['approve', 'Can not approve your own pull request'], ['request_changes', 'Can not request changes on your own pull request']]) {
    calls.length = 0
    routes[`POST ${R}/pulls/7/reviews`] = authorOnly(words)
    const said = await call('github_pull_review', { number: 7, verdict, body: 'why', comments: LINES })
    assert.match(said, new RegExp(`^Posted on #7 as a comment review, not as ${verdict}: .*"Outpost verdict: ${verdict}", 1 line comment: v$`))
    assert.deepEqual(calls.at(-1).body, { event: 'COMMENT', body: `Outpost verdict: ${verdict}\n\nwhy`, comments: SENT })
    assert.equal(calls.at(-1).body.body.split('\n')[0], `Outpost verdict: ${verdict}`)
  }
})

test('the author is told apart by GitHub’s logins when its words change; another account’s 422 is passed on', async () => {
  routes[`POST ${R}/pulls/7/reviews`] = authorOnly('No.')
  routes['GET /user'] = { login: 'me' }
  routes[`GET ${R}/pulls/7`] = { user: { login: 'me' } }
  assert.match(await call('github_pull_review', { verdict: 'approve', body: 'ok' }), /as a comment review/)

  calls.length = 0
  routes[`GET ${R}/pulls/7`] = { user: { login: 'someone' } }
  const said = await call('github_pull_review', { verdict: 'approve', body: 'ok', comments: LINES })
  assert.match(said, /^Error: GitHub 422: Unprocessable Entity — No\.\. Nothing was posted; each line comment/)
  assert.equal(calls.filter((c) => c.key.startsWith('POST')).length, 1)
})

test('a missing permission is named', async () => {
  const no = [403, { message: 'Resource not accessible by personal access token' }]
  routes[`POST ${R}/issues`] = no
  routes[`POST ${R}/issues/3/comments`] = no
  routes[`POST ${R}/issues/3/labels`] = no
  routes[`POST ${R}/pulls/7/reviews`] = no
  assert.match(await call('github_issue_create', { title: 't', body: 'b' }), /needs the Issues permission set to Read and write/)
  assert.match(await call('github_issue_comment', { number: 3, body: 'b' }), /needs the Issues \(for a pull request, Pull requests\) permission/)
  assert.match(await call('github_issue_label', { number: 3, add: ['bug'] }), /needs the Issues /)
  assert.match(await call('github_pull_review', { verdict: 'comment', body: 'b' }), /needs the Pull requests permission set to Read and write/)

  routes[`POST ${R}/issues`] = [403, { message: 'Repository was archived so is read-only.' }]
  assert.doesNotMatch(await call('github_issue_create', { title: 't', body: 'b' }), /permission/)
})

test('a repo added by URL, not in Settings, is written on by none of the four', async () => {
  target = { name: 'x', url: 'https://github.com/other/x.git', branch: '', pr: 0 }
  for (const name of WRITES) assert.match(await call(name, { number: 1, title: 't', body: 'b', add: ['bug'], verdict: 'comment' }), /x is not in Settings › Repos/, name)
  assert.equal(calls.length, 0)
})

/** Issue 3 as GitHub holds it: read by `github_issue`, rewritten and closed by PATCH. */
function held({ title = 'Old title', body = 'Old words', labels = [], state = 'open', pull } = {}) {
  const issue = { number: 3, title, body, state, labels: labels.map((name) => ({ name })), comments: 0, html_url: 'u', ...(pull ? { pull_request: {} } : {}) }
  routes[`GET ${R}/issues/3`] = () => structuredClone(issue)
  routes[`PATCH ${R}/issues/3`] = (sent) => ({ ...Object.assign(issue, sent), updated_at: '2026-12-26T10:00:00Z' })
  return issue
}
const patches = () => calls.filter((c) => c.key.startsWith('PATCH')).map((c) => c.body)
const edit = (args) => call('github_issue_create', { number: 3, ...args })
const read = () => call('github_issue', { number: 3 })
const chatWrote = async () => [...(await chatEditedSince('o/r', 3, Date.parse('2026-12-26T10:00:00Z')))].sort()

test('an edit changes what differs, is written down as a chat’s, and only after a read of the words as they are', async () => {
  const issue = held()
  assert.match(await edit({ body: 'New words' }), /^Error: Read #3 with github_issue first/)
  await read()
  issue.body = 'Somebody else’s words'
  assert.match(await edit({ body: 'New words' }), /^Error: #3 changed since you read it/)
  assert.deepEqual(patches(), [])

  await read()
  assert.equal(await edit({ title: 'Old title', body: 'Old words' }), 'Edited the text of #3 on r: u')
  assert.equal(await edit({ title: 'New title' }), 'Edited the title of #3 on r: u', 'its own edit is one it has read')
  assert.equal(await edit({ title: 'New title' }), '#3 already reads that way; nothing was changed.')
  assert.deepEqual(patches(), [{ body: 'Old words' }, { title: 'New title' }])
  assert.deepEqual(await chatWrote(), ['text', 'title'])
  assert.match(await edit({}), /^Error: Give a new title, body or both/)
  assert.match(await edit({ title: 'x', labels: ['bug'] }), /labels are github_issue_label/)
})

test('an edit of a ready issue is refused, under any agent: label', async () => {
  for (const label of ['agent:ready', 'Agent:Working', 'agent:stuck']) {
    held({ labels: ['bug', label] })
    await read()
    assert.match(await edit({ body: 'New' }), new RegExp(`^Error: #3 is labelled ${label}, .*take the label off first`), label)
  }
  assert.deepEqual(patches(), [])
})

test('refused too when the label lands between the first look and the write, and nothing is written down', async () => {
  const issue = held()
  issue.number = 4
  routes[`GET ${R}/issues/4`] = routes[`GET ${R}/issues/3`]
  await call('github_issue', { number: 4 })
  let looks = 0
  routes[`GET ${R}/issues/4`] = () => ({ ...structuredClone(issue), labels: looks++ ? [{ name: 'agent:ready' }] : [] })
  assert.match(await call('github_issue_create', { number: 4, body: 'New' }), /^Error: #4 is labelled agent:ready/)
  assert.equal(looks, 2)
  assert.deepEqual(patches(), [])
  assert.deepEqual([...(await chatEditedSince('o/r', 4, 0))], [])
})

test('a body that moved under a title edit is not taken as read', async () => {
  const issue = held()
  await read()
  routes[`PATCH ${R}/issues/3`] = (sent) => ({ ...Object.assign(issue, { body: 'Somebody else’s words' }, sent) })
  assert.equal(await edit({ title: 'New title' }), 'Edited the title of #3 on r: u')
  assert.match(await edit({ body: 'New words' }), /^Error: #3 changed since you read it/)
  assert.deepEqual(patches(), [{ title: 'New title' }])
})

test('a body that was not all shown is not rewritten; its title still is', async () => {
  held({ body: 'x'.repeat(20_000) })
  await read()
  assert.match(await edit({ body: 'short' }), /did not give you all of #3's body/)
  assert.equal(await edit({ title: 'New title' }), 'Edited the title of #3 on r: u')
  assert.match(await edit({ body: 'short' }), /did not give you all/)
})

/** Close issue 3 and answer the card: `{ card, said }`. */
async function close(args, answer) {
  const said = call('github_issue_comment', { number: 3, ...args })
  let done = false
  said.then(() => (done = true))
  while (!structured.describePrompt({ workspaceId: 'wsChat' }).asking) {
    if (done) assert.fail(`no card: ${await said}`)
    await new Promise((r) => setTimeout(r, 5))
  }
  const card = structured.describePrompt({ workspaceId: 'wsChat' })
  structured.answer('wsChat', answer, { id: card.id })
  return { card, said: await said }
}
const writes = () => calls.filter((c) => !c.key.startsWith('GET')).map((c) => c.key)

test('a close asks with the number and title, comments, then closes with the reason', async () => {
  held()
  routes[`POST ${R}/issues/3/comments`] = [201, { html_url: 'https://github.com/o/r/issues/3#c' }]
  const { card, said } = await close({ close: 'not_planned', body: 'Superseded' }, 'allow')
  assert.equal(card.question, 'Close #3 “Old title” on r as not planned?')
  assert.deepEqual(card.card, { kind: 'files', title: 'To be closed as not planned', files: ['#3 Old title', 'With this comment: Superseded'] })
  assert.equal(said, 'Closed #3 on r as not_planned, with the comment.')
  assert.deepEqual(writes(), [`POST ${R}/issues/3/comments`, `PATCH ${R}/issues/3`])
  assert.deepEqual(patches(), [{ state: 'closed', state_reason: 'not_planned' }])
})

test('a no closes nothing, and a yes is asked every time', async () => {
  held()
  for (let i = 0; i < 2; i++) assert.equal((await close({ close: 'completed' }, 'deny')).said, 'The owner said no; nothing was done.')
  assert.deepEqual(writes(), [])
})

test('a run nobody watches cannot close, and nothing closes a closed issue', async () => {
  held()
  unattended = true
  assert.equal(await call('github_issue_comment', { number: 3, close: 'completed', body: 'done' }), 'A run with nobody watching cannot ask the owner, so nothing was done.')
  unattended = false
  held({ state: 'closed' })
  assert.match(await call('github_issue_comment', { number: 3, close: 'completed' }), /already closed/)
  assert.match(await call('github_issue_comment', { number: 3, close: 'duplicate' }), /close is one of completed, not_planned/)
  assert.equal(structured.describePrompt({ workspaceId: 'wsChat' }).asking, false)
  assert.deepEqual(writes(), [])
})

/** Pull request 5, labelled as one in review, as both of GitHub's reads of it hold it. */
function pulled({ title = 'Add a toast', body = 'Closes #3', state = 'open' } = {}) {
  const pr = { number: 5, title, body, state, labels: [{ name: 'agent:review' }], comments: 0, html_url: 'u', user: { login: 'me' } }
  routes[`GET ${R}/issues/5`] = () => ({ ...structuredClone(pr), pull_request: {} })
  routes[`GET ${R}/pulls/5`] = () => ({ ...structuredClone(pr), head: { ref: 'outpost/toast' }, base: { ref: 'main' } })
  routes[`GET ${R}/pulls/5/files?per_page=100`] = []
  routes[`PATCH ${R}/issues/5`] = (sent) => ({ ...Object.assign(pr, sent), updated_at: '2026-12-26T10:00:00Z' })
  routes[`PATCH ${R}/pulls/5`] = (sent) => Object.assign(pr, sent)
  return pr
}

test('a pull request is edited after either read, as it was read, with no card, in a run too', async () => {
  const pr = pulled()
  const editPull = (args) => call('github_issue_create', { number: 5, ...args })
  unattended = true
  assert.match(await editPull({ body: 'New words' }), /^Error: Read #5 with github_issue first/)
  await call('github_pull', { number: 5, diff: true })
  assert.match(await editPull({ body: 'New words' }), /^Error: Read #5/, 'its diff is not its text')
  await call('github_pull', { number: 5 })
  pr.title = 'Somebody else’s title'
  assert.match(await editPull({ body: 'New words' }), /^Error: #5 changed since you read it/)
  assert.deepEqual(patches(), [])

  await call('github_pull', { number: 5 })
  assert.equal(await editPull({ body: 'New words' }), 'Edited the text of #5 on r: u')
  await call('github_issue', { number: 5 })
  assert.equal(await editPull({ title: 'New title' }), 'Edited the title of #5 on r: u')
  assert.deepEqual(patches(), [{ body: 'New words' }, { title: 'New title' }])
  assert.equal(structured.describePrompt({ workspaceId: 'wsChat' }).asking, false)
  // On the owner's token, so written down as a chat's: GitHub would say the owner did it.
  assert.deepEqual([...(await chatEditedSince('o/r', 5, 0))].sort(), ['text', 'title'])
})

test('a body cut by one read is still whole from the one that showed it all', async () => {
  pulled({ body: 'x'.repeat(10_000) })
  await call('github_pull', { number: 5 })
  assert.match(await call('github_issue_create', { number: 5, body: 'short' }), /did not give you all/)
  await call('github_issue', { number: 5 })
  await call('github_pull', { number: 5 })
  assert.equal(await call('github_issue_create', { number: 5, body: 'short' }), 'Edited the text of #5 on r: u')
})

test('a pull request is closed on a yes alone, its branch named on the card and kept', async () => {
  pulled()
  routes[`POST ${R}/issues/5/comments`] = [201, { html_url: 'https://github.com/o/r/pull/5#c' }]
  const closePull = async (answer) => {
    const said = call('github_issue_comment', { number: 5, close: 'not_planned', body: 'Superseded' })
    while (!structured.describePrompt({ workspaceId: 'wsChat' }).asking) await new Promise((r) => setTimeout(r, 5))
    const card = structured.describePrompt({ workspaceId: 'wsChat' })
    structured.answer('wsChat', answer, { id: card.id })
    return { card, said: await said }
  }
  assert.equal((await closePull('deny')).said, 'The owner said no; nothing was done.')
  assert.deepEqual(writes(), [])

  const { card, said } = await closePull('allow')
  assert.equal(card.question, 'Close pull request #5 “Add a toast” on r without merging it?')
  assert.deepEqual(card.card, { kind: 'files', title: 'To be closed, not merged', files: ['#5 Add a toast', 'Branch outpost/toast, which is kept', 'With this comment: Superseded'] })
  assert.equal(said, 'Closed pull request #5 on r unmerged, its branch kept, with the comment.')
  assert.deepEqual(writes(), [`POST ${R}/issues/5/comments`, `PATCH ${R}/pulls/5`])
  assert.deepEqual(patches(), [{ state: 'closed' }])
})

test('a run nobody watches cannot close a pull request, and a closed one is not closed again', async () => {
  pulled()
  unattended = true
  assert.equal(await call('github_issue_comment', { number: 5, close: 'completed' }), 'A run with nobody watching cannot ask the owner, so nothing was done.')
  unattended = false
  pulled({ state: 'closed' })
  assert.match(await call('github_issue_comment', { number: 5, close: 'completed' }), /already closed/)
  assert.deepEqual(writes(), [])
})
