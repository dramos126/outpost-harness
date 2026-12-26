/**
 * The repo standard asked of a commit: the scan's reading of a base (workspaces.md, *The repo
 * standard*) and the push gate's of what is about to leave (workspaces-git.md, *The push gate*).
 * One function reads for both, with the same facts, so a push is never refused for what the
 * repo page calls sound.
 *
 * For the gate and the scan a commit is read, never the checkout: what is on disk can differ from
 * what a push sends (an ignored file, one git was told to stop watching), and the session can
 * write it at any moment. Only the `standard_check` report, which refuses nothing, reads the
 * working tree.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { githubBranchHead, githubCommitStatus, githubHasFile, githubMergeBase, githubPostStatus, githubRepoOf, githubRequiredChecks } from '../integrations.mjs'
import { CONFIG_PATH, RULES, workingTreeReader } from '../standard/index.mjs'
import { normalise } from '../standard/config.mjs'
import { STATUS } from '../standard/rules/ruleset.mjs'
import { findingLines } from '../standard/words.mjs'
import { blobBatch, defaultBranch, git, mirrorPath } from './git.mjs'
import { detectStandard } from './scan.mjs'

/** What a refusal or a warning may weigh in findings, in bytes: it stays in the chat from then on. */
const SAID_MAX = 2048
/** Lines of a changed config named in an answer: the file is a couple of dozen. */
const CHANGED_LINES = 20

const literal = (paths) => paths.map((p) => `:(literal)${p}`)

/**
 * All of GitHub's calls for what a base branch requires get `ASK_MS` together, and the answer,
 * a failed one too, is kept for `KEEP_MS`: a push reads it, then reads it again for the level
 * once it has landed, and a GitHub that hangs must cost it those seconds once.
 */
const ASK_MS = 4000
const KEEP_MS = 60_000
const answers = new Map()

/** GitHub's answer as the `ruleset` rule takes it: `{}` when it could not be had. */
async function askRequired(url, branch) {
  const { rulesets, classic } = await githubRequiredChecks(url, branch, { signal: AbortSignal.timeout(ASK_MS) })
  const names = [...(rulesets.checks || []), ...(classic.checks || [])]
  if (names.includes(STATUS)) return { requiredStatuses: names }
  // One source requiring it is enough; "not required" takes an answer from both.
  const answered = (source) => source.read || source.unavailable
  if (!answered(rulesets) || !answered(classic)) return {}
  return rulesets.unavailable ? { rulesetsUnavailable: true } : { requiredStatuses: names }
}

/** What GitHub requires on the recipe's base branch; nothing for a remote that is not GitHub. */
async function requiredFacts(recipe, dir) {
  const { id, url, baseBranch } = recipe || {}
  if (!githubRepoOf(url)) return {}
  // Asked of the mirror: a checkout's HEAD is the chat's work branch, not the repo's default.
  const branch = baseBranch || (await defaultBranch(id ? mirrorPath(id) : dir).catch(() => ''))
  if (!branch) return {}
  const key = `${url}\n${branch}`
  let kept = answers.get(key)
  if (!(Date.now() - kept?.at < KEEP_MS)) {
    kept = { at: Date.now(), facts: askRequired(url, branch).catch(() => ({})) }
    answers.set(key, kept)
  }
  return { baseBranch: branch, ...(await kept.facts) }
}

/**
 * The one place the checker is given what no tree holds, for a register, a rescan, the repo
 * page, `standard_check` and the push gate alike: the entry's allow list and walk verdict, and
 * what GitHub requires.
 */
function measure(list, show, recipe, dir, opts) {
  const { allow = [], standard } = recipe || {}
  return detectStandard(list, show, { allow, walk: standard?.walk }, { ...opts, required: () => requiredFacts(recipe, dir) })
}

/**
 * Whether `ref`'s history changed any of `paths` since the walk test `walk`, `{ at, commit? }`:
 * a commit touching them that the version walked does not have. A verdict naming no commit, or
 * one this clone no longer has, is compared by date, on the first parent's line so a merged
 * change is dated when it landed and not when it was written. Undefined when git cannot say.
 */
export async function changedSince(dir, ref, walk, paths) {
  if (walk.commit) {
    const newer = await git(['-C', dir, 'rev-list', '-1', `${walk.commit}..${ref}`, '--', ...literal(paths)]).catch(() => null)
    if (newer !== null) return Boolean(newer.trim())
  }
  const last = await git(['-C', dir, 'log', '-1', '--first-parent', '--format=%cI', ref, '--', ...literal(paths)]).catch(() => null)
  if (last === null) return undefined
  // Negated so that a time that does not parse reads as changed, never as walked.
  return Boolean(last.trim()) && !(Date.parse(walk.at) > Date.parse(last.trim()))
}

/**
 * What the walk job needs of a repo's config at `ref` (routines.md, *The walk test*): the level
 * it claims, and the paths whose change is a new version to walk, the map and the docs folder; and
 * for the docs-only hold (docs-hold.mjs) the config itself. A link counts with what it links to.
 * Null with no config, or one the checker could not take. Read alone, without running the rules:
 * the job asks every minute.
 */
export async function walkScope(dir, ref) {
  const read = async (file) => {
    const entry = await git(['-C', dir, 'ls-tree', '--full-tree', ref, '--', `:(literal)${file}`])
    if (!entry) return { text: null, link: '' }
    const text = await git(['-C', dir, 'show', `${ref}:${file}`])
    return { text, link: entry.startsWith('120000') ? path.posix.join(path.posix.dirname(file), text) : '' }
  }
  try {
    const own = await read(CONFIG_PATH)
    const config = normalise(JSON.parse(own.link ? (await read(own.link)).text : own.text))
    const map = await read('CLAUDE.md')
    return { claimed: config.level, map: ['CLAUDE.md', ...(map.link ? [map.link] : [])], docs: [config.docs], config: [CONFIG_PATH, ...(own.link ? [own.link] : [])] }
  } catch {
    return null
  }
}

/**
 * The repo standard at `ref`, a branch of the remote or a commit, in a mirror or a checkout
 * (scan.mjs, `detectStandard`): `git ls-tree` for the paths, one `git cat-file --batch` for the
 * files (`git show` for one it cannot give) and `git log` for what changed since a walk test, so
 * nothing of the repo's is run. `recipe` is the catalogue
 * entry, or as much of one as there is (`measure`); no walk verdict yet leaves that rule unknown.
 * `opts.fault` is told of git failing to read, which the answer alone cannot tell from a repo
 * that lacks what was asked for.
 */
export async function standardAt(dir, ref, recipe, opts) {
  const { fault = () => {} } = opts || {}
  /** Path → blob, as listed. */
  const oids = new Map()
  let batch
  const list = async () => {
    const out = await git(['-C', dir, 'ls-tree', '-r', '-z', '--full-tree', ref]).catch((err) => {
      fault(err)
      throw err
    })
    for (const entry of out.split('\0')) oids.set(entry.slice(entry.indexOf('\t') + 1), entry.slice(0, entry.indexOf('\t')).split(' ')[2])
    return out
  }
  const show = async (rel) => {
    const text = oids.has(rel) ? await (await (batch ||= blobBatch(dir))).read(oids.get(rel)) : null
    return (
      text ??
      git(['-C', dir, 'show', `${ref}:${rel}`]).catch((err) => {
        fault(err)
        return null
      })
    )
  }
  const changed = async (walk, paths) => {
    const out = await changedSince(dir, ref, walk, paths)
    if (out === undefined) fault(new Error(`git could not say what changed since the walk`))
    return out
  }
  try {
    return await measure(list, show, recipe, dir, { ...opts, changed })
  } finally {
    ;(await batch)?.close()
  }
}

/**
 * What a push of `commit` is judged on. `null` for a repo with no config: nothing is checked.
 * `findings` is only what breaks the level the repo claims; a rule not checked is not among them.
 * A tree the checker cannot take at its word is not ok: it is an error, never a pass.
 */
export async function judge(dir, commit, recipe) {
  // `bare: false`: a push of a repo with no config is judged on nothing, so GitHub is not asked.
  const s = await standardAt(dir, commit, recipe, { detail: true, bare: false })
  if (s.configured === false) return null
  if (s.error) return { ok: false, level: 0, claimed: 0, findings: [{ rule: 'config', count: 1, findings: [s.error] }], unknown: [], error: s.error }
  const findings = s.failing.filter((f) => f.level <= s.claimed).map(({ rule, count, findings }) => ({ rule, count, findings }))
  return { ok: !findings.length, level: s.level, claimed: s.claimed, findings, unknown: s.unknown, ...(s.warnings && { warnings: s.warnings }), ...(s.unavailable && { unavailable: s.unavailable }) }
}

/**
 * A checkout's files as they stand, uncommitted work included, in the shape `detectStandard` reads.
 * Only files and links: a deleted one drops out, and a pipe left under a tracked name would hold
 * the host's read for good.
 */
async function workingTree(dir) {
  const links = new Set()
  const list = async () => {
    const out = await git(['-C', dir, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'])
    const entries = []
    for (const file of out.split('\0').filter(Boolean)) {
      const st = await fsp.lstat(path.join(dir, file)).catch(() => null)
      if (st?.isSymbolicLink()) links.add(file)
      else if (!st?.isFile()) continue
      entries.push(`${st.isSymbolicLink() ? '120000' : '100644'} blob -\t${file}`)
    }
    return entries.join('\0')
  }
  const read = workingTreeReader(dir)
  const show = async (file) => (links.has(file) ? fsp.readlink(path.join(dir, file)).catch(() => null) : read(file))
  return { list, show }
}

/** The checkout judged as it is now, with the scan's facts. */
async function standardNow(dir, commit, recipe, opts) {
  const { list, show } = await workingTree(dir)
  // An uncommitted change is newer than any walk test.
  const changed = async (walk, paths) => Boolean(await git(['-C', dir, 'status', '--porcelain', '--', ...literal(paths)])) || changedSince(dir, commit, walk, paths)
  return measure(list, show, recipe, dir, { ...opts, changed })
}

const LEVELS = new Map(RULES.map((r) => [r.id, r.level]))

/**
 * Everything the standard says of a checkout, for the `standard_check` tool: a to-do list toward
 * the next level, whether the repo claims it or not. What the chat has now is judged, so a fix
 * shows before it is committed: the last commit when nothing is uncommitted, else the files on
 * disk. The answer says which, since a push is judged on commits.
 */
export async function fullReport(dir, recipe, name) {
  const commit = (await git(['-C', dir, 'rev-parse', '--verify', 'HEAD^{commit}'])).trim()
  const dirty = Boolean(await git(['-C', dir, 'status', '--porcelain', '--untracked-files=normal']))
  const opts = { detail: true, shown: Infinity }
  const s = dirty ? await standardNow(dir, commit, recipe, opts) : await standardAt(dir, commit, recipe, opts)
  const short = commit.slice(0, 7)
  const at = dirty ? `${name}, working tree (uncommitted changes on ${short}; a push is judged on commits)` : `${name}, commit ${short} (nothing uncommitted)`
  if (s.configured === false) {
    const adopt = `${at}: no ${CONFIG_PATH}, so it is level 0 and nothing is checked. To adopt the standard, ask the owner, then add that file holding {"version": 1, "level": 0} and call this again: it lists what each level needs. Only the owner raises "level".`
    return [adopt, ...s.failing.flatMap((r) => r.findings)].join('\n')
  }
  if (s.error) return `${at} could not be checked: ${s.error}`
  const next = s.level + 1
  const atNext = (ids) => ids.filter((id) => LEVELS.get(id) === next)
  const needs = atNext(s.failing.map((r) => r.rule))
  const unchecked = atNext(s.unknown)
  const tagged = (ids) => ids.map((id) => `${id} (L${LEVELS.get(id)})`).join(', ')
  // One line a finding, and none so long that the window has to cut into it.
  const lines = (rules) => rules.flatMap((r) => r.findings.map((f) => `- L${r.level} ${r.rule}: ${f}`.replace(/\s+/g, ' ').slice(0, 500)))
  const part = (title, rules) => (rules.length ? [title, ...lines(rules)] : [])
  const warnings = s.warnings || []
  const unavailable = s.unavailable || []
  return [
    `${at}: at level ${s.level}, claims ${s.claimed}${warnings.length ? ', with a warning' : ''}.`,
    next > 3 ? 'Level 3 is the highest: nothing left to reach.' : `Next, level ${next}, needs: ${needs.join(', ') || 'no fix'}${unchecked.length ? `; not checked there: ${unchecked.join(', ')}` : ''}.`,
    ...part('Fails the claimed level:', s.failing.filter((r) => r.level <= s.claimed)),
    ...part('Above the claim, not failing:', s.failing.filter((r) => r.level > s.claimed)),
    ...part('Warnings, neither failing nor a pass:', warnings),
    ...(unavailable.length ? [`Not available on this GitHub plan, so not a pass and holding no level back: ${tagged(unavailable)}. A merge made on GitHub's site is not blocked.`] : []),
    ...(s.waived.length ? [`Waived: ${tagged(s.waived)}`] : []),
    ...(s.unknown.length ? [`Not checked: ${tagged(s.unknown)}`] : []),
  ].join('\n')
}

/** The config's entry in a tree, and what it links to: a mode and a hash each, '' when absent. */
async function configEntry(dir, ref) {
  const at = (file) => git(['-C', dir, 'ls-tree', '--full-tree', ref, '--', `:(literal)${file}`])
  const entry = await at(CONFIG_PATH)
  if (!entry.startsWith('120000')) return { entry, files: [CONFIG_PATH] }
  // A link read as what it points at (scan.mjs) is changed by changing that.
  const target = path.posix.join(path.posix.dirname(CONFIG_PATH), await git(['-C', dir, 'show', `${ref}:${CONFIG_PATH}`]))
  // One that leads out of the tree cannot be asked for, and `judge` calls that config unreadable.
  if (target.startsWith('..')) return { entry, files: [CONFIG_PATH] }
  return { entry: entry + (await at(target)), files: [CONFIG_PATH, target] }
}

/**
 * The lines of `.outpost/standard.json` that `commit` would change on the branch it goes to, or
 * null when it is as one of `bases` has it. Compared whole with each, not commit by commit: a
 * merge can carry a change no commit shows, and one put back is no change.
 */
export async function configChange(dir, commit, bases) {
  const now = await configEntry(dir, commit)
  const files = new Set(now.files)
  for (const base of bases) {
    const was = await configEntry(dir, base)
    if (was.entry === now.entry) return null
    for (const f of was.files) files.add(f)
  }
  // The checkout's attributes could call the file binary or hand it to a diff program.
  const diff = await git(['-C', dir, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--text', '--no-prefix', '-U0', bases[0], commit, '--', ...[...files].map((f) => `:(literal)${f}`)])
  const lines = []
  let inHunk = false
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) inHunk = false
    else if (line.startsWith('@@')) inHunk = true
    else if (inHunk && /^[+-]/.test(line)) lines.push(line.slice(0, 200))
  }
  if (!lines.length) return ['(its mode or what it links to)']
  return lines.length > CHANGED_LINES ? [...lines.slice(0, CHANGED_LINES), `…and ${lines.length - CHANGED_LINES} more`] : lines
}

const bullets = (findings) => findingLines(findings, SAID_MAX).join('\n')

/** Why a run nobody watches is refused its push, and what it can do; '' when it is not. */
export function refusal({ verdict, changed }, { repo, base }) {
  const why = []
  if (changed) why.push(`this work changes ${CONFIG_PATH}. A run nobody watches changes none of it: the claimed level, waivers and raised budgets are the owner's. Put it back as ${base} has it.`)
  if (verdict?.error) why.push(`the repo standard could not be checked: ${verdict.error}`)
  else if (verdict && !verdict.ok) why.push(`it does not meet level ${verdict.claimed} of the repo standard, which ${repo} claims. Fix these:\n${bullets(verdict.findings)}`)
  if (!why.length) return ''
  return `${repo} was not pushed, since nobody is watching this chat: ${why.join('\nAnd ')}\nThen commit and push again.`
}

/** What a push that went out says about the standard, a line or a few each; none when there is nothing to say. */
export function standardNotes({ standard, configChanged, statusError }) {
  const out = []
  if (standard) out.push(standard.error ? `The repo standard could not be checked: ${standard.error}` : `Pushed, but below level ${standard.claimed} of the repo standard, which this repo claims. Fix it in a new commit; standard_check lists everything:\n${bullets(standard.findings)}`)
  if (configChanged) out.push(`This push changed ${CONFIG_PATH}, where the claimed level, waivers and raised budgets are the owner's. Tell them:\n${configChanged.join('\n')}`)
  if (statusError) out.push(`GitHub was not told how it meets the repo standard (${STATUS}): ${statusError}`)
  return out
}

/**
 * Where a pull request's repo has a config, which asks a status of its head: `'head'`; on its
 * `'base'` branch alone; `'removed'` when the pull request is what takes it away; `''` when
 * neither has one.
 */
async function configFor(url, base, sha) {
  if (await githubHasFile(url, sha, CONFIG_PATH)) return 'head'
  const tip = await githubBranchHead(url, base)
  if (!(await githubHasFile(url, tip, CONFIG_PATH))) return ''
  // A branch cut before the repo had a config lacks it too, and takes nothing away.
  return (await githubHasFile(url, await githubMergeBase(url, tip, sha), CONFIG_PATH)) ? 'removed' : 'base'
}

/** What the chat whose work branch is `branch` can do about a head that has not passed. */
function toPass(pr, branch, { state, removed }) {
  // A commit without the file is judged on nothing, so pushing again would post no status.
  const fix = removed ? `put ${CONFIG_PATH} back as ${pr.base} has it, commit, ` : state === 'failure' ? 'call standard_check, fix and commit what it lists, ' : ''
  const open = `github_open_pull_request with base ${pr.base}`
  const theirs = `the person merges #${pr.number} on GitHub, if GitHub does not require the status there`
  const meant = removed ? ` If removing it is meant, that is the owner's to do: ${theirs}.` : ''
  const unposted = removed ? 'Outpost posts no status on a commit without that file. ' : ''
  if (pr.fork) return 'It comes from a fork, which this chat cannot fetch or push to: the person can merge it on GitHub.'
  if (pr.head === branch) return `${unposted}Next: ${fix ? `${fix}then ` : ''}call ${open}: it keeps this pull request, pushes your checkout and posts a new status. Then merge again. If that push is refused as behind, call pull with branch ${pr.head} first.${meant}`
  return `${unposted}From a chat with no other work on this repo: call pull with branch ${pr.head}, ${fix}then ${open}; what it pushes is judged, and that pull request can be merged here.${meant || ` Or ${theirs}.`}`
}

/**
 * Why `pr` may not be merged for the repo standard, or '' when it may: the latest
 * `outpost/standard` status on its head is success, or it has none and neither its tree nor its
 * base branch has a config. Nothing else is a pass, and what cannot be read is not one. A head
 * with a config and no status is judged now: `judgeHead(sha)` answers the verdict, having posted
 * a failing one (a pass is the caller's to post), or throws. `branch` is the chat's work branch.
 */
export async function mergeRefusal(url, pr, branch, judgeHead) {
  const not = `#${pr.number} was not merged:`
  const sha = String(pr.headSha || '')
  const head = `its head ${sha.slice(0, 7)}`
  let status
  let config = ''
  try {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('GitHub named no head commit')
    status = await githubCommitStatus(url, sha, STATUS)
    if (!status) config = await configFor(url, pr.base, sha)
  } catch (err) {
    return `${not} Outpost could not read whether ${head} passes the repo standard (${err.message}). Try again in a minute; if it keeps failing, the person should check that the GitHub token may read the repo's Commit statuses and Contents.`
  }
  if (status?.state === 'success' || (!status && !config)) return ''
  // A fork's head is on no branch of the remote, so there is nothing of it to fetch and judge.
  if (!status && config === 'head' && !pr.fork) {
    let verdict
    try {
      verdict = await judgeHead(sha)
    } catch (err) {
      return `${not} ${head} has ${CONFIG_PATH} and no ${STATUS} status, and Outpost could not judge it and post one: ${err.message}. Try again in a minute.`
    }
    if (verdict.ok) return ''
    const what = verdict.error
      ? `could not be checked against the repo standard: ${verdict.error}\n`
      : `does not meet level ${verdict.claimed} of the repo standard, which the repo claims. Fix these:\n${bullets(verdict.findings)}\n`
    return `${not} ${head} ${what}Outpost posted a failing ${STATUS} status on it. ${toPass(pr, branch, { state: 'failure' })}`
  }
  const said = status?.description ? ` (${status.description})` : ''
  const missing = `no ${STATUS} status`
  const why = !status
    ? {
        head: `${head} has ${CONFIG_PATH} and ${missing}.`,
        base: `${pr.base} has ${CONFIG_PATH} and ${head} has ${missing}.${pr.fork ? '' : ` Updating the pull request’s branch from ${pr.base} (Renovate: its rebase checkbox) brings the file in, after which it can be merged here.`}`,
        removed: `it removes ${CONFIG_PATH}, which ${pr.base} has, and ${head} has ${missing}.`,
      }[config]
    : status.state === 'failure'
      ? `${head} has a failing ${STATUS} status${said}.`
      : `the ${STATUS} status on ${head} is ${status.state}${said}, which is not a pass.`
  return `${not} ${why} ${toPass(pr, branch, { state: status?.state, removed: config === 'removed' })}`
}

/** The one line GitHub shows beside the status. */
export function statusSummary(verdict) {
  if (verdict.error) return `Not checked: ${verdict.error}`
  const unknown = verdict.unknown.length ? `; not checked: ${verdict.unknown.join(', ')}` : ''
  const warned = verdict.warnings ? `; warning: ${verdict.warnings.map((w) => w.rule).join(', ')}` : ''
  const unavailable = verdict.unavailable ? `; not available on this GitHub plan: ${verdict.unavailable.join(', ')}` : ''
  return verdict.ok ? `Meets level ${verdict.claimed} of the repo standard${warned}${unavailable}${unknown}` : `Below level ${verdict.claimed}: ${verdict.findings.map((f) => `${f.rule} (${f.count})`).join(', ')}${warned}`
}

/** Post a verdict on a commit GitHub already has. Throws GitHub's refusal. */
export const postVerdict = (url, commit, verdict) => githubPostStatus(url, commit, { context: STATUS, state: verdict.ok ? 'success' : 'failure', description: statusSummary(verdict) })

/** The same after a push: why it could not be posted, or ''. The push has landed and is not undone by it. */
export async function tellGithub(url, commit, verdict) {
  if (!verdict || !githubRepoOf(url)) return ''
  return postVerdict(url, commit, verdict).then(
    () => '',
    (err) => String(err?.message || err)
  )
}
