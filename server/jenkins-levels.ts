/**
 * Whether a chat may start or stop a Jenkins job (integrations-ci-levels.md): each job is `free`
 * (goes ahead, a run nobody watches included), `ask` (the approval bar, every time; the default)
 * or `off` (Jenkins's own page only). The owner sets one on the page and it wins; else the job's
 * Jenkinsfile says one in its header comment, where `free` is only a suggestion until the owner
 * confirms it.
 *
 * A `free` is tied to what the job runs (`look`'s `print`): a chat that may push to the job's
 * repo could otherwise put a new script in a free job and start it with nobody asked. Every
 * doubt — a store that cannot be read, Jenkins or a fetch not answering, a name the job list does
 * not have — ends at `ask`, never at `free`.
 *
 * Kept in `jenkins-levels.json` in the data dir, read at each use rather than held: a level set
 * a moment ago is the one the next start goes by.
 */
import { createHash, randomBytes } from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { jenkinsJobConfig, jenkinsJobIndex, jobSegments, remoteFor } from './integrations.mjs'
import { checkJob, first, parseXml, shortName } from './jenkins-job-xml.ts'
import { notify } from './notify/index.mjs'
import { scrub } from './search/index.mjs'
import { listRepos } from './workspaces/catalogue.mjs'
import { ensureMirror, git as runGit, mirrorPath, validBranchName } from './workspaces/git.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = process.env.OUTPOST_DATA || path.join(here, '..', 'data')
const FILE = path.join(DATA_DIR, 'jenkins-levels.json')

type Env = Record<string, string | undefined>
const git = runGit as (args: string[], opts: { cwd?: string; env?: Env }) => Promise<string>

export type Level = 'free' | 'ask' | 'off'
const LEVELS: readonly string[] = ['free', 'ask', 'off']

/** What a Jenkinsfile's level line says: a chat can edit it, so `what` is always shown as the file's words. */
type Said = { level: Level; what: string }
/** A job put on (`on`) or taken off a repo's list (jenkins-lists.ts). */
export type Move = { id: string; name: string; on: boolean }
type Rec = {
  /** The name as Jenkins has it; the key is `fold`ed. */
  name: string
  /** The level the owner set, with when; absent, the file's is the default. */
  set?: Level
  at?: number
  /** For a `free`: what the job ran when the owner said so. */
  print?: string
  said?: Said | null
  /** Waiting for the owner: the file suggests `free`, or what a free job runs has changed. */
  waiting?: 'file' | 'changed'
  /** When the wait began, and whether the owner has been sent it: a message that failed is sent again. */
  since?: number
  told?: boolean
  /** The owner said no: to what (`print`), and whether the job had been free before. */
  declined?: { print: string; confirmed: boolean }
  /** jenkins-lists.ts's: a change of the repos' lists that waits for the owner, whether they were told, and the one they declined. */
  move?: Move[]
  moveTold?: boolean
  moveNo?: string
}
/** `lost`: an earlier store that did not parse was set aside, so an `off` in it is not known here. */
type Store = { jobs: Map<string, Rec>; lost?: { at: string; file: string } }
type Entry = { name: string; kind: string }

/**
 * A name as Jenkins compares it (`compareToIgnoreCase`, upper then lower case, a character at a
 * time): with `toLowerCase` alone, `ſ` for `s` named an `off` job past its level. `İ` is `i` to
 * Java, where JavaScript adds a dot above it.
 */
export const fold = (s: string): string =>
  [...s]
    .map((c) => (c.toUpperCase().length === c.length ? c.toUpperCase() : c).toLowerCase())
    .map((c) => (c === 'i\u0307' ? 'i' : c))
    .join('')

// ── the store ─────────────────────────────────────────────────────────────────────────

function parse(text: string): Store | null {
  try {
    const raw = JSON.parse(text)
    if (!raw?.jobs || typeof raw.jobs !== 'object' || Array.isArray(raw.jobs)) return null
    const jobs = new Map<string, Rec>(Object.entries(raw.jobs))
    // One damaged record is a damaged store: skipped, an `off` would read as never set.
    for (const r of jobs.values()) if (!r || typeof r !== 'object' || typeof r.name !== 'string' || (r.set !== undefined && !LEVELS.includes(r.set))) return null
    return { jobs, ...(raw.lost ? { lost: raw.lost } : {}) }
  } catch {
    return null
  }
}

async function write(s: Store): Promise<void> {
  await fsp.mkdir(DATA_DIR, { recursive: true })
  const tmp = `${FILE}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await fsp.writeFile(tmp, JSON.stringify({ version: 1, ...(s.lost ? { lost: s.lost } : {}), jobs: Object.fromEntries(s.jobs) }, null, 2))
    await fsp.rename(tmp, FILE)
  } catch (err) {
    await fsp.rm(tmp, { force: true })
    throw err
  }
}

/**
 * The store as it is now. One that does not parse is copied aside and replaced by an empty one
 * that says so (`lost`): set aside and then read as a first run, a job the owner turned off would
 * be started by the next custom push that names it. Throws when it cannot be read or replaced.
 */
async function read(): Promise<Store> {
  let text
  try {
    text = await fsp.readFile(FILE, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { jobs: new Map() }
    throw err
  }
  const got = parse(text)
  if (got) return got
  const file = `${FILE}.unreadable-${Date.now()}`
  await fsp.copyFile(FILE, file)
  const s: Store = { jobs: new Map(), lost: { at: new Date().toISOString(), file } }
  await write(s)
  console.warn(`[outpost] ${FILE} does not parse; kept as ${file}. Every Jenkins job asks until its level is set again`)
  return s
}

/** Reads and changes one at a time: a replaced store and an owner's save must not cross. */
let queue: Promise<unknown> = Promise.resolve()
function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn)
  queue = next.catch(() => {})
  return next
}
export const readStore = () => inTurn(read)
/** Change the store and write it if that changed anything. Throws when it cannot be saved. */
export const change = (edit: (s: Store) => void): Promise<Store> =>
  inTurn(async () => {
    const s = await read()
    const said = () => JSON.stringify([s.lost, [...s.jobs]])
    const before = said()
    edit(s)
    if (said() !== before) await write(s)
    return s
  })

// ── what a job says and runs ──────────────────────────────────────────────────────────

/** `// level: free — what it changes`: one pattern, so a line of another shape says nothing. */
const LEVEL_LINE = /^\/\/\s*level:\s*(free|ask|off)\s+[—–-]\s+(\S.{0,199})$/u
/** How much of a Jenkinsfile is read for its header. */
const HEADER_CAP = 64 * 1024

/** The level line of a Jenkinsfile's header — its comments before any code — or null when it has none. */
export function levelLine(text: string): Said | null {
  let inside = false
  for (const [i, raw] of String(text).slice(0, HEADER_CAP).split(/\r?\n/).entries()) {
    const line = raw.trim()
    if (!inside && (!line || (i === 0 && line.startsWith('#!')))) continue
    if (!inside && line.startsWith('//')) {
      const m = LEVEL_LINE.exec(line)
      // A control or invisible character could hide or reorder words on the approval bar.
      if (m && !/\p{C}/u.test(m[2])) return { level: m[1] as Level, what: scrub(m[2]) }
      continue
    }
    if (!inside && !line.startsWith('/*')) return null
    const end = line.indexOf('*/', inside ? 0 : 2)
    inside = end < 0
    if (!inside && line.slice(end + 2).trim()) return null
  }
  return null
}

/**
 * A remote as `host/path`, whichever way it is written, or '' for one that is neither an address
 * nor `git@host:path`. With its host, unlike `repoKey`: another server's `o/hostlab` is not the
 * catalogued one, and its scripts are not what the mirror holds.
 */
function remoteKey(url: string): string {
  const s = String(url || '').trim()
  let host = ''
  let at = ''
  const scp = /^(?:[\w.-]+@)?([\w.-]+):(?!\/\/)(.+)$/.exec(s)
  if (scp) [, host, at] = scp
  else {
    try {
      const u = new URL(s)
      host = u.protocol === 'ssh:' ? u.hostname : u.host
      at = u.pathname
    } catch {
      return ''
    }
  }
  host = host.toLowerCase()
  at = at.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  return host && at ? `${host}/${host === 'github.com' ? at.toLowerCase() : at}` : ''
}

const hash = (parts: string[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

/**
 * What Jenkins runs for a job, read now: `print`, its fingerprint, or '' with `why` it has none (it
 * cannot be free then); `runs`, in words; and `said`, its level line — null for none, undefined
 * when it could not be read this time, which keeps what was read before.
 */
type Look = { print: string; why: string; runs: string; said?: Said | null }

/** Git SCM extensions that build something other than the branch's own files. */
const OTHER_SOURCE = /PreBuildMerge|BuildChooserSetting/
const MANY_BRANCHES = 'it is a multibranch job, and a chat can push a branch to it'
/** Each branch has a Jenkinsfile of its own, so no one line speaks for the job. */
const LINE_NOT_READ = 'A level line in its Jenkinsfile is not read: only the level set here counts'

/** What was fetched of a repo: its mirror, and each branch's commit as the remote itself named it. */
type Fetched = { mirror: string; heads: Map<string, string> }

/** Another fetch of the mirror — a push's, a new chat's — held the ref or the config this one wanted. */
const LOCKED = /lock|unable to update local ref/i

/**
 * The branches come from the remote's own answer: a chat can write the mirror's refs, and one put
 * back to the confirmed commit after the fetch would have had a changed script read as unchanged.
 * They are asked first, so the fetch brings every commit they name.
 */
async function fetchNow(repo: { id: string; name: string; url: string }): Promise<Fetched> {
  const remote = (await remoteFor(repo)) as { url?: string; env?: Env }
  const heads = new Map<string, string>()
  const said = await git(['ls-remote', '--heads', '--', remote.url || repo.url], { env: remote.env })
  for (const line of said.split('\n')) {
    const m = /^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/.exec(line)
    if (m) heads.set(m[2], m[1])
  }
  const fetch = (): Promise<string> => ensureMirror(repo, () => {}, remote)
  const mirror = await fetch().catch((err) => {
    if (!LOCKED.test(String(err?.message))) throw err
    return fetch()
  })
  return { mirror, heads }
}

const fetches = new Map<string, { running: Promise<unknown>; next: Promise<Fetched> | null }>()

/**
 * A fetch of `repo` that begins after this call, one at a time: two in one mirror fail on each
 * other's locks, which refused a routine at random. Callers that arrive during one share the next,
 * never the one under way, which may have read the remote before the push they must see.
 */
function fetchRepo(repo: { id: string; name: string; url: string }): Promise<Fetched> {
  const at = fetches.get(repo.id)
  if (at?.next) return at.next
  const slot: { running: Promise<unknown>; next: Promise<Fetched> | null } = at || { running: Promise.resolve(), next: null }
  const mine: Promise<Fetched> = slot.running
    .catch(() => {})
    .then(() => {
      slot.next = null
      slot.running = mine
      return fetchNow(repo)
    })
  slot.next = mine
  fetches.set(repo.id, slot)
  return mine
}

/** `fetched`: the fetches of one pass, one a repo. Without `clone`, a repo with no mirror yet is left for the hourly pass. */
async function look(job: string, { fetched = new Map(), clone = true }: { fetched?: Map<string, Promise<Fetched>>; clone?: boolean } = {}): Promise<Look> {
  const no = (why: string, more: Partial<Look> = {}): Look => ({ print: '', why, runs: '', said: null, ...more })
  let got
  try {
    got = await jenkinsJobConfig(job)
  } catch (err) {
    return no(`its config could not be read (${(err as Error).message})`, { said: undefined })
  }
  if (got.unreadable || !got.xml) return no(`its config is ${got.unreadable || 'empty'}`, { said: undefined })
  const check = checkJob(got.xml)
  const root = parseXml(got.xml)
  if (!check || !root) return no('its config is not one Outpost can read', { said: undefined })
  if (check.repeats.length) return no('its config has an element twice, and which one Jenkins uses is not certain')
  if (check.kind === 'multibranch' || check.kind === 'branch') return no(MANY_BRANCHES)
  if (check.kind === 'pipeline-script') return { print: hash(['config', got.xml]), why: '', runs: 'an inline script', said: null }
  if (check.kind === 'freestyle') {
    // Its config is all it runs only while it checks nothing out: a step may run a repo's script.
    const scm = first(root, 'scm')?.attrs.get('class') || ''
    if (scm && scm !== 'hudson.scm.NullSCM') return no(`it is a freestyle job that checks a repo out (${shortName(scm)}), and a chat can push to it`, { runs: 'a freestyle job' })
    return { print: hash(['config', got.xml]), why: '', runs: 'a freestyle job', said: null }
  }
  if (check.kind !== 'pipeline-scm') return no('it is a kind of job whose script Outpost cannot follow')

  const { url, branch, script } = check.fields
  const key = remoteKey(url)
  const repo = key && ((await listRepos()) as { id: string; name: string; url: string }[]).find((r) => remoteKey(r.url) === key)
  if (!repo) return no('its repo is not in Settings › Repos')
  const runs = `${repo.name}@${branch} ${script}`
  if (!script || script.startsWith('/') || path.posix.normalize(script) !== script || script.startsWith('../')) return no('its script path is not a plain path in its repo', { runs })
  if (!branch || !(await validBranchName(branch))) return no('it does not name one branch', { runs })
  const scm = first(root, 'definition', 'scm')
  const remotes = first(scm, 'userRemoteConfigs')?.kids || []
  const oddSource = remotes.length !== 1 || first(remotes[0], 'refspec')?.text.trim() || first(scm, 'branches')?.kids.length !== 1 || first(scm, 'extensions')?.kids.some((k) => OTHER_SOURCE.test(k.name))

  if (!clone && !(await fsp.stat(mirrorPath(repo.id)).catch(() => null))) return no(`Outpost has no copy of ${repo.name} yet, and makes one within the hour`, { runs, said: undefined })
  let mirror: string
  let sha: string
  try {
    if (!fetched.has(repo.id)) fetched.set(repo.id, fetchRepo(repo))
    const got = (await fetched.get(repo.id)) as Fetched
    mirror = got.mirror
    // One commit for the line and the fingerprint, so the owner confirms the words that go with it.
    sha = got.heads.get(branch) || ''
  } catch (err) {
    return no(`${repo.name} could not be fetched (${(err as Error).message})`, { runs, said: undefined })
  }
  try {
    if (!sha) return no(`${repo.name} has no branch ${branch}`, { runs })
    const dir = path.posix.dirname(script)
    const folder = dir === '.' ? '' : dir
    // The jobs repo's shared steps sit beside the jobs' folders; a script at the root covers them all.
    const shared = folder ? path.posix.join(path.posix.dirname(folder), 'shared') : ''
    const under = folder ? ['--', folder, shared] : []
    const list = async (...flags: string[]) =>
      (await git(['ls-tree', '-z', '--full-tree', ...flags, sha, ...under], { cwd: mirror }))
        .split('\0')
        .filter(Boolean)
        .map((l) => {
          const [meta, at] = l.split('\t')
          const [mode, , id] = meta.split(' ')
          return { mode, id, at }
        })
    const files = await list('-r')
    if (!files.some((f) => f.at === script && f.mode.startsWith('100'))) return no(`${script} is not a file on ${repo.name}'s ${branch}`, { runs })
    const said = levelLine(await git(['show', `${sha}:${script}`], { cwd: mirror }))
    if (oddSource) return no('its checkout is set by hand to build more than its one branch', { runs, said })
    if (files.some((f) => f.mode === '120000' || f.mode === '160000')) return no('its folder or the shared one holds a link or a submodule, which can change with no change to the folder', { runs, said })
    const trees = folder ? await list() : []
    const idOf = (at: string) => trees.find((t) => t.at === at)?.id || ''
    const tree = folder ? idOf(folder) : (await git(['rev-parse', `${sha}^{tree}`], { cwd: mirror })).trim()
    if (!tree) return no(`${folder} could not be read on ${repo.name}'s ${branch}`, { runs, said })
    return { print: hash(['scm', key, branch, script, tree, shared && idOf(shared)]), why: '', runs, said }
  } catch (err) {
    return no(`${repo.name}'s files could not be read (${(err as Error).message})`, { runs, said: undefined })
  }
}

// ── what the store makes of it ────────────────────────────────────────────────────────

/** A record's level: the owner's, a `free` waiting to be confirmed again as `ask`; else the file's `ask` or `off`. */
const levelIn = (r?: Rec): Level => (r?.set ? (r.set === 'free' && r.waiting ? 'ask' : r.set) : r?.said?.level === 'off' ? 'off' : 'ask')

/**
 * A look at a job, put on its record; true when the job starts waiting for the owner. It waits when
 * the file says `free` and the owner has set nothing, or when what a free job runs has changed,
 * and stays waiting until they answer (a suggestion also ends when the file drops it). One they
 * declined waits again when the file comes back to `free` from something else, or, for a job that
 * had been free, when what it runs is no longer what they declined.
 */
function observe(r: Rec, seen: Look, lookedAt: number): boolean {
  const before = r.said?.level
  if (seen.said !== undefined) r.said = seen.said
  const suggests = r.said?.level === 'free'
  if (r.waiting) {
    if (r.waiting === 'file' && !suggests) delete r.waiting
    return false
  }
  // Set while this look was under way: it says nothing of what the owner has just said.
  if ((r.at || 0) >= lookedAt) return false
  const wait = (why: 'file' | 'changed') => {
    r.waiting = why
    r.since = Date.now()
    delete r.told
    return true
  }
  if (r.set === 'free') return Boolean(seen.print) && seen.print !== r.print && wait('changed')
  if (r.declined) {
    const changed = r.declined.confirmed && Boolean(seen.print) && seen.print !== r.declined.print
    if (!changed && !(suggests && before !== 'free')) return false
    return wait(changed ? 'changed' : 'file')
  }
  // One that cannot be free has nothing for the owner to confirm: the page says why instead.
  if (r.set || !suggests || !seen.print) return false
  return wait('file')
}

export const recordOf = (s: Store, name: string): Rec => {
  const key = fold(name)
  const r = s.jobs.get(key) || { name }
  r.name = name
  s.jobs.set(key, r)
  return r
}

/** Waits sent since the start, for one whose mark could not be saved. */
const sent = new Set<string>()
const waitOf = (r: Rec) => `${fold(r.name)} ${r.since}`
let telling: Promise<unknown> = Promise.resolve()

/**
 * Tell the owner of those of `names` that wait and have not been told, in one message: a push to the
 * shared folder is all of them at once. Marked only once the message went, or there is nowhere to
 * send one, so the hourly pass tries again; one caller at a time, so no wait is sent twice.
 */
function tell(names: string[]): Promise<void> {
  const mine = telling.then(async () => {
    if (!names.length) return
    const { jobs } = await readStore()
    const due = names.map((n) => jobs.get(fold(n))).filter((r): r is Rec => Boolean(r?.waiting && !r.told && !sent.has(waitOf(r))))
    if (!due.length) return
    const res = (await notify({ event: 'jenkins-confirm', jobs: due.map((r) => ({ job: r.name, why: r.waiting, what: r.said?.what || '' })) })) as { ok?: boolean; unconfigured?: boolean; error?: string }
    if (!res?.ok && !res?.unconfigured) throw new Error(`not sent, tried again within the hour: ${res?.error || 'no answer'}`)
    for (const r of due) sent.add(waitOf(r))
    await change((s) => {
      for (const was of due) {
        const r = s.jobs.get(fold(was.name))
        if (r?.waiting && r.since === was.since) r.told = true
      }
    })
  })
  telling = mine.catch((err) => console.warn('[outpost] the owner was not told of waiting Jenkins jobs:', err?.message || err))
  return telling as Promise<void>
}

/** How many jobs are looked at together. */
const TOGETHER = 4

/**
 * Look at every job of `index` (`only` those named, when given), record what each says and whether
 * it now waits for the owner, and tell them once. The hourly pass (`discoverJobs`), the page's list and a
 * plan that made or changed a job all come through here. `retry`, the hourly pass's, tells again
 * of a wait whose message did not go. Throws when the store cannot be read or saved, before anyone is told.
 */
export async function refreshLevels(index: Entry[], only: string[] | null = null, { retry = false, clone = true } = {}) {
  const wanted = only && new Set(only.map(fold))
  const jobs = index.filter((e) => e.kind === 'job' && (!wanted || wanted.has(fold(e.name))))
  const at = Date.now()
  const fetched = new Map<string, Promise<Fetched>>()
  const looks = new Map<string, Look>()
  const left = [...jobs]
  await Promise.all(
    Array.from({ length: TOGETHER }, async () => {
      for (let e = left.shift(); e; e = left.shift()) looks.set(e.name, await look(e.name, { fetched, clone }))
    })
  )
  const started: string[] = []
  const store = await change((s) => {
    for (const { name } of jobs) {
      const seen = looks.get(name) as Look
      // A job with nothing said and nothing set needs no record.
      if (!s.jobs.has(fold(name)) && !seen.said) continue
      const r = recordOf(s, name)
      if (observe(r, seen, at)) started.push(name)
    }
  })
  await tell(retry ? jobs.map((e) => e.name) : started)
  return { looks, store }
}

// ── a start or stop ───────────────────────────────────────────────────────────────────

/** Characters a name on the approval bar must not have: control and invisible ones, and line separators. */
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}]/u
const NAME_MAX = 300

/**
 * What the store says of the job `raw` names: `{ job, level, rec, entry, unsure }`. `job` is the
 * name to call Jenkins with, in Jenkins's own spelling when the list has it; a branch goes by its
 * multibranch job. `unsure` when the store cannot be read or an earlier one was lost, so an `off`
 * may be missing. Throws for a name that could reach another job than the one judged.
 */
async function levelOf(raw: unknown) {
  const parts = jobSegments(raw)
  const named = parts.join('/')
  if (named.length > NAME_MAX || UNSEEN.test(named)) throw new Error('That job name is too long, or has a character that cannot be shown')
  const index: Entry[] | null = await jenkinsJobIndex().catch(() => null)
  const find = (name: string) => index?.find((e) => fold(e.name) === fold(name))
  const above = parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'))
  const many = above.find((name) => find(name)?.kind === 'multibranch')
  // Jenkins allows no % in a job's name; a branch's has one for a slash (`feature%2Fx`). Anywhere
  // else, something that decodes twice on the way would make another job of it.
  if (named.includes('%') && (!many || many.includes('%'))) throw new Error(`${named} has a % outside a multibranch job's branch${index ? '' : ', and Jenkins is not answering to say whether it is one'} — name the job as Jenkins does`)
  const entry = find(named)
  // Jenkins may find a job by letters Outpost folds another way, so an unlisted one is not judged.
  if (!entry && !many && /[^\x00-\x7f]/.test(named)) throw new Error(`${index ? `Jenkins lists no job ${named}` : `Jenkins is not answering, so ${named} could not be looked up`} — name the job as Jenkins does`)
  const job = entry?.name || named
  let store: Store | null = null
  try {
    store = await readStore()
  } catch (err) {
    console.warn('[outpost] the Jenkins job levels could not be read:', (err as Error)?.message || err)
  }
  const own = store?.jobs.get(fold(job))
  // By any name above it, the job list aside: an `off` multibranch job's branches stay off while
  // Jenkins cannot say what it is. A folder has no level.
  const over = above.filter((name) => find(name)?.kind !== 'folder').map((name) => store?.jobs.get(fold(name)))
  const off = over.find((r) => levelIn(r) === 'off')
  const rec = own || off || over.find(Boolean)
  // Only a job's own record frees it, and only one Jenkins lists as a job.
  const level: Level = !store ? 'ask' : off ? 'off' : levelIn(own) === 'free' && entry?.kind !== 'job' ? 'ask' : levelIn(own)
  return { job, level, rec, entry, unsure: !store || Boolean(store.lost && !rec?.set) }
}

/** The level of `raw` as saved, with nothing of a free job checked: whether the owner turned it off meanwhile. */
export const savedLevel = async (raw: unknown): Promise<Level> => (await levelOf(raw)).level

/**
 * How a start or stop of `raw` goes: `{ job, level, what, note }` — `what` its Jenkinsfile's words, `note`
 * why a job that was free asks this time. A free job is looked at now, its repo fetched; one
 * that runs something else than the owner confirmed waits for them again, and asks. The
 * record is read again after that look, which takes seconds: a job turned `off` during it is off.
 */
export async function startLevel(raw: unknown): Promise<{ job: string; level: Level; what: string; note: string }> {
  const at = await levelOf(raw)
  const r = at.rec
  const answer = (level: Level, note = '') => ({ job: at.job, level, what: r?.said?.what || '', note })
  if (at.level !== 'free' || !r) {
    if (r?.set !== 'free') return answer(at.level)
    return answer(at.level, r.waiting ? 'It was free until what it runs changed.' : 'It is free, but Jenkins does not list it now.')
  }
  const began = Date.now()
  const seen = await look(at.job)
  let started = false
  const store = await change((s) => {
    const now = s.jobs.get(fold(at.job))
    if (now) started = observe(now, seen, began)
  }).catch((err) => {
    // Unmarked, it is judged the same at the next start: asked, never free.
    console.warn(`[outpost] ${at.job} could not be marked as waiting:`, err?.message || err)
    return readStore().catch(() => null)
  })
  if (started) await tell([at.job])
  const now = store?.jobs.get(fold(at.job))
  const what = now?.said?.what || ''
  if (levelIn(now) === 'off') return { ...answer('off'), what }
  if (now?.set === 'free' && !now.waiting && seen.print && seen.print === now.print) return answer('free')
  const note = now?.set !== 'free' ? '' : seen.print ? 'It was free until what it runs changed.' : `It is free, but what it runs could not be checked: ${seen.why}.`
  return { ...answer('ask', note), what }
}

/**
 * Why a custom push may not start the job it names, or ''. Its being named there is the owner's
 * yes, so nothing is asked — which is why a store that may have lost an `off` refuses here.
 */
export async function pushRefusal(raw: unknown): Promise<string> {
  const { job, level, unsure } = await levelOf(raw)
  if (level === 'off') return `${job} is off: it is started only from Jenkins's own page (Settings › Integrations › Jenkins)`
  if (unsure) return `Outpost's record of the Jenkins job levels could not be read, so whether ${job} is off is not known — set its level in Settings › Integrations › Jenkins`
  return ''
}

// ── a job made, moved or deleted (jenkins-jobs.mjs) ───────────────────────────────────

/**
 * The level after a job moved from `from` to `to`, or was deleted (`to` null): it goes along, or goes,
 * and what an earlier job named `to` had is dropped. With `sure` false Jenkins may or may not
 * have done it, so an `ask` or `off` stands under both names and a `free` under neither. Answers a
 * note for the change's line; never throws, since the job has already changed.
 */
export async function followLevel(from: string, to: string | null, sure = true): Promise<string> {
  try {
    await change((s) => {
      const r = s.jobs.get(fold(from))
      if (!sure) {
        if (r?.set === 'free') for (const n of [from, to]) s.jobs.delete(fold(n || from))
        else if (r && to) s.jobs.set(fold(to), { ...r, name: to })
        return
      }
      s.jobs.delete(fold(from))
      if (to) s.jobs.delete(fold(to))
      if (r && to) s.jobs.set(fold(to), { ...r, name: to })
    })
    return ''
  } catch (err) {
    return `; its level could not be ${to ? `carried to ${to}` : 'removed'} (${String((err as Error)?.message || err)}), so the owner checks it in Settings › Integrations › Jenkins`
  }
}

// ── the page ──────────────────────────────────────────────────────────────────────────

/** A job's row: `seen` absent until it has been looked at, when `print` is empty and nothing is said of `free`. */
function rowOf(e: Entry, store: Store, seen?: Look) {
  const r = store.jobs.get(fold(e.name))
  const many = e.kind !== 'job'
  const print = seen?.print || ''
  return {
    name: e.name,
    level: levelIn(r),
    set: Boolean(r?.set),
    what: r?.said?.what || '',
    says: r?.said?.level || '',
    waiting: r?.waiting || '',
    move: r?.move || [],
    // What was declined is told from what comes after it only by a fingerprint.
    canDecline: Boolean(r?.waiting && (print || !wasFree(r))),
    runs: seen?.runs || '',
    print,
    why: many ? MANY_BRANCHES : seen?.why || '',
    note: many ? LINE_NOT_READ : '',
  }
}

/** Whether a waiting job had been `free`, so that a Decline of it is of what it runs now. */
const wasFree = (r: Rec): boolean => r.waiting === 'changed' || Boolean(r.declined?.confirmed)

/**
 * The page's list: a row per job, with its level, what it changes and runs, whether it waits, the
 * fingerprint a Confirm sends back, and why it cannot be free. `lost` names a store set aside.
 * Without `look` it is the store's alone, answered at once; with it every job is looked at, a repo
 * with no mirror aside. Throws when Jenkins does not answer or the store cannot be read.
 */
export async function levelRows({ look: looking = false } = {}) {
  const index = (await jenkinsJobIndex()) as Entry[]
  const { looks, store } = looking ? await refreshLevels(index, null, { clone: false }) : { looks: new Map<string, Look>(), store: await readStore() }
  const jobs = index
    .filter((e) => e.kind !== 'folder')
    .map((e) => rowOf(e, store, looks.get(e.name)))
    .sort((a, b) => Number(Boolean(b.waiting || b.move.length)) - Number(Boolean(a.waiting || a.move.length)) || a.name.localeCompare(b.name))
  return { jobs, lost: store.lost?.file || '' }
}

async function entryOf(name: unknown): Promise<Entry> {
  const wanted = fold(String(name || ''))
  const entry = ((await jenkinsJobIndex()) as Entry[]).find((e) => fold(e.name) === wanted)
  if (!entry || entry.kind === 'folder') throw new Error('Jenkins lists no such job')
  return entry
}

/** One job's row, that job alone looked at. */
export async function levelRow(name: unknown) {
  const entry = await entryOf(name)
  const { looks, store } = await refreshLevels([entry], null, { clone: false })
  return rowOf(entry, store, looks.get(entry.name))
}

/**
 * What the owner pressed: `{ job, level, print }` sets a level, `free` only for the fingerprint
 * the page showed (a Confirm is that too); `{ job, decline: true, print }` keeps a waiting job
 * at `ask`; `{ found: true }` puts away the note of a lost store. Answers the job's row as it is
 * then, null for the note. Throws the refusal.
 */
export async function saveLevel(body: { job?: unknown; level?: unknown; print?: unknown; decline?: unknown; found?: unknown }) {
  if (body?.found === true) {
    await change((s) => {
      delete s.lost
    })
    return null
  }
  const entry = await entryOf(body?.job)
  const print = String(body.print || '')
  const done = (r: Rec) => {
    r.at = Date.now()
    for (const k of ['print', 'waiting', 'since', 'told'] as const) delete r[k]
  }
  if (body.decline === true) {
    const store = await change((s) => {
      const r = s.jobs.get(fold(entry.name))
      if (!r?.waiting) throw new Error(`${entry.name} is not waiting for you any more`)
      const confirmed = wasFree(r)
      if (confirmed && !print) throw new Error(`What ${entry.name} runs could not be read, so there is nothing to decline yet — it asks until then. Set it to ask to end the wait`)
      // A job that had been free is the owner's `ask` now; a suggestion only stays unanswered by them.
      if (confirmed) r.set = 'ask'
      r.declined = { print, confirmed }
      done(r)
    })
    return levelRow(entry.name).catch(() => rowOf(entry, store))
  }
  const level = String(body.level || '')
  if (!LEVELS.includes(level)) throw new Error('A level is free, ask or off')
  let seen: Look | undefined
  if (level === 'free') {
    seen = entry.kind === 'job' ? await look(entry.name, { clone: false }) : { print: '', why: MANY_BRANCHES, runs: '' }
    if (!seen.print) throw new Error(`${entry.name} cannot be free: ${seen.why}. A free job starts with nobody asked, so Outpost must be able to tell when what it runs changes`)
    if (seen.print !== print) throw new Error(`What ${entry.name} runs has changed since this page read it — look at it again, then confirm`)
  }
  const store = await change((s) => {
    const r = recordOf(s, entry.name)
    r.set = level as Level
    if (seen?.said !== undefined) r.said = seen.said
    done(r)
    delete r.declined
    if (seen) r.print = seen.print
  })
  // Saved: a look that fails now takes nothing back.
  return seen ? rowOf(entry, store, seen) : levelRow(entry.name).catch(() => rowOf(entry, store))
}
