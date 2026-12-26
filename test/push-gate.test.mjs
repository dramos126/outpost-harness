// The push gate (docs/modules/workspaces-git.md, *The push gate*): what a watched chat and a run
// nobody watches are answered, that the commit judged is the commit pushed, the ways round it, and
// the status GitHub is told. And a repo set to `pr` (*Push*): a pull request, never the base. Real
// git against remotes on disk; GitHub itself is faked.
import { test, mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { CONFIG, PASSING } from './standard/fixtures.mjs'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-gate-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
for (const d of ['home', 'workspaces', 'mirrors', 'remote']) fs.mkdirSync(path.join(tmp, d))
fs.writeFileSync(path.join(tmp, 'home', '.gitconfig'), '[user]\n name = t\n email = t@t\n')
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const posted = []
const opened = []
/** GitHub's pull requests, kept across tests: `{ number, repo, head, state }`. */
const pulls = []
const pullsOf = (url, head) => pulls.filter((p) => p.repo === url && p.head === head)
let postFails = ''
let pullFails = ''
let onPost = () => {}
const real = await import('../server/integrations.mjs')
const local = (url) => path.join(tmp, 'remote', url.split('/').pop())
mock.module('../server/integrations.mjs', {
  namedExports: {
    ...real,
    remoteFor: async (r) => ({ url: local(r.url), env: {}, via: 'machine' }),
    githubPostStatus: async (url, sha, status) => {
      if (postFails) throw new Error(postFails)
      posted.push({ sha, ...status })
      onPost(url)
    },
    // As GitHub does it: only an open one is answered for a branch that has one already.
    githubCreatePull: async (url, pr) => {
      if (!url.startsWith('https://github.com/')) throw new Error('That repo is not on GitHub')
      const open = pullsOf(url, pr.head).find((p) => p.state === 'open')
      const p = open || { number: pulls.length + 1, repo: url, head: pr.head, state: 'open' }
      if (!open) {
        pulls.push(p)
        opened.push(pr)
      }
      return { number: p.number, url: `https://github.com/o/x/pull/${p.number}`, existing: Boolean(open) }
    },
    githubPull: async (url, { branch }) => {
      if (pullFails) throw new Error(pullFails)
      const all = pullsOf(url, branch)
      const p = all.find((x) => x.state === 'open') || all.at(-1)
      if (!p) throw Object.assign(new Error(`No pull request for ${branch}`), { none: true })
      return p
    },
  },
})
const w = await import('../server/workspaces/index.mjs')
const c = await import('../server/workspaces/catalogue.mjs')
const { standardNotes } = await import('../server/workspaces/standard.mjs')

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } }).toString().trim()
const write = (dir, files) => {
  for (const [f, text] of Object.entries(files)) {
    if (text === null) fs.rmSync(path.join(dir, f))
    else {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true })
      fs.writeFileSync(path.join(dir, f), text)
    }
  }
}
const commit = (dir, files, msg = 'x') => {
  write(dir, files)
  sh(dir, 'add', '-A')
  sh(dir, 'commit', '-qm', msg)
  return sh(dir, 'rev-parse', 'HEAD')
}
const L2 = JSON.stringify({ ...CONFIG, level: 2 }, null, 2)
const CONFIG_FILE = '.outpost/standard.json'
const BROKEN = { 'docs/modules/app.md': PASSING['docs/modules/app.md'] + 'See `gone.md`.\n' }

/** Every repo and chat first, since the workspaces are read off disk once. */
const chats = {}
async function chat(id, { repo = id, unwatched = false, tree = { ...PASSING, [CONFIG_FILE]: L2 }, push = 'main', pushCustom, github = true } = {}) {
  const url = github ? `https://github.com/o/${repo}.git` : `https://git.example/o/${repo}.git`
  const remote = local(url)
  if (!fs.existsSync(remote)) {
    const src = path.join(tmp, 'src', repo)
    fs.mkdirSync(src, { recursive: true })
    sh(src, 'init', '-q', '-b', 'main')
    commit(src, tree)
    sh(src, 'clone', '-q', '--bare', src, remote)
    sh(src, 'remote', 'add', 'origin', remote)
    sh(src, 'fetch', '-q')
    await c.saveRepo({ name: repo, url, push, ...(pushCustom ? { pushCustom } : {}) })
    const mirror = path.join(process.env.OUTPOST_MIRRORS, `${repo}.git`)
    sh(tmp, 'clone', '-q', '--bare', remote, mirror)
    sh(mirror, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
    sh(mirror, 'fetch', '-q')
  }
  const mirror = path.join(process.env.OUTPOST_MIRRORS, `${repo}.git`)
  const dir = path.join(process.env.OUTPOST_WORKSPACES, id, repo)
  sh(mirror, 'worktree', 'add', '-q', '-b', `outpost/${id}`, dir, 'origin/main')
  fs.writeFileSync(
    path.join(process.env.OUTPOST_WORKSPACES, id, 'workspace.json'),
    JSON.stringify({ id, name: id, status: 'ready', createdAt: 1, permissionMode: unwatched ? 'dontAsk' : 'acceptEdits', repos: [{ id: repo, name: repo, url, path: dir, base: 'main', branch: `outpost/${id}`, work: 'work' }] })
  )
  chats[id] = { dir, mirror, remote, src: path.join(tmp, 'src', repo), repo, at: (ref) => execHas(remote, ref) }
  return chats[id]
}
const execHas = (dir, ref) => {
  try {
    return sh(dir, 'rev-parse', '--verify', '-q', `refs/heads/${ref}`)
  } catch {
    return ''
  }
}
const to = (branch) => ({ sentence: `push to ${branch}`, steps: [{ kind: 'push', to: branch }] })
const run = { unwatched: true }
await chat('w-ok')
await chat('w-bad')
await chat('u-ok', run)
await chat('u-bad', run)
await chat('u-config', run)
await chat('w-config')
await chat('u-merge', run)
await chat('u-hidden', run)
await chat('u-replace', run)
await chat('u-link', { ...run, tree: { ...PASSING, 'cfg.json': L2 } })
await chat('u-evil', run)
await chat('u-pr', run)
await chat('w-pr')
await chat('u-fin', run)
await chat('w-fin')
await chat('u-btn', run)
await chat('w-btn')
await chat('w-race')
await chat('w-plain', { tree: { 'README.md': '# x\n' } })
await chat('u-plain', { ...run, tree: { 'README.md': '# x\n' } })
await chat('w-elsewhere', { github: false })
await chat('w-nopost')
await chat('u-broken', { ...run, tree: { [CONFIG_FILE]: '{' } })
await chat('w-broken', { tree: { [CONFIG_FILE]: '{' } })
await chat('u-l3', { ...run, tree: { ...PASSING, [CONFIG_FILE]: JSON.stringify(CONFIG) } })
await chat('u-stale', { ...run, tree: { ...PASSING, [CONFIG_FILE]: JSON.stringify(CONFIG) } })
await chat('u-dev', { ...run, push: 'custom', pushCustom: to('dev') })
await chat('u-devmain', { ...run, push: 'custom', pushCustom: { sentence: 'dev then main', steps: [{ kind: 'push', to: 'dev' }, { kind: 'push', to: '$MAIN' }] } })
await chat('w-prmode', { push: 'pr' })
await chat('w-prfin', { push: 'pr' })
await chat('w-merged', { push: 'pr' })
await chat('w-default', { push: '' })
await chat('w-prhost', { push: 'pr', github: false })
// For standard_check, which no other test's commits may move.
const WAIVED = JSON.stringify({ ...CONFIG, level: 1, waivers: [{ rule: 'ruleset', why: 'x' }] })
await chat('t-list', { tree: { ...PASSING, ...BROKEN, [CONFIG_FILE]: L2 } })
await chat('t-waived', { tree: { ...PASSING, ...BROKEN, [CONFIG_FILE]: WAIVED } })
await chat('t-dirty', { tree: { ...PASSING, ...BROKEN, [CONFIG_FILE]: L2 } })
const MANY = Array.from({ length: 900 }, (_, i) => `See \`gone-${i}.md\`.`).join('\n')
await chat('t-cap', { tree: { ...PASSING, 'docs/many.md': `${MANY}\n`, [CONFIG_FILE]: L2 } })
await chat('t-two', { repo: 't-two-a' })
const second = await chat('t-second', { repo: 't-two-b' })
{
  // A second checkout in one chat.
  const root = path.join(process.env.OUTPOST_WORKSPACES, 't-two')
  const manifest = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'workspace.json'), 'utf8'))
  const dir = path.join(root, 't-two-b')
  sh(second.mirror, 'worktree', 'add', '-q', '--detach', dir, 'origin/main')
  const one = manifest(root)
  one.repos.push({ ...manifest(path.join(process.env.OUTPOST_WORKSPACES, 't-second')).repos[0], path: dir })
  fs.writeFileSync(path.join(root, 'workspace.json'), JSON.stringify(one))
}

beforeEach(() => {
  posted.length = 0
  opened.length = 0
  postFails = ''
  pullFails = ''
  onPost = () => {}
})
/** Nothing of the chat's reached the remote and GitHub was told nothing. */
const nothingLeft = (id, main) => {
  assert.equal(chats[id].at(`outpost/${id}`), '')
  assert.equal(chats[id].at('main'), main)
  assert.deepEqual(posted, [])
  assert.deepEqual(opened, [])
}
const one = async (id) => (await w.pushWork(id)).results[0]

test('a push that meets the standard says nothing about it, posts one success and refreshes the level', async () => {
  for (const id of ['w-ok', 'u-ok']) {
    posted.length = 0
    const sha = commit(chats[id].dir, { 'server/app.mjs': 'export default 2\n' })
    const r = await one(id)
    assert.equal(r.commit, sha)
    assert.deepEqual(standardNotes(r), [])
    assert.deepEqual(posted, [{ sha, context: 'outpost/standard', state: 'success', description: 'Meets level 2 of the repo standard; not checked: walk-test, ruleset' }])
    assert.equal(chats[id].at('main'), sha)
    assert.equal((await c.repoById(id)).standard.claimed, 2)
  }
})

test('a watched chat below its level is warned and pushed, and GitHub is told failure', async () => {
  const sha = commit(chats['w-bad'].dir, BROKEN)
  const r = await one('w-bad')
  assert.equal(r.standard.ok, false)
  assert.deepEqual(r.standard.findings.map((f) => f.rule), ['names'])
  assert.equal(chats['w-bad'].at('main'), sha)
  assert.equal(posted.length, 1)
  assert.equal(posted[0].state, 'failure')
  assert.equal(posted[0].description, 'Below level 2: names (1)')
  assert.match(standardNotes(r)[0], /^Pushed, but below level 2 .*\n- names: .*gone\.md/s)
})

test('the status is up before the base moves, as a ruleset that requires it needs', async () => {
  const main = chats['w-ok'].at('main')
  let then
  onPost = () => (then = chats['w-ok'].at('main'))
  commit(chats['w-ok'].dir, { 'server/app.mjs': 'export default 3\n' })
  await w.pushWork('w-ok')
  assert.equal(then, main)
})

test('an unwatched run below its level is refused in words naming the rules, and nothing leaves', async () => {
  const main = chats['u-bad'].at('main')
  commit(chats['u-bad'].dir, BROKEN)
  const r = await one('u-bad')
  assert.match(r.refused, /^u-bad was not pushed, since nobody is watching this chat: it does not meet level 2.*\n- names: .*\nThen commit and push again\.$/s)
  nothingLeft('u-bad', main)
  commit(chats['u-bad'].dir, { 'docs/modules/app.md': PASSING['docs/modules/app.md'] })
  assert.equal((await one('u-bad')).refused, undefined, 'fixed, it goes')
})

test('an unwatched run that changes the config is refused though the check passes; put back, it goes', async () => {
  const { dir } = chats['u-config']
  const main = chats['u-config'].at('main')
  for (const text of [L2.replace('"level": 2', '"level": 1'), null]) {
    commit(dir, { [CONFIG_FILE]: text })
    assert.match((await one('u-config')).refused, /changes \.outpost\/standard\.json\. A run nobody watches changes none of it: .*are the owner's\. Put it back as main has it/)
    nothingLeft('u-config', main)
  }
  commit(dir, { [CONFIG_FILE]: L2, 'server/app.mjs': 'export default 2\n' })
  assert.equal((await one('u-config')).refused, undefined)
})

test('a repo with no config gets none from an unwatched run', async () => {
  const main = chats['u-plain'].at('main')
  commit(chats['u-plain'].dir, { [CONFIG_FILE]: JSON.stringify({ version: 1, level: 0 }) })
  assert.match((await one('u-plain')).refused, /run nobody watches changes none of it/)
  nothingLeft('u-plain', main)
})

test('a watched chat that changes the config is told the lines', async () => {
  commit(chats['w-config'].dir, { [CONFIG_FILE]: L2.replace('"level": 2', '"level": 1') })
  const r = await one('w-config')
  assert.deepEqual(r.configChanged, ['-  "level": 2,', '+  "level": 1,'])
  assert.match(standardNotes(r)[0], /This push changed \.outpost\/standard\.json.*\n-  "level": 2,\n\+  "level": 1,/s)
})

test('what is judged is the merge with main, not the branch before it', async () => {
  const { src, dir } = chats['u-merge']
  // Each side is sound alone: main drops a doc the branch has just named.
  commit(src, { 'docs/old.md': '# Old\n' })
  sh(src, 'push', '-q', 'origin', 'main')
  sh(chats['u-merge'].mirror, 'fetch', '-q')
  sh(dir, 'merge', '-q', 'origin/main')
  commit(dir, { 'docs/modules/app.md': PASSING['docs/modules/app.md'] + 'See `old.md`.\n' })
  const main = commit(src, { 'docs/old.md': null })
  sh(src, 'push', '-q', 'origin', 'main')
  assert.match((await one('u-merge')).refused, /names: .*old\.md/)
  nothingLeft('u-merge', main)
})

test('main’s own change of the config is not the run’s; a merge that slips one in is', async () => {
  const { src, dir } = chats['u-evil']
  commit(dir, { 'server/app.mjs': 'export default 2\n' })
  const main = commit(src, { [CONFIG_FILE]: L2.replace('"splitAt": 500', '"splitAt": 900') })
  sh(src, 'push', '-q', 'origin', 'main')
  sh(chats['u-evil'].mirror, 'fetch', '-q')
  sh(dir, 'merge', '-q', '--no-commit', '--no-ff', 'origin/main')
  commit(dir, { [CONFIG_FILE]: L2.replace('"splitAt": 500', '"splitAt": 901') }, 'merge')
  assert.match((await one('u-evil')).refused, /run nobody watches changes none of it/)
  nothingLeft('u-evil', main)
  commit(dir, { [CONFIG_FILE]: L2.replace('"splitAt": 500', '"splitAt": 900') })
  assert.equal((await one('u-evil')).refused, undefined)
})

test('files on disk that are not in the commit do not help: the commit is read', async () => {
  const { dir } = chats['u-hidden']
  const main = chats['u-hidden'].at('main')
  commit(dir, { ...BROKEN, '.gitignore': 'docs/gone.md\n' })
  // Git calls this checkout clean: one file ignored, one it was told to stop looking at.
  write(dir, { 'docs/gone.md': '# here\n' })
  sh(dir, 'update-index', '--skip-worktree', 'docs/modules/app.md')
  write(dir, { 'docs/modules/app.md': PASSING['docs/modules/app.md'] })
  assert.equal(sh(dir, 'status', '--porcelain'), '')
  assert.match((await one('u-hidden')).refused, /gone\.md/)
  nothingLeft('u-hidden', main)
})

test('uncommitted changes still stop a push before any of it', async () => {
  write(chats['w-ok'].dir, { 'server/app.mjs': 'export default 99\n' })
  await assert.rejects(w.pushWork('w-ok'), /uncommitted change/)
  sh(chats['w-ok'].dir, 'checkout', '-q', '--', '.')
})

test('a replacement ref in the mirror does not stand in for the commit that would be pushed', async () => {
  const { dir } = chats['u-replace']
  const main = chats['u-replace'].at('main')
  const good = commit(dir, { 'server/app.mjs': 'export default 2\n' })
  const bad = commit(dir, BROKEN)
  sh(dir, 'replace', bad, good)
  assert.match((await one('u-replace')).refused, /gone\.md/)
  nothingLeft('u-replace', main)
})

test('a config that is a link is changed by changing what it points at', async () => {
  const { src, dir, mirror } = chats['u-link']
  fs.mkdirSync(path.join(src, '.outpost'))
  fs.symlinkSync('../cfg.json', path.join(src, CONFIG_FILE))
  const main = commit(src, {})
  sh(src, 'push', '-q', 'origin', 'main')
  sh(mirror, 'fetch', '-q')
  sh(dir, 'merge', '-q', 'origin/main')
  commit(dir, { 'cfg.json': L2.replace('"level": 2', '"level": 0') })
  assert.match((await one('u-link')).refused, /run nobody watches changes none of it/)
  nothingLeft('u-link', main)
})

test('a commit made while the push runs is not carried out with it', async () => {
  const { dir } = chats['w-race']
  const judged = commit(dir, { 'server/app.mjs': 'export default 2\n' })
  onPost = () => commit(dir, BROKEN)
  const r = await one('w-race')
  assert.equal(r.commit, judged)
  assert.equal(chats['w-race'].at('main'), judged)
})

test('a pull request is gated the same: refused before the branch leaves, warned in a watched chat', async () => {
  const main = chats['u-pr'].at('main')
  commit(chats['u-pr'].dir, BROKEN)
  await assert.rejects(w.openPullRequest('u-pr'), /was not pushed, since nobody is watching/)
  nothingLeft('u-pr', main)

  const sha = commit(chats['w-pr'].dir, BROKEN)
  const r = await w.openPullRequest('w-pr')
  assert.equal(r.standard.ok, false)
  assert.deepEqual(posted.map((p) => [p.sha, p.state]), [[sha, 'failure']])
  assert.equal(opened.length, 1)
})

test('Finish and Push branch, the panel’s buttons, are gated the same', async () => {
  for (const [id, press] of [['fin', (x) => w.finishWorkspaceRepo(x, x, 'push')], ['btn', (x) => w.pushWorkspaceRepo(x, x)]]) {
    const main = chats[`u-${id}`].at('main')
    commit(chats[`u-${id}`].dir, BROKEN)
    const no = await press(`u-${id}`)
    assert.equal(no.ok, false)
    assert.match(no.error, /was not pushed/)
    nothingLeft(`u-${id}`, main)

    const sha = commit(chats[`w-${id}`].dir, BROKEN)
    const yes = await press(`w-${id}`)
    assert.equal(yes.ok, true)
    assert.equal(yes.standard.ok, false)
    assert.deepEqual(posted.map((p) => [p.sha, p.state]), [[sha, 'failure']])
    posted.length = 0
  }
})

test('Push branch does not blame the chat for a config main changed since', async () => {
  const { src, dir } = chats['w-btn']
  commit(src, { [CONFIG_FILE]: L2.replace('"splitAt": 500', '"splitAt": 900') })
  sh(src, 'push', '-q', 'origin', 'main')
  commit(dir, { 'server/app.mjs': 'export default 5\n' })
  assert.equal((await w.pushWorkspaceRepo('w-btn', 'w-btn')).configChanged, undefined)
})

test('a custom push to another branch judges the merge it makes, before that goes out', async () => {
  const { src, dir } = chats['u-dev']
  sh(src, 'checkout', '-q', '-b', 'dev')
  const dev = commit(src, BROKEN)
  sh(src, 'push', '-q', 'origin', 'dev')
  const sha = commit(dir, { 'server/app.mjs': 'export default 2\n' })
  await assert.rejects(w.pushWork('u-dev'), /then could not push to dev: u-dev was not pushed.*gone\.md/s)
  assert.equal(chats['u-dev'].at('outpost/u-dev'), sha, 'only what was judged sound went')
  assert.equal(chats['u-dev'].at('dev'), dev)
  assert.deepEqual(posted.map((p) => [p.sha, p.state]), [[sha, 'success']])
})

test('a config another branch holds does not reach main through a run', async () => {
  const { src, dir } = chats['u-devmain']
  const main = chats['u-devmain'].at('main')
  sh(src, 'checkout', '-q', '-b', 'dev')
  commit(src, { [CONFIG_FILE]: L2.replace('"splitAt": 500', '"splitAt": 900') })
  sh(src, 'push', '-q', 'origin', 'dev')
  commit(dir, { 'server/app.mjs': 'export default 2\n' })
  await assert.rejects(w.pushWork('u-devmain'), /then could not push to main: .*run nobody watches changes none of it/s)
  assert.equal(chats['u-devmain'].at('main'), main)
})

test('no config: pushed as before, nothing said, nothing posted', async () => {
  commit(chats['w-plain'].dir, { 'a.txt': 'x' })
  assert.deepEqual(standardNotes(await one('w-plain')), [])
  assert.deepEqual(posted, [])
})

test('a status that cannot be posted is said and fails nothing; off GitHub there is none', async () => {
  postFails = 'GitHub 403: Resource not accessible'
  const sha = commit(chats['w-nopost'].dir, { 'server/app.mjs': 'export default 2\n' })
  const r = await one('w-nopost')
  assert.equal(chats['w-nopost'].at('main'), sha)
  assert.deepEqual(standardNotes(r), ['GitHub was not told how it meets the repo standard (outpost/standard): GitHub 403: Resource not accessible'])
  commit(chats['w-elsewhere'].dir, { 'server/app.mjs': 'export default 2\n' })
  assert.deepEqual(standardNotes(await one('w-elsewhere')), [])
})

test('a config that will not parse is an error, not a pass', async () => {
  const main = chats['u-broken'].at('main')
  commit(chats['u-broken'].dir, { 'a.txt': 'x' })
  assert.match((await one('u-broken')).refused, /could not be checked: .*not JSON/)
  nothingLeft('u-broken', main)
  commit(chats['w-broken'].dir, { 'a.txt': 'x' })
  const r = await one('w-broken')
  assert.match(standardNotes(r)[0], /could not be checked/)
  assert.equal(posted[0].state, 'failure')
})

test('the gate has the scan’s facts: the recipe’s allow list decides, and an unknown refuses nobody', async () => {
  const id = 'u-l3'
  commit(chats[id].dir, { 'server/app.mjs': 'export default 2\n' })
  assert.match((await one(id)).refused, /check-command/)
  await c.saveRepo({ ...(await c.repoById(id)), allow: ['Bash(node run.mjs *)'] })
  assert.equal((await one(id)).refused, undefined)
  assert.match(posted[0].description, /not checked: walk-test, ruleset/)
})

test('a current failed walk blocks nothing: the run nobody watches pushes, and GitHub is told success', async () => {
  const id = 'u-l3'
  const { dir, at } = chats[id]
  await c.saveRepo({ ...(await c.repoById(id)), allow: ['Bash(node run.mjs *)'] })
  // Walked at the very commit on main, with only code changed since: nothing makes it stale.
  await c.setWalkVerdict(id, { verdict: 'fail', at: new Date().toISOString(), commit: sh(dir, 'rev-parse', 'HEAD') })
  const sha = commit(dir, { 'server/app.mjs': 'export default 3\n' })
  const r = await one(id)
  assert.equal(r.refused, undefined)
  assert.equal(at('main'), sha)
  assert.deepEqual(standardNotes(r), [])
  assert.deepEqual(posted.map((p) => [p.state, p.description]), [['success', 'Meets level 3 of the repo standard; warning: walk-test; not checked: ruleset']])
  const page = await w.repoStandard(id)
  assert.ok(!page.standard.failing.some((f) => f.rule === 'walk-test'))
  assert.deepEqual(page.standard.warnings.map((f) => f.findings), [["the walk test's last verdict is fail"]])
})

// The commit about to be pushed is judged by its own history, so the push that fixes the map is not
// refused over the verdict it is fixing.
test('a stale verdict only warns: the push that changes the map or the docs after a fail goes through', async () => {
  const id = 'u-stale'
  const { dir, at } = chats[id]
  await c.saveRepo({ ...(await c.repoById(id)), allow: ['Bash(node run.mjs *)'] })
  const walked = (verdict) => c.setWalkVerdict(id, { verdict, at: new Date().toISOString(), commit: sh(dir, 'rev-parse', 'HEAD') })
  const pushes = async (files) => {
    posted.length = 0
    const sha = commit(dir, files)
    assert.equal((await one(id)).refused, undefined)
    assert.equal(at('main'), sha)
    return posted[0]
  }

  await walked('fail')
  const docs = await pushes({ 'docs/modules/app.md': PASSING['docs/modules/app.md'] + '\nSharper.\n' })
  assert.equal(docs.state, 'success')
  assert.match(docs.description, /warning: walk-test/)
  assert.match(await w.checkStandard(id), /with a warning[^]*Warnings, neither failing nor a pass:\n- L3 walk-test: .*stale: the walk test failed, and the docs changed since/)

  await walked('fail')
  assert.match((await pushes({ 'CLAUDE.md': PASSING['CLAUDE.md'] + '\nSharper.\n' })).description, /warning: walk-test/)

  await walked('pass')
  assert.doesNotMatch((await pushes({ 'docs/modules/app.md': PASSING['docs/modules/app.md'] + '\nMore.\n' })).description, /warning/)
  assert.match((await pushes({ 'CLAUDE.md': PASSING['CLAUDE.md'] + '\nMore.\n' })).description, /warning: walk-test/)
})

test('a commit pushed from outside is judged and posted; one the remote lacks is refused', async () => {
  const { src, dir } = chats['w-bad']
  sh(src, 'checkout', '-q', '-b', 'hand')
  const sha = commit(src, BROKEN)
  sh(src, 'push', '-q', 'origin', 'hand')
  const r = await w.postStandardStatus('w-bad', sha)
  assert.equal(r.state, 'failure')
  assert.deepEqual(posted.map((p) => [p.sha, p.context, p.state]), [[sha, 'outpost/standard', 'failure']])
  const unpushed = commit(dir, { 'server/app.mjs': 'export default 8\n' })
  await assert.rejects(w.postStandardStatus('w-bad', unpushed), /on no branch/)
  await assert.rejects(w.postStandardStatus('w-bad', 'main'), /full commit hash/)
  await assert.rejects(w.postStandardStatus('w-elsewhere', sha), /not on GitHub/)
  await assert.rejects(w.postStandardStatus('w-plain', chats['w-plain'].at('main')), /no \.outpost\/standard\.json/)
  postFails = 'GitHub 403: no'
  await assert.rejects(w.postStandardStatus('w-bad', sha), /403/)
  assert.equal(posted.length, 1)
})

test('standard_check is a to-do list: levels, what the next one needs, failing, above the claim, not checked', async () => {
  const { dir } = chats['t-list']
  const text = await w.checkStandard('t-list')
  assert.match(text, new RegExp(`^t-list, commit ${sh(dir, 'rev-parse', '--short=7', 'HEAD')} \\(nothing uncommitted\\): at level 1, claims 2\\.\nNext, level 2, needs: names\\.\n`))
  assert.match(text, /\nFails the claimed level:\n- L2 names: .*gone\.md.*\nAbove the claim, not failing:\n- L3 check-command: .*\nNot checked: walk-test \(L3\), ruleset \(L3\)$/s)
})

test('standard_check names what is waived, and a level above the claim that is next', async () => {
  const text = await w.checkStandard('t-waived')
  assert.match(text, /at level 1, claims 1\.\nNext, level 2, needs: names\.\nAbove the claim, not failing:\n- L2 names: /)
  assert.match(text, /\nWaived: ruleset \(L3\)\n/)
})

test('standard_check judges uncommitted work and says so', async () => {
  const { dir } = chats['t-dirty']
  assert.match(await w.checkStandard('t-dirty'), /commit \w{7} \(nothing uncommitted\).*L2 names: /s)
  // Fixed on disk, not committed.
  write(dir, { 'docs/modules/app.md': PASSING['docs/modules/app.md'] })
  const fixed = await w.checkStandard('t-dirty')
  assert.match(fixed, /^t-dirty, working tree \(uncommitted changes on \w{7}; a push is judged on commits\): at level 2,/)
  assert.doesNotMatch(fixed, /names:/)
  // An untracked doc counts; a deleted file is gone; a link out of the tree is not read.
  write(dir, { 'docs/new.md': 'See `absent.md`.\n', 'docs/punchlist.md': null })
  fs.writeFileSync(path.join(tmp, 'outside'), 'x'.repeat(9000))
  fs.symlinkSync(path.join(tmp, 'outside'), path.join(dir, 'docs/punchlist.md'))
  const after = await w.checkStandard('t-dirty')
  assert.match(after, /L2 names: .*absent\.md/)
  assert.doesNotMatch(after, /9000/)
})

test('standard_check says what to do with no config, and why a broken one is not checked', async () => {
  assert.match(await w.checkStandard('w-plain'), /no \.outpost\/standard\.json, so it is level 0 .*ask the owner, then add that file holding \{"version": 1, "level": 0\}/)
  assert.match(await w.checkStandard('u-broken'), /could not be checked: .*not JSON/)
})

test('standard_check is told which repo, and names the choices when it is not clear', async () => {
  await assert.rejects(w.checkStandard('t-two'), /Name the repo: this chat has t-two-a and t-two-b/)
  await assert.rejects(w.checkStandard('t-two', { repo: 'nope' }), /No repo "nope" in this chat, which has t-two-a and t-two-b/)
  assert.match(await w.checkStandard('t-two', { repo: 't-two-b' }), /^t-two-b, commit /)
})

test('the standard_check tool is capped in whole lines, says how much is left, and goes on by offset', async (t) => {
  const { configureMcp, handleMcp, mintMcpToken } = await import('../server/mcp/index.mjs')
  configureMcp({ checkStandard: w.checkStandard })
  const mcp = http.createServer(handleMcp)
  await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
  t.after(() => mcp.close())
  const token = await mintMcpToken('t-cap', ['work'])
  const call = async (args) => {
    const r = await fetch(`http://127.0.0.1:${mcp.address().port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'standard_check', arguments: args } }),
    })
    return (await r.json()).result.content[0].text
  }
  const first = await call({})
  const [, to, total] = /\n…\(lines 1–(\d+) of (\d+); call again with offset \d+ for the rest\)$/.exec(first)
  const lines = first.split('\n').slice(0, -1)
  assert.equal(lines.length, Number(to))
  assert.ok(Buffer.byteLength(lines.join('\n')) <= 32_000)
  const whole = (await w.checkStandard('t-cap')).split('\n')
  assert.equal(whole.length, Number(total))
  assert.deepEqual(lines, whole.slice(0, Number(to)))
  assert.equal((await call({ offset: Number(to) + 1 })).split('\n')[0], whole[Number(to)])
})

/** A tool called as a session calls it: the text it is answered. */
async function tool(t, chatId, name, args = {}) {
  const { handleMcp, mintMcpToken } = await import('../server/mcp/index.mjs')
  const mcp = http.createServer(handleMcp)
  await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
  t.after(() => mcp.close())
  const r = await fetch(`http://127.0.0.1:${mcp.address().port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await mintMcpToken(chatId, ['work'])}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  return (await r.json()).result.content[0].text
}
const app = (n) => ({ 'server/app.mjs': `export default ${n}\n` })

test('a repo set to pr: the push tool opens a pull request, a second push updates it, and main does not move', async (t) => {
  const { configureMcp } = await import('../server/mcp/index.mjs')
  configureMcp({ pushWork: w.pushWork })
  const { dir, at } = chats['w-prmode']
  const main = at('main')
  const first = commit(dir, app(2))
  assert.match(await tool(t, 'w-prmode', 'push'), /pushed; opened pull request #(\d+): https:\/\/github\.com\/o\/x\/pull\/\1; main left as it is\n  Branches updated: outpost\/w-prmode$/)
  assert.equal(at('outpost/w-prmode'), first)
  const second = commit(dir, app(3))
  assert.match(await tool(t, 'w-prmode', 'push'), /pushed; updated the open pull request #\d+: https:\/\/github\.com\/o\/x\/pull\/\d+; main left as it is/)
  assert.equal(at('outpost/w-prmode'), second)
  assert.equal(at('main'), main)
  assert.equal(opened.length, 1)
  assert.deepEqual([opened[0].head, opened[0].base], ['outpost/w-prmode', 'main'])
})

test('Finish in a pr repo opens or updates the pull request whichever button asked, and the panel is told', async () => {
  const { dir, at } = chats['w-prfin']
  const main = at('main')
  for (const [mode, n] of [['push', 2], ['pr', 3]]) {
    const sha = commit(dir, app(n))
    const r = await w.finishWorkspaceRepo('w-prfin', 'w-prfin', mode)
    assert.deepEqual([r.ok, r.mode, r.pr.existing], [true, 'pr', mode === 'pr'])
    assert.equal(at('outpost/w-prfin'), sha)
    assert.equal(at('main'), main)
  }
  assert.equal(opened.length, 1)
  const list = await w.listWorkspaces()
  const entry = (id) => list.find((x) => x.id === id).repos[0]
  assert.equal(entry('w-prfin').prOnly, true)
  assert.equal(entry('w-ok').prOnly, undefined)
})

test('after its pull request merged, the next push opens a new one; with nothing new, none', async () => {
  const { dir, src, at } = chats['w-merged']
  const merge = (number, ...how) => {
    sh(src, 'fetch', '-q')
    sh(src, 'merge', '-q', ...how, 'origin/outpost/w-merged')
    if (how.includes('--squash')) sh(src, 'commit', '-qm', 'squashed')
    sh(src, 'push', '-q', 'origin', 'main')
    pulls.find((p) => p.number === number).state = 'merged'
    return at('main')
  }
  commit(dir, app(2))
  const first = (await one('w-merged')).pr
  // Squashed, and the branch deleted, as GitHub can be set to.
  const squashed = merge(first.number, '--squash')
  sh(src, 'push', '-q', 'origin', '--delete', 'outpost/w-merged')
  // The merge of the squashed main is undone: a commit nothing sends would read as unpushed work.
  const head = () => sh(dir, 'rev-parse', 'HEAD')
  const stood = head()
  assert.equal((await one('w-merged')).nothing, true)
  assert.equal(head(), stood)
  assert.match((await w.finishWorkspaceRepo('w-merged', 'w-merged', 'push')).error, /main already has everything on outpost\/w-merged/)
  assert.equal(head(), stood)
  assert.equal(at('outpost/w-merged'), '')
  assert.equal(opened.length, 1)

  commit(dir, { 'a.txt': 'more' })
  const next = (await one('w-merged')).pr
  assert.notEqual(next.number, first.number)
  assert.equal(next.existing, false)
  assert.equal(at('main'), squashed)

  // Taken back out: nothing differs from main, and the open one is still brought up to date.
  sh(dir, 'rm', '-q', 'a.txt')
  sh(dir, 'commit', '-qm', 'undo')
  // GitHub not answering is not "none open": the undo still goes out to the one that is.
  pullFails = 'GitHub answered 502'
  const undone = await one('w-merged')
  assert.deepEqual([undone.pr.number, undone.pr.existing], [next.number, true])
  assert.equal(at('outpost/w-merged'), head())
  pullFails = ''

  commit(dir, { 'a.txt': 'again' })
  await one('w-merged')
  const merged = merge(next.number, '--no-ff')
  assert.equal((await one('w-merged')).nothing, true)
  assert.equal(at('main'), merged)
  assert.equal(opened.length, 2)
})

test('pr as the default holds for a repo that chose nothing; back on main it lands again', async () => {
  const { savePushDefault } = await import('../server/config.mjs')
  const { dir, at } = chats['w-default']
  const main = at('main')
  await savePushDefault({ mode: 'pr' })
  commit(dir, app(2))
  assert.equal((await one('w-default')).mode, 'pr')
  assert.equal(at('main'), main)
  await savePushDefault({ mode: 'main' })
  const sha = commit(dir, app(3))
  assert.equal((await one('w-default')).mode, 'main')
  assert.equal(at('main'), sha)
})

test('a pull request that cannot be opened is said, with the branch out and main unmoved', async () => {
  const { dir, at } = chats['w-prhost']
  const main = at('main')
  const sha = commit(dir, app(2))
  const r = await one('w-prhost')
  assert.equal(r.noPr, 'That repo is not on GitHub')
  assert.equal(at('outpost/w-prhost'), sha)
  assert.equal(at('main'), main)
})
