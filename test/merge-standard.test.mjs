// The merge tool and the repo standard (docs/modules/workspaces-git.md, *Merging a pull request*):
// a head that has not passed `outpost/standard` is refused before the person is asked, and the
// merge is of the commit that was looked at. A head with a config and no status is judged there
// and then, off a real remote on disk, and a pass is posted only on the person's yes. GitHub is a
// stubbed fetch.
import { test, mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CONFIG, PASSING } from './standard/fixtures.mjs'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-merge-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
for (const d of ['home', 'workspaces', 'mirrors', 'workspaces/w/app']) fs.mkdirSync(path.join(tmp, d), { recursive: true })
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
fs.writeFileSync(path.join(tmp, 'home', '.gitconfig'), '[user]\n name = t\n email = t@t\n')

const remote = path.join(tmp, 'remote.git')
const src = path.join(tmp, 'src')
fs.mkdirSync(src)
const sh = (...args) => execFileSync('git', args, { cwd: src, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim()
/** A commit of `files` on `branch`, cut from `from` when the branch is new: its hash. */
const commit = (branch, files, from) => {
  if (from) sh('checkout', '-q', '-b', branch, from)
  else sh('checkout', '-q', branch)
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(src, f)), { recursive: true })
    fs.writeFileSync(path.join(src, f), text)
  }
  sh('add', '-A')
  sh('commit', '-qm', branch)
  return sh('rev-parse', 'HEAD')
}
const L2 = JSON.stringify({ ...CONFIG, level: 2 }, null, 2)
const BROKEN = { 'docs/modules/app.md': `${PASSING['docs/modules/app.md']}See \`gone.md\`.\n` }
sh('init', '-q', '-b', 'main')
for (const [f, text] of Object.entries({ ...PASSING, '.outpost/standard.json': L2 })) {
  fs.mkdirSync(path.dirname(path.join(src, f)), { recursive: true })
  fs.writeFileSync(path.join(src, f), text)
}
sh('add', '-A')
sh('commit', '-qm', 'main')
const SOUND = commit('sound', { 'server/app.mjs': 'export default 2\n' }, 'main')
const UNSOUND = commit('unsound', BROKEN, 'main')
const LOWERED = commit('lowered', { '.outpost/standard.json': L2.replace('"level": 2', '"level": 1') }, 'main')
const STRICT = commit('strict', { '.outpost/standard.json': L2.replace('"level": 2', '"level": 3') }, 'main')
// The base moves its config after this branch is cut, which is no change of the branch's.
const BEHIND = commit('behind', { 'server/app.mjs': 'export default 3\n' }, 'main')
commit('main', { '.outpost/standard.json': L2.replace('"splitAt": 500', '"splitAt": 900') })
execFileSync('git', ['clone', '-q', '--bare', src, remote])
/** A new sound commit on a branch of the remote. */
const commitOnRemote = (branch) => {
  const sha = commit(branch, { 'server/app.mjs': 'export default 5\n' }, 'main~1')
  sh('push', '-q', remote, branch)
  return sha
}
// A commit the remote has on no branch.
const UNPUSHED = commit('local', { 'server/app.mjs': 'export default 4\n' }, 'main')

const real = await import('../server/integrations.mjs')
// The fetch after a merge is git's, which no stub of `fetch` would hold back from GitHub.
mock.module('../server/integrations.mjs', { namedExports: { ...real, remoteFor: async () => ({ url: remote, env: {}, via: 'machine' }) } })
const w = await import('../server/workspaces/index.mjs')
const c = await import('../server/workspaces/catalogue.mjs')
await c.saveRepo({ name: 'app', url: 'https://github.com/o/app.git', push: 'main' })
await real.saveIntegration('github', { token: 'github_pat_test' })
fs.writeFileSync(
  path.join(tmp, 'workspaces', 'w', 'workspace.json'),
  JSON.stringify({ id: 'w', name: 'w', status: 'ready', createdAt: 1, permissionMode: 'acceptEdits', repos: [{ id: 'app', name: 'app', url: 'https://github.com/o/app.git', path: path.join(tmp, 'workspaces', 'w', 'app'), base: 'main', branch: 'outpost/w', work: 'work', pr: { number: 7 } }] })
)

const HEAD = 'c'.repeat(40)
const TIP = 'e'.repeat(40)
const FORKED = 'f'.repeat(40)
const STATUSES = `GET /repos/o/app/commits/${HEAD}/status?per_page=100&page=1`
const COMMIT = `GET /repos/o/app/git/commits/${HEAD}`
const MERGE = 'PUT /repos/o/app/pulls/7/merge'
const pull = (head = 'outpost/w', from = 'o/app') => [200, { number: 7, title: 'T', state: 'open', mergeable: true, html_url: 'u', head: { ref: head, sha: HEAD, repo: { full_name: from } }, base: { ref: 'main', repo: { full_name: 'o/app' } } }]
const statuses = (...list) => [200, { statuses: list }]
const status = (state, context = 'outpost/standard', description = '') => ({ state, context, description })
const tree = (...entries) => [200, { tree: entries }]
const BRANCH = 'GET /repos/o/app/branches/main'
const COMPARE = `GET /repos/o/app/compare/${TIP}...${HEAD}?per_page=1`
const CONFIGURED = tree({ path: '.outpost', type: 'tree', sha: 'dot' })
const BARE = tree({ path: 'README.md', type: 'blob', sha: 'r' })
/** Which trees hold the config: the head's, the base branch's now, and the one they forked from. */
const configAt = ({ head = false, base = false, forked = base } = {}) => ({
  'GET /repos/o/app/git/trees/root': head ? CONFIGURED : BARE,
  'GET /repos/o/app/git/trees/tip': base ? CONFIGURED : BARE,
  'GET /repos/o/app/git/trees/forked': forked ? CONFIGURED : BARE,
  'GET /repos/o/app/git/trees/dot': tree({ path: 'standard.json', type: 'blob', sha: 'b' }),
})

let routes
let calls
let asks
let question
beforeEach(() => {
  calls = []
  asks = 0
  question = ''
  routes = {
    'GET /repos/o/app/pulls/7': pull(),
    'GET /repos/o/app': [200, { allow_merge_commit: true }],
    [STATUSES]: statuses(),
    [COMMIT]: [200, { tree: { sha: 'root' } }],
    [BRANCH]: [200, { commit: { sha: TIP } }],
    [`GET /repos/o/app/git/commits/${TIP}`]: [200, { tree: { sha: 'tip' } }],
    [COMPARE]: [200, { merge_base_commit: { sha: FORKED } }],
    [`GET /repos/o/app/git/commits/${FORKED}`]: [200, { tree: { sha: 'forked' } }],
    ...configAt({ head: true, base: true }),
    [MERGE]: [200, { sha: 'd'.repeat(40) }],
  }
})
globalThis.fetch = async (url, { method, body }) => {
  const key = `${method} ${String(url).replace('https://api.github.com', '')}`
  calls.push({ key, body: body && JSON.parse(body) })
  const answer = routes[key] || [404, { message: 'Not Found' }]
  if (answer instanceof Error) throw answer
  return new Response(JSON.stringify(answer[1]), { status: answer[0] })
}

const merge = (yes = () => {}) =>
  w.mergePullRequest('w', {}, async (q) => {
    asks += 1
    question = q
    yes()
    return true
  })
const merged = () => calls.filter((c) => c.key === MERGE)
/** Refused in words matching each of `says`, the person not asked and nothing merged. */
const refused = async (...says) => {
  await assert.rejects(merge(), (err) => {
    assert.match(err.message, /^#7 was not merged: /)
    for (const s of says) assert.match(err.message, s)
    return true
  })
  assert.deepEqual([asks, merged().length], [0, 0])
}
const allowed = async () => {
  assert.equal((await merge()).ok, true)
  assert.equal(asks, 1)
  assert.deepEqual(merged().map((c) => c.body), [{ merge_method: 'merge', sha: HEAD }])
}

test('a passing status merges, the commit that was looked at and no other', async () => {
  routes[STATUSES] = statuses(status('failure', 'jenkins'), status('success'))
  await allowed()
})

test('no status and no config, on the head or the base branch, merges as before', async () => {
  Object.assign(routes, configAt())
  await allowed()
})

test('a config on the base branch alone, as for a branch cut before it, is refused without a status', async () => {
  Object.assign(routes, configAt({ base: true, forked: false }))
  await refused(
    /main has \.outpost\/standard\.json and its head ccccccc has no outpost\/standard status\./,
    /Updating the pull request’s branch from main \(Renovate: its rebase checkbox\) brings the file in, after which it can be merged here\./,
    /Next: call github_open_pull_request with base main/
  )
  await assert.rejects(merge(), (err) => !/removes|removing/.test(err.message))
})

test('a pull request that removes the config is refused, says so, and how to merge it', async () => {
  Object.assign(routes, configAt({ base: true }))
  await refused(
    /it removes \.outpost\/standard\.json, which main has, and its head ccccccc has no outpost\/standard status\./,
    /posts no status on a commit without that file\. Next: put \.outpost\/standard\.json back as main has it, commit, then call github_open_pull_request with base main/,
    /If removing it is meant, that is the owner's to do: the person merges #7 on GitHub/
  )
  routes['GET /repos/o/app/pulls/7'] = pull('cleanup')
  await refused(/it removes /, /call pull with branch cleanup, put \.outpost\/standard\.json back as main has it, commit, then github_open_pull_request/)
})

test('a failing status is refused before the person is asked, with what to do on the chat’s own branch', async () => {
  routes[STATUSES] = statuses(status('failure', 'outpost/standard', 'Below level 2: names (1)'))
  await refused(/its head ccccccc has a failing outpost\/standard status \(Below level 2: names \(1\)\)\./, /call standard_check, fix and commit what it lists, then call github_open_pull_request with base main/)
})

test('a failing status is refused with no config too', async () => {
  Object.assign(routes, configAt())
  routes[STATUSES] = statuses(status('failure'))
  await refused(/has a failing outpost\/standard status\./)
})

test('a pending or an error status is not a pass', async () => {
  for (const state of ['pending', 'error']) {
    routes[STATUSES] = statuses(status(state))
    await refused(new RegExp(`is ${state}, which is not a pass`))
  }
})

test('a head Outpost did not push is told how to have it pass; a fork’s cannot be from here', async () => {
  routes[STATUSES] = statuses(status('failure'))
  routes['GET /repos/o/app/pulls/7'] = pull('renovate/x')
  await refused(/call pull with branch renovate\/x, call standard_check, fix and commit what it lists, then github_open_pull_request with base main/, /Or the person merges #7 on GitHub/)
  routes['GET /repos/o/app/pulls/7'] = pull('outpost/w', 'someone/app')
  await refused(/comes from a fork/)
})

test('a status that cannot be read is a refusal that says why', async () => {
  for (const [answer, why] of [
    [[403, { message: 'Resource not accessible by personal access token' }], /Resource not accessible/],
    [new TypeError('fetch failed'), /fetch failed/],
    [[200, {}], /no list of statuses/],
  ]) {
    routes[STATUSES] = answer
    await refused(/could not read whether its head ccccccc passes/, why)
  }
})

test('so is a config that cannot be looked for, on the head or the base: never read as absent', async () => {
  const sound = { ...routes }
  const gone = [404, { message: 'Not Found' }]
  const denied = [403, { message: 'Resource not accessible by personal access token' }]
  for (const [there, key, answer, why] of [
    [{}, COMMIT, gone, /GitHub 404/],
    [{}, 'GET /repos/o/app/git/trees/root', denied, /Resource not accessible/],
    [{ head: true }, 'GET /repos/o/app/git/trees/dot', gone, /GitHub 404/],
    [{}, 'GET /repos/o/app/git/trees/root', [200, { tree: [], truncated: true }], /cut a folder’s listing short/],
    // The head has none, so the base must answer before anything is merged.
    [{}, BRANCH, gone, /GitHub 404/],
    [{}, BRANCH, [200, {}], /named no commit for the branch/],
    [{}, `GET /repos/o/app/git/commits/${TIP}`, denied, /Resource not accessible/],
    [{}, 'GET /repos/o/app/git/trees/tip', new TypeError('fetch failed'), /fetch failed/],
    // And what it forked from, before the pull request is said to remove it or not.
    [{ base: true }, COMPARE, gone, /GitHub 404/],
  ]) {
    routes = { ...sound, ...configAt(there), [key]: answer }
    await refused(/could not read whether/, why)
  }
})

test('the status is read past the first hundred contexts', async () => {
  routes[STATUSES] = statuses(...Array.from({ length: 100 }, (_, i) => status('success', `ci/${i}`)))
  routes[STATUSES.replace(/page=1$/, 'page=2')] = statuses(status('failure'))
  await refused(/failing outpost\/standard status/)
})

test('a commit judged failing while the question waits is not merged', async () => {
  routes[STATUSES] = statuses(status('success'))
  await assert.rejects(merge(() => (routes[STATUSES] = statuses(status('failure')))), /#7 was not merged: .*failing/)
  assert.deepEqual([asks, merged().length], [1, 0])
})

test('a head pushed meanwhile is GitHub’s to refuse, its words answered', async () => {
  routes[STATUSES] = statuses(status('success'))
  routes[MERGE] = [409, { message: 'Head branch was modified. Review and try the merge again.' }]
  await assert.rejects(merge(), /GitHub 409: Head branch was modified/)
})

/** Pull request 7 with `sha` as its head, a config there and no status; a posted one is then read. */
const judged = (sha, { head = 'renovate/x', from = 'o/app', post = [201, {}] } = {}) => {
  const [code, body] = pull(head, from)
  routes['GET /repos/o/app/pulls/7'] = [code, { ...body, head: { ...body.head, sha } }]
  routes[`GET /repos/o/app/commits/${sha}/status?per_page=100&page=1`] = statuses()
  routes[`GET /repos/o/app/git/commits/${sha}`] = [200, { tree: { sha: 'root' } }]
  routes[`POST /repos/o/app/statuses/${sha}`] = post
}
const posted = () => calls.filter((c) => c.key.startsWith('POST ')).map((c) => [c.key.split('/').pop(), c.body.context, c.body.state])
const posts = () => calls.filter((c) => c.key.startsWith('POST ') || c.key === MERGE).map((c) => c.key)
/** Ask, and answer `answer` after `meanwhile`; nothing was posted when the question was put. */
const answered = (answer, meanwhile = async () => {}) =>
  w.mergePullRequest('w', {}, async (q) => {
    asks += 1
    question = q
    assert.deepEqual(posts(), [])
    await meanwhile()
    return answer
  })
/** The stub keeps what was posted, as GitHub does. */
const plain = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const res = await plain(url, init)
  const sha = /\/statuses\/([0-9a-f]{40})$/.exec(String(url))?.[1]
  if (sha && res.ok) routes[`GET /repos/o/app/commits/${sha}/status?per_page=100&page=1`] = statuses(JSON.parse(init.body))
  return res
}

test('a head with no status that passes is posted success, once, and merged', async () => {
  judged(SOUND)
  Object.assign(routes, configAt({ head: true }))
  assert.equal((await answered(true)).ok, true)
  assert.equal(asks, 1)
  assert.match(question, /\nIts head \w{7} has no outpost\/standard status\. Judged now: Meets level 2 of the repo standard[^\n]*\. Outpost posts that on it if you say yes\./)
  assert.deepEqual(posted(), [[SOUND, 'outpost/standard', 'success']])
  assert.deepEqual(posts(), [`POST /repos/o/app/statuses/${SOUND}`, MERGE])
  assert.deepEqual(merged().map((c) => c.body.sha), [SOUND])
  assert.doesNotMatch(question, /standard\.json/)
})

test('a no, or no answer, posts nothing and merges nothing', async () => {
  const sha = commitOnRemote('declined')
  for (const answer of [false, undefined]) {
    judged(sha)
    assert.deepEqual(await answered(answer), { ok: false, refused: answer })
    assert.deepEqual(posts(), [])
  }
})

test('a status that appears while the question waits is obeyed as it stands', async () => {
  const sha = commitOnRemote('appeared')
  judged(sha)
  const reads = `GET /repos/o/app/commits/${sha}/status?per_page=100&page=1`
  await assert.rejects(answered(true, async () => (routes[reads] = statuses(status('failure')))), /has a failing outpost\/standard status/)
  assert.deepEqual(posts(), [])
  routes[reads] = statuses()
  assert.equal((await answered(true, async () => (routes[reads] = statuses(status('success'))))).ok, true)
  assert.deepEqual(posts(), [MERGE])
})

test('a head that passes, then fails once the person has said yes, is posted failure and not merged', async () => {
  sh('push', '-q', remote, 'strict')
  const entry = { id: 'app', name: 'app', url: 'https://github.com/o/app.git', push: 'main' }
  await c.saveRepo({ ...entry, allow: ['Bash(node run.mjs *)'] })
  judged(STRICT)
  await assert.rejects(answered(true, () => c.saveRepo({ ...entry, allow: [] })), /^Error: #7 was not merged: [^]*check-command[^]*posted a failing outpost\/standard status/)
  assert.equal(asks, 1)
  assert.deepEqual(posted(), [[STRICT, 'outpost/standard', 'failure']])
  assert.deepEqual(merged(), [])
})

test('one that fails is posted failure and refused naming the finding; then refused as any failure', async () => {
  judged(UNSOUND, { head: 'outpost/w' })
  routes[`GET /repos/o/app/commits/${UNSOUND}/status?per_page=100&page=1`] = statuses(status('success', 'jenkins'))
  await refused(/does not meet level 2 of the repo standard, which the repo claims\. Fix these:\n/, /gone\.md/, /posted a failing outpost\/standard status/, /call standard_check, fix and commit what it lists, then call github_open_pull_request with base main/)
  assert.deepEqual([asks, posted()], [0, [[UNSOUND, 'outpost/standard', 'failure']]])
  calls = []
  await refused(/has a failing outpost\/standard status \(Below level 2: /)
  assert.deepEqual(posted(), [])
})

test('a pull request that changes the config it is judged by has the lines in the question, a retry too', async () => {
  judged(LOWERED)
  const says = /\nThis pull request changes \.outpost\/standard\.json, which it was judged by:\n[^]*-  "level": 2,[^]*\+  "level": 1,/
  // The yes posts the status, and GitHub then refuses the merge.
  routes[MERGE] = [405, { message: 'At least 1 approving review is required.' }]
  await assert.rejects(merge(), /approving review/)
  assert.match(question, says)
  routes[MERGE] = [200, { sha: 'd'.repeat(40) }]
  calls = []
  asks = 0
  await merge()
  assert.deepEqual(posted(), [])
  assert.match(question, says)
})

test('a config only the base has changed since is no change of the pull request’s', async () => {
  judged(BEHIND)
  await merge()
  assert.doesNotMatch(question, /standard\.json/)
})

test('a fork’s head is not judged, and neither is a repo with no config', async () => {
  judged(SOUND, { from: 'someone/app' })
  await refused(/has \.outpost\/standard\.json and no outpost\/standard status\. It comes from a fork/)
  assert.deepEqual(posted(), [])
  judged(SOUND)
  Object.assign(routes, configAt())
  await merge()
  assert.deepEqual(posted(), [])
})

test('a passing head whose status GitHub will not take is not merged, with its reason', async () => {
  const sha = commitOnRemote('unposted')
  judged(sha, { post: [403, { message: 'Resource not accessible by personal access token' }] })
  await assert.rejects(answered(true), /#7 was not merged: its head \w{7} passes the repo standard, and GitHub would not take the outpost\/standard status: GitHub 403: Resource not accessible/)
  assert.deepEqual([asks, merged().length], [1, 0])
})

test('so is a head that cannot be fetched', async () => {
  judged(UNPUSHED)
  await refused(/could not judge it and post one: \w{7} is on no branch of app's remote/)
  assert.deepEqual(posted(), [])
})

// ── the repo's own pull request job ──

test('with a job named, a head without its pass is refused before the person is asked, and after their yes', async () => {
  await real.saveIntegration('jenkins', { url: 'https://jenkins.test', user: 'u', token: 'jenkins-api-token' })
  await c.saveRepo({ name: 'app', url: 'https://github.com/o/app.git', push: 'main', prJob: 'apps/pr' })
  const hub = globalThis.fetch
  let builds = []
  globalThis.fetch = async (url, init) => {
    const at = String(url).replace('https://jenkins.test', '')
    if (at === String(url)) return hub(url, init)
    const answer = at.startsWith('/queue/') ? { items: [] } : at.startsWith('/job/apps/job/pr/api/') ? { builds: builds.map(([number, HEAD_, result]) => ({ number, result, building: !result, actions: [{ parameters: [{ name: 'HEAD', value: HEAD_ }] }] })) } : { result: 'FAILURE' }
    return new Response(/consoleText|progressiveText/.test(at) ? '' : JSON.stringify(answer))
  }
  try {
    routes[STATUSES] = statuses(status('success'), status('success', 'gitleaks'))
    await refused(/apps\/pr has not passed its head ccccccc yet: Outpost starts it/)
    builds = [[4, 'a'.repeat(40), 'SUCCESS']]
    await refused(/has not passed/)
    builds = [[5, HEAD, null]]
    await refused(/yet \(#5 is running\)/)
    builds = [[5, HEAD, 'FAILURE']]
    await refused(/failed apps\/pr #5 on Jenkins/)
    builds = [[5, HEAD, 'SUCCESS']]
    await assert.rejects(merge(() => (builds = [[6, HEAD, 'FAILURE'], ...builds])), /failed apps\/pr #6/)
    assert.deepEqual([asks, merged().length], [1, 0])
    asks = 0
    builds = [[5, HEAD, 'SUCCESS']]
    await allowed()
  } finally {
    globalThis.fetch = hub
    await c.saveRepo({ name: 'app', url: 'https://github.com/o/app.git', push: 'main' })
  }
})

// ── a stack of pull requests ──

const from = (branch) => `GET /repos/o/app/pulls?state=all&head=${encodeURIComponent(`o:${branch}`)}&per_page=20`
/** Pull request `number` from `branch`, `state` as GitHub lists it. */
const listed = (number, branch, base, more = {}) => [200, [{ number, state: 'open', merged_at: null, head: { ref: branch, sha: 'a' }, base: { ref: base }, user: { login: 'outpost-dev[bot]' }, body: '', ...more }]]
const goesInto = (base) => {
  const [, p] = pull()
  routes['GET /repos/o/app/pulls/7'] = [200, { ...p, base: { ...p.base, ref: base } }]
}
const refusedFor = async (says) => {
  await assert.rejects(merge(), says)
  assert.deepEqual([asks, merged().length], [0, 0])
}

test('one that goes into the branch of a lane’s open pull request is refused, naming the bottom one to merge first', async () => {
  goesInto('two')
  routes[from('two')] = listed(5, 'two', 'one')
  routes[from('one')] = listed(4, 'one', 'main')
  await refusedFor(/^Error: #7 stands on #4: merge #4 first, from the bottom up$/)
  routes[from('one')] = listed(4, 'one', 'two')
  await refusedFor(/go into each other/)
  delete routes[from('two')]
  await refusedFor(/404|Not Found/)
})

test('one that goes into a dev branch with its release pull request open is merged as ever', async () => {
  goesInto('dev')
  routes[from('dev')] = listed(4, 'dev', 'main', { user: { login: 'somebody' } })
  await assert.rejects(merge(), (err) => !/stands on|goes into/.test(err.message))
})

test('one that goes into a lane’s branch merged or closed already is refused; into somebody’s long-lived one it is not', async () => {
  goesInto('one')
  routes[from('one')] = listed(4, 'one', 'main', { state: 'closed', merged_at: '2026-12-01T00:00:00Z' })
  await refusedFor(/#7 goes into one, the branch of #4, which is merged already, so its changes would not get to main/)
  routes[from('one')] = listed(4, 'one', 'main', { state: 'closed', user: { login: 'somebody' } })
  await assert.rejects(merge(), (err) => !/stands on|goes into/.test(err.message))
})
