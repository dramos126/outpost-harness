/**
 * Whether a repo's issues may be built automatically (workspaces.md, *Building issues
 * automatically*). Never a public one: anyone can file an issue there, and a built issue is a
 * stranger's words run as an agent's task.
 *
 * Its own read of GitHub, since `integrations.mjs` answers no visibility. Never cached: the answer
 * that matters is the one at the moment a save or a run asks.
 */
import { readSettings } from '../config.mjs'
import { githubRepoOf } from '../integrations.mjs'
import { notify } from '../notify/index.mjs'
import { tokenValue } from '../secrets/index.mjs'
import { repoById, switchOffAutoImplement } from './catalogue.mjs'

/** A GitHub owner's or repo's name; anything else would name another path on the API. */
const NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/

/** `{ visibility }`: `public`, `private`, `internal`, `not-github`, or `unreadable` with `why`. */
export async function repoVisibility(url) {
  const at = githubRepoOf(url)
  if (!at) return { visibility: 'not-github' }
  try {
    if (!NAME.test(at.owner) || !NAME.test(at.repo)) throw new Error('that is not a repo’s address')
    const name = (await readSettings()).integrations?.github?.secret
    const token = name && (await tokenValue(name))
    if (!token) throw new Error('GitHub is not configured under Settings › Integrations')
    const res = await fetch(`https://api.github.com/repos/${at.owner}/${at.repo}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'outpost' },
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`)
    const data = await res.json()
    if (data.private === false || data.visibility === 'public') return { visibility: 'public' }
    if (data.private !== true) throw new Error('GitHub’s answer did not say')
    return { visibility: data.visibility === 'internal' ? 'internal' : 'private' }
  } catch (err) {
    return { visibility: 'unreadable', why: String(err?.message || err) }
  }
}

/** Why a repo seen like this may not be built automatically, in words; `''` when it may. */
export function autoImplementRefusal({ visibility, why }) {
  if (visibility === 'private' || visibility === 'internal') return ''
  if (visibility === 'public') return 'Build issues automatically is off for a public repo: anyone can file an issue there'
  if (visibility === 'not-github') return 'Build issues automatically is only for a repo on GitHub'
  return `Build issues automatically needs GitHub to say the repo is not public, and it could not (${why})`
}

/**
 * Asked before every run that builds an issue starts: `{ ok: true }`, or `{ ok: false, reason }`
 * and the run does not start. A repo made public since it was turned on is switched off and the
 * owner told, once. One GitHub cannot be asked about right now keeps its setting.
 */
export async function autoImplementBeforeRun(repoId) {
  const off = { ok: false, reason: 'Build issues automatically is off for this repo' }
  const repo = await repoById(repoId)
  if (!repo?.autoImplement) return off
  const seen = await repoVisibility(repo.url)
  if (seen.visibility === 'public' && (await switchOffAutoImplement(repo.id, repo.url))) {
    const told = await notify({ event: 'auto-implement-off', label: repo.name })
    if (!told.ok) console.warn(`[outpost] ${repo.id}: switched off as public, and nothing was told: ${told.error}`)
  }
  const reason = autoImplementRefusal(seen)
  if (reason) return { ok: false, reason }
  // Turned off, or moved to another address, while GitHub was asked.
  const now = await repoById(repo.id)
  return now?.autoImplement && now.url === repo.url ? { ok: true } : off
}
