/**
 * The catalogue: the repos Outpost knows, and the recipe for preparing a checkout of each.
 *
 * `~/.outpost/config/catalogue.json` — outside any checkout, because this repository is
 * published and the catalogue names your repos; and separate from the secret store that
 * phase 3 adds, because this file is the portable half of a setup (docs/proposals/harness.md,
 * *Config is split*). It holds no credential: `auth` names a secret, it never is one.
 *
 * Read on change by mtime rather than once, for the reason auth.md gives for the credentials
 * file: a settings page and a hand edit are both writers, and a cached copy written back over
 * a newer file destroys the newer one.
 */
import { createHash } from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { normaliseCustom } from './push-steps.mjs'
import { MAX_PORTS } from '../containers/ports.mjs'

const execFileAsync = promisify(execFile)

export const CONFIG_DIR = process.env.OUTPOST_CONFIG || path.join(os.homedir(), '.outpost', 'config')
const FILE = path.join(CONFIG_DIR, 'catalogue.json')

const VERSION = 1

/** What every recipe field means, and what an absent one falls back to. */
export const RECIPE_DEFAULTS = Object.freeze({
  baseBranch: '', // '' = whatever the remote's HEAD points at
  branchTemplate: 'outpost/{slug}',
  setup: [], // shell commands, run in the checkout after it exists, in order
  allow: [], // permission rules written into the checkout's .claude/settings.local.json
  deny: [],
  permissionMode: '', // '' = Outpost's default
})

/**
 * The model a chat runs on when it is not given one: Opus, everywhere — the owner's, 2026-10-04.
 * A repo used to carry a model of its own; one default plus the choice per chat in New chat is
 * all that is wanted, and a per-repo override was one more place a model was decided unseen.
 * A catalogue saved with a `model` still loads; the field is dropped.
 */
export const DEFAULT_MODEL = 'opus'

let cache = { mtimeMs: -1, repos: [] }
/** Saves made: a read begun before one may hold the text it replaced. */
let saves = 0

const str = (v) => (typeof v === 'string' ? v.trim() : '')
const list = (v) => (Array.isArray(v) ? v.map(str).filter(Boolean) : [])

/** A repo id is its name made safe for a directory: the mirror and every checkout are named by it. */
export function idFor(name) {
  return (
    String(name || '')
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 60) || ''
  )
}

/** The last path segment of a clone URL, without `.git` — what a repo is called when nobody says. */
export function nameFromUrl(url) {
  const m = /([^/:]+?)(?:\.git)?\/?$/.exec(String(url || '').trim())
  return m ? m[1] : ''
}

/**
 * A branch template that will make a valid, distinct name per chat. One with no placeholder
 * would give every chat the same branch (numbered apart by `freeBranchName`), and one ending
 * in a slash gives git a name it refuses — which is how a chat once failed with
 * `'outpost/webapp/' is not a valid branch name`. Repaired rather than refused:
 * the saved form shows what will actually be used.
 */
function branchTemplateOf(raw) {
  let t = str(raw).replace(/\/+$/, '').replace(/\/{2,}/g, '/')
  if (!t) return RECIPE_DEFAULTS.branchTemplate
  if (!/\{slug\}|\{id\}/.test(t)) t = `${t}/{slug}`
  return t
}

/**
 * A Debian package's name (Debian policy: lower case, digits, `+ - .`, two or more characters).
 * The names go into the image's `apt-get install` line, so anything else is dropped rather than
 * quoted: a name is never a way to put a command in the build.
 */
export const PACKAGE_NAME = /^[a-z0-9][a-z0-9.+-]{1,62}$/
const MAX_PACKAGES = 30

/** An environment variable's name: what a shell and a `.env` file both accept. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

/**
 * A repo's Environment entries, `{ name, value, secret, locked }` — a secret's `value` never
 * kept here. A repeated or malformed name is dropped.
 */
function envEntries(raw) {
  const seen = new Set()
  const out = []
  for (const e of Array.isArray(raw) ? raw : []) {
    const name = str(e?.name)
    if (!ENV_NAME.test(name) || seen.has(name)) continue
    seen.add(name)
    const secret = e?.secret === true
    out.push({ name, value: secret ? '' : typeof e?.value === 'string' ? e.value : '', secret, locked: e?.locked === true })
  }
  return out
}

/**
 * The store's name for a repo's secret variable: `env-<repo>-<name>-<hash>`, in the store's
 * alphabet and its forty-one characters. The readable parts are cut short; the hash is of both in
 * full, case kept, so no two variables share a slot and one never reads or removes another's value.
 */
export function envSecretName(repoId, name) {
  const hash = createHash('sha256').update(JSON.stringify([String(repoId), String(name)])).digest('hex').slice(0, 16)
  return `env-${String(repoId).slice(0, 8)}-${String(name).toLowerCase().slice(0, 11)}-${hash}`
}

/** The name it was stored under before, cut with no hash, so that two variables could share one. */
export const oldEnvSecretName = (repoId, name) => `env-${String(repoId).slice(0, 16)}-${String(name).toLowerCase().slice(0, 20)}`.replace(/-+$/, '')

/** Each old name the secret variables of `repos` used, with their slots now: more than one was shared. */
export function oldEnvSlots(repos) {
  const out = new Map()
  for (const r of repos) {
    for (const e of Array.isArray(r.env) ? r.env : []) {
      if (e?.secret !== true) continue
      const old = oldEnvSecretName(r.id, str(e.name))
      out.set(old, (out.get(old) || new Set()).add(envSecretName(r.id, str(e.name))))
    }
  }
  return new Map([...out].map(([old, slots]) => [old, [...slots]]))
}

let moving = null
/** The move that failed and is still owed: `why`, and the old `names` it left (null: any of them). */
let owed = null

/**
 * Values saved under old names are moved to their slots before anyone is handed the catalogue,
 * so before a change to it could leave one of two sharers looking like the only one. Once a
 * process. A move that fails is owed and tried again at the next read; meanwhile the catalogue
 * takes no change and the variables left are not read as having no value.
 */
async function moveOldSecrets(repos) {
  const slots = oldEnvSlots(repos)
  if (!slots.size) {
    owed = null
    return
  }
  moving ||= import('../secrets/index.mjs')
    .then((store) => store.moveSecrets(slots))
    .then(() => {
      owed = null
    })
    .catch((err) => {
      moving = null
      if (!owed) console.warn('[outpost] secret variables saved under old names were not moved:', err?.message || err)
      // Never the message, which reaches a chat: one about an index that will not parse quotes it.
      owed = { why: err?.code || (err?.names ? 'the write failed' : 'its index could not be read'), names: err?.names ? new Set(err.names) : null }
    })
  await moving
}

/** Why this variable's value is not yet where it is read from, or `''`. */
export function unmovedWhy(repoId, name) {
  if (!owed || (owed.names && !owed.names.has(oldEnvSecretName(repoId, name)))) return ''
  return `its value could not be moved to its new name in the secret store (${owed.why})`
}

/** Why neither the catalogue nor an Environment may change now, or `''`. An owed move is tried first. */
export async function changeRefusal() {
  await load()
  return owed ? `Nothing in Settings › Repos can be changed until the secret variables saved under old names are moved in the secret store, which failed (${owed.why}). Put that right and try again` : ''
}

/**
 * What is known of the repo against the repo standard, or null: the level when last measured,
 * `{ level, claimed, at }`, and the walk test's last verdict, `walk: { verdict, at, commit? }`,
 * `commit` being the version walked. `below: { claimed, rules }` is what was last said of a repo
 * under its claim, and `lost` the level it claimed while its config is gone (levels.mjs). Any may
 * be there alone. Outpost's readings, not settings of the repo's.
 */
function standardEntry(raw) {
  const { level, claimed, at, walk, lost } = raw || {}
  const below = [0, 1, 2, 3].includes(raw?.below?.claimed) ? { claimed: raw.below.claimed, rules: list(raw.below.rules) } : null
  const measured = [level, claimed].every((n) => [0, 1, 2, 3].includes(n)) && Number.isFinite(at)
  const walked = ['pass', 'fail'].includes(walk?.verdict) && str(walk.at)
  if (!measured && !walked && !below) return null
  // A full hash or nothing: it is handed to git as a revision.
  const commit = /^[0-9a-f]{40}$/.test(str(walk?.commit)) ? str(walk.commit) : ''
  return { ...(measured && { level, claimed, at }), ...(walked && { walk: { verdict: walk.verdict, at: str(walk.at), ...(commit && { commit }) } }), ...([1, 2, 3].includes(lost) && { lost }), ...(below && { below }) }
}

function normalise(raw) {
  const url = str(raw?.url)
  const name = str(raw?.name) || nameFromUrl(url)
  const id = idFor(str(raw?.id) || name)
  if (!id || !url) return null
  const custom = normaliseCustom(raw.pushCustom)
  const standard = standardEntry(raw.standard)
  return {
    id,
    name,
    url,
    baseBranch: str(raw.baseBranch),
    branchTemplate: branchTemplateOf(raw.branchTemplate),
    setup: list(raw.setup),
    allow: list(raw.allow),
    deny: list(raw.deny),
    permissionMode: str(raw.permissionMode),
    // What to pull into a checkout before the session starts: `{ env, kind, from, to, envVar }`.
    data: (Array.isArray(raw.data) ? raw.data : [])
      .map((d) => ({ env: str(d?.env), kind: str(d?.kind), from: str(d?.from), to: str(d?.to), envVar: str(d?.envVar) }))
      .filter((d) => d.kind && (d.from || d.kind === 'command')),
    // The secret the mirror clones, fetches and pushes with. A name in the store, never a value.
    auth: str(raw.auth),
    // The tool groups a chat on this repo is offered (mcp/index.mjs TOOL_GROUPS); empty means the default.
    tools: list(raw.tools),
    // How a chat's work usually lands: `push` straight to the base, or `pr`. The panel offers both.
    finish: str(raw.finish) === 'pr' ? 'pr' : 'push',
    // What the `push` tool does for this repo: `main`, `remote`, `pr` or `custom` (config.mjs
    // `PUSH_MODES`), or empty for the instance-wide default under Settings › Repos. `custom`
    // is the owner's sentence and the steps it was read as (push-steps.mjs); without steps
    // that can be carried out it is no choice at all, and the default applies.
    push: ['main', 'remote', 'pr'].includes(str(raw.push)) || (str(raw.push) === 'custom' && custom) ? str(raw.push) : '',
    ...(custom ? { pushCustom: custom } : {}),
    // When a Jenkins build of a chat's work finishes, whether the chat is woken: `failure`
    // (empty means this), `always` or `never` (jenkins-results.mjs).
    jenkinsWake: ['always', 'never'].includes(str(raw.jenkinsWake)) ? str(raw.jenkinsWake) : '',
    // The Jenkins jobs a push to this repo waits on, and its custom push may start (integrations.mjs
    // `jobAllowed`); a multibranch job's name covers its branches. Not which jobs a chat may start:
    // that is each job's level (jenkins-levels.ts).
    // Absent until chosen, which is how the repo's page tells "not chosen yet" (offer the jobs
    // that build it) from "chose none" (offer nothing) — the same empty list otherwise.
    ...(Array.isArray(raw.jenkinsJobs) ? { jenkinsJobs: list(raw.jenkinsJobs).map((j) => j.replace(/^\/+|\/+$/g, '')) } : {}),
    // The jobs on or off that list by the owner's hand: a change of one is asked (jenkins-lists.ts).
    // Absent until that module has been over the repo.
    ...(Array.isArray(raw.jenkinsHand) ? { jenkinsHand: list(raw.jenkinsHand) } : {}),
    // The jobs whose failure, when no chat was waiting on the build, starts a chat on this repo
    // to find out why (jenkins-results.mjs `failureChats`) — a nightly run's, most often.
    jenkinsFailureChats: list(raw.jenkinsFailureChats).map((j) => j.replace(/^\/+|\/+$/g, '')),
    // The Jenkins job that tests each pull request's head before its review and its merge
    // (pr-builds.mjs); empty is none.
    prJob: str(raw.prJob).replace(/^\/+|\/+$/g, ''),
    // The hosts (Settings › Integrations › Hosts) whose actions a chat on this repo may use —
    // none unless named here: a host can run the app the repo deploys (server/hosts.mjs).
    hosts: list(raw.hosts),
    // The repo's Environment: what every chat on it gets in `.env.local` (environment.mjs). A
    // plain entry keeps its value here; a secret's value is in the store, under
    // `envSecretName(id, name)`, and this file names it only — it stays exportable (setup.md).
    env: envEntries(raw.env),
    // Where each dataset the repo declares (its `.outpost/data.json`, datasets.mjs) comes from
    // on this machine: a host and a path, one per source for a snapshot.
    dataSources: (Array.isArray(raw.dataSources) ? raw.dataSources : [])
      .map((s) => ({ dataset: str(s?.dataset), source: str(s?.source), host: str(s?.host), path: str(s?.path) }))
      .filter((s) => s.dataset && s.host && s.path.startsWith('/')),
    // The image a chat's container starts from; empty is Outpost's own base (node, git, curl,
    // the build tools). Which box, not whether: every chat runs in one, and the per-repo
    // switch that was here went on 2026-10-04 (docs/proposals/containers.md). A catalogue that
    // still has `container` loads with it dropped.
    containerImage: str(raw.containerImage),
    // Debian packages added to Outpost's base for a chat on this repo (containers/index.mjs
    // `baseImage`): a JDK for a Kotlin repo, say. Built and tagged by Outpost on any machine, so
    // nothing is set up by hand on the host. Ignored when `containerImage` names an image.
    packages: list(raw.packages).filter((p) => PACKAGE_NAME.test(p)).slice(0, MAX_PACKAGES),
    // Whether its issues are built without asking: the owner's to turn on, never for a public
    // repo (auto-implement.mjs).
    autoImplement: raw.autoImplement === true,
    // Whether the pull requests its chats open get the lane's review (lane-review.md, *A chat's pull request*).
    reviewChatPulls: raw.reviewChatPulls === true,
    // Whether the server merges its approved pull requests (lane-review.md, *Merged by itself*), and the
    // files and folders whose change always waits for the owner. Outpost's to keep, never the repo's:
    // a pull request could change what it says of itself.
    autoMerge: raw.autoMerge === true,
    // Whether it merges the ones its chats open too, while that and `reviewChatPulls` are on.
    autoMergeChats: raw.autoMergeChats === true,
    autoMergeHold: list(raw.autoMergeHold).map((p) => p.replace(/^(\.?\/)+|\/+$/g, '')).filter(Boolean),
    // The ports a chat on this repo serves on, published from its private network to a host port
    // (containers/ports.mjs). Up to `MAX_PORTS`, each `{ label, port }` (the internal port). The
    // add-to-catalogue scan pre-fills these; the owner confirms or edits them. A whole number in
    // range, label defaulting to the port, duplicates by port dropped.
    ports: (() => {
      const seen = new Set()
      return (Array.isArray(raw.ports) ? raw.ports : [])
        .map((p) => ({ label: str(p?.label), port: Number(p?.port) }))
        .filter((p) => Number.isInteger(p.port) && p.port >= 1 && p.port <= 65535 && !seen.has(p.port) && seen.add(p.port))
        .map((p) => ({ label: p.label || `Port ${p.port}`, port: p.port }))
        .slice(0, MAX_PORTS)
    })(),
    ...(standard ? { standard } : {}),
  }
}

async function load() {
  const repos = await readCatalogue()
  await moveOldSecrets(repos)
  return repos
}

async function readCatalogue() {
  const before = saves
  let stat
  try {
    stat = await fsp.stat(FILE)
  } catch {
    cache = { mtimeMs: -1, repos: [] }
    return cache.repos
  }
  if (stat.mtimeMs === cache.mtimeMs) return cache.repos
  let repos
  try {
    const raw = JSON.parse(await fsp.readFile(FILE, 'utf8'))
    repos = (Array.isArray(raw?.repos) ? raw.repos : []).map(normalise).filter(Boolean)
  } catch (err) {
    // A malformed file is refused, not clobbered: the next save would otherwise write an
    // empty catalogue over whatever somebody was in the middle of editing.
    throw new Error(`${FILE} is not readable: ${err.message}`)
  }
  // Not kept if a save came meanwhile: the new file may have the very same mtime (one tick of the
  // file system's clock), and the old text would hide it, then be saved over it.
  if (before === saves) cache = { mtimeMs: stat.mtimeMs, repos }
  return repos
}

async function save(repos) {
  await fsp.mkdir(CONFIG_DIR, { recursive: true })
  const tmp = `${FILE}.tmp`
  await fsp.writeFile(tmp, JSON.stringify({ version: VERSION, repos }, null, 2) + '\n')
  await fsp.rename(tmp, FILE)
  saves++
  cache = { mtimeMs: -1, repos: [] } // re-read on the next call, with the real mtime
}

export const listRepos = () => load()

export async function repoById(id) {
  return (await load()).find((r) => r.id === id) || null
}

/**
 * Tool groups a repo's `tools` may not name. A repo's tools reach only its routine runs and its
 * Jenkins failures' chats (workspaces.md, *Tools*), and nobody watches either: `jenkins:jobs`
 * changes are asked every time (integrations-ci-jobs.md), so on a repo it could only ever be refused.
 */
export const RUN_NEVER_TOOLS = Object.freeze(['jenkins:jobs'])

let writes = Promise.resolve()

/**
 * One change of the file at a time: each loads the whole catalogue, changes it and saves it, so
 * two at once (a save beside a re-check) would each write over what the other had just kept.
 */
function change(job) {
  const out = writes.then(async () => {
    const why = await changeRefusal()
    if (why) throw Object.assign(new Error(why), { status: 503 })
    return job()
  })
  writes = out.catch(() => {})
  return out
}

/**
 * Why `entry` may not be saved with automatic building on, or `''`. Turning it on, or carrying it to
 * another address, is asked of GitHub. One already on at this address (in any of `had`) is not:
 * every run asks again (`autoImplementBeforeRun`), and a save made for another reason must not fail
 * because GitHub is not answering.
 */
export async function autoImplementRefused(entry, ...had) {
  const url = str(entry?.url)
  if (entry?.autoImplement !== true || had.some((e) => e?.autoImplement && e.url === url)) return ''
  // Imported here: that module imports this one, and config.mjs reads `CONFIG_DIR` as it loads.
  const { autoImplementRefusal, repoVisibility } = await import('./auto-implement.mjs')
  return autoImplementRefusal(await repoVisibility(url))
}

/**
 * Why `entry` may not be saved with merging by itself on, or its hold list as written, or `''`. With
 * no job that tests each pull request nothing says a head was tested, and a pattern on the hold list
 * would match no path, so hold nothing.
 */
export function autoMergeRefused(entry) {
  const pattern = list(entry?.autoMergeHold).find((p) => /[*?[\]]/.test(p))
  if (pattern) return `"${pattern}" on the list of paths that wait for you is a pattern, which would hold nothing: name a file or a folder`
  if (entry?.autoMerge === true && !str(entry.prJob)) return 'Merging approved pull requests by itself needs the job that tests each pull request (Jenkins on this repo’s page): without it nothing says what is merged was tested'
  if (entry?.autoMergeChats === true && !(entry.autoMerge === true && entry.reviewChatPulls === true)) return 'Merging the pull requests its chats open needs both “Merge approved pull requests of built issues by itself” and “Review the pull requests its chats open”: they are merged that way, and only once reviewed'
  return ''
}

/**
 * Add or replace one entry. `id` is derived from the name on a new entry and kept on an edit.
 * `autoImplement` that may not be on refuses the save, or with `offIfRefused` (an import, which
 * must not stop half way) is saved off. `had` is the entry it replaces where that one is already
 * gone from the file.
 */
export function saveRepo(raw, options) {
  return change(() => saveEntry(raw, options))
}

async function saveEntry(raw, { had, offIfRefused = false } = {}) {
  const entry = normalise(raw)
  if (!entry) throw new Error('A repo needs a name and a clone URL')
  const never = entry.tools.filter((g) => RUN_NEVER_TOOLS.includes(g))
  if (never.length) throw new Error(`A repo's tools reach only its routine runs and failure chats, where nobody is asked, so they cannot name ${never.join(', ')}: a chat started by hand gets it from New chat`)
  const all = await load()
  // What was measured, walked and said was read from this address and branch: about another, none
  // holds, and a verdict kept would pass a CLAUDE.md no run ever walked.
  const was = all.find((r) => r.id === entry.id)
  const refused = await autoImplementRefused(entry, was, had)
  if (refused && !offIfRefused) throw new Error(refused)
  if (refused) entry.autoImplement = false
  // Asked of what was sent: `normalise` keeps a pattern, and it must not be saved as if it held.
  const noMerge = autoMergeRefused(raw)
  if (noMerge && !offIfRefused) throw new Error(noMerge)
  if (noMerge) {
    entry.autoMergeChats = false
    // `autoMerge` goes too only where it is what may not be on.
    if (autoMergeRefused({ ...raw, autoMergeChats: false })) entry.autoMerge = false
  }
  // Over an entry here a save neither writes nor wipes them: they are the measurer's
  // (`keepStandard`), and a writer that spread an entry it read earlier would put back an old
  // one. One arriving with none here is an export's, carried whole.
  const standard = was ? (was.url === entry.url && was.baseBranch === entry.baseBranch ? was.standard : null) : entry.standard
  delete entry.standard
  if (standard) entry.standard = standard
  const repos = all.filter((r) => r.id !== entry.id)
  repos.push(entry)
  repos.sort((a, b) => a.name.localeCompare(b.name))
  await save(repos)
  return entry
}

/**
 * Merge a reading onto a repo's `standard`, the others and every setting left as they are. False
 * for no such repo, or, with `from` (the entry the reading was taken of), one whose address or
 * base branch has changed since.
 */
export function keepStandard(id, reading, from) {
  return change(async () => {
    const repos = await load()
    const found = repos.find((r) => r.id === id)
    if (!found || (from && (found.url !== from.url || found.baseBranch !== from.baseBranch))) return false
    await save(repos.map((r) => (r === found ? { ...r, standard: { ...r.standard, ...reading } } : r)))
    return true
  })
}

/**
 * Change the entry as it is then: `edit` answers the new one, or null to leave it. False when nothing was saved.
 * @returns {Promise<boolean>}
 */
export function editRepo(id, edit) {
  return change(async () => {
    const repos = await load()
    const found = repos.find((r) => r.id === id)
    const next = found && normalise(edit(found))
    if (!next) return false
    await save(repos.map((r) => (r === found ? next : r)))
    return true
  })
}

/**
 * Switch a repo's automatic building off, its other settings left as they are. False when it was
 * not on at that address, so whoever finds it public says so once.
 */
export function switchOffAutoImplement(id, url) {
  return change(async () => {
    const repos = await load()
    const found = repos.find((r) => r.id === id)
    if (!found?.autoImplement || found.url !== url) return false
    await save(repos.map((r) => (r === found ? { ...r, autoImplement: false } : r)))
    return true
  })
}

/** Keep a repo's measured standing on its entry. */
export const recordStandard = (id, { level, claimed }) => keepStandard(id, { level, claimed, at: Date.now() })

/** Keep a walk test's verdict on a repo. False when the catalogue has no such repo, or `from` was another address or branch of it. */
export const setWalkVerdict = (id, walk, from) => keepStandard(id, { walk }, from)

export function deleteRepo(id) {
  return change(async () => {
    const repos = await load()
    const next = repos.filter((r) => r.id !== id)
    if (next.length === repos.length) return false
    await save(next)
    return true
  })
}

/**
 * Can this machine reach that URL? `ls-remote` with prompts off, so a URL that wants a
 * password fails in a second with a reason rather than hanging on a prompt nobody will see.
 * Answers the remote's default branch too, which is what an empty `baseBranch` means.
 */
export async function testRemote(url, env = {}) {
  const u = str(url)
  if (!u) return { ok: false, error: 'No URL' }
  try {
    const { stdout } = await execFileAsync('git', ['ls-remote', '--symref', u, 'HEAD'], {
      timeout: 20000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
    })
    const m = /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(stdout)
    return { ok: true, defaultBranch: m ? m[1] : '' }
  } catch (err) {
    const msg = String(err?.stderr || err?.message || err).trim().split('\n').slice(-1)[0]
    return { ok: false, error: msg || 'Could not reach that URL' }
  }
}
