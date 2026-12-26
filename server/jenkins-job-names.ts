/**
 * A Jenkins job's name in Outpost's own lists, after a move, rename or delete (integrations-ci-jobs.md,
 * *After a move or delete*): every catalogue repo's `jenkinsJobs`, `jenkinsFailureChats` and
 * custom push naming the old name follows it, or lets it go after a delete. A `prJob` follows, and stays
 * after a delete: let go, untested pull requests would pass. What Outpost does
 * not own is named for the chat to change: a repo's `.outpost/data.json` `refreshedBy`, which is
 * in the repo and changes through git, and Settings' default custom push.
 */
import { readSettings } from './config.mjs'
import { listRepos, saveRepo } from './workspaces/catalogue.mjs'
import { manifestOf } from './workspaces/datasets.mjs'

/** Jenkins resolves an item's name without regard to case, so the lists are compared so too. */
const same = (a: unknown, b: string): boolean => String(a || '').toLowerCase() === b.toLowerCase()

type Step = { kind: string; job?: string; [k: string]: unknown }
type Repo = { id: string; name: string; url: string; jenkinsJobs?: string[]; jenkinsHand?: string[]; jenkinsFailureChats?: string[]; prJob?: string; pushCustom?: { sentence: string; steps: Step[] }; [k: string]: unknown }

/** Which of a repo's lists name `job`, in words; `gone`, those it is taken off when the job is deleted. */
function listsNaming(r: Repo, job: string, gone = false): string[] {
  const out: string[] = []
  if ((r.jenkinsJobs || []).some((j) => same(j, job))) out.push('Jenkins jobs')
  if ((r.jenkinsFailureChats || []).some((j) => same(j, job))) out.push('failure chats')
  if ((r.pushCustom?.steps || []).some((s) => s.kind === 'jenkins' && same(s.job, job))) out.push('custom push')
  if (!gone && same(r.prJob, job)) out.push('pull request job')
  return out
}

/** `hostlab's Jenkins jobs and failure chats; docs's custom push`, or '' when no repo names it. */
const said = (hits: { repo: string; lists: string[] }[]): string => hits.map((h) => `${h.repo}'s ${h.lists.join(' and ')}`).join('; ')

/** The repos `ids` names, or every repo when it is null. */
const among = (repos: Repo[], ids: string[] | null): Repo[] => (ids ? repos.filter((r) => ids.includes(r.id)) : repos)

/** Where the catalogue names `job` (of the repos `ids` names, or all), for the card: `hostlab's Jenkins jobs`, or ''. */
export async function catalogueNaming(job: string, ids: string[] | null = null, gone = false): Promise<string> {
  const repos = among((await listRepos()) as Repo[], ids)
  return said(repos.map((r) => ({ repo: r.name, lists: listsNaming(r, job, gone) })).filter((h) => h.lists.length))
}

/**
 * The repos whose custom push would be left with no step once `job`'s is taken off — their push
 * reverts to the default, which the card says in those words rather than letting it happen
 * silently.
 */
export async function pushesEmptied(job: string, ids: string[] | null = null): Promise<string[]> {
  const repos = among((await listRepos()) as Repo[], ids)
  return repos.filter((r) => r.pushCustom?.steps.length && r.pushCustom.steps.every((s) => s.kind === 'jenkins' && same(s.job, job))).map((r) => r.name)
}

/**
 * Rename `from` to `to` in every catalogue repo's lists, or take it off them when `to` is null
 * (a delete): a custom push's step starting it goes, and a custom push left with no step goes
 * with it (the repo's push is the default again). Answers a note for the change's line — what
 * was rewritten, and any repo whose lists could not be written. Never throws: the job has
 * already changed in Jenkins.
 */
export async function followInCatalogue(from: string, to: string | null, ids: string[] | null = null): Promise<string> {
  let repos: Repo[]
  try {
    repos = among((await listRepos()) as Repo[], ids)
  } catch (err) {
    return `; the catalogue could not be read to follow it (${String((err as Error)?.message || err)}), so change the repos' Jenkins lists on their pages`
  }
  const done: { repo: string; lists: string[] }[] = []
  const failed: string[] = []
  let pushGone = ''
  for (const r of repos) {
    const lists = listsNaming(r, from, !to)
    if (!lists.length) continue
    const rename = (list: string[] | undefined) => (to ? (list || []).map((j) => (same(j, from) ? to : j)) : (list || []).filter((j) => !same(j, from)))
    const next: Repo = { ...r, jenkinsFailureChats: [...new Set(rename(r.jenkinsFailureChats))] }
    if (r.jenkinsJobs) next.jenkinsJobs = [...new Set(rename(r.jenkinsJobs))]
    if (r.jenkinsHand) next.jenkinsHand = [...new Set(rename(r.jenkinsHand))]
    if (to && same(r.prJob, from)) next.prJob = to
    if (r.pushCustom) {
      const steps = to ? r.pushCustom.steps.map((s) => (s.kind === 'jenkins' && same(s.job, from) ? { ...s, job: to } : s)) : r.pushCustom.steps.filter((s) => !(s.kind === 'jenkins' && same(s.job, from)))
      if (steps.length) next.pushCustom = { ...r.pushCustom, steps }
      else {
        delete next.pushCustom
        next.push = ''
        pushGone = r.name
      }
    }
    try {
      await saveRepo(next)
      done.push({ repo: r.name, lists })
    } catch (err) {
      failed.push(`${r.name} (${String((err as Error)?.message || err)})`)
    }
  }
  const parts: string[] = []
  if (done.length) parts.push(`${to ? 'renamed on' : 'taken off'} ${said(done)}`)
  if (pushGone) parts.push(`${pushGone}'s push reverts to the default: its custom push had no other step`)
  if (failed.length) parts.push(`not ${to ? 'renamed' : 'taken off'} the lists of ${failed.join(', ')}: change them on the repo's page`)
  return parts.length ? `; ${parts.join('; ')}` : ''
}

/**
 * What still says `job` that Outpost does not rewrite: each repo's `.outpost/data.json` whose
 * read dataset is `refreshedBy` it (read from the repo's mirror, as fetched last), and Settings'
 * default custom push. For the answer, so the chat changes them.
 */
export async function stillNaming(job: string): Promise<string[]> {
  const out: string[] = []
  for (const r of (await listRepos().catch(() => [])) as Repo[]) {
    const m = await manifestOf(r).catch(() => ({ ok: false, datasets: [] }))
    const hit = (m.ok ? m.datasets : []).filter((d: { name: string; refreshedBy?: string }) => same(d.refreshedBy, job)).map((d: { name: string }) => d.name)
    if (hit.length) out.push(`${r.name}'s .outpost/data.json (refreshedBy of ${hit.join(', ')}): change it through git`)
  }
  for (const r of (await listRepos().catch(() => [])) as Repo[]) if (same(r.prJob, job)) out.push(`${r.name}'s pull request job: its pull requests wait for it until the owner changes it on the repo's page`)
  // The owner's own sentence a custom push was read from: its steps follow, its words do not.
  const says = (sentence: unknown) => String(sentence || '').toLowerCase().includes(job.toLowerCase())
  for (const r of (await listRepos().catch(() => [])) as Repo[]) if (says(r.pushCustom?.sentence)) out.push(`${r.name}'s custom push sentence: the owner edits its words on the repo's page`)
  const s = (await readSettings().catch(() => null)) as { push?: { custom?: { sentence?: string; steps?: Step[] } } } | null
  if ((s?.push?.custom?.steps || []).some((st: Step) => st.kind === 'jenkins' && same(st.job, job)) || says(s?.push?.custom?.sentence)) out.push("Settings › Repos' default custom push: the owner changes it there")
  return out
}
