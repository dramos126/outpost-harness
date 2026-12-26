// The GitHub reads a chat finds pull requests and issues with (integrations-ci.md, *GitHub*):
// filters, the checks from both of GitHub's check APIs, Renovate's automerge line, the diff by
// path, and a number refused before it reaches a URL. GitHub is a stubbed fetch; the token comes
// from mocked settings and secret store.
import { test, mock, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

mock.module('../server/config.mjs', { namedExports: { readSettings: async () => ({ integrations: { github: { secret: 'github' } } }), saveIntegrations: async () => {} } })
mock.module('../server/secrets/index.mjs', {
  namedExports: { tokenValue: async () => 'tok', addToken: async () => {}, gitEnvFor: async () => ({}), tokenGitEnv: () => ({}), listSecrets: async () => [], removeSecret: async () => {}, secretKind: () => '', addProviderLogin: async () => {}, providerLogin: async () => '', refNames: async () => [], addPickedRef: async () => {} },
})
mock.module('../server/secrets/infisical.mjs', { namedExports: { LOGIN: 'infisical-login' } })
mock.module('../server/search/index.mjs', { namedExports: { scrub: (t) => t } })
mock.module('../server/notify/index.mjs', { namedExports: { notifySettings: async () => ({}), notifyConfigured: async () => false } })

const { checksSummary, githubClosedIssues, githubIssues, githubPullDiff, githubPulls, githubIssue, renovateAutomerge, sameAuthor } = await import('../server/integrations.mjs')

const URL_ = 'https://github.com/o/r.git'
let routes = {}
const asked = []
beforeEach(() => {
  routes = {}
  asked.length = 0
})
globalThis.fetch = async (url) => {
  const p = String(url).replace('https://api.github.com', '')
  asked.push(p)
  const key = Object.keys(routes).find((k) => p === k || p.startsWith(`${k}?`))
  if (!key) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
  return new Response(JSON.stringify(routes[key]), { status: 200 })
}

const pr = (n, login, extra = {}) => ({
  number: n,
  title: `PR ${n}`,
  state: 'open',
  user: { login },
  head: { ref: `b${n}`, sha: `s${n}` },
  base: { ref: 'main' },
  labels: [],
  created_at: '2026-11-10T00:00:00Z',
  updated_at: '2026-11-15T00:00:00Z',
  ...extra,
})

test('the list filters by author with or without [bot], and by label, and reads each one shown again', async () => {
  routes['/repos/o/r/pulls'] = [
    pr(3, 'renovate[bot]', { labels: [{ name: 'major' }], body: '🚦 **Automerge**: Disabled by config. Please merge this manually once you are satisfied.' }),
    pr(2, 'someone'),
    pr(1, 'renovate[bot]'),
  ]
  routes['/repos/o/r/pulls/3'] = { mergeable_state: 'blocked' }
  routes['/repos/o/r/pulls/1'] = { mergeable_state: 'clean' }
  routes['/repos/o/r/commits/s3/check-runs'] = { check_runs: [{ name: 'compose-check', status: 'completed', conclusion: 'failure' }, { name: 'lint', status: 'completed', conclusion: 'success' }] }
  routes['/repos/o/r/commits/s3/status'] = { statuses: [{ context: 'jenkins', state: 'pending' }] }
  routes['/repos/o/r/commits/s1/check-runs'] = { check_runs: [] }
  routes['/repos/o/r/commits/s1/status'] = { statuses: [] }

  const r = await githubPulls(URL_, { author: 'renovate' })
  assert.deepEqual(r.pulls.map((p) => p.number), [3, 1])
  assert.equal(r.total, 2)
  assert.equal(r.pulls[0].mergeable, 'blocked')
  assert.equal(r.pulls[0].renovate, 'Disabled by config')
  assert.equal(checksSummary(r.pulls[0].checks), '1 passed, compose-check failure, jenkins pending')
  assert.equal(checksSummary(r.pulls[1].checks), 'no checks')
  assert.ok(!asked.some((p) => p.startsWith('/repos/o/r/pulls/2')), 'a filtered-out one is not read again')

  const labelled = await githubPulls(URL_, { label: 'MAJOR' })
  assert.deepEqual(labelled.pulls.map((p) => p.number), [3])
})

test('check runs GitHub refuses are read from Actions, and what is still unread is said', async () => {
  routes['/repos/o/r/pulls'] = [pr(6, 'a'), pr(5, 'a')]
  routes['/repos/o/r/commits/s5/status'] = { statuses: [{ context: 'outpost/standard', state: 'success' }] }
  routes['/repos/o/r/actions/runs?head_sha=s5&per_page=100'] = {
    workflow_runs: [
      { name: 'gitleaks', event: 'pull_request', status: 'completed', conclusion: 'failure' },
      { name: 'gitleaks', event: 'push', status: 'completed', conclusion: 'success' },
      { name: 'gitleaks', event: 'push', status: 'completed', conclusion: 'failure' },
    ],
  }
  const { pulls } = await githubPulls(URL_, {})
  assert.equal(checksSummary(pulls[1].checks), '2 passed, gitleaks (pull_request) failure, checks by apps other than Actions unread')
  assert.equal(checksSummary(pulls[0].checks), 'check runs unread, commit statuses unread', 'nothing readable is never "no checks"')
})

test('limit cuts the ones read again; the total still counts every match', async () => {
  routes['/repos/o/r/pulls'] = [pr(3, 'a'), pr(2, 'a'), pr(1, 'a')]
  const r = await githubPulls(URL_, { limit: 1 })
  assert.equal(r.total, 3)
  assert.equal(r.pulls.length, 1)
  assert.ok(!asked.some((p) => p.startsWith('/repos/o/r/pulls/2')))
})

test('base and state go to GitHub; a branch asks for every state', async () => {
  routes['/repos/o/r/pulls'] = []
  await githubPulls(URL_, { base: 'release', state: 'closed' })
  assert.match(asked.at(-1), /state=closed/)
  assert.match(asked.at(-1), /base=release/)
  await githubPulls(URL_, { branch: 'work', state: 'open' })
  assert.match(asked.at(-1), /state=all/)
  assert.match(asked.at(-1), /head=o%3Awork/)
})

test('the issue list leaves pull requests out and finds the dashboard by its title', async () => {
  routes['/repos/o/r/issues'] = [
    { number: 9, title: 'Image updates', user: { login: 'renovate[bot]' }, labels: [], comments: 0, updated_at: '2026-11-15T00:00:00Z' },
    { number: 8, title: 'Image updates too', pull_request: {}, user: { login: 'renovate[bot]' }, labels: [] },
    { number: 7, title: 'A bug', user: { login: 'me' }, labels: [{ name: 'bug' }] },
  ]
  const r = await githubIssues(URL_, { search: 'image UPDATES', author: 'renovate' })
  assert.deepEqual(r.issues.map((i) => i.number), [9])
})

test('several labels must all match, listed by priority (none as p2) then oldest; a list cut short says so', async () => {
  const issue = (number, ...labels) => ({ number, title: 'I' + number, labels: labels.map((name) => ({ name })) })
  const all = [issue(5, 'bug', 'area:builds', 'p1'), issue(4, 'bug', 'p0'), issue(3, 'bug', 'area:builds', 'p3'), issue(2, 'bug', 'area:builds'), issue(1, 'bug', 'area:builds', 'p3'), issue(6, 'area:builds')]
  // As GitHub filters: every label named.
  const github = globalThis.fetch
  globalThis.fetch = async (url) => {
    asked.push(String(url))
    const wanted = new URL(url).searchParams.get('labels').split(',')
    return new Response(JSON.stringify(all.filter((i) => wanted.every((l) => i.labels.some((x) => x.name === l)))), { status: 200 })
  }
  try {
    const both = await githubIssues(URL_, { label: 'bug, area:builds' })
    assert.deepEqual(both.issues.map((i) => i.number), [5, 2, 1, 3])
    assert.equal(both.capped, false)
    assert.match(decodeURIComponent(asked.at(-1)), /labels=bug,area:builds&/)
    assert.deepEqual((await githubIssues(URL_, { label: 'bug' })).issues.map((i) => i.number), [4, 5, 2, 1, 3])
  } finally {
    globalThis.fetch = github
  }
  routes['/repos/o/r/issues'] = Array.from({ length: 100 }, (_, n) => issue(n + 1))
  asked.length = 0
  assert.equal((await githubIssues(URL_, {})).capped, true)
  assert.equal(asked.length, 3)
})

test('closed issues: only those a pull request merged into the base closed, newest closed first, labels left out', async () => {
  const pull = (baseRefName = 'main', merged = true) => ({ merged, baseRefName })
  const issue = (number, closer, { labels = [], day = number } = {}) => ({ number, title: `Issue ${number}`, closedAt: `2026-12-${String(day).padStart(2, '0')}T00:00:00Z`, labels: { nodes: labels.map((name) => ({ name })) }, timelineItems: { nodes: closer === undefined ? [] : [{ closer }] } })
  routes['/graphql'] = {
    data: {
      repository: {
        issues: {
          nodes: [
            issue(1, pull(), { day: 9 }),
            issue(2, null), // by hand
            issue(3, undefined),
            issue(4, pull('dev')),
            issue(5, pull('main', false)),
            issue(6, pull(), { labels: ['Walk-Fix'] }),
            issue(7, { associatedPullRequests: { nodes: [pull()] } }),
            issue(8, { associatedPullRequests: { nodes: [] } }), // a commit pushed to main
          ],
        },
      },
    },
  }
  assert.deepEqual(await githubClosedIssues(URL_, { base: 'main', without: ['walk-fix'] }), [{ number: 1, title: 'Issue 1' }, { number: 7, title: 'Issue 7' }])
  assert.equal((await githubClosedIssues(URL_, { base: 'main', limit: 1 })).length, 1)
  routes['/graphql'] = { errors: [{ message: 'Resource not accessible' }] }
  await assert.rejects(githubClosedIssues(URL_, { base: 'main' }), /did not give the closed issues: Resource not accessible/)
  await assert.rejects(githubClosedIssues('/a/folder', { base: 'main' }), /not on GitHub/)
})

test('the diff keeps the files under path, and says when GitHub left a patch out', async () => {
  routes['/repos/o/r/pulls/4/files'] = [
    { filename: 'stacks/a/compose.yml', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-image: x:1\n+image: x:2' },
    { filename: 'stacks/ab/logo.png', status: 'added', additions: 0, deletions: 0 },
    { filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '+hi' },
  ]
  const text = await githubPullDiff(URL_, 4, { path: 'stacks/a' })
  assert.match(text, /^diff stacks\/a\/compose.yml \(modified, \+1 −1\)\n@@/)
  assert.doesNotMatch(text, /logo|README/)
  assert.match(await githubPullDiff(URL_, 4, { path: 'stacks/ab/logo.png' }), /no text diff/)
})

test('a number that is not one is refused before any call', async () => {
  await assert.rejects(githubIssue(URL_, '1/../../x'), /number is/)
  await assert.rejects(githubPullDiff(URL_, -1), /number is/)
  assert.equal(asked.length, 0)
})

test('the small parsers', () => {
  assert.ok(sameAuthor('renovate[bot]', 'Renovate'))
  assert.ok(sameAuthor('renovate[bot]', 'renovate[bot]'))
  assert.ok(sameAuthor('anyone', ''))
  assert.ok(!sameAuthor('renovatex', 'renovate'))
  assert.equal(renovateAutomerge('🚦 **Automerge**: Enabled.\n'), 'Enabled')
  assert.equal(renovateAutomerge('no such line'), '')
  assert.equal(checksSummary([{ name: 'a', result: 'skipped' }, { name: 'b', result: 'success' }]), '2 passed')
})
