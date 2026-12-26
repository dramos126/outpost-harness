/**
 * A confirmed walk fail that fixes itself (docs/modules/lane.md, *The walk-fix issue*): the server
 * files one issue for it, the lane builds that like any other, and this follows the issue to its
 * end and tells the walks what came of it. What an issue says is walk-fix-words.mjs's; what makes it
 * one, walk-fix-record.mjs's.
 *
 * A record is written before GitHub is asked for the issue, and again as each step is done, so the
 * walk job's next call with the same fail goes on from there: an issue whose number was never
 * written down is looked for by the id in its text before another is filed.
 */
import { randomBytes } from 'node:crypto'
import { githubAs, installationToken } from '../github-apps.mjs'
import { githubIssueClose, githubIssueCreate, githubIssueFate, githubIssueWith, githubOpenOf, githubRepoOf, githubWalkFixReady } from '../integrations.mjs'
import { notify } from '../notify/index.mjs'
import { autoImplementBeforeRun } from '../workspaces/auto-implement.mjs'
import { repoById } from '../workspaces/catalogue.mjs'
import { defaultBranch, git, mirrorPath } from '../workspaces/git.mjs'
import { markWorkspace, promoteRun, workspaceById } from '../workspaces/index.mjs'
import { lookNow } from './lane.mjs'
import { DEV } from './lane-run.mjs'
import { WALK_ID, logDecision, runsOf } from './routines.mjs'
import { loadFixes, saveFixes, walkFixAt } from './walk-fix-record.mjs'
import { fixIssue, unfixedLine, unfixedNote, unfixedSummary } from './walk-fix-words.mjs'

const HOUR_MS = 60 * 60 * 1000
/** How often an open issue is asked after when no look of its repo has done so. */
const CHECK_MS = 10 * 60 * 1000
/** GitHub silent this long about an issue, or about filing one, and it no longer holds the walks. */
export const GIVE_UP_MS = 7 * 24 * HOUR_MS
const LABELS = ['walk-fix', 'p3']
/** Endings after which a task is not picked again until the docs change. */
const LEFT = new Set(['right', 'by hand', 'unknown'])

/** Fix's id → when GitHub was last asked after it. In memory: a restart asks at once. */
const asked = new Map()

const message = (err) => String(err?.message || err)
const time = (at) => (typeof at === 'number' ? at : Date.parse(at) || 0)
const asDev = (run) => githubAs(DEV, run)
/** `owner/name` of a catalogue address, or ''. */
const at = (url) => {
  const r = githubRepoOf(url)
  return r ? `${r.owner}/${r.repo}` : ''
}
const ofRepo = (list, url) => list.filter((f) => at(url) && f.repo.toLowerCase() === at(url).toLowerCase())
/** A no that asking again would not change: not GitHub down, and not its rate limit. */
const final = (err) => !/rate limit|abuse/i.test(message(err)) && (err.status ? err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429 : Boolean(err.githubApp))

/** The record of an issue the lane is about to build or has built, or null. */
export const fixFor = async (url, number) => (at(url) ? walkFixAt(at(url), number) : null)

// ── filing ────────────────────────────────────────────────────────────────────────────

/** Why this repo gets no issue, in words, or ''. Throws when that cannot be told now. */
async function refusedFor(recipe) {
  if (!recipe?.autoImplement) return 'issues are not built automatically here'
  const allowed = await autoImplementBeforeRun(recipe.id)
  if (!allowed.ok) {
    // Still on: it is GitHub that did not say whether the repo is public.
    if ((await repoById(recipe.id))?.autoImplement) throw new Error(allowed.reason)
    return allowed.reason
  }
  try {
    await installationToken(DEV, githubRepoOf(recipe.url))
  } catch (err) {
    if (!final(err)) throw err
    return `outpost-dev cannot act on it: ${message(err)}`
  }
  return ''
}

async function drop(fix, why) {
  const st = await loadFixes()
  st.fixes = st.fixes.filter((f) => f !== fix)
  await saveFixes()
  logDecision('walk-fail', { repo: fix.repoId, tasks: fix.tasks.map((t) => t.key), why })
}

/** Take a record from wherever it stands to an issue on GitHub, recorded, and labelled ready. */
async function finish(fix, { fresh = false } = {}) {
  if (!fix.number) {
    // An answer lost, or Outpost gone before it was written down: it may be there.
    let made = fresh ? null : await asDev(() => githubIssueWith(fix.url, fix.id, fix.at - HOUR_MS))
    if (!made) {
      const off = fresh ? '' : await refusedFor(await repoById(fix.repoId))
      if (off) return drop(fix, off)
      try {
        made = await asDev(() => githubIssueCreate(fix.url, { title: fix.title, body: fix.body, labels: LABELS }))
      } catch (err) {
        if (final(err)) return drop(fix, `GitHub took no issue: ${message(err)}`)
        throw err
      }
    }
    Object.assign(fix, { number: made.number, issueUrl: made.url, by: made.author })
    await saveFixes()
    logDecision('walk-fix', { repo: fix.repoId, issue: fix.number, did: 'filed', tasks: fix.tasks.map((t) => t.key) })
  }
  if (fix.readyAt) return
  try {
    await asDev(() => githubWalkFixReady(fix.url, fix.number))
  } catch (err) {
    if (!final(err)) throw err
    logDecision('lane-error', { repo: fix.repoId, issue: fix.number, error: `it was filed and not labelled ready: ${message(err)}` })
  }
  fix.readyAt = Date.now()
  await saveFixes()
  lookNow(fix.repoId, 'a walk fix was filed')
}

/**
 * What is done about a confirmed fail (`onConfirmedFail`, walks.mjs). One issue for all its tasks,
 * where the repo's issues are built and none of these is open there. A task missed again by the
 * first walk after its fix gets no second one: it becomes a chat for the owner. Anywhere else the
 * fail stays the warning it is. Throws only for what a later call may find changed.
 */
export async function fileFix(fail) {
  const st = await loadFixes()
  const known = st.fixes.find((f) => f.failId === fail.id)
  if (known) return known.ended ? undefined : finish(known)
  const recipe = await repoById(fail.repo)
  const warn = (why) => void logDecision('walk-fail', { repo: fail.repo, commit: fail.commit, runs: fail.runs, tasks: fail.tasks.map((t) => t.key), why })
  const off = await refusedFor(recipe)
  if (off) return warn(off)

  const mine = ofRepo(st.fixes, recipe.url)
  const begun = st.stops.find((s) => s.failId === fail.id)
  const tried = mine.find((f) => f.ended === 'merged' && time(f.landed.at) < time(fail.at) && !(time(f.walkedAt) && time(f.walkedAt) < time(fail.at)))
  // Said here too, since this fail may be told before the walks ask again (`fixesOf`).
  for (const f of mine) if (f.ended === 'merged' && !f.walkedAt && time(f.landed.at) < time(fail.at)) f.walkedAt = fail.at
  const again = begun ? begun.tasks : fail.tasks.filter((t) => tried?.tasks.some((x) => x.key === t.key))
  if (again.length) await stop(fail, recipe, again, tried)
  const given = new Set(ofRepo(st.stops, recipe.url).flatMap((s) => s.tasks.map((t) => t.key)))
  const tasks = fail.tasks.filter((t) => !given.has(t.key))
  if (!tasks.length) return again.length ? undefined : warn('it failed after its fix before, and no second issue is filed')

  let open = mine.find((f) => !f.ended)
  if (!open) {
    // One closed, or not heard of, and open again since: found here, where a second would be filed.
    const [number] = await asDev(() => githubOpenOf(recipe.url, mine.map((f) => f.number)))
    open = number && mine.find((f) => f.number === number)
    if (open) await reopened(open)
  }
  if (open) return warn(`its fix #${open.number || '…'} is open`)

  const id = randomBytes(8).toString('hex')
  const fix = { id, failId: fail.id, repo: at(recipe.url), repoId: recipe.id, url: recipe.url, commit: fail.commit, at: Date.now(), ...fixIssue({ id, commit: fail.commit, tasks }), tasks, number: 0, issueUrl: '', by: '', readyAt: 0, pr: null, builtOn: '', silentSince: 0, ended: '', endedAt: 0, docs: null, landed: null, walkedAt: '' }
  st.fixes.push(fix)
  await saveFixes()
  return finish(fix, { fresh: true })
}

/** An ended issue that is being worked on again. The server's label stays spent: its text is no longer kept. */
export async function reopened(fix) {
  if (!fix.ended) return
  Object.assign(fix, { ended: '', endedAt: 0, landed: null, walkedAt: '', silentSince: 0 })
  await saveFixes()
}

// ── the fix did not help ──────────────────────────────────────────────────────────────

/** The walk's last run whose workspace is still here, for its chat. */
async function runOf(fail) {
  const runs = await runsOf(WALK_ID)
  for (const id of [...fail.runs].reverse()) {
    const ws = await workspaceById(runs.find((r) => r.runId === id)?.workspaceId || '')
    if (ws?.routine) return ws
  }
  return null
}

/** The tasks missed again after their fix, to the owner: the walk that missed them made a chat, and one message. Each step once, a restart going on at the next. */
async function stop(fail, recipe, tasks, tried) {
  const st = await loadFixes()
  let s = st.stops.find((x) => x.failId === fail.id)
  if (!s) {
    const { number, issueUrl, pr } = tried
    s = { failId: fail.id, repo: tried.repo, number, issueUrl, pr, before: tried.tasks.filter((t) => tasks.some((x) => x.key === t.key)), tasks, commit: fail.commit, at: Date.now(), chat: null, told: false }
    st.stops.push(s)
    await saveFixes()
    logDecision('walk-fix', { repo: fail.repo, issue: number, did: 'missed again after its fix', tasks: tasks.map((t) => t.key) })
  }
  const words = { number: s.number, pr: s.pr, tasks: s.before, after: s.tasks }
  if (s.chat === null) {
    const ws = await runOf(fail)
    if (ws) {
      await markWorkspace(ws.id, unfixedNote(words))
      await promoteRun(ws.id, { outcome: 'needs-you', endedAt: Date.now(), said: unfixedLine(words) })
    }
    s.chat = ws?.name || ''
    await saveFixes()
  }
  if (s.told) return
  s.told = true
  await saveFixes()
  await notify({ event: 'build-ended', verdict: 'unfixed', label: recipe.name, issue: s.number, title: '', summary: unfixedSummary({ tried: words, chat: s.chat }), url: s.pr?.url || s.issueUrl })
}

// ── following one ─────────────────────────────────────────────────────────────────────

/** The base as the mirror has it: the docs an ending speaks of. '' when it cannot be read, and then the time says it. */
async function baseNow(fix) {
  try {
    const recipe = await repoById(fix.repoId)
    const mirror = mirrorPath(fix.repoId)
    return (await git(['rev-parse', `refs/remotes/origin/${recipe?.baseBranch || (await defaultBranch(mirror))}`], { cwd: mirror })).trim()
  } catch {
    return ''
  }
}

/** A build of it starts: the docs it will judge are the base's as they are now. */
export async function buildingFix(fix) {
  await reopened(fix)
  fix.builtOn = await baseNow(fix)
  await saveFixes()
}

/** The pull request a build of it left. */
export async function notePull(fix, pr) {
  fix.pr = { number: pr.number, url: pr.url }
  await saveFixes()
}

/**
 * It is over: `merged`, with what `landed`; `right`, the build found nothing to correct; `by hand`,
 * the owner closed it; or `unknown`. Its text is let go, and with it the server's label on it.
 */
export async function endFix(fix, how, landed = null) {
  if (fix.ended) return
  Object.assign(fix, { ended: how, endedAt: Date.now(), landed, title: '', body: '', docs: { commit: (how === 'right' && fix.builtOn) || (await baseNow(fix)), at: new Date().toISOString() } })
  await saveFixes()
  asked.delete(fix.id)
  logDecision('walk-fix', { repo: fix.repoId, issue: fix.number, did: `ended: ${how}` })
}

/**
 * Ask GitHub how the open ones stand: those of `repo`, looked at just now, or each at most every ten
 * minutes. Silence is never "closed": it is asked again, for a week.
 */
export async function followFixes({ repo = '' } = {}) {
  const { fixes } = await loadFixes()
  for (const fix of fixes.filter((f) => !f.ended && (!repo || f.repoId === repo))) {
    const now = Date.now()
    if (!fix.number) {
      if (now - fix.at > GIVE_UP_MS) await drop(fix, 'GitHub did not answer for a week, so no issue was filed')
      continue
    }
    if (!repo && now - (asked.get(fix.id) || 0) < CHECK_MS) continue
    asked.set(fix.id, now)
    if (!(await repoById(fix.repoId))) continue
    try {
      const { state, landed } = await githubIssueFate(fix.url, fix.number, { pr: fix.pr?.number })
      // A merge into a base that is not GitHub's default branch closes no issue.
      if (landed && state === 'open') await asDev(() => githubIssueClose(fix.url, fix.number, 'completed'))
      if (landed?.pr) fix.pr = landed.pr
      if (landed) await endFix(fix, 'merged', { at: landed.at })
      else if (state !== 'open') await endFix(fix, 'by hand')
      else if (fix.silentSince) {
        fix.silentSince = 0
        await saveFixes()
      }
    } catch (err) {
      if (!fix.silentSince) {
        fix.silentSince = now
        await saveFixes()
        logDecision('lane-error', { repo: fix.repoId, issue: fix.number, error: `how this walk fix stands could not be read: ${message(err)}` })
      } else if (now - fix.silentSince > GIVE_UP_MS) await endFix(fix, 'unknown')
    }
  }
}

/** What the walks are told of a repo (`onFixes`, walks.mjs), from the record alone; and `issue`, the open one, for its page. */
export async function fixesOf(recipe) {
  const st = await loadFixes()
  const mine = ofRepo(st.fixes, recipe.url)
  const open = mine.find((f) => !f.ended)
  const last = mine.filter((f) => f.ended === 'merged').sort((a, b) => time(a.landed.at) - time(b.landed.at)).at(-1)
  // The first verdict from after the fix: a fail of a later walk is a new fault, not this one again.
  if (last && !last.walkedAt && time(recipe.standard?.walk?.at) > time(last.landed.at)) {
    last.walkedAt = recipe.standard.walk.at
    await saveFixes()
  }
  const skip = new Map()
  const ended = [...mine.filter((f) => f.ended), ...ofRepo(st.stops, recipe.url).map((s) => ({ ...s, ended: 'stop', endedAt: s.at, docs: { commit: s.commit, at: new Date(s.at).toISOString() } }))]
  for (const f of ended.sort((a, b) => a.endedAt - b.endedAt)) {
    for (const { key } of f.tasks) {
      if (LEFT.has(f.ended) || f.ended === 'stop') skip.set(key, { key, ...f.docs })
      else skip.delete(key)
    }
  }
  return {
    open: Boolean(open),
    ...(open?.number ? { issue: { number: open.number, url: open.issueUrl } } : {}),
    ...(last ? { landed: { at: last.landed.at, tasks: last.tasks.map(({ key, task }) => ({ key, task })) } } : {}),
    skip: [...skip.values()],
    own: mine.map((f) => f.number).filter(Boolean),
  }
}
