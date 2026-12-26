// The agent lane's own GitHub calls (docs/modules/integrations-ci.md): the labels only the server
// moves, whether an issue is still what the owner approved, and whose words on a pull request
// count. GitHub is a stubbed fetch; settings and the token are real, in a temp folder.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-ghlane-'))
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

// A record of what chats posted that goes back before every time used here.
const POSTS = path.join(process.env.OUTPOST_DATA, 'owner-posts.json')
const keeps = (record) => (fs.mkdirSync(path.dirname(POSTS), { recursive: true }), fs.writeFileSync(POSTS, typeof record === 'string' ? record : JSON.stringify(record)), posts.forgetPosts())
const kept = () => JSON.parse(fs.readFileSync(POSTS, 'utf8')).posts
const posts = await import('../server/state/owner-posts.mjs')
const lane = await import('../server/integrations.mjs')
await lane.saveIntegration('github', { token: 'tok' })
const REPO = 'https://github.com/o/r.git'

const at = (minute) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString().replace('.000', '')
let gh
const calls = []
beforeEach(() => {
  calls.length = 0
  keeps({ since: 0, posts: [] })
  gh = {
    issue: { title: 'T', body: 'Do it', state: 'OPEN', lastEditedAt: null, userContentEdits: { nodes: [], pageInfo: { hasNextPage: false } } },
    events: [labelled('Me', 10)],
    comments: [],
    lines: [],
    reviews: [],
  }
})
const labelled = (who, minute, event = 'labeled') => ({ id: minute, event, actor: { login: who }, label: { name: 'agent:ready' }, created_at: at(minute) })
const renamed = (who, minute) => ({ id: minute, event: 'renamed', actor: who ? { login: who } : null, created_at: at(minute), rename: { from: 'a', to: 'T' } })
const edited = (...list) => {
  gh.issue.userContentEdits.nodes = list.map(([who, minute]) => ({ editedAt: at(minute), editor: who ? { login: who } : null }))
  gh.issue.lastEditedAt = at(Math.max(...list.map(([, m]) => m)))
}

globalThis.fetch = async (url, { method = 'GET', body } = {}) => {
  const u = new URL(url)
  calls.push(`${method} ${decodeURIComponent(u.pathname)}${body && u.pathname !== '/graphql' ? ` ${body}` : ''}`)
  const answer = (data, status = 200) => new Response(JSON.stringify(data), { status })
  if (u.pathname === '/user') return answer({ login: 'me' })
  if (u.pathname === '/graphql') return answer(gh.errors ? { data: null, errors: gh.errors } : { data: { repository: { issue: gh.issue } } })
  if (u.pathname.endsWith('/events')) return gh.events ? answer(gh.events) : answer({ message: 'no' }, 502)
  if (method === 'GET' && u.pathname === '/repos/o/r/issues/7/comments') return answer(gh.comments)
  if (u.pathname === '/repos/o/r/pulls/7/comments') return answer(gh.lines)
  if (method === 'GET' && u.pathname === '/repos/o/r/pulls/7/reviews') return answer(gh.reviews)
  if (u.pathname === '/repos/o/r/pulls') return answer(gh.pulls)
  if (u.pathname.startsWith('/repos/o/r/commits/')) return answer({ commit: { committer: { date: at(20) } } })
  if (method === 'POST' && gh.post) return gh.post(JSON.parse(body), u.pathname)
  if (method === 'DELETE' && gh.absent) return answer({ message: 'Label does not exist' }, 404)
  return answer([])
}
const approved = (options) => lane.githubApprovedIssue(REPO, 3, options)

test('an issue nobody edited, or only the owner did, is what they approved', async () => {
  assert.deepEqual(await approved(), { title: 'T', body: 'Do it', approvedAt: at(10), edited: null })
  edited(['ME', 12], ['stranger', 5])
  gh.events.push(renamed('me', 13), renamed('stranger', 9))
  assert.equal((await approved()).edited, null, 'a stranger before the label does not count: the owner read that')
})

test('a stranger’s edit after the label, in its second, or by nobody GitHub names', async () => {
  edited(['stranger', 11], ['me', 12])
  assert.deepEqual((await approved()).edited, { who: 'stranger', at: at(11), what: 'text' })
  edited(['stranger', 10])
  assert.equal((await approved()).edited.who, 'stranger')
  edited([null, 11])
  assert.equal((await approved()).edited.who, '')
  edited(['me', 1])
  gh.events.push(renamed('other', 20))
  assert.deepEqual((await approved()).edited, { who: 'other', at: at(20), what: 'title' })
})

test('labelled again after the edit, it is approved again; since keeps an earlier approval', async () => {
  edited(['stranger', 11])
  gh.events = [labelled('me', 10), labelled('outpost-dev[bot]', 12, 'unlabeled'), labelled('me', 13)]
  assert.equal((await approved()).edited, null)
  gh.events = [labelled('me', 10), labelled('outpost-dev[bot]', 12, 'unlabeled')]
  assert.equal((await approved({ since: at(10) })).edited.who, 'stranger')
  assert.equal((await approved({ since: at(12) })).edited, null, 'a label moved by outpost-dev is no edit')
})

test('a chat’s edit goes out as the owner and is not taken for their word, unless they label it again', async () => {
  const chat = (fields, minute) => posts.notedEdit({ repo: 'o/r', number: 3, fields }, async () => ({ updated_at: at(minute) }))
  await chat(['text'], 5)
  edited(['me', 5])
  assert.equal((await approved()).edited, null, 'before the label: they read it')
  await chat(['text'], 11)
  edited(['me', 11])
  assert.deepEqual((await approved()).edited, { who: 'me', at: at(11), what: 'text', chat: true })
  edited(['me', 11], ['me', 12])
  assert.equal((await approved()).edited.chat, true, 'their own edit on top does not approve what the chat wrote')
  gh.events.push(labelled('me', 13, 'unlabeled'), labelled('me', 14))
  assert.equal((await approved()).edited, null)

  gh.events = [labelled('me', 10)]
  posts.forgetPosts()
  edited(['me', 1])
  gh.events.push(renamed('me', 15))
  assert.equal((await approved()).edited, null, 'the owner’s own rename')
  await chat(['title'], 15)
  assert.equal((await approved()).edited.what, 'title')
})

test('a chat’s edit whose answer was lost is kept; one GitHub refused is not', async () => {
  const lost = (status) => posts.notedEdit({ repo: 'o/r', number: 3, fields: ['text'] }, async () => Promise.reject(Object.assign(new Error('no'), { status })))
  await assert.rejects(lost(403))
  assert.equal((await posts.chatEditedSince('o/r', 3, 0)).size, 0)
  await assert.rejects(lost(502))
  assert.deepEqual([...(await posts.chatEditedSince('o/r', 3, Date.now()))], ['text'])
})

test('whatever GitHub leaves unsaid throws, and is never read as unedited', async () => {
  const broken = {
    'refused with a 200': () => (gh.errors = [{ message: 'Something went wrong' }]),
    'no issue': () => (gh.issue = null),
    'no text': () => delete gh.issue.body,
    'no edit list': () => (gh.issue.userContentEdits = null),
    'no last edit': () => delete gh.issue.lastEditedAt,
    'more edits than were given': () => (gh.issue.userContentEdits.pageInfo.hasNextPage = true),
    'an edit it does not list': () => (gh.issue.lastEditedAt = at(11)),
    'an edit with no time': () => (gh.issue.userContentEdits.nodes = [{ editor: { login: 'me' } }]),
    'no events': () => (gh.events = null),
    'a label by somebody else': () => (gh.events = [labelled('stranger', 10)]),
    'a label since removed': () => gh.events.push(labelled('me', 11, 'unlabeled')),
    closed: () => (gh.issue.state = 'CLOSED'),
  }
  const whole = structuredClone(gh)
  for (const [name, breaks] of Object.entries(broken)) {
    gh = structuredClone(whole)
    breaks()
    await assert.rejects(approved(), Error, name)
  }
})

test('the lane’s labels: the new one on before the old ones off, agent:ready never on', async () => {
  gh.absent = true
  await lane.githubLaneLabels(REPO, 3, { add: 'agent:working', remove: ['agent:ready'] })
  assert.deepEqual(calls, ['POST /repos/o/r/issues/3/labels {"labels":["agent:working"]}', 'DELETE /repos/o/r/issues/3/labels/agent:ready'])
  await assert.rejects(lane.githubLaneLabels(REPO, 3, { add: 'agent:ready' }), /does not apply/)
})

test('only the owner’s words on a pull request, and only the ones after the hand-over', async () => {
  const say = (login, minute, body = 'x') => ({ user: { login }, created_at: at(minute), body })
  gh.comments = [say('me', 1), say('stranger', 5), say('Me', 6, 'the button is grey'), say('outpost-dev[bot]', 7), say('me', 8, '  ')]
  gh.lines = [{ ...say('me', 4, 'here'), path: 'a.js', line: 3 }, { ...say('me', 1, 'and there'), path: 'a.js', line: 5, pull_request_review_id: 31 }]
  gh.reviews = [{ id: 31, user: { login: 'me' }, state: 'COMMENTED', submitted_at: at(9), body: 'and this' }, { id: 32, user: { login: 'stranger' }, state: 'APPROVED', submitted_at: at(9), body: 'fine' }]
  assert.deepEqual((await lane.githubOwnerSaid(REPO, 7, at(2))).said, [
    { at: at(4), what: 'on a.js:3', body: 'here' },
    { at: at(6), what: 'comment', body: 'the button is grey' },
    { at: at(9), what: 'on a.js:5', body: 'and there' }, // written before the hand-over, sent after it
    { at: at(9), what: 'review', body: 'and this' },
  ])
  gh.events = [{ id: 1, event: 'ready_for_review', actor: { login: 'me' }, created_at: at(1) }, { id: 2, event: 'ready_for_review', actor: { login: 'stranger' }, created_at: at(3) }]
  assert.deepEqual(await lane.githubReadyBy(REPO, 7), { who: 'stranger', owner: false })
  gh.events = []
  await assert.rejects(lane.githubReadyBy(REPO, 7), /does not say who/)
})

test('an approval whose label is off since is found only when asked for', async () => {
  gh.events = [labelled('me', 10), labelled('outpost-dev[bot]', 12, 'unlabeled')]
  await assert.rejects(approved())
  assert.equal((await approved({ was: true })).approvedAt, at(10))
  gh.events = [labelled('stranger', 10), labelled('outpost-dev[bot]', 12, 'unlabeled')]
  await assert.rejects(approved({ was: true }))
})

test('what the lane finds again on GitHub: its open pull requests, who labelled one, when it last spoke, its review of a commit', async () => {
  const BOT = 'outpost-dev[bot]'
  const pull = (number, login, body, from = 'o/r') => ({ number, html_url: `u${number}`, draft: false, body, user: { login }, head: { ref: `b${number}`, sha: 's', repo: { full_name: from } }, base: { ref: 'main', repo: { full_name: 'o/r' } } })
  gh.pulls = [pull(7, BOT, 'Did it.\n\nCloses #3'), pull(8, 'stranger', 'Closes #4'), pull(9, BOT, 'Closes #5', 'fork/r'), pull(10, BOT, 'encloses #6')]
  assert.deepEqual(await lane.githubOpenPullsBy(REPO, BOT), [
    { number: 7, url: 'u7', draft: false, branch: 'b7', base: 'main', sha: 's', issue: 3 },
    { number: 10, url: 'u10', draft: false, branch: 'b10', base: 'main', sha: 's', issue: 0 },
  ])
  assert.deepEqual(await lane.githubLabelledBy(REPO, 7, 'agent:ready'), { who: 'Me', owner: true, at: at(10) })
  assert.deepEqual(await lane.githubLabelledBy(REPO, 7, 'agent:review'), { who: '', owner: false, at: '' })
  gh.comments = [{ user: { login: BOT }, created_at: at(25) }, { user: { login: 'me' }, created_at: at(40) }]
  assert.equal(Date.parse(await lane.githubLastSay(REPO, 7, { who: BOT, sha: 's' })), Date.parse(at(25)))
  gh.comments = []
  assert.equal(Date.parse(await lane.githubLastSay(REPO, 7, { who: BOT, sha: 's' })), Date.parse(at(20)))
  const review = (login, state, commit_id, body) => ({ user: { login }, state, commit_id, body })
  gh.reviews = [review(BOT, 'CHANGES_REQUESTED', 's', 'no'), review(BOT, 'APPROVED', 'old', 'yes'), review('stranger', 'APPROVED', 's', 'yes')]
  assert.deepEqual(await lane.githubReviewOf(REPO, 7, { who: BOT, commit: 's' }), { verdict: 'request_changes', body: 'no' })
  assert.equal(await lane.githubReviewOf(REPO, 7, { who: BOT, commit: 'new' }), null)
  await lane.githubPullReview(REPO, 7, { verdict: 'approve', body: 'fine', commit: 's' })
  assert.match(calls.at(-1), /reviews .*"commit_id":"s"/)
})

// ── what a chat posted with the owner's token ──

const words = async (since = at(2)) => (await lane.githubOwnerSaid(REPO, 7, since)).said.map((s) => s.body)
const answered = (data, status = 200) => new Response(JSON.stringify(data), { status })
/** GitHub takes a post, under the owner's account, and answers as `reply` says. */
const takes = (reply = answered) => (gh.post = (sent, where) => {
  const list = where.endsWith('/reviews') ? gh.reviews : gh.comments
  const made = { id: 900 + list.length, user: { login: 'me' }, body: sent.body, html_url: 'https://github.com/o/r/pull/7#x', ...(list === gh.reviews ? { state: 'COMMENTED', submitted_at: at(20) } : { created_at: at(20) }) }
  list.push(made)
  for (const c of sent.comments || []) gh.lines.push({ id: 50, user: { login: 'me' }, created_at: at(20), pull_request_review_id: made.id, path: c.path, line: c.line, body: c.body })
  return reply(made)
})
const byOwner = (body, minute = 30) => gh.comments.push({ id: minute, user: { login: 'me' }, created_at: at(minute), body })

test('a comment and a review posted by a tool are never the owner’s, line comments included, over a restart too', async () => {
  takes()
  await lane.githubIssueComment(REPO, 7, 'Chat: rename it')
  await lane.githubPullReview(REPO, 7, { verdict: 'comment', body: 'Chat: a review', comments: [{ path: 'a.js', line: 3, body: 'Chat: here' }] })
  byOwner('Mine')
  // The owner's own review, and a line comment in it.
  gh.reviews.push({ id: 60, user: { login: 'me' }, state: 'COMMENTED', submitted_at: at(31), body: 'Mine too' })
  gh.lines.push({ id: 61, user: { login: 'me' }, created_at: at(31), pull_request_review_id: 60, path: 'a.js', line: 4, body: 'And here' })
  assert.deepEqual((await words()).sort(), ['And here', 'Mine', 'Mine too'])
  posts.forgetPosts()
  assert.deepEqual((await words()).sort(), ['And here', 'Mine', 'Mine too'])
  assert.ok(!fs.readFileSync(POSTS, 'utf8').includes('Chat:'), 'no copy of what was written')
})

test('the verdict GitHub takes only as a comment is a chat’s too, and the one it refused leaves nothing', async () => {
  takes()
  const take = gh.post
  gh.post = (sent, where) => (sent.event === 'APPROVE' ? answered({ message: 'Unprocessable', errors: ['Can not approve your own pull request'] }, 422) : take(sent, where))
  assert.equal((await lane.githubPullReview(REPO, 7, { verdict: 'approve', body: 'fine' })).asComment, true)
  assert.deepEqual(await words(), [])
  assert.equal(kept().length, 1)
})

test('a post still under way holds the reading; written down before it is sent', async () => {
  let go
  const sent = new Promise((resolve) => {
    takes()
    const take = gh.post
    gh.post = async (...a) => {
      assert.equal(kept().length, 1, 'on disk already')
      resolve()
      await new Promise((r) => (go = r))
      return take(...a)
    }
  })
  const posting = lane.githubIssueComment(REPO, 7, 'x')
  await sent
  await assert.rejects(words(), /still on its way to GitHub/)
  go()
  await posting
  assert.deepEqual(await words(), [])
})

test('an answer that was lost: found by its words, else held for five minutes and then taken as never posted', async (t) => {
  takes(() => answered({ message: 'Bad gateway' }, 502))
  await assert.rejects(lane.githubIssueComment(REPO, 7, 'Do  this\r\nnow'), /502/)
  gh.comments[0].body = 'Do this\nnow'
  posts.forgetPosts()
  assert.deepEqual(await words(), [])
  gh.comments = []
  gh.post = () => answered({ message: 'Bad gateway' }, 502)
  await assert.rejects(lane.githubIssueComment(REPO, 7, 'Never there'), /502/)
  await assert.rejects(words(), /still on its way/)
  const real = Date.now
  t.after(() => (Date.now = real))
  Date.now = () => real() + posts.GAP_MS + 1000
  assert.deepEqual(await words(), [])
  byOwner('Never there')
  assert.deepEqual(await words(), ['Never there'], 'typed by the owner after it was given up')
})

test('refused by GitHub, nothing is kept; on an issue neither', async () => {
  gh.post = () => answered({ message: 'Not Found' }, 404)
  await assert.rejects(lane.githubIssueComment(REPO, 7, 'x'), /404/)
  gh.post = () => answered({ id: 1, html_url: 'https://github.com/o/r/issues/7#issuecomment-1' })
  await lane.githubIssueComment(REPO, 7, 'x')
  assert.deepEqual(kept(), [])
})

test('a record that cannot be read: nothing is the owner’s and nothing is posted, and it is left as it is', async () => {
  byOwner('Mine')
  for (const broken of ['{', '[]', '{"posts":[]}']) {
    keeps(broken)
    await assert.rejects(words(), /cannot be told from what a chat posted: .*owner-posts\.json/)
    calls.length = 0
    await assert.rejects(lane.githubIssueComment(REPO, 7, 'x'), /Nothing was posted/)
    assert.deepEqual(calls.filter((c) => c.startsWith('POST')), [])
    assert.equal(fs.readFileSync(POSTS, 'utf8'), broken)
  }
})

test('what is older than the record is nobody’s, and said to be; a full record forgets its oldest that way', async () => {
  byOwner('Before', 5)
  byOwner('After', 40)
  keeps({ since: Date.parse(at(10)), posts: [] })
  assert.deepEqual(await lane.githubOwnerSaid(REPO, 7, at(2)), { said: [{ at: at(40), what: 'comment', body: 'After' }], unsure: [at(5)] })
  const old = (n) => ({ repo: 'o/r', number: 8, kind: 'comment', at: Date.parse(at(n ? 50 : 12)), mark: '', ids: [n + 1] })
  keeps({ since: 0, posts: Array.from({ length: 2000 }, (_, n) => old(n)) })
  takes()
  await lane.githubIssueComment(REPO, 7, 'x')
  assert.equal(kept().length, 2000)
  assert.equal(JSON.parse(fs.readFileSync(POSTS, 'utf8')).since, Date.parse(at(13)))
  fs.rmSync(POSTS)
  posts.forgetPosts()
  assert.deepEqual((await lane.githubOwnerSaid(REPO, 7, at(2))).said, [], 'lost, it vouches for nothing before this start')
})

test('agent:review is put on by the owner alone: a tool may take it off and no more', async () => {
  for (const name of ['agent:review', ' Agent:Review ']) {
    await assert.rejects(lane.githubIssueLabel(REPO, 3, { add: [name] }), /only they put it on, on GitHub/)
    await assert.rejects(lane.githubIssueCreate(REPO, { title: 't', body: 'b', labels: [name] }), /only they put it on/)
  }
  assert.deepEqual(calls, [])
  await lane.githubIssueLabel(REPO, 3, { remove: ['agent:review'] })
})
