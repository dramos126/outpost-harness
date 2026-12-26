/**
 * Jenkins jobs made and changed from a chat (integrations-ci-jobs.md): `jenkins_job_change`, a
 * plan of changes judged in `dispatch` (mcp/index.mjs `mayChangeJobs`) from `plan()` — every
 * plan put to the person, every time, and refused where nobody watches — then run in order, one
 * plan at a time across chats, stopping at the first Jenkins refuses.
 *
 * `create` makes Outpost's template (`jobXml`, jenkins-job-xml.ts): Pipeline from SCM running
 * `jobs/<name>/Jenkinsfile` from a catalogue repo on GitHub, and nothing in it a chat's but the
 * name, folder, repo, branch, script path and description. A folder it names that is not there
 * is made first (`folderXml`), a description and nothing else. `update` and `move` change only a
 * job that passes the template check (`checkJob`), `<properties>` and `<disabled>` carried as
 * Jenkins wrote them; `disable`, `enable` and `delete` take any job, a hand-made one's config
 * saved before it is deleted (jenkins-configs.ts). A hand-made job is rewritten as Outpost's only
 * when `rewrite` names it, alone in its plan, its config saved first, and `restore` puts that copy
 * back (integrations-ci-jobs-hand.md). `relist` writes nothing to Jenkins: it is a yes to the change of
 * the repos' lists that waits on a job (jenkins-lists.ts). A rewrite's words are jenkins-job-hand.ts's. After a move or
 * delete the catalogue's lists follow (jenkins-job-names.ts).
 */
import { readSettings } from './config.mjs'
import { MADE_BY_OUTPOST, forgetJenkinsJobIndex, githubRepoOf, jenkinsCreateItem, jenkinsJobActivity, jenkinsJobConfig, jenkinsJobIndex, jenkinsJobPost, jobAllowed, remoteFor } from './integrations.mjs'
import { listRepos, repoById, saveRepo } from './workspaces/catalogue.mjs'
import { defaultBranch, ensureMirror, git, validBranchName } from './workspaces/git.mjs'
import { scrub } from './search/index.mjs'
import { CARRIED, capped, carry, checkJob, fingerprint, jobXml, safe, xmlText } from './jenkins-job-xml.ts'
import fsp from 'node:fs/promises'
import { KEEP_DAYS, carrySaved, retireSaved, saveConfig, savedFor, savedPath, sha256 } from './jenkins-configs.ts'
import { descriptionWords, fieldChanges, fieldsShown, propertiesWords } from './jenkins-job-hand.ts'
import { followLevel, refreshLevels } from './jenkins-levels.ts'
import { answerMove, movesWords, waitingMove } from './jenkins-lists.ts'
import { catalogueNaming, followInCatalogue, pushesEmptied, stillNaming } from './jenkins-job-names.ts'

export { jobXml, xmlText }

/** At most this many changes in one plan: the largest step of a real move was fourteen. */
export const MAX_CHANGES = 30
/** A job's or folder's name: lowercase letters, digits and dashes, as the jobs repo names its folders. */
const PART = /^[a-z0-9-]{1,63}$/
/** The one form a script path takes: one Jenkinsfile per folder under `jobs/`. */
const SCRIPT = /^jobs\/[a-z0-9-]{1,63}\/Jenkinsfile$/
/** A description: plain text, one to three lines, this long at most. */
const DESCRIPTION_LINES = 3
const DESCRIPTION_CHARS = 500
/**
 * C0 and C1 control characters and U+2028, U+2029: refused in every free-text input (a
 * description's own line breaks aside). XML 1.1 takes most only as references, and each can
 * break or hide a line of the card the person says yes to.
 */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\p{Zl}\p{Zp}]/u
/** A free-text input, checked for `CONTROL` and trimmed. */
function plainText(v, what) {
  const s = String(v ?? '')
  if (CONTROL.test(s)) throw new Error(`${what} has a control character or a line or paragraph separator: it is plain text on one line`)
  return s.trim()
}
/**
 * What each change may carry; anything else — a script, a config, a credential, a trigger — is
 * refused. `rewrite` repeats `job` (an update of a hand-made job, asked alone); `saved` picks
 * which saved copy a restore puts back.
 */
const INPUTS = {
  create: ['job', 'repo', 'branch', 'script', 'description'],
  update: ['job', 'repo', 'branch', 'script', 'description', 'rewrite'],
  move: ['job', 'to'],
  disable: ['job'],
  enable: ['job'],
  delete: ['job'],
  relist: ['job'],
  restore: ['job', 'saved'],
}
const KNOWN = new Set(['do', 'to', 'rewrite', 'saved', ...INPUTS.create])
/** How much of a Jenkinsfile the card reads, and how many credential ids it lists. */
const FILE_CAP = 256 * 1024
const IDS_SHOWN = 20

/** The question's last line, when a plan makes a job: the yes is the guard on what it may reach. */
const TRUST_LINE = (n) => `A job can use any credential Jenkins lets its folder use: a yes trusts ${n === 1 ? 'this Jenkinsfile' : 'these Jenkinsfiles'} with them.`
/** What a create's answer says of the job it made (integrations-ci-jobs.md, *Making a job*). */
const INERT =
  'A job made here is inert until its first build: no schedule, webhook or parameters, and a push builds nothing yet (its watch waits, and lapses after six hours). Start the first build with jenkins_build without params — it runs the Jenkinsfile for real.'

/**
 * A folder Outpost makes: a description and nothing else. Never reconfigured after: a folder
 * will hold credentials, and its config is the owner's from the moment it exists.
 */
export const folderXml = () => `<?xml version='1.1' encoding='UTF-8'?>
<com.cloudbees.hudson.plugins.folder.Folder>
  <description>${xmlText(MADE_BY_OUTPOST)}</description>
</com.cloudbees.hudson.plugins.folder.Folder>
`

/**
 * A description as the person gave it, checked: plain text, one to three lines, no `<`, `>` or
 * `&`. Jenkins renders a description through its markup formatter, and with raw HTML an escaped
 * `&lt;script&gt;` is a script tag on the owner's page, so those are refused rather than escaped.
 * The marker, if the chat wrote it, is dropped: it is added once, last.
 */
export function checkDescription(text, what = 'description') {
  const raw = String(text ?? '').replace(/\r\n?/g, '\n')
  if (CONTROL.test(raw.replace(/\n/g, ''))) throw new Error(`The ${what} has a control character or a line or paragraph separator: a description is plain text`)
  const lines = raw
    .trim()
    .split('\n')
    .map((l) => l.trim())
  while (lines.length && (lines[lines.length - 1] === MADE_BY_OUTPOST || !lines[lines.length - 1])) lines.pop()
  const out = lines.join('\n')
  if (/[<>&]/.test(out)) throw new Error(`The ${what} has <, > or &: Jenkins may render a description as HTML, so a description is plain text without them`)
  if (lines.length > DESCRIPTION_LINES) throw new Error(`The ${what} is ${lines.length} lines: a description is one to ${DESCRIPTION_LINES}`)
  if (out.length > DESCRIPTION_CHARS) throw new Error(`The ${what} is ${out.length} characters: a description is ${DESCRIPTION_CHARS} at most`)
  return out
}

/** The text a job's description is written with: the person's lines, then the marker. */
const withMarker = (text) => (text ? `${text}\n${MADE_BY_OUTPOST}` : MADE_BY_OUTPOST)

/**
 * The first line of a Jenkinsfile's header comment — what the jobs repo writes there is what the
 * job does — or '' when the file opens with code. A `#!` line and blank lines before it are skipped.
 */
export function headerLine(text) {
  const lines = String(text || '').split(/\r?\n/)
  let i = 0
  while (i < lines.length && (!lines[i].trim() || lines[i].startsWith('#!'))) i++
  const first = (lines[i] || '').trim()
  if (first.startsWith('//')) {
    for (; i < lines.length && lines[i].trim().startsWith('//'); i++) {
      const t = lines[i].trim().replace(/^\/\/+\s*/, '')
      if (t) return t
    }
    return ''
  }
  if (first.startsWith('/*')) {
    for (; i < lines.length; i++) {
      const t = lines[i].trim().replace(/^\/\*+/, '').replace(/\*+\/.*$/, '').replace(/^\*+/, '').trim()
      if (t) return t
      if (lines[i].includes('*/')) break
    }
  }
  return ''
}

/**
 * The credential ids a Jenkinsfile names — `credentialsId: '…'` and `credentials('…')` — a hint
 * for the card and labelled one: a shared step or a variable can name others.
 */
export function credentialIds(text) {
  const ids = new Set()
  for (const m of String(text || '').matchAll(/\bcredentialsId\s*:\s*(['"])([^'"\s]+)\1|\bcredentials\(\s*(['"])([^'"\s]+)\3\s*\)/g)) ids.add(m[2] || m[4])
  return [...ids]
}

/** `<job>` or `<folder>/<job>`, checked: one folder level, each part a plain name. */
function jobName(job, n, what = 'job') {
  const full = plainText(job, `Change ${n}: ${what}`)
  const parts = full.split('/')
  if (parts.length > 2) throw new Error(`Change ${n}: ${full} is more than one folder deep — a job is <job> or <folder>/<job>`)
  for (const p of parts) if (!PART.test(p)) throw new Error(`Change ${n}: "${full}" — each part of a job's name is lowercase letters, digits and dashes, at most 63 characters`)
  return parts.length === 2 ? { job: full, folder: parts[0], name: parts[1] } : { job: full, folder: '', name: parts[0] }
}

const given = (v) => v !== undefined && v !== null && v !== ''

/** One change of the plan, as the chat gave it, checked for its form alone: nothing is read yet. */
function parseChange(c, i) {
  const n = i + 1
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error(`Change ${n} is an object: { do, job, … }`)
  const unknown = Object.keys(c).filter((k) => !KNOWN.has(k))
  if (unknown.length) throw new Error(`Change ${n}: ${unknown.join(', ')} ${unknown.length === 1 ? 'is not an input' : 'are not inputs'} — Outpost writes only a job's name, folder, repo, branch, script path and description; what a job runs, its triggers and its parameters are its Jenkinsfile's`)
  const verb = String(c.do ?? '').trim()
  if (!INPUTS[verb]) throw new Error(`Change ${n}: do is create, update, move, disable, enable, delete, relist or restore`)
  const off = Object.keys(c).filter((k) => k !== 'do' && !INPUTS[verb].includes(k) && given(c[k]))
  if (off.length) throw new Error(`Change ${n}: ${off.join(', ')} ${off.length === 1 ? 'is not an input' : 'are not inputs'} of ${verb}`)
  const name = jobName(c.job, n)
  if (verb === 'move') {
    const to = jobName(c.to, n, 'to')
    if (to.job.toLowerCase() === name.job.toLowerCase()) throw new Error(`Change ${n}: to is the name ${name.job} has already`)
    return { i, verb, ...name, to }
  }
  if (verb === 'restore') return { i, verb, ...name, saved: given(c.saved) ? plainText(c.saved, `Change ${n}: saved`) : '' }
  if (verb !== 'create' && verb !== 'update') return { i, verb, ...name }
  // A rewrite is asked by name: `rewrite` repeats `job` exactly, folder and case included, and is
  // never filled from it — a chat cannot prove who asked, so the input's shape and the bar are
  // the guard (docs/proposals/jenkins-jobs.md, *Asked by name*).
  const rewrite = verb === 'update' && c.rewrite !== undefined && c.rewrite !== null
  if (rewrite && String(c.rewrite) !== String(c.job)) throw new Error(`Change ${n}: rewrite is the job's name again, exactly as job gives it — set it only when the person asked in this chat for that job by name`)
  const script = !given(c.script) ? (verb === 'create' || rewrite ? `jobs/${name.name}/Jenkinsfile` : '') : plainText(c.script, `Change ${n}: script`)
  if (script && !SCRIPT.test(script)) throw new Error(`Change ${n}: script "${script}" is not of the form jobs/<name>/Jenkinsfile`)
  const describe = c.description !== undefined && c.description !== null
  const text = describe ? checkDescription(c.description, `description of change ${n}`) : ''
  const repoAsked = plainText(c.repo, `Change ${n}: repo`)
  const branchAsked = plainText(c.branch, `Change ${n}: branch`)
  if (verb === 'update' && !rewrite && !repoAsked && !branchAsked && !script && !describe) throw new Error(`Change ${n}: an update names what changes — repo, branch, script or description`)
  return { i, verb: rewrite ? 'rewrite' : verb, ...name, repoAsked, branchAsked, script, given: text, describe }
}

/** The catalogue repo a change names, or the chat's only one; refused when outside the catalogue or not on GitHub. */
async function repoOf(asked, chatRepos, n) {
  let recipe
  if (asked) {
    const want = asked.toLowerCase()
    recipe = (await listRepos()).find((r) => r.id === want || r.name.toLowerCase() === want)
    if (!recipe) throw new Error(`Change ${n}: no repo "${asked}" in Settings › Repos — a job Outpost makes builds a catalogue repo`)
  } else {
    if (chatRepos.length !== 1) throw new Error(`Change ${n}: name the repo — this chat has ${chatRepos.length ? chatRepos.map((r) => r.name).join(' and ') : 'no catalogue repo'}`)
    recipe = chatRepos[0]
  }
  return withGithub(recipe, n)
}

function withGithub(recipe, n) {
  const gh = githubRepoOf(recipe.url)
  if (!gh) throw new Error(`Change ${n}: ${recipe.name} is not on GitHub, and the checkout credential is a GitHub one`)
  return { recipe, gh: `${gh.owner}/${gh.repo}`, url: `https://github.com/${gh.owner}/${gh.repo}.git` }
}

/** An index entry by name, compared without regard to case, as Jenkins resolves item names. */
const entryOf = (index, name) => index.find((e) => e.name.toLowerCase() === name.toLowerCase())

/**
 * The Jenkinsfile a job would run, read from its repo's mirror, fetched now (once per repo per
 * plan): the base branch, always — any other asked for is refused — and the file there, its
 * header line and the credential ids it names, for the card. Throws when it is not pushed.
 */
async function jenkinsfileOf(recipe, branchAsked, script, n, mirrors) {
  let mirror = mirrors.get(recipe.id)
  if (!mirror) {
    try {
      mirror = await ensureMirror(recipe, () => {}, await remoteFor(recipe))
    } catch (err) {
      throw new Error(`Change ${n}: ${recipe.name} could not be fetched (${err.message}), so whether its Jenkinsfile is pushed is not known`)
    }
    mirrors.set(recipe.id, mirror)
  }
  // The repo's base branch, always: a job runs whatever is on its branch when it builds, so a
  // branch a chat pushes to — its own work branch — would let it change what the job runs, with
  // every credential its folder may use, after the one yes. Which branch of a project the job
  // builds is its Jenkinsfile's business.
  const branch = recipe.baseBranch || (await defaultBranch(mirror))
  if (branchAsked && branchAsked !== branch) throw new Error(`Change ${n}: a job runs the Jenkinsfile on ${recipe.name}'s base branch, ${branch}, and no other — a branch a chat can push to would let it change what the job runs after one yes`)
  if (!(await validBranchName(branch))) throw new Error(`Change ${n}: "${branch}" is not a branch name`)
  const at = `origin/${branch}:${script}`
  try {
    await git(['cat-file', '-e', at], { cwd: mirror })
  } catch {
    throw new Error(`Change ${n}: ${script} is not on ${recipe.name}'s ${branch} (fetched just now) — push it first: a job made before its Jenkinsfile fails its first build`)
  }
  const file = (await git(['show', at], { cwd: mirror })).slice(0, FILE_CAP)
  // The header is the chat's own writing, quoted on the card whether or not it becomes the
  // description: refused for a control character as every free-text input is (`CONTROL`), and
  // cut, as the summary is, to what a description may hold.
  // A tab is a space on the card: a tab in a comment is ordinary, and refusing it was noise.
  const line = scrub(headerLine(file)).replace(/\t/g, ' ')
  if (CONTROL.test(line)) throw new Error(`Change ${n}: the header line of ${script} has a control character or a line or paragraph separator — the approval card quotes it, so it is plain text: fix the file and push it`)
  const header = line.length > DESCRIPTION_CHARS ? `${line.slice(0, DESCRIPTION_CHARS - 1)}…` : line
  return { branch, header, ids: credentialIds(file) }
}

/** What a job is, in words, when it is not one Outpost can update. */
const KIND_OF_JOB = { 'pipeline-script': 'a Pipeline script job', freestyle: 'a freestyle job', multibranch: 'a multibranch job', branch: "a multibranch job's branch", folder: 'a folder', other: 'a job of a kind Outpost does not write' }

/** Why a job is not Outpost's own, by name and kind: never a value of its config. */
const handWhy = (check) =>
  check.differs.length ? `it has ${capped(check.differs).join('; ')}, which Outpost's template does not` : `its description does not end with "${MADE_BY_OUTPOST}"`

/** `its 48 builds`, `its 1 build`, `no builds`, `its 100 or more builds` (Jenkins lists a hundred at most). */
const buildsOf = (a) => (!a.builds ? 'no builds' : `its ${a.builds}${a.more ? ' or more' : ''} ${a.builds === 1 ? 'build' : 'builds'}`)
const dayOf = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : '')

/**
 * A change to a job Jenkins has, checked before anyone is asked: the job is there, a job (never
 * a folder or a multibranch job), named as Outpost's rule names one; its config read and judged
 * (`checkJob`) and its builds counted. Then by verb: an update or move only of Outpost's own job
 * (an update also only of Pipeline from SCM); a move or delete not while it builds or waits; a
 * move's `to` free, in a folder that is there or that an earlier create in the plan makes; a
 * disable of an enabled job and an enable of a disabled one.
 */
async function checkExisting(c, index, newFolders) {
  const n = c.i + 1
  const e = entryOf(index, c.job)
  if (!e) throw new Error(`Change ${n}: Jenkins has no ${c.job}`)
  if (e.kind === 'folder') throw new Error(`Change ${n}: ${e.name} is a folder — Outpost never renames, moves, reconfigures or deletes a folder; the owner does, by hand`)
  if (e.kind !== 'job') throw new Error(`Change ${n}: ${e.name} is a multibranch job, which is not changed from a chat`)
  // Found without regard to case, but written to by the name Jenkins has: one that breaks the
  // naming rule (a capital) cannot be named, so cannot be changed from a chat.
  if (e.name !== c.job) throw new Error(`Change ${n}: Jenkins names it ${e.name}, which is not a name Outpost's rule takes (lowercase letters, digits and dashes), so it is not changed from a chat`)
  let got
  try {
    got = await jenkinsJobConfig(c.job)
  } catch (err) {
    throw new Error(`Change ${n}: ${c.job}'s config could not be read (${err.message}), so whether Outpost made it is not known`)
  }
  if (got.unreadable) throw new Error(`Change ${n}: ${c.job}'s config is ${got.unreadable}, so whether Outpost made it is not known`)
  const check = checkJob(got.xml)
  if (!check) throw new Error(`Change ${n}: ${c.job}'s config is not one Outpost can read, so whether Outpost made it is not known`)
  try {
    c.activity = await jenkinsJobActivity(c.job)
  } catch (err) {
    throw new Error(`Change ${n}: Jenkins could not be asked about ${c.job}'s builds (${err.message})`)
  }
  Object.assign(c, { check, hand: !check.outposts, print: fingerprint(got.xml), config: got.xml })
  const busy = c.activity.building ? 'building' : c.activity.inQueue ? 'waiting in the queue' : ''
  if (c.verb === 'update' || c.verb === 'rewrite') {
    if (check.kind !== 'pipeline-scm' && check.kind !== 'pipeline-script') throw new Error(`Change ${n}: ${c.job} is ${KIND_OF_JOB[check.kind] || KIND_OF_JOB.other}, not a Pipeline job — Jenkins will not change a job's kind through its config: create its replacement, then delete it`)
    if (c.verb === 'update' && c.hand) throw new Error(`Change ${n}: ${c.job} was made by hand, or edited by hand since Outpost made it: ${handWhy(check)}. Outpost updates only its own jobs; to rewrite it as Outpost's, dropping those, set rewrite to its name — only if the person asked in this chat for this job by name`)
    if (c.verb === 'rewrite' && check.repeats.length) throw new Error(`Change ${n}: ${c.job}'s config has two or more <${check.repeats[0]}> at its top: Jenkins reads the last and Outpost the first, so the owner tidies it by hand first`)
    if (c.verb === 'rewrite' && !c.hand) throw new Error(`Change ${n}: ${c.job} is Outpost's own job, as Outpost wrote it — update it without rewrite`)
  }
  if (c.verb === 'move') {
    if (c.hand) throw new Error(`Change ${n}: ${c.job} was made by hand, or edited by hand since Outpost made it (${handWhy(check)}), and Outpost moves and renames only its own jobs — rewrite it first, alone, which makes it Outpost's`)
    const taken = entryOf(index, c.to.job)
    if (taken) throw new Error(`Change ${n}: ${taken.name} is already ${taken.kind === 'folder' ? 'a folder' : 'a job'} in Jenkins`)
    // A new folder and a new name is a move, then a rename: the job passes through its old name
    // in the new folder.
    const mid = entryOf(index, c.to.folder ? `${c.to.folder}/${c.name}` : c.name)
    if (c.folder !== c.to.folder && c.name !== c.to.name && mid) throw new Error(`Change ${n}: a move to another folder and name is a move, then a rename, and ${mid.name} is taken — rename it where it is first, then move it`)
    // A name a repo's list already says — a stale entry — would tie that repo's pushes, a custom one
    // that starts it among them, to the moved job: refused, naming the list, for the owner to tidy first.
    const through = c.folder !== c.to.folder && c.name !== c.to.name ? [c.to.folder ? `${c.to.folder}/${c.name}` : c.name] : []
    for (const name of [c.to.job, ...through]) {
      const listed = await catalogueNaming(name)
      if (listed) throw new Error(`Change ${n}: ${name} is already on ${listed} — a stale name there would tie that repo's pushes to this job: take it off on the repo's page first`)
    }
    if (c.to.folder) {
      const f = entryOf(index, c.to.folder)
      if (f && f.kind !== 'folder') throw new Error(`Change ${n}: ${f.name} is a ${f.kind === 'multibranch' ? 'multibranch job' : 'job'} in Jenkins, not a folder`)
      if (!f && !newFolders.has(c.to.folder.toLowerCase())) throw new Error(`Change ${n}: Jenkins has no folder ${c.to.folder} — Outpost makes a folder only for a create, so create a job in it earlier in this plan, or make the folder by hand`)
    }
  }
  if ((c.verb === 'move' || c.verb === 'delete') && busy) throw new Error(`Change ${n}: ${c.job} is ${busy} now — a ${c.verb} waits until it is done: the build's watch and its notify carry the name it has`)
  // Already as asked is a line, not a refusal: a plan that retires many old jobs is not stopped
  // by one the owner turned off by hand.
  if ((c.verb === 'disable' && check.disabled) || (c.verb === 'enable' && !check.disabled)) c.already = true
  if (c.verb === 'move' || c.verb === 'delete') c.naming = await catalogueNaming(c.job, null, c.verb === 'delete').catch(() => '')
  if (c.verb === 'delete') c.emptied = await pushesEmptied(c.job).catch(() => [])
}

/**
 * An update's new config and what it changes, in words: each field not given kept from the job's
 * config, each given one checked as a create's is, the description carried as it is unless given,
 * the checkout credential Settings' now. Throws an update that changes nothing.
 */
async function planUpdate(c, chatRepos, credential, mirrors) {
  const n = c.i + 1
  const now = c.check.fields
  // As a card may show them (jenkins-job-hand.ts): a value shaped like a secret is not shown.
  const was = fieldsShown(now)
  let url = now.url
  let branch = now.branch
  let script = now.script
  const lines = []
  if (c.repoAsked || c.branchAsked || c.script) {
    let r
    if (c.repoAsked) r = await repoOf(c.repoAsked, chatRepos, n)
    else {
      const gh = githubRepoOf(now.url)
      const recipe = gh && (await listRepos()).find((x) => { const g = githubRepoOf(x.url); return g && g.owner.toLowerCase() === gh.owner.toLowerCase() && g.repo.toLowerCase() === gh.repo.toLowerCase() })
      if (!recipe) throw new Error(`Change ${n}: ${c.job} runs from ${was.repo || 'no repo'}, which is not a catalogue repo on GitHub — name repo`)
      r = withGithub(recipe, n)
    }
    script = c.script || now.script
    const file = await jenkinsfileOf(r.recipe, c.branchAsked, script, n, mirrors)
    branch = file.branch
    if (c.repoAsked) url = r.url
    Object.assign(c, { repoId: r.recipe.id, repoName: r.recipe.name, gh: r.gh, header: file.header, ids: file.ids, runs: url !== now.url || branch !== now.branch || script !== now.script })
    if (url !== now.url) lines.push(`repo ${was.repo || '(none)'} → ${r.recipe.name} (GitHub ${r.gh})`)
    c.listed = jobAllowed(c.job, r.recipe.jenkinsJobs, null)
    // A job that runs another repo's Jenkinsfile now leaves the old repo's lists: its custom push could
    // otherwise still start it, with whatever the new Jenkinsfile reaches.
    const old = githubRepoOf(now.url)
    if (url !== now.url && old) {
      const key = (g) => `${g.owner}/${g.repo}`.toLowerCase()
      c.oldIds = (await listRepos()).filter((x) => x.id !== r.recipe.id && githubRepoOf(x.url) && key(githubRepoOf(x.url)) === key(old)).map((x) => x.id)
      c.oldNaming = c.oldIds.length ? await catalogueNaming(c.job, c.oldIds, true) : ''
      c.oldEmptied = c.oldNaming ? await pushesEmptied(c.job, c.oldIds) : []
    }
  }
  if (branch !== now.branch) lines.push(`branch ${was.branch} → ${branch}`)
  if (script !== now.script) lines.push(`script ${was.script} → ${script}`)
  if (credential !== now.credential) lines.push(`checkout credential ${was.credential || '(none)'} → ${safe(credential)}`)
  const current = (c.check.description ?? '').replace(/\r/g, '')
  if (c.describe && withMarker(c.given) !== current.trimEnd()) lines.push(`description → ${c.given ? `"${c.given.replace(/\n/g, ' / ')}"` : '(none)'}`)
  if (!lines.length) throw new Error(`Change ${n}: the update changes nothing in ${c.job}`)
  c.changes = lines
  c.xml = jobXml({ url, credential, branch, script, description: withMarker(c.given) })
  // What the update keeps as Jenkins has it, byte for byte (jenkins-job-xml.ts `carry`).
  c.keep = c.describe ? CARRIED : [...CARRIED, 'description']
  c.want = { url, credential, branch, script }
}

/** What a rewrite or restore keeps as Jenkins has it: its builds, `<properties>` by kind, whether it is disabled. */
function keepsOf(c, xml) {
  const props = propertiesWords(xml)
  const keeps = [
    ...(c.activity.builds ? [buildsOf(c.activity)] : []),
    ...(props.length ? [`its properties as Jenkins has them: ${props.join(', ')}`] : []),
    ...(c.check.disabled ? ['its disabled state'] : []),
  ]
  return `  It keeps: ${keeps.join('; ') || 'nothing more: no builds, no properties'}`
}

/**
 * A rewrite of a hand-made job (docs/proposals/jenkins-jobs.md, *Hand-made jobs*): the template
 * written from the inputs and a create's defaults — the chat's only repo, `jobs/<job>/Jenkinsfile`,
 * the header line — never from the hand-made fields, every check a create makes applied. The card
 * lists, by kind (jenkins-job-hand.ts), what it drops, what it changes and what it keeps.
 */
async function planRewrite(c, chatRepos, credential, mirrors) {
  const n = c.i + 1
  const { recipe, gh, url } = await repoOf(c.repoAsked, chatRepos, n)
  const { branch, header, ids } = await jenkinsfileOf(recipe, c.branchAsked, c.script, n, mirrors)
  let description = c.given
  if (!c.given && header) {
    try {
      description = checkDescription(header, `Jenkinsfile's header line (the default description)`)
    } catch (err) {
      throw new Error(`Change ${n}: ${err.message} — give description`)
    }
  }
  const fields = { url, credential, branch, script: c.script }
  Object.assign(c, { repoId: recipe.id, repoName: recipe.name, gh, branch, header, ids, listed: jobAllowed(c.job, recipe.jenkinsJobs, null), want: fields })
  c.xml = jobXml({ ...fields, description: withMarker(description) })
  const handWords = descriptionWords(c.check.description)
  const drops = capped([...c.check.differs, ...handWords])
  const changes = fieldChanges(fieldsShown(c.check.fields), fieldsShown(fields))
  // A description with nothing of its own to drop (empty, or the marker alone) is still replaced:
  // named, never shown — a hand-made description is not a safe value to put on a card.
  const current = (c.check.description ?? '').replace(/\r/g, '').trimEnd()
  if (!handWords.length && withMarker(description) !== current) changes.push('its description')
  c.lines = [
    `  It drops: ${drops.join('; ') || 'nothing set by hand'}`,
    ...(changes.length ? [`  It changes: ${changes.join('; ')}`] : []),
    keepsOf(c, c.config),
    `  Its config as it is now is saved first and can be put back (${KEEP_DAYS} days)`,
  ]
}

/**
 * A restore: the newest config a rewrite of the job saved, or the one `saved` names, put back with
 * the job's current `<properties>` and `<disabled>`. Refused when the job changed since that
 * rewrite (`after`): putting it back would drop that too. A config a delete saved is put back by
 * hand only.
 */
async function planRestore(c) {
  const n = c.i + 1
  // Only the newest copy, and only while it is the job's own: a template's fingerprint repeats,
  // so an older copy could go over an edit made between two rewrites, and a copy of a job since
  // deleted or made again (`retired`) over a job it was never saved from.
  const all = await savedFor(c.job)
  if (c.saved && !all.some((r) => r.at === c.saved)) throw new Error(`Change ${n}: ${c.job} has no config saved at ${c.saved} — the ones Outpost holds: ${all.map((r) => r.at).join(', ') || 'none'}`)
  const rec = all.find((r) => !r.retired)
  if (!rec || rec.why !== 'rewrite') throw new Error(`Change ${n}: Outpost holds no config of ${c.job} it can put back from a chat — only the newest copy a rewrite saved, while the job has not been deleted or made again since; any other the owner puts back by hand, from the saved copy`)
  if (c.saved && c.saved !== rec.at) throw new Error(`Change ${n}: only the newest saved config of ${c.job} (${rec.at}) is put back from a chat — the one saved at ${c.saved} the owner puts back by hand`)
  if (!rec.after || rec.after !== c.print) throw new Error(`Change ${n}: ${c.job} changed in Jenkins since its rewrite at ${rec.at}, so putting that config back would drop the change too — the owner puts it back by hand from the saved copy`)
  let bytes
  try {
    bytes = await fsp.readFile(savedPath(rec))
  } catch (err) {
    throw new Error(`Change ${n}: the config saved at ${rec.at} could not be read (${saveFailure(err)})`)
  }
  if (!rec.sha256 || sha256(bytes) !== rec.sha256) throw new Error(`Change ${n}: the config saved at ${rec.at} changed on disk since it was saved — the owner puts it back by hand`)
  const text = bytes.toString('utf8')
  const was = checkJob(text)
  if (!was) throw new Error(`Change ${n}: the config saved at ${rec.at} is not one Outpost can read — the owner puts it back by hand`)
  if (was.repeats.length) throw new Error(`Change ${n}: the config saved at ${rec.at} has two or more <${was.repeats[0]}> at its top: Jenkins reads the last and Outpost the first — the owner puts it back by hand`)
  Object.assign(c, { rec, savedXml: text })
  const back = capped([...was.differs, ...descriptionWords(was.description)])
  const changes = fieldChanges(fieldsShown(c.check.fields), fieldsShown(was.fields))
  c.lines = [
    `  It brings back: ${back.join('; ') || 'nothing set by hand'}`,
    ...(changes.length ? [`  It changes: ${changes.join('; ')}`] : []),
    keepsOf(c, c.config),
    "  It is a hand-made job again: an update or move of it needs a rewrite first",
  ]
}

/**
 * A move then a rename follows the lists twice, and each says the same ("renamed on hostlab's
 * Jenkins jobs"): said once.
 */
const once = (notes) => [...new Set(notes)].join('')

/** A change's name on the card and in the answer. */
function labelOf(c) {
  if (c.verb === 'move') return `${c.folder === c.to.folder ? 'Rename' : 'Move'} ${c.job} → ${c.to.job}`
  return `${c.verb[0].toUpperCase()}${c.verb.slice(1)} ${c.job}`
}

/**
 * The plan: every change checked against the catalogue, its repo's mirror (fetched now) and
 * Jenkins's index and configs before anyone is asked, so nobody is asked about one that cannot
 * be. Throws the first refusal. `chatRepos` are the chat's catalogue repos, for the default repo.
 */
async function planOf(args, chatRepos) {
  const summary = plainText(args?.summary, 'summary').replace(/\s+/g, ' ').slice(0, 300)
  if (!summary) throw new Error('Say in summary what the plan does: the person is asked with it')
  const list = Array.isArray(args?.changes) ? args.changes : []
  if (!list.length) throw new Error('changes is a list of { do, job, … } — every change of the task, asked once')
  if (list.length > MAX_CHANGES) throw new Error(`At most ${MAX_CHANGES} changes in one call — send the rest in another`)
  const credential = String((await readSettings()).integrations?.jenkins?.checkoutCredential || '')
  if (!credential) throw new Error('No checkout credential is set in Settings › Integrations › Jenkins, so Outpost makes and changes no job')
  const changes = list.map(parseChange)
  // A rewrite, and a restore, is asked alone (the owner's, 2026-12-21): a yes to fifteen changes is
  // easy to give without reading line nine, and these are the changes whose card lists losses.
  const alone = changes.find((c) => c.verb === 'rewrite' || c.verb === 'restore')
  if (alone && changes.length > 1) throw new Error(`Change ${alone.i + 1}: a ${alone.verb} is asked alone — a plan holding one holds nothing else, so the yes is to what it drops; send the other changes in another call`)
  // One change per name in a plan: a second change of the same job would be asked against what
  // Jenkins has now, not what the first leaves.
  const seen = new Set()
  for (const c of changes) {
    for (const name of [c.job, c.to?.job].filter(Boolean)) {
      if (seen.has(name.toLowerCase())) throw new Error(`Change ${c.i + 1}: ${name} is in this plan twice — one change per job in a plan`)
      seen.add(name.toLowerCase())
    }
  }

  // Read afresh, not the minute's cache: a job moved or deleted since would be put on the card
  // as it was.
  forgetJenkinsJobIndex()
  let index
  try {
    index = await jenkinsJobIndex()
  } catch (err) {
    throw new Error(`Jenkins could not be asked what is there (${err.message}), so nothing was asked or changed`)
  }
  const newFolders = new Set()
  for (const c of changes) {
    const n = c.i + 1
    if (c.verb === 'relist') {
      const e = entryOf(index, c.job)
      if (!e || e.kind === 'folder') throw new Error(`Change ${n}: Jenkins has no job ${c.job}`)
      c.moves = await waitingMove(e.name)
      continue
    }
    if (c.verb !== 'create') {
      await checkExisting(c, index, newFolders)
      continue
    }
    const taken = entryOf(index, c.job)
    if (taken) throw new Error(`Change ${n}: ${taken.name} is already ${taken.kind === 'folder' ? 'a folder' : 'a job'} in Jenkins`)
    if (c.folder) {
      const f = entryOf(index, c.folder)
      if (f && f.kind !== 'folder') throw new Error(`Change ${n}: ${f.name} is a ${f.kind === 'multibranch' ? 'multibranch job' : 'job'} in Jenkins, not a folder`)
      if (seen.has(c.folder.toLowerCase())) throw new Error(`Change ${n}: ${c.folder} is a job this plan names, not a folder`)
      c.newFolder = !f && !newFolders.has(c.folder.toLowerCase())
      if (!f) newFolders.add(c.folder.toLowerCase())
    }
  }

  const mirrors = new Map()
  for (const c of changes) {
    const n = c.i + 1
    if (c.verb === 'update') await planUpdate(c, chatRepos, credential, mirrors)
    if (c.verb === 'rewrite') await planRewrite(c, chatRepos, credential, mirrors)
    if (c.verb === 'restore') await planRestore(c)
    if (c.verb !== 'create') continue
    const { recipe, gh, url } = await repoOf(c.repoAsked, chatRepos, n)
    const { branch, header, ids } = await jenkinsfileOf(recipe, c.branchAsked, c.script, n, mirrors)
    let description = c.given
    if (!c.given && header) {
      try {
        description = checkDescription(header, `Jenkinsfile's header line (the default description)`)
      } catch (err) {
        throw new Error(`Change ${n}: ${err.message} — give description`)
      }
    }
    Object.assign(c, { repoId: recipe.id, repoName: recipe.name, gh, listed: jobAllowed(c.job, recipe.jenkinsJobs, null), url, branch, header, ids, description })
    c.xml = jobXml({ url, credential, branch, script: c.script, description: withMarker(description) })
  }

  const n = changes.length
  const one = (c) => c.description.replace(/\n/g, ' / ')
  const idsLine = (c) => {
    const ids = c.ids.length > IDS_SHOWN ? [...c.ids.slice(0, IDS_SHOWN), `and ${c.ids.length - IDS_SHOWN} more`] : c.ids
    return `  Credentials its Jenkinsfile names (a hint: a shared step can name others): ${ids.length ? ids.join(', ') : 'none'}`
  }
  const card = []
  for (const c of changes) {
    const by = c.hand ? ' (made by hand)' : ''
    if (c.verb === 'create') {
      if (c.newFolder) card.push(`New folder ${c.folder}/`)
      card.push(`Create ${c.job}: runs ${c.script} from ${c.repoName} (GitHub ${c.gh}), branch ${c.branch} — whatever is on that branch when it builds, not the file as quoted here`)
      card.push(`  It says: ${c.header || '(its Jenkinsfile opens with no header comment)'}`)
      if (c.given && c.given !== c.header) card.push(`  Its description: ${one(c)}`)
      card.push(idsLine(c))
      card.push('  Never built: no schedule, webhook or parameters until its first build, which runs it')
      card.push(c.listed ? `  Already on ${c.repoName}'s Jenkins jobs` : `  Added to ${c.repoName}'s Jenkins jobs, so a push to ${c.repoName} waits on it`)
    } else if (c.verb === 'update') {
      card.push(`Update ${c.job}: ${c.changes.join('; ')}`)
      if (c.runs) {
        card.push(`  It says: ${c.header || '(its Jenkinsfile opens with no header comment)'}`)
        card.push(idsLine(c))
      }
      if (c.repoName && c.listed === false) card.push(`  Added to ${c.repoName}'s Jenkins jobs, so a push to ${c.repoName} waits on it`)
      if (c.oldNaming) card.push(`  Taken off ${c.oldNaming}: it no longer runs ${fieldsShown(c.check.fields).repo}'s Jenkinsfile`)
      for (const name of c.oldEmptied || []) card.push(`  ${name}'s push reverts to the default: its custom push has no other step`)
    } else if (c.verb === 'rewrite') {
      card.push(`Rewrite ${c.job} (made by hand) as Outpost's job: runs ${c.script} from ${c.repoName} (GitHub ${c.gh}), branch ${c.branch}`)
      card.push(...c.lines)
      card.push(`  It says: ${c.header || '(its Jenkinsfile opens with no header comment)'}`)
      card.push(idsLine(c))
      if (!c.listed) card.push(`  Added to ${c.repoName}'s Jenkins jobs, so a push to ${c.repoName} waits on it`)
    } else if (c.verb === 'restore') {
      card.push(`Restore ${c.job} to its config saved ${c.rec.at}, before its rewrite`)
      card.push(...c.lines)
    } else if (c.verb === 'move') {
      card.push(`${labelOf(c)}: keeps ${buildsOf(c.activity)} and their numbers${c.naming ? `; renamed on ${c.naming}` : ''}`)
    } else if (c.verb === 'relist') {
      card.push(`${c.job}: ${c.moves.length ? `${movesWords(c.moves)}, by what its builds check out` : 'no change of its lists waits: nothing to do'}`)
    } else if (c.already) {
      card.push(`${labelOf(c)}${by}: already ${c.verb}d: nothing to do`)
    } else if (c.verb === 'disable') {
      card.push(`Disable ${c.job}${by}: stops its schedule and webhook; ${c.activity.builds ? `${buildsOf(c.activity)} stay` : 'it has no builds'}`)
    } else if (c.verb === 'enable') {
      card.push(`Enable ${c.job}${by}: its schedule and webhook start again; ${c.activity.builds ? `${buildsOf(c.activity)} stay` : 'it has no builds'}`)
    } else {
      const loses = c.activity.builds ? `loses ${buildsOf(c.activity)} and their logs (last ${dayOf(c.activity.last)})` : 'it has no builds to lose'
      card.push(`Delete ${c.job}${by}: ${loses}. Cannot be undone.${c.hand ? ' Its config is saved first' : ''}`)
      if (c.naming) card.push(`  Taken off ${c.naming}`)
      for (const name of c.emptied || []) card.push(`  ${name}'s push reverts to the default: its custom push has no other step`)
    }
  }
  const trusted = changes.filter((c) => c.verb !== 'relist' && c.verb !== 'move' && c.verb !== 'disable' && c.verb !== 'enable' && c.verb !== 'delete').length
  // A restore puts back what the old job ran, which may be an inline script: not a Jenkinsfile.
  if (changes[0].verb === 'restore') card.push('A job can use any credential Jenkins lets its folder use: a yes trusts the saved config with them — it may hold anything the old job did.')
  else if (trusted) card.push(TRUST_LINE(trusted))
  const creates = changes.every((c) => c.verb === 'create')
  const lists = changes.every((c) => c.verb === 'relist')
  return {
    changes,
    question:
      changes[0].verb === 'rewrite'
        ? `In Jenkins: rewrite ${changes[0].job}, made by hand, as Outpost's job; it drops what is listed. Go ahead?`
        : changes[0].verb === 'restore'
          ? `In Jenkins: put ${changes[0].job}'s config saved ${changes[0].rec.at} back; it is a hand-made job again. Go ahead?`
          : `In ${lists ? "the repos' Jenkins jobs in Settings › Repos" : 'Jenkins'}: ${summary} — ${n === 1 ? '1 change' : `${n} changes, in order`}. Go ahead?`,
    yes: n === 1 ? `${changes[0].verb} ${changes[0].job}` : `${creates ? 'make' : 'do'} all ${n}`,
    card: { kind: 'files', title: lists ? "Changes of the repos' Jenkins jobs" : n === 1 ? 'The change in Jenkins' : `${n} changes in Jenkins, in this order`, files: card },
  }
}

/**
 * Why a call was refused, for the answer: Jenkins's status and words, and for a 403 the right
 * Outpost's Jenkins user needs for it — with the right Jenkins named, when it named one, since
 * whether saving a job that names the checkout credential needs a credential right is not known.
 */
function refusal(err, needs) {
  const msg = String(err?.message || err)
  if (err?.status !== 403) return msg
  return `${msg}. Outpost's Jenkins user needs ${needs}${err.permission ? `; Jenkins names ${err.permission} as missing` : ''}`
}

/** Plans run one at a time across chats: the second is checked against Jenkins as the first left it. */
let queue = Promise.resolve()
function oneAtATime(fn) {
  const next = queue.then(fn, fn)
  queue = next.catch(() => {})
  return next
}

/**
 * Put a made job on its repo's list, so a push there waits on it (integrations-ci-jobs.md). When
 * that fails the job is in Jenkins all the same, and the answer says both.
 */
async function addToList(c) {
  const unlisted = (why) => ` — it is in Jenkins, but not on ${c.repoName}'s Jenkins jobs (${why}), so no push there waits on it until the owner adds it on the repo's page`
  try {
    const recipe = await repoById(c.repoId)
    if (!recipe) return unlisted('the repo is no longer in Settings › Repos')
    if (jobAllowed(c.job, recipe.jenkinsJobs, null)) return ''
    await saveRepo({ ...recipe, jenkinsJobs: [...(recipe.jenkinsJobs || []), c.job] })
    return `, added to ${c.repoName}'s Jenkins jobs`
  } catch (err) {
    return unlisted(String(err?.message || err))
  }
}

/** A change that stops the plan; `verdict` is what its line says: refused, or unknown. */
class Stop extends Error {
  constructor(verdict, message) {
    super(message)
    this.verdict = verdict
  }
}
const UNKNOWN = 'unknown, check Jenkins'
const KIND_WORDS = { job: 'a job', folder: 'a folder', multibranch: 'a multibranch job' }

/** What Jenkins's job list says of `name` now, read afresh: `{ there }`, `{ absent }`, `{ other }` (its kind) or `{ unread }`. */
async function settle(name, kind) {
  forgetJenkinsJobIndex()
  let entry
  try {
    entry = entryOf(await jenkinsJobIndex(), name)
  } catch (err) {
    return { unread: String(err?.message || err) }
  }
  if (!entry) return { absent: true }
  return entry.kind === kind ? { there: true } : { other: entry.kind }
}

/**
 * The waits between reads of the job list after a create that may still be going on in Jenkins
 * (no answer, a proxy's 5xx, a 200 not shown yet): 30 s in all. Read once at once, a job
 * Jenkins was still making was called not made, and the retry was refused as already there.
 * Exported for the tests, which shorten it.
 */
export const SETTLE_WAITS_MS = [2000, 4000, 8000, 16000]
const pause = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Make one item and confirm it (`jenkinsCreateItem`). Only what Jenkins's job list then shows,
 * as the kind just made, counts: a repo's custom push may start a name on its list, and a
 * name listed before its job existed would tie a job of that name made later to it. Only a 4xx is a refusal. A redirect never reached Jenkins's create (Jenkins never
 * redirects one): the list read once settles it. Anything else — no answer (a timeout, a dropped
 * connection), a proxy's 5xx (nginx's 504 while Jenkins goes on and makes the job), a 200 or
 * another 2xx — may still be being made: the list is read over 30 s (`SETTLE_WAITS_MS`), and
 * still not there is *unknown*, never "not made". Returns a note for the line; throws `Stop`.
 */
async function makeItem(folder, name, xml, kind, needs) {
  const full = folder ? `${folder}/${name}` : name
  let lost = ''
  let answered = ''
  let status = 200
  try {
    await jenkinsCreateItem(folder, name, xml)
  } catch (err) {
    if (err?.status >= 400 && err.status < 500) throw new Stop('refused', refusal(err, needs))
    if (err?.status) [answered, status] = [String(err.message), err.status]
    else lost = String(err?.message || err)
  }
  const redirected = status >= 300 && status < 400
  let now = await settle(full, kind)
  for (const ms of redirected ? [] : SETTLE_WAITS_MS) {
    if (now.there || now.other) break
    await pause(ms)
    now = await settle(full, kind)
  }
  if (now.there) return lost ? ` (Jenkins did not answer — ${lost} — but its job list shows it)` : answered ? ` (answered ${status}, not 200, but its job list shows it)` : ''
  const said = lost ? `Jenkins did not answer (${lost})` : answered || 'Jenkins answered 200'
  if (redirected && now.absent) throw new Stop('refused', `${said}, and its job list read after shows no ${full}, so it was not made`)
  const why = now.unread ? `its job list could not be read after to confirm it (${now.unread})` : now.absent ? `its job list, read for 30 s after, does not show ${full}` : `its job list shows ${full} as ${KIND_WORDS[now.other] || now.other}, not ${KIND_WORDS[kind]}`
  throw new Stop(UNKNOWN, `${said}, but ${why}${kind === 'job' ? ", so it is not put on its repo's Jenkins jobs" : ''}`)
}

/** What a stopped plan did, by verb in order: `made hostlab/, hostlab/x, disabled y`. */
function tally(done, creates) {
  if (!done.length) return creates ? 'nothing made' : 'nothing changed'
  const parts = []
  for (const [verb, what] of done) {
    const last = parts[parts.length - 1]
    if (last?.verb === verb) last.what.push(what)
    else parts.push({ verb, what: [what] })
  }
  return parts.map((p) => `${p.verb} ${p.what.join(', ')}`).join(', ')
}

/**
 * Change one job Jenkins has (`jenkinsJobPost`) and confirm it by reading Jenkins again
 * (`look`): a move, rename or delete answers with a redirect, and a redirect is not yet a
 * success — only what Jenkins then shows is (docs/proposals/jenkins-jobs.md). Only a 4xx is a
 * refusal. After a redirect Jenkins has finished, so it is read once; after anything else (no
 * answer, a proxy's 5xx, a 2xx) it may still be going on, and is read over 30 s
 * (`SETTLE_WAITS_MS`). Not shown is *unknown*, never "not done". Throws `Stop`.
 */
async function changeJob(job, action, xml, needs, look) {
  let said = ''
  let status = 0
  try {
    const r = await jenkinsJobPost(job, action, { xml })
    status = r.status
    said = `Jenkins answered ${r.status}${r.location ? ` (to ${r.location})` : ''}`
  } catch (err) {
    if (err?.status >= 400 && err.status < 500) throw new Stop('refused', refusal(err, needs))
    if (err?.status) [status, said] = [err.status, String(err.message)]
    else said = `Jenkins did not answer (${String(err?.message || err)})`
  }
  const redirected = status >= 300 && status < 400
  let now = await look()
  for (const ms of redirected ? [] : SETTLE_WAITS_MS) {
    if (now.ok) break
    await pause(ms)
    now = await look()
  }
  if (!now.ok) throw new Stop(UNKNOWN, `${said}, but ${now.why}`)
}

/** A look at the job list: `there` shown as a job and `gone` not shown. */
const listShows =
  ({ there = '', gone = '' }) =>
  async () => {
    forgetJenkinsJobIndex()
    let index
    try {
      index = await jenkinsJobIndex()
    } catch (err) {
      return { why: `its job list could not be read after to confirm it (${String(err?.message || err)})` }
    }
    const e = there && entryOf(index, there)
    if (there && (!e || e.kind !== 'job')) return { why: `its job list does not show ${there}${e ? ` as a job (it is ${KIND_WORDS[e.kind] || e.kind})` : ''}` }
    if (gone && entryOf(index, gone)) return { why: `its job list still shows ${gone}` }
    return { ok: true }
  }

/** A look at a job's config: `test` holds of it, judged (`checkJob`). */
const configShows = (job, test, what) => async () => {
  try {
    const got = await jenkinsJobConfig(job)
    const check = !got.unreadable && checkJob(got.xml)
    if (check && test(check, got.xml)) return { ok: true }
    return { why: check ? `its config read after does not show it ${what}` : `its config could not be read after to confirm it (${got.unreadable || 'not a config Outpost can read'})` }
  } catch (err) {
    return { why: `its config could not be read after to confirm it (${String(err?.message || err)})` }
  }
}

/**
 * The job as Jenkins has it now, read again under the lock — another chat's plan may have run
 * since this one was asked: `{ got, check }`, the config's bytes and its judgement. Throws `Stop`
 * when it is gone or cannot be read.
 */
async function jobNow(c) {
  forgetJenkinsJobIndex()
  let index
  try {
    index = await jenkinsJobIndex()
  } catch (err) {
    throw new Stop('refused', `Jenkins could not be asked what is there now (${String(err?.message || err)})`)
  }
  const e = entryOf(index, c.job)
  if (!e || e.kind !== 'job') throw new Stop('refused', `${c.job} is not a job in Jenkins now — changed since this plan was asked`)
  let got
  try {
    got = await jenkinsJobConfig(c.job)
  } catch (err) {
    throw new Stop('refused', `its config could not be read again (${String(err?.message || err)})`)
  }
  const check = !got.unreadable && checkJob(got.xml)
  if (!check) throw new Stop('refused', `its config could not be read again (${got.unreadable || 'not a config Outpost can read'})`)
  return { index, got, check }
}

/** An update or a move asked of a job whose config has changed since stops: the card said what it was. */
function unchangedSince(c, now) {
  if (now.check.outposts !== !c.hand || fingerprint(now.got.xml) !== c.print) throw new Stop('refused', `${c.job} changed in Jenkins since this plan was asked — ask again`)
}

/** A move or delete of a job that started building or queued since it was asked stops. */
async function notBusy(c) {
  let a
  try {
    a = await jenkinsJobActivity(c.job)
  } catch (err) {
    throw new Stop('refused', `Jenkins could not be asked about its builds (${String(err?.message || err)})`)
  }
  if (a.building || a.inQueue) throw new Stop('refused', `${c.job} is ${a.building ? 'building' : 'waiting in the queue'} now — a ${c.verb} waits until it is done`)
}

/** Why a saved copy failed, for the answer: the error's code, never its message, which names the path. */
const saveFailure = (err) => String(err?.code || 'the save failed')

/**
 * One change to a job Jenkins has, run: answers what its line says after the verb, pushes what it
 * did onto `done` and each name it left behind onto `gone`; throws `Stop`.
 */
async function runExisting(c, chat, done, gone) {
  // A change Jenkins may or may not have made still lets go of the old name on the lists: if the
  // job is gone, a later job of that name would be tied to them. Erring to less access, its level
  // too (`followLevel`), the owner adds it back if it is still there.
  const letGo = async (err, name, to = null) => {
    if (!(err instanceof Stop) || err.verdict !== UNKNOWN) return
    const note = await followInCatalogue(name, null)
    gone.push(name)
    err.message += await followLevel(name, to, false)
    if (note) err.message += `${note} all the same, as whether ${name} is still there is not known`
  }
  const follow = async (from, to) => {
    const note = `${await followInCatalogue(from, to)}${await followLevel(from, to)}`
    gone.push(from)
    if (!to) return note
    const carried = await carrySaved(from, to).catch((err) => `; its saved configs were not carried to ${to} (${saveFailure(err)})`)
    return typeof carried === 'string' ? `${note}${carried}` : note
  }
  if (c.verb === 'update') {
    const now = await jobNow(c)
    unchangedSince(c, now)
    const xml = carry(c.xml, now.got.xml, c.keep)
    // Done only when the config read back is what was posted, description and all: fields alone
    // read a description-only update sent to a sign-in page as done.
    const want = fingerprint(xml)
    await changeJob(c.job, 'config.xml', xml, `Job/Configure on ${c.job}`, configShows(c.job, (_ch, text) => fingerprint(text) === want, 'updated'))
    done.push(['updated', c.job])
    const added = c.repoName && c.listed === false ? await addToList(c) : ''
    return `updated${added}${c.oldNaming ? await followInCatalogue(c.job, null, c.oldIds) : ''}`
  }
  if (c.verb === 'relist') {
    if (!c.moves.length) return 'no change of its lists waits: nothing done'
    await answerMove({ job: c.job, move: 'yes', moves: c.moves })
    done.push(['relisted', c.job])
    return movesWords(c.moves)
  }
  if (c.already) return `already ${c.verb}d: nothing done`
  if (c.verb === 'rewrite') {
    const now = await jobNow(c)
    unchangedSince(c, now)
    const xml = carry(c.xml, now.got.xml, CARRIED)
    // Saved before anything is written, bytes as Jenkins just answered them; `after` is what the
    // rewrite leaves, so a restore can tell whether the job changed since. No copy, no rewrite.
    let saved
    try {
      saved = await saveConfig({ job: c.job, bytes: now.got.bytes, chat, why: 'rewrite', after: fingerprint(xml) })
    } catch (err) {
      throw new Stop('refused', `its config could not be saved first (${saveFailure(err)}), so nothing was written to Jenkins`)
    }
    const want = fingerprint(xml)
    try {
      await changeJob(c.job, 'config.xml', xml, `Job/Configure on ${c.job}`, configShows(c.job, (_ch, text) => fingerprint(text) === want, 'rewritten'))
    } catch (err) {
      if (err instanceof Stop) err.message += `; its config as it was is saved (${saved.at})`
      throw err
    }
    done.push(['rewrote', c.job])
    return `rewritten as Outpost's job; its config as it was is saved (${saved.at}, kept ${KEEP_DAYS} days)${c.listed ? '' : await addToList(c)}\n${c.lines.join('\n')}`
  }
  if (c.verb === 'restore') {
    const now = await jobNow(c)
    if (fingerprint(now.got.xml) !== c.rec.after) throw new Stop('refused', `${c.job} changed in Jenkins since this plan was asked — the owner puts the saved config back by hand`)
    // The saved bytes, with the job's `<properties>` and `<disabled>` as they are now: builds since
    // the rewrite keep what they set.
    const xml = carry(c.savedXml, now.got.xml, CARRIED)
    const want = fingerprint(xml)
    await changeJob(c.job, 'config.xml', xml, `Job/Configure on ${c.job}`, configShows(c.job, (_ch, text) => fingerprint(text) === want, 'put back'))
    done.push(['put back', c.job])
    return `put back as saved ${c.rec.at}: a hand-made job again\n${c.lines.join('\n')}`
  }
  if (c.verb === 'disable' || c.verb === 'enable') {
    await jobNow(c)
    const off = c.verb === 'disable'
    await changeJob(c.job, c.verb, undefined, `Job/Configure on ${c.job}`, configShows(c.job, (ch) => ch.disabled === off, `${c.verb}d`))
    done.push([`${c.verb}d`, c.job])
    return `${c.verb}d`
  }
  if (c.verb === 'delete') {
    const now = await jobNow(c)
    await notBusy(c)
    let saved = null
    if (!now.check.outposts) {
      // Saved before anything is written: a delete drops what was set by hand on the job's page as
      // silently as a rewrite would, and the only way back is this copy. No copy, no delete.
      try {
        saved = await saveConfig({ job: c.job, bytes: now.got.bytes, chat, why: 'delete' })
      } catch (err) {
        throw new Stop('refused', `its config could not be saved first (${saveFailure(err)}), so nothing was written to Jenkins`)
      }
    }
    try {
      // Again, right before the post: a build may have started while the config was saved.
      await notBusy(c)
      await changeJob(c.job, 'doDelete', undefined, `Job/Delete on ${c.job}`, listShows({ gone: c.job }))
    } catch (err) {
      await letGo(err, c.job)
      if (err instanceof Stop && err.verdict === UNKNOWN) await retireSaved(c.job).catch(() => {})
      if (saved && err instanceof Stop) err.message += `; its config was saved before (${saved.at})`
      throw err
    }
    // Its copies are of a job that is gone: a job made later under the name is not theirs.
    await retireSaved(c.job).catch(() => {})
    done.push(['deleted', c.job])
    const note = await follow(c.job, null)
    return `deleted${saved ? `; its config was saved first (${saved.at}, kept ${KEEP_DAYS} days)` : ''}${note}`
  }
  // A move: to another folder, then to another name, each confirmed by the job list.
  const now = await jobNow(c)
  unchangedSince(c, now)
  await notBusy(c)
  const taken = entryOf(now.index, c.to.job)
  if (taken) throw new Stop('refused', `${taken.name} is in Jenkins now — made since this plan was asked`)
  let at = c.job
  const notes = []
  try {
    if (c.folder !== c.to.folder) {
      const mid = c.to.folder ? `${c.to.folder}/${c.name}` : c.name
      // Jenkins checks Job/Move for a folder move, and its 403 names
      // hudson.model.Item.Move; any other right Jenkins names is said after it (`refusal`).
      const needs = `Job/Move on ${at}${c.to.folder ? `, and on ${c.to.folder}` : ''}`
      await changeJob(at, `move/move?destination=/${c.to.folder}`, undefined, needs, listShows({ there: mid, gone: at })).catch(async (err) => {
        await letGo(err, at, mid)
        throw err
      })
      done.push(['moved', `${at} → ${mid}`])
      notes.push(await follow(at, mid))
      at = mid
    }
    if (c.name !== c.to.name) {
      if (at !== c.job) await notBusy({ ...c, job: at, verb: 'rename' })
      await changeJob(at, `confirmRename?newName=${encodeURIComponent(c.to.name)}`, undefined, `Job/Configure on ${at}`, listShows({ there: c.to.job, gone: at })).catch(async (err) => {
        await letGo(err, at, c.to.job)
        throw err
      })
      done.push(['renamed', `${at} → ${c.to.job}`])
      notes.push(await follow(at, c.to.job))
      at = c.to.job
    }
  } catch (err) {
    if (at !== c.job && err instanceof Stop) {
      const where = err.verdict === UNKNOWN ? `the job is ${at}, or ${c.to.job} if the rename went through` : `the job is ${at} now`
      err.message = `moved to ${at}, then the rename: ${err.message} — ${where}${once(notes)}`
    }
    throw err
  }
  return `${c.folder !== c.to.folder ? 'moved' : 'renamed'}, keeping its builds${once(notes)}`
}

/**
 * The plan, run: under the one-at-a-time lock, Jenkins's index read afresh, each change checked
 * again against it (another chat's plan may have run since this one was asked), a new folder made
 * before the first job in it, and the first refusal or unknown stopping the rest. The answer says
 * what was done and how many were not tried, and each name a move or delete left that a repo's
 * own file or Settings still says. `chat` is whose plan it is, for a saved config's record.
 */
async function runPlan(plan, chat) {
  return oneAtATime(async () => {
    const n = plan.changes.length
    forgetJenkinsJobIndex()
    let index
    try {
      index = await jenkinsJobIndex()
    } catch (err) {
      return `Nothing was changed: Jenkins could not be asked what is there now (${err.message}).`
    }
    const creates = plan.changes.every((c) => c.verb === 'create')
    const made = new Set()
    const out = []
    const done = []
    const gone = []
    const end = async (head) => {
      const jobs = done.some(([verb, what]) => verb === 'made' && !what.endsWith('/'))
      const still = []
      for (const old of new Set(gone)) {
        const lines = await stillNaming(old).catch(() => [])
        if (lines.length) still.push(`Still saying ${old}, which Outpost does not rewrite: ${lines.join('; ')}.`)
      }
      return `${head}\n${out.join('\n')}${jobs ? `\n\n${INERT}` : ''}${still.length ? `\n\n${still.join('\n')}` : ''}`
    }
    try {
      for (const c of plan.changes) {
        let step = `${c.i + 1}. ${labelOf(c)}`
        try {
          if (c.verb !== 'create') {
            out.push(`${step}: ${await runExisting(c, chat, done, gone)}`)
            continue
          }
          if (c.folder && !made.has(c.folder.toLowerCase())) {
            const f = entryOf(index, c.folder)
            if (f && f.kind !== 'folder') throw new Stop('refused', `${f.name} is a job in Jenkins now, not a folder`)
            if (!f) {
              step = `${c.i + 1}. New folder ${c.folder}/`
              const note = await makeItem('', c.folder, folderXml(), 'folder', 'Job/Create on Jenkins itself to make a folder')
              done.push(['made', `${c.folder}/`])
              out.push(`${step}: made${note}`)
              step = `${c.i + 1}. Create ${c.job}`
            }
            made.add(c.folder.toLowerCase())
          }
          if (entryOf(index, c.job)) throw new Stop('refused', `${c.job} is in Jenkins now — made since this plan was asked`)
          const note = await makeItem(c.folder, c.name, c.xml, 'job', `Job/Create ${c.folder ? `in ${c.folder}` : 'on Jenkins itself'}`)
          // Copies saved of an earlier job of this name are not this one's (jenkins-configs.ts).
          await retireSaved(c.job).catch(() => {})
          done.push(['made', c.job])
          // Nor is the level of one deleted in Jenkins by hand.
          const level = await followLevel(c.job, null)
          out.push(`${step}: made${note}${await addToList(c)}${level}`)
        } catch (err) {
          const left = n - c.i - 1
          out.push(`${step}: ${err instanceof Stop ? err.verdict : 'refused'} — ${String(err?.message || err)}`)
          return await end(`Stopped at change ${c.i + 1} of ${n}: ${tally(done, creates)}${left ? `, ${left} not tried` : ''}.`)
        }
      }
      return await end(`${n === 1 ? 'Done' : `All ${n} done`}.`)
    } finally {
      forgetJenkinsJobIndex()
      // What the jobs' files say of their levels now, and the owner told of one that waits. The
      // hourly pass reads them again, so a failure here says nothing.
      if (done.length) await jenkinsJobIndex().then((now) => refreshLevels(now, plan.changes.map((c) => c.to?.job || c.job))).catch((err) => console.warn(`[outpost] the levels of the changed jobs were not read: ${err?.message || err}`))
    }
  })
}

export const JENKINS_JOBS = ['jenkins_job_change']

const CHANGE_SCHEMA = {
  type: 'object',
  properties: {
    do: { type: 'string', enum: ['create', 'update', 'move', 'disable', 'enable', 'delete', 'relist', 'restore'] },
    job: { type: 'string', description: '<job> or <folder>/<job>' },
    to: { type: 'string', description: 'move: new name' },
    repo: { type: 'string' },
    branch: { type: 'string' },
    script: { type: 'string', description: 'jobs/<name>/Jenkinsfile' },
    description: { type: 'string', description: '1-3 lines, no < > &' },
    rewrite: { type: 'string', description: '= job, only if the person named this job in this chat' },
    saved: { type: 'string', description: 'restore: time saved; default newest' },
  },
  required: ['do', 'job'],
}

export const JENKINS_JOB_TOOLS = {
  jenkins_job_change: {
    description:
      "Make and change Jenkins jobs; put every change of a task in one call (asked once). create: Pipeline from SCM running a pushed jobs/<job>/Jenkinsfile from a catalogue repo on GitHub (default the chat's only repo; base branch only); makes a missing folder; description defaults to the Jenkinsfile's header line; never builds until jenkins_build. update: fields not given kept; a hand-made job needs rewrite, alone in its call (its config saved first); restore puts it back, alone. move: rename and/or regroup, keeping builds. disable, enable. delete: loses builds. relist: yes to the waiting change of whose Jenkins jobs it is on.",
    inputSchema: {
      type: 'object',
      properties: { summary: { type: 'string' }, changes: { type: 'array', items: CHANGE_SCHEMA, minItems: 1, maxItems: MAX_CHANGES } },
      required: ['summary', 'changes'],
    },
    /**
     * What `mayChangeJobs` (mcp/index.mjs) asks with: the changes, checked, and the question
     * and card. Throws first whatever would stop the plan.
     */
    plan: (args, _grant, { repos = [] } = {}) => planOf(args, repos),
    /** The plan the person said yes to, run in order (`runPlan`). */
    run: async (_args, grant, { plan } = {}) => {
      if (!plan) throw new Error('A Jenkins job change runs only from a plan the person said yes to')
      return runPlan(plan, grant?.workspaceId || '')
    },
  },
}
