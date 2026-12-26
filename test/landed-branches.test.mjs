// A work branch is deleted on GitHub once everything on it is on main (docs/modules/workspaces-git.md,
// *A landed branch*). Real git against remotes on disk; GitHub's pull requests are faked.
import { test, mock, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-landed-')))
process.env.HOME = path.join(tmp, 'home')
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
for (const d of ['home', 'workspaces', 'mirrors', 'remote']) fs.mkdirSync(path.join(tmp, d))
fs.writeFileSync(path.join(tmp, 'home', '.gitconfig'), '[user]\n name = t\n email = t@t\n')
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

/** Open pull requests, `{ repo, head, base }`. */
let open = []
let down = ''
/** Jenkins jobs started, `{ job, params }`, and why the next one is not. */
const builds = []
let noBuild = ''
const real = await import('../server/integrations.mjs')
const local = (url) => path.join(tmp, 'remote', url.split('/').pop())
mock.module('../server/integrations.mjs', {
  namedExports: {
    ...real,
    remoteFor: async (r) => ({ url: local(r.url), env: {}, via: 'machine' }),
    githubBranchInUse: async (url, branch) => {
      if (down) throw new Error(down)
      return open.some((p) => p.repo === url && (p.head === branch || p.base === branch))
    },
    jenkinsJobIndex: async () => null,
    jenkinsBuild: async (job, params) => {
      if (noBuild) throw new Error(noBuild)
      builds.push({ job, params })
      return { queueUrl: '' }
    },
  },
})
const w = await import('../server/workspaces/index.mjs')
const c = await import('../server/workspaces/catalogue.mjs')
const g = await import('../server/workspaces/git.mjs')
const landed = await import('../server/workspaces/landed.mjs')

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } }).toString().trim()
const commit = (dir, files, msg = 'x') => {
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text)
  sh(dir, 'add', '-A')
  sh(dir, 'commit', '-qm', msg)
  return sh(dir, 'rev-parse', 'HEAD')
}
const lines = (...changed) => Array.from({ length: 20 }, (_, i) => changed[i] ?? `line ${i}`).join('\n') + '\n'

/** A repo of its own and a chat in it on `branch`. Every one is made before the manifests are read, once. */
const chats = {}
async function chat(id, { branch = `outpost/${id}`, push = 'main', steps } = {}) {
  const url = `https://github.com/o/${id}.git`
  const remote = local(url)
  const src = path.join(tmp, 'src', id)
  fs.mkdirSync(src, { recursive: true })
  sh(src, 'init', '-q', '-b', 'main')
  commit(src, { 'app.txt': lines(), 'other.txt': 'o\n' })
  sh(src, 'clone', '-q', '--bare', src, remote)
  sh(src, 'remote', 'add', 'origin', remote)
  sh(src, 'fetch', '-q')
  await c.saveRepo({ name: id, url, push, ...(steps ? { pushCustom: { sentence: 's', steps }, jenkinsJobs: ['deploy'] } : {}) })
  const mirror = path.join(process.env.OUTPOST_MIRRORS, `${id}.git`)
  sh(tmp, 'clone', '-q', '--bare', remote, mirror)
  sh(mirror, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
  sh(mirror, 'fetch', '-q')
  const dir = path.join(process.env.OUTPOST_WORKSPACES, id, id)
  sh(mirror, 'worktree', 'add', '-q', '--no-track', '-b', branch, dir, 'origin/main')
  fs.writeFileSync(
    path.join(process.env.OUTPOST_WORKSPACES, id, 'workspace.json'),
    JSON.stringify({ id, name: id, status: 'ready', createdAt: 1, permissionMode: 'acceptEdits', repos: [{ id, name: id, url, path: dir, base: 'main', branch, work: 'work' }] })
  )
  const at = (ref) => {
    try {
      return sh(remote, 'rev-parse', '--verify', '-q', `refs/heads/${ref}`)
    } catch {
      return ''
    }
  }
  /** Main moved by somebody else; `how` is run in a clone on the latest main, then pushed. */
  const onMain = (how) => {
    sh(src, 'fetch', '-q', '--prune')
    sh(src, 'switch', '-q', 'main')
    sh(src, 'reset', '-q', '--hard', 'origin/main')
    how(src)
    sh(src, 'push', '-q', 'origin', 'main')
  }
  const squash = () =>
    onMain((s) => {
      sh(s, 'merge', '-q', '--squash', `origin/${branch}`)
      sh(s, 'commit', '-qm', 'squashed')
    })
  return (chats[id] = { id, url, dir, mirror, remote, src, branch, at, onMain, squash })
}
for (const id of ['land', 'ahead', 'stack', 'squash', 'undone', 'reverted', 'lease', 'gone', 'del', 'piled']) await chat(id, { push: id === 'land' ? 'main' : 'remote' })
await chat('person', { branch: 'feature/mine' })
const deploys = (params) => ({ push: 'custom', steps: [{ kind: 'push', to: '$MAIN' }, { kind: 'jenkins', job: 'deploy', params }] })
await chat('job', deploys({ BRANCH: '$WORK' }))
await chat('failed', deploys({}))

const said = []
const tidy = (x) => landed.tidyBranches({ id: x.id, url: x.url }, [x.branch], { log: async (l) => said.push(l) })
/** Pushed, and so on the remote: in `remote` mode main has none of it yet. */
const push = async (x, files) => {
  commit(x.dir, files)
  const r = (await w.pushWork(x.id)).results[0]
  return r
}
/** The branches of `x`'s repo written down to be looked at again. */
const noted = (x) => JSON.parse(fs.readFileSync(path.join(process.env.OUTPOST_DATA, 'branches.json'), 'utf8')).branches.filter((b) => b.repo === x.id).map((b) => b.branch)
const unpushed = async (x) => {
  const s = await g.worktreeStatus(x.dir, 'main', x.branch, { strict: true })
  return !s.pushed
}

test('a branch landed by the push goes, reads as pushed, and the next push works', async () => {
  const x = chats.land
  const first = commit(x.dir, { 'app.txt': lines('one') })
  assert.equal((await w.pushWork('land')).results[0].commit, first)
  assert.deepEqual([x.at('main'), x.at(x.branch)], [first, ''])
  assert.equal(await unpushed(x), false)
  const second = commit(x.dir, { 'app.txt': lines('two') })
  assert.equal(await unpushed(x), true)
  assert.equal((await w.pushWork('land')).results[0].commit, second)
  assert.deepEqual([x.at('main'), x.at(x.branch)], [second, ''])
  // GitHub failing to answer keeps the branch and fails nothing.
  down = 'GitHub answered 502'
  const third = commit(x.dir, { 'app.txt': lines('three') })
  assert.equal((await w.pushWork('land')).results[0].commit, third)
  assert.deepEqual([x.at('main'), x.at(x.branch)], [third, third])
  down = ''
})

test('a branch with a commit main lacks stays', async () => {
  const x = chats.ahead
  await push(x, { 'app.txt': lines('one') })
  assert.ok(x.at(x.branch))
  await tidy(x)
  assert.equal(x.at(x.branch), sh(x.dir, 'rev-parse', 'HEAD'))
})

test('a branch an open pull request comes from or goes into stays, and goes once none does', async () => {
  const x = chats.stack
  await push(x, { 'app.txt': lines('one') })
  x.onMain((s) => sh(s, 'merge', '-q', '--no-ff', '-m', 'm', `origin/${x.branch}`))
  for (const pr of [{ head: 'outpost/upper', base: x.branch }, { head: x.branch, base: 'main' }]) {
    open = [{ repo: x.url, ...pr }]
    await tidy(x)
    assert.ok(x.at(x.branch), JSON.stringify(pr))
  }
  // GitHub not saying is not "none".
  open = []
  down = 'GitHub answered 502'
  await landed.tidyWaiting()
  assert.ok(x.at(x.branch))
  down = ''
  await landed.tidyWaiting()
  assert.equal(x.at(x.branch), '')
  const kept = JSON.parse(fs.readFileSync(path.join(process.env.OUTPOST_DATA, 'branches.json'), 'utf8')).branches
  assert.equal(kept.some((b) => b.repo === 'stack'), false)
})

test('a squash merge of several commits, main merged in between, is on main', async () => {
  const x = chats.squash
  await push(x, { 'app.txt': lines('one') })
  x.onMain((s) => commit(s, { 'other.txt': 'main moved\n' }))
  await push(x, { 'new.txt': 'two\n' })
  x.squash()
  await tidy(x)
  assert.equal(x.at(x.branch), '')
  assert.equal(await unpushed(x), false)
  // Main merged back in, as `pull` does, is nothing new.
  sh(x.dir, 'fetch', '-q', x.remote, '+refs/heads/main:refs/remotes/origin/main')
  sh(x.dir, 'merge', '-q', '--no-edit', 'origin/main')
  assert.equal(await g.remoteHasWork(x.dir, { bases: ['main'] }), true)
  // Going on working: unpushed until pushed, and the push puts the branch back.
  const next = commit(x.dir, { 'third.txt': 'three\n' })
  assert.equal(await unpushed(x), true)
  assert.equal(await g.remoteHasWork(x.dir, { bases: [x.branch, 'main'] }), false)
  await w.pushWork(x.id)
  assert.equal(x.at(x.branch), sh(x.dir, 'rev-parse', 'HEAD'))
  assert.equal(sh(x.dir, 'merge-base', next, 'HEAD'), next)
  assert.equal(await unpushed(x), false)
})

test('a commit that takes back squashed work is one main lacks', async () => {
  const x = chats.undone
  await push(x, { 'app.txt': lines('one') })
  await push(x, { 'new.txt': 'two\n' })
  x.squash()
  // Part of it, then all of it: merging either changes nothing on main.
  sh(x.dir, 'rm', '-q', 'new.txt')
  sh(x.dir, 'commit', '-qm', 'part back')
  await g.pushBranch(x.dir, x.branch, { url: x.remote })
  await tidy(x)
  assert.ok(x.at(x.branch), 'part')
  commit(x.dir, { 'app.txt': lines() })
  await g.pushBranch(x.dir, x.branch, { url: x.remote })
  await tidy(x)
  assert.ok(x.at(x.branch), 'all')
})

test('commits that undo each other, never pushed, are still unpushed', async () => {
  const x = chats.ahead
  sh(x.dir, 'switch', '-q', '--no-track', '-c', 'outpost/undo', 'origin/main')
  commit(x.dir, { 'app.txt': lines('one') })
  commit(x.dir, { 'app.txt': lines() })
  assert.equal(await g.remoteHasWork(x.dir, { bases: ['main'] }), false)
})

test('work squashed in and then reverted on main is not on main', async () => {
  const x = chats.reverted
  await push(x, { 'app.txt': lines('one') })
  await push(x, { 'new.txt': 'two\n' })
  x.squash()
  x.onMain((s) => sh(s, 'revert', '--no-edit', 'HEAD'))
  await tidy(x)
  assert.ok(x.at(x.branch))
})

test('a commit pushed since the check is never lost: git is told the tip that was checked', async () => {
  const x = chats.lease
  await push(x, { 'app.txt': lines('one') })
  const checked = x.at(x.branch)
  const newer = commit(x.dir, { 'app.txt': lines('newer') })
  await g.pushBranch(x.dir, x.branch, { url: x.remote })
  await assert.rejects(g.deleteRemoteBranch(x.mirror, x.branch, checked, { url: x.remote }), /git push/)
  assert.equal(x.at(x.branch), newer)
})

test('a branch GitHub deleted itself after a squash does not read as unpushed', async () => {
  const x = chats.gone
  await push(x, { 'app.txt': lines('one') })
  await push(x, { 'new.txt': 'two\n' })
  x.squash()
  sh(x.src, 'push', '-q', 'origin', '--delete', x.branch)
  await tidy(x)
  // Main goes on to change the same lines: what went in still has.
  x.onMain((s) => commit(s, { 'app.txt': lines('later') }))
  sh(x.mirror, 'fetch', '-q', '--prune')
  assert.equal(await unpushed(x), false)
  assert.equal(await g.remoteHasWork(x.dir, { bases: [x.branch, 'main'] }), true)
})

test('a branch a person named is left alone', async () => {
  const x = chats.person
  commit(x.dir, { 'app.txt': lines('one') })
  await w.pushWork('person')
  assert.equal(x.at(x.branch), x.at('main'))
})

test('deleting the workspace deletes a branch that landed since', async () => {
  const x = chats.del
  await push(x, { 'app.txt': lines('one') })
  x.onMain((s) => sh(s, 'merge', '-q', '--no-ff', '-m', 'm', `origin/${x.branch}`))
  assert.ok(x.at(x.branch))
  assert.equal((await w.deleteWorkspace('del')).ok, true)
  assert.equal(x.at(x.branch), '')
  assert.equal(await g.freeBranchName(x.mirror, x.branch), `${x.branch}-2`)
})

test('the piled-up list names what may go, and deletes only what is handed back unchanged', async () => {
  const x = chats.piled
  const recipe = await c.repoById('piled')
  sh(x.dir, 'push', '-q', x.remote, 'HEAD:refs/heads/outpost/old', 'HEAD:refs/heads/outpost/moved', 'HEAD:refs/heads/mine')
  commit(x.dir, { 'app.txt': lines('one') })
  await g.pushBranch(x.dir, 'outpost/open-work', { url: x.remote })
  const list = await landed.listLanded(recipe)
  assert.deepEqual(list.map((b) => b.branch).sort(), ['outpost/moved', 'outpost/old'])
  assert.ok(x.at('outpost/old'), 'listing deletes nothing')
  sh(x.dir, 'push', '-q', x.remote, 'HEAD:refs/heads/outpost/moved')
  const done = await landed.deleteListed(recipe, list)
  assert.deepEqual(Object.fromEntries(done.map((b) => [b.branch, b.kept])), { 'outpost/old': '', 'outpost/moved': 'pushed to since it was listed' })
  assert.deepEqual([x.at('outpost/old'), Boolean(x.at('outpost/moved'))], ['', true])
})

test('a branch a Jenkins job was given is written down, stays while the job may need it, and goes later', async (t) => {
  const x = chats.job
  const sha = commit(x.dir, { 'app.txt': lines('one') })
  await w.pushWork(x.id)
  assert.deepEqual(builds.at(-1), { job: 'deploy', params: { BRANCH: x.branch } })
  assert.deepEqual([x.at('main'), x.at(x.branch), noted(x)], [sha, sha, [x.branch]])
  await landed.tidyWaiting()
  // Nor does another look at it, as after a merge or a delete, cut the wait short.
  await tidy(x)
  assert.equal(x.at(x.branch), sha)
  const later = Date.now() + 2 * 60 * 60_000
  t.mock.method(Date, 'now', () => later)
  await landed.tidyWaiting()
  assert.deepEqual([x.at(x.branch), noted(x)], ['', []])
})

test('a push whose step fails after landing still writes the branch down', async () => {
  const x = chats.failed
  const sha = commit(x.dir, { 'app.txt': lines('one') })
  noBuild = 'Jenkins answered 502'
  await assert.rejects(w.pushWork(x.id), /Jenkins answered 502/)
  noBuild = ''
  assert.deepEqual([x.at('main'), x.at(x.branch), noted(x)], [sha, sha, [x.branch]])
  await landed.tidyWaiting()
  assert.deepEqual([x.at(x.branch), noted(x)], ['', []])
})

test('a branch pushed again while it is being looked at stays written down', async () => {
  const x = chats.ahead
  const branch = 'outpost/again'
  await landed.noteBranches(x, [branch])
  // `bases` is asked once the remote's branches have been read: the push lands between that and the forgetting.
  const bases = async () => {
    sh(x.dir, 'push', '-q', x.remote, `HEAD:refs/heads/${branch}`)
    return new Set()
  }
  await landed.tidyBranches(x, [branch], { bases })
  assert.ok(x.at(branch))
  assert.ok(noted(x).includes(branch))
})

test('branches written down at once are all kept', async () => {
  const x = { id: 'many', url: 'https://github.com/o/many.git' }
  const names = ['outpost/a', 'outpost/b', 'outpost/c']
  await Promise.all(names.map((b) => landed.noteBranches(x, [b])))
  assert.deepEqual(noted(x), names)
})
