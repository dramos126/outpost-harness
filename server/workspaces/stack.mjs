/**
 * The git of a stack of pull requests (docs/modules/lane-review.md, *A stack*): the branch below merged
 * into the one above it, and whether what the upper one changes by itself is still the same. All of it in
 * the mirror, with no checkout, so no session's files are in it. Every commit is named by the remote's
 * own word (`remoteTip`): a session can write this clone's refs.
 */
import { createHash } from 'node:crypto'
import { appLogin } from '../github-apps.mjs'
import { appRemoteFor, githubPullFrom } from '../integrations.mjs'
import { defaultBranch, ensureMirror, git, mirrorPath, pushBranch, remoteTip } from './git.mjs'
import { configChange, judge, refusal, tellGithub } from './standard.mjs'

/** The branch a repo's work ends in. */
export const trunkOf = async (recipe) => recipe.baseBranch || (await defaultBranch(mirrorPath(recipe.id)))

const line = async (args, cwd) => (await git(args, { cwd })).trim()

/** Whether `commit` has all of `other` in it. */
const contains = (cwd, commit, other) =>
  git(['merge-base', '--is-ancestor', other, commit], { cwd }).then(
    () => true,
    (err) => {
      if (err.code === 1) return false
      throw err
    }
  )

/**
 * Why a pull request is not to be merged yet, or '': it goes into the branch of one of the agent lane's,
 * which goes first, or whose work is over, so that nothing would take this one's on to `trunk`. Anybody
 * else's branch may be a long-lived one, as `dev` is with its release pull request open, and merging
 * into that is how such a repo works. Throws while GitHub does not say.
 */
export async function mergeBlocked(url, pr, trunk) {
  if (pr.base === trunk) return ''
  let first = null
  const lane = (await appLogin('dev')).toLowerCase()
  for (let to = pr.base, seen = new Set(); to !== trunk; to = first.base) {
    if (seen.has(to)) return `#${pr.number} goes into ${pr.base}, and the pull requests below it go into each other: point one of them at ${trunk} on GitHub first`
    seen.add(to)
    const low = await githubPullFrom(url, to)
    if (low?.author.toLowerCase() !== lane) break
    if (low.state === 'open') {
      first = low
      continue
    }
    if (first) break
    return `#${pr.number} goes into ${pr.base}, the branch of #${low.number}, which is ${low.state} already, so its changes would not get to ${trunk}. Outpost points it at ${trunk} once it has looked again; merge it then`
  }
  return first ? `#${pr.number} stands on #${first.number}: merge #${first.number} first, from the bottom up` : ''
}

/**
 * What `to` changes against `from`, as a hash: every file's change, mode and content, but where in the
 * file it stands, which moves with the lines the branch below adds. '' when it cannot be told exactly,
 * which is like no other.
 */
async function changeOf(cwd, from, to) {
  // The checkout's attributes could call a file binary or hand it to a diff program.
  const diff = await git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--full-index', '--binary', '--diff-algorithm=histogram', '--src-prefix=a/', '--dst-prefix=b/', '-U3', from, to], { cwd })
  // Bytes that are no text were lost as this was read, so two different ones would look alike.
  if (diff.includes('\uFFFD')) return ''
  const binary = /^GIT binary patch$/m.test(diff)
  const lines = diff
    .split('\n')
    .filter((l) => binary || !l.startsWith('index '))
    .map((l) => l.replace(/^@@ -\S+ \+\S+ @@/, '@@'))
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}

/** What `head` changes by itself, as `mergeUp` compares it: against `from`, the commit of the one below it is known to have, else against the branch `base`. A hash, or '' when that is gone. */
export async function ownChange(recipe, { app, base, from = '', head }) {
  const remote = await appRemoteFor(app, recipe.url)
  const mirror = await ensureMirror(recipe, () => {}, remote)
  if (from) return changeOf(mirror, from, head)
  const tip = await remoteTip(mirror, base, remote)
  if (!tip) return ''
  return changeOf(mirror, await line(['merge-base', tip, head], mirror), head)
}

/** Whether the clone has `commit`. */
const knows = (cwd, commit) =>
  git(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], { cwd }).then(
    () => true,
    (err) => {
      if (err.code === 1) return false
      throw err
    }
  )

/**
 * Whether `branch`, as the remote has it now, or else the commit `head`, has any of `commits`. A head
 * whose branch is gone is fetched by itself. A commit unknown after a fetch of every branch is on none.
 * Throws when it could not be read.
 */
export async function hasAny(recipe, { app, branch = '', head = '', commits }) {
  const remote = await appRemoteFor(app, recipe.url)
  const mirror = await ensureMirror(recipe, () => {}, remote)
  const tip = head || (await remoteTip(mirror, branch, remote))
  if (!tip) throw new Error(`${branch} is not on GitHub any more`)
  if (head && !(await knows(mirror, head))) await git(['fetch', '--quiet', remote.url || 'origin', head], { cwd: mirror, timeout: 5 * 60 * 1000, env: remote.env })
  for (const c of commits.filter(Boolean)) if ((await knows(mirror, c)) && (await contains(mirror, tip, c))) return true
  return false
}

/** What a merge of the two comes to: `{ tree }`, or `{ files }`, those git cannot merge. */
async function treeOf(cwd, head, lower) {
  try {
    return { tree: (await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', head, lower], { cwd })).split('\0')[0] }
  } catch (err) {
    if (err.code !== 1 || !/^[0-9a-f]{40}\0/.test(err.stdout || '')) throw err
    return { files: err.stdout.split('\0').slice(1).filter(Boolean) }
  }
}

/**
 * Whether `head` still merges with the branch `base` as it is now: `{ lower, files }`, that branch's tip
 * and what conflicts, none when it merges. Nothing is made or pushed. `known` is a tip it is known to
 * merge with, so that a base that has not moved costs one question and no fetch. Throws when it could not be read.
 */
export async function conflictsWith(recipe, { app, head, base, known = '' }) {
  const remote = await appRemoteFor(app, recipe.url)
  if (known && (await remoteTip(mirrorPath(recipe.id), base, remote)) === known) return { lower: known, files: [] }
  const mirror = await ensureMirror(recipe, () => {}, remote)
  const lower = await remoteTip(mirror, base, remote)
  if (!lower) throw new Error(`${base} is not on GitHub any more`)
  return { lower, files: (await treeOf(mirror, head, lower)).files || [] }
}

/**
 * What is read of `head` before the server merges it into `trunk` by itself (lane-review.md, *Merged by
 * itself*): `tip`, that branch as the remote has it now; `has`, whether all of it is in `head`, so that
 * what lands is what was tested; `paths`, every file the whole diff against it touches, both names of a
 * rename; `config`, the lines of `.outpost/standard.json` it changes, or null. Throws when anything could
 * not be read.
 */
export async function toLand(recipe, { app, head, trunk }) {
  const remote = await appRemoteFor(app, recipe.url)
  const mirror = await ensureMirror(recipe, () => {}, remote)
  const tip = await remoteTip(mirror, trunk, remote)
  if (!tip) throw new Error(`${trunk} is not on GitHub any more`)
  if (!(await knows(mirror, head))) throw new Error(`${head.slice(0, 7)} could not be fetched`)
  const from = await line(['merge-base', tip, head], mirror)
  // No rename is followed, so both names are listed; a submodule told to be ignored is listed all the same.
  const out = await git(['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', from, head], { cwd: mirror })
  return { tip, has: from === tip, paths: out.split('\0').filter(Boolean), config: await configChange(mirror, head, [from]) }
}

/**
 * Bring what `base` has into `branch`, whose tip is `head`, by a merge commit; never a rebase or a
 * force push. Nothing leaves here but by `push`. Answers `lower`, the commit of `base` it is about, and
 * - `state: 'in'`, `own` (`changeOf`): it has all of it already;
 * - `'conflict'`, `files`: git cannot merge the two;
 * - `'refused'`, `why`: the merged tree is below the repo standard, or changes its config, and no run or
 *   server pushes that (workspaces-git.md);
 * - `'merged'`, `commit`, `own` and `push()`, which goes out as `app` and is refused by git
 *   when the branch has moved.
 * Throws when anything could not be read, or `head` is no longer the branch's tip.
 */
export async function mergeUp(recipe, { app, branch, head, base }) {
  const remote = await appRemoteFor(app, recipe.url)
  const mirror = await ensureMirror(recipe, () => {}, remote)
  const lower = await remoteTip(mirror, base, remote)
  if (!lower) throw new Error(`${base} is not on GitHub any more`)
  if ((await remoteTip(mirror, branch, remote)) !== head) throw new Error(`${branch} moved while it was read`)
  if (await contains(mirror, head, lower)) return { state: 'in', lower, own: await changeOf(mirror, lower, head) }
  const { tree, files } = await treeOf(mirror, head, lower)
  if (files) return { state: 'conflict', lower, files }
  const commit = await line(['commit-tree', tree, '-p', head, '-p', lower, '-m', `Merge ${base} into ${branch}`], mirror)
  const verdict = await judge(mirror, commit, recipe)
  const why = refusal({ verdict, changed: await configChange(mirror, commit, [lower]) }, { repo: recipe.name, base })
  if (why) return { state: 'refused', lower, why }
  return {
    state: 'merged',
    lower,
    commit,
    own: await changeOf(mirror, lower, commit),
    async push() {
      await pushBranch(mirror, branch, remote, commit)
      return tellGithub(recipe.url, commit, verdict)
    },
  }
}
