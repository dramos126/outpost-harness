/**
 * The commit-time report (hooks.md): a commit that breaks a rule its repo claims to meet is told
 * to the session that made it, in the same turn, as the `PostToolBatch` hook's answer. Without it
 * the session hears at the push, or never. A pass says nothing, so it costs no tokens, and nothing
 * here blocks: the commit is already made.
 *
 * Fails open. The CLI holds the session until the hook is answered, so whatever goes wrong here,
 * slowness included, is a line in the log and an ordinary answer.
 */
import { git } from '../workspaces/git.mjs'
import { workspaceForSession } from '../workspaces/index.mjs'
import { checkRepo, fails, readConfig, workingTreeReader } from '../standard/index.mjs'
import { findingLines } from '../standard/words.mjs'

/** What one report may weigh, in bytes: it stays in the session's context from then on. */
export const REPORT_MAX = 1024
/** Under the hook's own 5 s timeout (templates/hooks/settings.json), past which the CLI has gone on. */
const ANSWER_MS = 3000
/** A commit older than this is not the one that just ran. Longer than any foreground Bash call. */
const RECENT = '15 minutes ago'
/** Commits looked at per checkout: far past what one batch makes. */
const MAX_COMMITS = 20
/** The most commits remembered as looked at; the oldest go first. */
const MAX_SEEN = 2000

/**
 * Commits already checked, so a later `git commit` that made nothing (a refused one, a word in a
 * grep) does not repeat an old report. Memory only: after a restart one may be said twice.
 */
const seen = new Set()

/**
 * Whether a finished batch may have committed. Loose on purpose: the checkout's own log decides,
 * and this only keeps every other batch from costing a git call.
 */
export function mayHaveCommitted(payload) {
  if (payload?.hook_event_name !== 'PostToolBatch' || !Array.isArray(payload.tool_calls)) return false
  return payload.tool_calls.some((c) => {
    const command = c?.tool_name === 'Bash' ? c.tool_input?.command : ''
    return typeof command === 'string' && /\bgit\b[^\n]*\bcommit\b/.test(command)
  })
}

/**
 * The words for the failing results, `REPORT_MAX` bytes at most: a line per finding, whole lines
 * only, then how many were left out.
 */
export function reportText(commits, failing) {
  const which = `${commits.length === 1 ? 'commit' : 'commits'} ${commits.slice(0, 3).map((c) => c.slice(0, 7)).join(', ')}${commits.length > 3 ? ', …' : ''}`
  const head = `Outpost: ${which} ${commits.length === 1 ? 'breaks' : 'break'} the standard. Fix in a new commit. Level, waivers, budget raises: owner's; unwatched runs edit none. standard_check has all.`
  const said = failing.map((r) => ({ rule: r.rule, findings: r.findings.map((f) => (f.line ? `${f.text} (line ${f.line})` : f.text)) }))
  return [head, ...findingLines(said, REPORT_MAX - Buffer.byteLength(head) - 1)].join('\n')
}

/** The unseen commits of one checkout and what they break: `{ commits, failing }`. */
async function checkCheckout(dir) {
  const read = workingTreeReader(dir)
  const config = await readConfig(read)
  if (!config) return { commits: [], failing: [] }
  // The log, not the command's output: `git commit -q` prints nothing, and a refused commit's
  // command reads the same as one that worked. Merges are left out: they carry others' files.
  const log = await git(['log', '--first-parent', '--no-merges', '-n', String(MAX_COMMITS), `--since=${RECENT}`, '--format=%H'], { cwd: dir, timeout: ANSWER_MS })
  const commits = log.split('\n').filter((sha) => sha && !seen.has(sha))
  if (!commits.length) return { commits, failing: [] }
  const paths = new Set()
  for (const sha of commits) {
    const out = await git(['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', sha], { cwd: dir, timeout: ANSWER_MS })
    for (const p of out.split('\0')) if (p) paths.add(p)
  }
  const files = (await git(['ls-files', '-z'], { cwd: dir, timeout: ANSWER_MS })).split('\0').filter(Boolean)
  const { claimed, results } = await checkRepo(dir, { files, read, config, paths: [...paths] })
  return { commits, failing: results.filter((r) => fails(r, claimed)) }
}

async function reportFor(payload) {
  const ws = await workspaceForSession(String(payload.session_id || ''), String(payload.cwd || ''))
  const commits = []
  // Every checkout of the chat: a command can `cd` or `git -C` to another than the session's own.
  for (const repo of ws?.repos || []) {
    try {
      const found = await checkCheckout(repo.path)
      commits.push(...found.commits)
      // One repo a report, so the cap holds; the others stay unseen, for the next commit.
      if (found.failing.length) return { commits, text: reportText(found.commits, found.failing) }
    } catch (err) {
      console.warn(`[outpost] commit report for ${repo.path}: ${err?.message || err}`)
    }
  }
  return { commits, text: '' }
}

/**
 * The hook's answer for a payload: `additionalContext` naming what the commit broke, or null.
 * Never throws, and never takes longer than `ANSWER_MS`.
 */
export async function commitReport(payload) {
  if (!mayHaveCommitted(payload)) return null
  let timer
  try {
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`not done in ${ANSWER_MS} ms`)), ANSWER_MS)
    })
    const { commits, text } = await Promise.race([reportFor(payload), late])
    // Only once it is being answered: one that came too late is checked again at the next commit.
    for (const sha of commits) seen.add(sha)
    for (const sha of seen) {
      if (seen.size <= MAX_SEEN) break
      seen.delete(sha)
    }
    return text ? { hookEventName: 'PostToolBatch', additionalContext: text } : null
  } catch (err) {
    console.warn(`[outpost] commit report: ${err?.message || err}`)
    return null
  } finally {
    clearTimeout(timer)
  }
}
