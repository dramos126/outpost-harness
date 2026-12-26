/**
 * The docs-only hold (docs/modules/lane.md, *The docs-only hold*): whether what is about to be pushed
 * changes the docs folder and CLAUDE.md and nothing else. Asked of the very commit that goes out,
 * after the base is merged in, and answered from trees alone (`git ls-tree`): a diff follows settings
 * and attributes a session can write, and calls a move out of the docs a rename.
 */
import { git } from './git.mjs'
import { walkScope } from './standard.mjs'

/** Commits a branch may have. One with more is no docs fix, and each costs a tree. */
const COMMITS_MAX = 100
/** Files named in a refusal. */
const NAMED = 20
const FILE = '100644'

const short = (sha) => sha.slice(0, 7)
const folder = (docs) => typeof docs === 'string' && docs.split('/').every((part) => part && part !== '.' && part !== '..')

/** A tree as path → `{ mode, sha }`, submodules and links among them. */
async function treeOf(dir, commit) {
  const out = await git(['-C', dir, 'ls-tree', '-r', '-z', '--full-tree', commit])
  return new Map(
    out.split('\0').filter(Boolean).map((line) => {
      const tab = line.indexOf('\t')
      const [mode, , sha] = line.slice(0, tab).split(' ')
      return [line.slice(tab + 1), { mode, sha }]
    })
  )
}

/** What a change to an allowed path may not be, in words, or ''. */
function kindRefused(was, now) {
  if (!now) return ''
  if (now.mode === '120000') return 'a link'
  if (now.mode === '160000') return 'a submodule'
  if (was ? was.mode !== now.mode : now.mode !== FILE) return 'its file mode'
  return ''
}

/**
 * Why `commit` may not be pushed, or `''`. `tip` is the base's commit as the remote gave it, never
 * a ref of this clone, which the session can move. The docs folder, the map's name and the config's
 * are read there, so a branch cannot widen what it is held to. Every commit is held and not the
 * last tree alone: a file changed in one and put back in a later one still lands on the base, in its
 * history, for anybody to check out. Each is compared with the base it has merged in, so the base's
 * own changes are never taken for the branch's.
 */
export async function docsOnlyRefusal(dir, commit, tip, base) {
  const scope = await walkScope(dir, tip)
  const [docs] = scope?.docs || []
  if (!scope || !folder(docs)) return `the docs folder could not be read off ${base}, so what this work may change is not known.`
  const allowed = (file) => !scope.config.includes(file) && (file === 'CLAUDE.md' || file.startsWith(`${docs}/`) || (scope.map.includes(file) && file.endsWith('.md')))

  const commits = (await git(['-C', dir, 'rev-list', `--max-count=${COMMITS_MAX + 1}`, `${tip}..${commit}`])).split('\n').filter(Boolean)
  if (commits.length > COMMITS_MAX) return `it has over ${COMMITS_MAX} commits ${base} does not have, more than are checked.`
  const trees = new Map()
  const tree = async (sha) => trees.get(sha) || (trees.set(sha, await treeOf(dir, sha)), trees.get(sha))
  /** What `sha` changes that it may not, a line each. */
  const wrong = async (sha) => {
    const from = (await git(['-C', dir, 'merge-base', '--all', tip, sha]).catch(() => '')).split('\n').filter(Boolean)
    if (from.length !== 1) return ['(its history is not a branch off it)']
    if (sha === commit && from[0] !== tip) return [`(the latest ${base} is not merged in: call this again)`]
    const [was, now] = [await tree(from[0]), await tree(sha)]
    const out = []
    for (const file of new Set([...was.keys(), ...now.keys()])) {
      const [a, b] = [was.get(file), now.get(file)]
      if (a?.mode === b?.mode && a?.sha === b?.sha) continue
      if (!allowed(file)) out.push(file)
      else if (kindRefused(a, b)) out.push(`${file} (${kindRefused(a, b)})`)
    }
    return out
  }
  for (const sha of new Set([commit, ...commits])) {
    const files = await wrong(sha)
    if (!files.length) continue
    const named = `${files.slice(0, NAMED).join(', ')}${files.length > NAMED ? ` and ${files.length - NAMED} more` : ''}`
    const where = sha === commit ? 'it also changes' : `its commit ${short(sha)} changes, though a later one puts it back,`
    return `this issue is for the docs alone, so its branch may change only files in ${docs}/ and CLAUDE.md, no links, submodules or file modes, and ${where} ${named}. Every commit lands on ${base}, so take it out of the commits: git reset --soft origin/${base}, git restore --staged --worktree --source=origin/${base} -- <each of those files>, and commit again.`
  }
  return ''
}
