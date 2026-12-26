// The GitHub Test's two probes, said apart from the sign-in and never with the token in an answer:
// commit statuses (integrations-ci.md, *Commit statuses*), written on a scratch commit no ref points
// at, and the branch's required checks (*Required checks*), only read.
// GitHub is a stubbed fetch; the token comes from mocked settings and secret store.
import { test, mock, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

const TOKEN = 'github_pat_secretvalue'
mock.module('../server/config.mjs', { namedExports: { readSettings: async () => ({ integrations: { github: { secret: 'github' } } }), saveIntegrations: async () => {} } })
mock.module('../server/secrets/index.mjs', {
  namedExports: { tokenValue: async () => TOKEN, addToken: async () => {}, gitEnvFor: async () => ({}), tokenGitEnv: () => ({}), listSecrets: async () => [], removeSecret: async () => {}, secretKind: () => '', addProviderLogin: async () => {}, providerLogin: async () => '', refNames: async () => [], addPickedRef: async () => {} },
})
mock.module('../server/secrets/infisical.mjs', { namedExports: { LOGIN: 'infisical-login' } })
mock.module('../server/search/index.mjs', { namedExports: { scrub: (t) => t } })
mock.module('../server/notify/index.mjs', { namedExports: { notifySettings: async () => ({}), notifyConfigured: async () => false } })

const { githubPostStatus, githubRequiredChecks, testGithub } = await import('../server/integrations.mjs')

const HEAD = 'a'.repeat(40)
const SCRATCH = 'b'.repeat(40)
const REFUSED = [403, { message: 'Resource not accessible by personal access token' }]
const PLAN = [403, { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' }]
const RULES = 'GET /repos/o/r/rules/branches/main?per_page=100&page=1'
const BRANCH = 'GET /repos/o/r/branches/main'
const requires = (...contexts) => ({ type: 'required_status_checks', parameters: { required_status_checks: contexts.map((context) => ({ context })) } })
const classic = (contexts, level = 'non_admins') => ({ protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: level, contexts, checks: contexts.map((context) => ({ context, app_id: null })) } } })
const UNPROTECTED = { protected: false, protection: { enabled: false, required_status_checks: { enforcement_level: 'off', contexts: [], checks: [] } } }
let routes = {}
const asked = []
beforeEach(() => {
  asked.length = 0
  routes = {
    'GET /user': [200, { login: 'me' }],
    'GET /repos/o/r': [200, { full_name: 'o/r', default_branch: 'main', permissions: { push: true } }],
    'GET /repos/o/r/commits?per_page=1': [200, [{ sha: HEAD, commit: { tree: { sha: 'tree1' } } }]],
    'POST /repos/o/r/git/commits': [201, { sha: SCRATCH }],
    [`POST /repos/o/r/statuses/${SCRATCH}`]: [201, { id: 1 }],
    [RULES]: [200, []],
    [BRANCH]: [200, UNPROTECTED],
  }
})
globalThis.fetch = async (url, { method, body }) => {
  const key = `${method} ${String(url).replace('https://api.github.com', '')}`
  asked.push({ key, body: body && JSON.parse(body) })
  const [status, data] = routes[key] || [404, { message: 'Not Found' }]
  return new Response(JSON.stringify(data), { status, headers: { 'github-authentication-token-expiration': '2030-01-15 10:00:00 +0000' } })
}
const posts = () => asked.filter((a) => a.key.startsWith('POST'))
const run = async (...urls) => {
  const r = await testGithub({ repos: async () => urls.map((url) => ({ url })) })
  assert.ok(!JSON.stringify(r).includes(TOKEN))
  return r
}
const REPO = 'https://github.com/o/r.git'

test('allowed: one outpost/test status on a parentless scratch commit, and no ref is touched', async () => {
  const r = await run('git@gitlab.com:x/y.git', REPO)
  assert.equal(r.ok, true)
  assert.equal(r.login, 'me')
  assert.ok(r.expiresAt > 0)
  assert.deepEqual(r.statuses, { ok: true, repo: 'o/r', text: 'Commit statuses: can be written — posted outpost/test in o/r, on scratch commit bbbbbbb, which is on no branch' })
  const [commit, status, ...more] = posts()
  assert.equal(more.length, 0)
  assert.equal(commit.body.tree, 'tree1')
  assert.deepEqual(commit.body.parents, [])
  assert.equal(status.key, `POST /repos/o/r/statuses/${SCRATCH}`)
  assert.equal(status.body.context, 'outpost/test')
  assert.ok(!asked.some((a) => a.key.includes('/git/refs')))
})

test('refused: the permission is named, and the token still reads as working', async () => {
  routes[`POST /repos/o/r/statuses/${SCRATCH}`] = REFUSED
  const r = await run(REPO)
  assert.equal(r.ok, true)
  assert.equal(r.error, undefined)
  assert.equal(r.statuses.ok, false)
  assert.equal(r.statuses.text, 'Commit statuses: cannot be written — GitHub refused one in o/r. On GitHub, set the token’s Commit statuses permission to Read and write, then Test again.')
})

test('a scratch commit refused names Contents, and no status goes anywhere else', async () => {
  routes['POST /repos/o/r/git/commits'] = REFUSED
  const r = await run(REPO)
  assert.equal(r.statuses.ok, null)
  assert.match(r.statuses.text, /Contents permission/)
  assert.equal(posts().length, 1)
})

test('a rate limit is not read as a missing permission', async () => {
  routes[`POST /repos/o/r/statuses/${SCRATCH}`] = [403, { message: 'You have exceeded a secondary rate limit' }]
  const r = await run(REPO)
  assert.equal(r.ok, true)
  assert.equal(r.statuses.ok, null)
  assert.match(r.statuses.text, /not checked — GitHub 403: You have exceeded/)
})

test('no GitHub repo in the catalogue: said, and nothing is written', async () => {
  const r = await run('git@gitlab.com:x/y.git')
  assert.equal(r.ok, true)
  assert.equal(r.statuses.ok, null)
  assert.match(r.statuses.text, /no repo on GitHub is registered/)
  assert.equal(posts().length, 0)
})

test('archived, unreachable, empty and read-only repos are passed over', async () => {
  routes['GET /repos/o/old'] = [200, { archived: true, permissions: { push: true } }]
  routes['GET /repos/o/theirs'] = [200, { permissions: { push: false } }]
  routes['GET /repos/o/empty'] = [200, { permissions: { push: true } }]
  routes['GET /repos/o/empty/commits?per_page=1'] = [409, { message: 'Git Repository is empty.' }]
  const skipped = ['old', 'theirs', 'empty', 'gone'].map((n) => `https://github.com/o/${n}`)
  assert.equal((await run(...skipped, REPO)).statuses.repo, 'o/r')
  const none = await run(...skipped)
  assert.equal(none.statuses.ok, null)
  assert.match(none.statuses.text, /can push to none/)
})

test('a catalogue that will not read is not a broken token; a refused sign-in writes nothing', async () => {
  const r = await testGithub({ repos: async () => { throw new Error('repos.json is not readable') } })
  assert.equal(r.ok, true)
  assert.match(r.statuses.text, /not checked — repos.json is not readable/)
  routes['GET /user'] = [401, { message: 'Bad credentials' }]
  asked.length = 0
  assert.deepEqual(await run(REPO), { ok: false, error: 'GitHub 401: Bad credentials' })
  assert.equal(asked.length, 1)
})

test('a status goes only on a full commit hash, its description cut to what GitHub takes', async () => {
  await assert.rejects(githubPostStatus(REPO, '../../user', { context: 'c', state: 'success' }), /full commit hash/)
  assert.equal(asked.length, 0)
  await githubPostStatus(REPO, SCRATCH, { context: 'c', state: 'failure', description: 'x'.repeat(200) })
  assert.equal(asked[0].body.description.length, 140)
})

const required = async () => (await run(REPO)).required

test('required checks: rulesets and classic protection together, read only, on the picked repo', async () => {
  routes[RULES] = [200, [{ type: 'deletion' }, requires('outpost/standard', 'jenkins')]]
  routes[BRANCH] = [200, classic(['jenkins', 'lint'])]
  assert.deepEqual(await required(), { ok: true, repo: 'o/r', branch: 'main', text: 'Required checks: can be read — o/r’s main requires outpost/standard, jenkins, lint' })
  assert.ok(asked.filter((a) => /\/(rules|branches)\//.test(a.key)).every((a) => a.key.startsWith('GET ')))
  assert.ok(!asked.some((a) => a.key.includes('/protection')))
})

test('nothing required is said only when both sources were read; an enforcement that is off requires nothing', async () => {
  assert.equal((await required()).text, 'Required checks: can be read — o/r’s main requires none')
  routes[BRANCH] = [200, classic(['old'], 'off')]
  assert.equal((await required()).text, 'Required checks: can be read — o/r’s main requires none')
  assert.deepEqual((await githubRequiredChecks(REPO, 'main')).checks, [])
})

test('the catalogue’s base branch is the one read, and a long list is cut', async () => {
  const names = Array.from({ length: 10 }, (_, i) => `c${i}`)
  routes['GET /repos/o/r/rules/branches/release%2F1?per_page=100&page=1'] = [200, [requires(...names)]]
  routes['GET /repos/o/r/branches/release%2F1'] = [200, UNPROTECTED]
  const r = await testGithub({ repos: async () => [{ url: REPO, baseBranch: 'release/1' }] })
  assert.equal(r.required.text, 'Required checks: can be read — o/r’s release/1 requires c0, c1, c2, c3, c4, c5, c6, c7 and 2 more')
})

test('rules are paged to the end', async () => {
  routes[RULES] = [200, Array.from({ length: 100 }, () => ({ type: 'deletion' }))]
  routes['GET /repos/o/r/rules/branches/main?per_page=100&page=2'] = [200, [requires('late')]]
  assert.deepEqual((await githubRequiredChecks(REPO, 'main')).rulesets, { read: true, checks: ['late'] })
  delete routes['GET /repos/o/r/rules/branches/main?per_page=100&page=2']
  const cut = await githubRequiredChecks(REPO, 'main')
  assert.equal(cut.rulesets.read, false)
  assert.equal(cut.checks, null)
})

test('classic protection not read: the rulesets line stays green and says so, never "none" for both', async () => {
  routes[RULES] = [200, [requires('outpost/standard')]]
  routes[BRANCH] = REFUSED
  const r = await run(REPO)
  assert.equal(r.ok, true)
  assert.equal(r.required.ok, true)
  assert.equal(r.required.text, 'Required checks: rulesets can be read — on o/r’s main they require outpost/standard. Classic branch protection could not be read (GitHub refused; it needs the token’s Contents permission, at least Read-only), so a check required only there is not shown.')
  const read = await githubRequiredChecks(REPO, 'main')
  assert.equal(read.checks, null)
  assert.deepEqual(read.classic, { read: false, refused: true, reason: 'GitHub 403: Resource not accessible by personal access token', permission: 'Contents' })
  routes[BRANCH] = [404, { message: 'Branch not found' }]
  assert.match((await required()).text, /could not be read \(GitHub 404: Branch not found\)/)
  routes[BRANCH] = [200, { protected: true }]
  assert.match((await required()).text, /could not be read \(GitHub’s answer left out/)
})

test('rules refused: red, the permission named, the token still reads as working', async () => {
  routes[RULES] = REFUSED
  const r = await run(REPO)
  assert.equal(r.ok, true)
  assert.equal(r.statuses.ok, true)
  assert.deepEqual(r.required, { ok: false, repo: 'o/r', branch: 'main', text: 'Required checks: cannot be read — GitHub refused to say what o/r’s main requires. On GitHub, set the token’s Metadata permission to at least Read-only, then Test again.' })
  assert.equal((await githubRequiredChecks(REPO, 'main')).checks, null)
  routes[BRANCH] = REFUSED
  assert.match((await required()).text, /Metadata and Contents permission/)
})

test('a plan limit, a 404 and a rate limit name no permission and are not "none"', async () => {
  routes[RULES] = PLAN
  assert.deepEqual(await required(), { ok: null, repo: 'o/r', branch: 'main', text: 'Required checks: not checked — the rulesets of o/r’s main could not be read (GitHub 403: Upgrade to GitHub Pro or make this repository public to enable this feature.). Classic branch protection can be read; it requires none.' })
  for (const answer of [[404, { message: 'Not Found' }], [403, { message: 'You have exceeded a secondary rate limit' }]]) {
    routes[RULES] = answer
    routes[BRANCH] = answer
    const r = await required()
    assert.equal(r.ok, null)
    assert.doesNotMatch(r.text, /permission|none/)
    assert.equal((await githubRequiredChecks(REPO, 'main')).checks, null)
  }
})

test('the statuses probe refused still reads the required checks; no repo to try it on reads nothing', async () => {
  routes['POST /repos/o/r/git/commits'] = REFUSED
  assert.equal((await required()).ok, true)
  asked.length = 0
  const none = await run('git@gitlab.com:x/y.git')
  assert.equal(none.required.ok, null)
  assert.match(none.required.text, /^Required checks: not checked — no repo on GitHub is registered/)
  assert.ok(!asked.some((a) => a.key.includes('/rules/')))
})
