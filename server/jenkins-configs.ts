/**
 * Saved Jenkins configs (integrations-ci-jobs-hand.md, *Saved configs*): a hand-made job's
 * `config.xml`, saved as Jenkins answered it before Outpost rewrites or deletes the job, so it
 * can be put back. `jenkins-configs/<job's full name>/<UTC time>.xml` in the data dir, the folders
 * 0700 and each file 0600, written under a temporary name and renamed; `jenkins-configs.json`
 * beside it records per job `{ at, chat, why, file, after }`. Kept `KEEP_DAYS`, pruned at each
 * save and when Outpost starts.
 *
 * **Never answered to a chat, whole or in part**: a saved config may hold an inline script, a
 * token or an address with a password in it. What a chat hears is the job and the time. Nothing
 * here is indexed (search/index.mjs reads transcripts and docs), and export carries the
 * catalogue, settings and routines only (setup.md).
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = process.env.OUTPOST_DATA || path.join(here, '..', 'data')
/** Where saved configs are, and their records. */
export const CONFIGS_DIR = path.join(DATA_DIR, 'jenkins-configs')
const RECORDS = path.join(DATA_DIR, 'jenkins-configs.json')

/**
 * How long a saved config is kept: the owner's (2026-12-21). Long enough for a monthly job's
 * next two runs to show what a rewrite lost; a secret copied out of Jenkins should not outlive
 * its use.
 */
export const KEEP_DAYS = 90
const KEEP_MS = KEEP_DAYS * 24 * 60 * 60 * 1000

export type Saved = {
  /** When, in UTC to the second: what a chat names it by. */
  at: string
  /** The chat whose change saved it. */
  chat: string
  why: 'rewrite' | 'delete'
  /** Its path under `CONFIGS_DIR`. */
  file: string
  /** The fingerprint of what a rewrite left (jenkins-job-xml.ts `fingerprint`); '' after a delete. */
  after: string
  /** The file's sha256 as written: a restore refuses one that changed on disk since. */
  sha256: string
  /**
   * Set once the job was deleted, made again, or another moved onto its name: the copy is of a job
   * that is no longer this one, kept until pruned for the owner, never restored from a chat.
   */
  retired?: boolean
}
type Records = { version: 1; jobs: Record<string, Saved[]> }

async function readRecords(): Promise<Records> {
  let text
  try {
    text = await fsp.readFile(RECORDS, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, jobs: {} }
    throw err
  }
  // A records file that does not parse is refused, not replaced: the next save would forget
  // every saved config, and with it the way back for each.
  const raw = JSON.parse(text)
  const jobs: Record<string, Saved[]> = {}
  for (const [job, list] of Object.entries(raw?.jobs && typeof raw.jobs === 'object' ? raw.jobs : {})) {
    if (Array.isArray(list)) jobs[job] = list.filter((r) => r && typeof r.at === 'string' && typeof r.file === 'string')
  }
  return { version: 1, jobs }
}

/** A file written 0600 under a temporary name beside it, then renamed: a reader never sees half of one. */
async function writeAtomic(file: string, data: string | Uint8Array): Promise<void> {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`)
  await fsp.rm(tmp, { force: true })
  const fh = await fsp.open(tmp, 'wx', 0o600)
  try {
    await fh.writeFile(data)
    await fh.sync()
  } finally {
    await fh.close()
  }
  try {
    await fsp.chmod(tmp, 0o600)
    await fsp.rename(tmp, file)
  } catch (err) {
    await fsp.rm(tmp, { force: true })
    throw err
  }
}

async function writeRecords(r: Records): Promise<void> {
  await fsp.mkdir(DATA_DIR, { recursive: true })
  for (const [job, list] of Object.entries(r.jobs)) if (!list.length) delete r.jobs[job]
  await writeAtomic(RECORDS, JSON.stringify(r, null, 2) + '\n')
}

/** `CONFIGS_DIR` and the folders under it for `job`, each 0700 however the umask or an older run left it. */
async function dirFor(job: string): Promise<string> {
  let dir = CONFIGS_DIR
  await fsp.mkdir(DATA_DIR, { recursive: true })
  for (const part of ['', ...job.split('/')]) {
    if (part) dir = path.join(dir, part)
    await fsp.mkdir(dir, { mode: 0o700 }).catch((err) => {
      if (err.code !== 'EEXIST') throw err
    })
    await fsp.chmod(dir, 0o700)
  }
  return dir
}

/** UTC to the second, as a chat names a saved copy: `2026-12-21T15:30:12Z`. */
export const savedTime = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z')

/**
 * Save `bytes`, unchanged, as `job`'s config now, and record it. Pruned first. Throws when either
 * the file or its record cannot be written, leaving neither: the caller then writes nothing to
 * Jenkins. `job` is a full name Outpost's rule took (jenkins-jobs.mjs `jobName`), so its parts
 * are plain path segments.
 */
export async function saveConfig({ job, bytes, chat, why, after = '' }: { job: string; bytes: Uint8Array; chat: string; why: Saved['why']; after?: string }, now = Date.now()): Promise<Saved> {
  if (!job.split('/').every((p) => /^[a-z0-9-]{1,63}$/.test(p))) throw new Error('not a job name Outpost saves under')
  await pruneSaved(now).catch(() => {
    /* a prune that fails is tried again at the next save and the next start; the save goes on */
  })
  const dir = await dirFor(job)
  const at = savedTime(now)
  let name = `${at}.xml`
  for (let k = 2; fs.existsSync(path.join(dir, name)); k++) name = `${at}-${k}.xml`
  const file = path.join(dir, name)
  await writeAtomic(file, bytes)
  try {
    const r = await readRecords()
    const rec: Saved = { at, chat: String(chat || ''), why, file: path.relative(CONFIGS_DIR, file), after, sha256: sha256(bytes) }
    r.jobs[job] = [...(r.jobs[job] || []), rec]
    await writeRecords(r)
    return rec
  } catch (err) {
    await fsp.rm(file, { force: true })
    throw err
  }
}

/** The saved configs of `job`, newest first. */
export async function savedFor(job: string): Promise<Saved[]> {
  const r = await readRecords()
  return [...(r.jobs[job] || [])].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
}

/** A file's sha256, hex. */
export const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex')

/**
 * The job was deleted or made again: its copies are retired — kept until pruned, for the owner to
 * put back by hand, never restored from a chat onto a job that is not the one they were saved
 * from (a template's fingerprint repeats, so `after` alone cannot tell them apart).
 */
export async function retireSaved(job: string): Promise<void> {
  const r = await readRecords()
  const list = r.jobs[job]
  if (!list?.some((rec) => !rec.retired)) return
  for (const rec of list) rec.retired = true
  await writeRecords(r)
}

/** Where a record's file is, for a restore to read (never for an answer). */
export const savedPath = (rec: Saved): string => path.join(CONFIGS_DIR, rec.file)

/**
 * A job was moved or renamed: its records, and their files, follow it to `to`, so the way back
 * is found under the name the job has now. Answers how many went.
 */
export async function carrySaved(from: string, to: string): Promise<number> {
  if (from === to) return 0
  // What was saved of another job once named `to` is not this one's to restore.
  await retireSaved(to)
  const r = await readRecords()
  const list = r.jobs[from]
  if (!list?.length) return 0
  const dir = await dirFor(to)
  for (const rec of list) {
    let name = path.basename(rec.file)
    for (let k = 2; fs.existsSync(path.join(dir, name)); k++) name = `${path.basename(rec.file, '.xml')}-${k}.xml`
    try {
      await fsp.rename(path.join(CONFIGS_DIR, rec.file), path.join(dir, name))
      rec.file = path.relative(CONFIGS_DIR, path.join(dir, name))
    } catch (err) {
      // A file already gone (pruned, or removed by hand) leaves its record pointing nowhere; the
      // next prune drops it with its age. Anything else is said.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  r.jobs[to] = [...(r.jobs[to] || []), ...list]
  delete r.jobs[from]
  await writeRecords(r)
  await removeEmpty(path.join(CONFIGS_DIR, ...from.split('/')))
  return list.length
}

/** A job's folder, and a Jenkins folder's above it, once nothing is left in them. */
async function removeEmpty(dir: string): Promise<void> {
  for (let d = dir; d.startsWith(CONFIGS_DIR + path.sep); d = path.dirname(d)) {
    try {
      await fsp.rmdir(d)
    } catch {
      return // not empty, or gone: either way nothing more to tidy
    }
  }
}

/** Every file under `dir`, with its path. */
async function filesUnder(dir: string): Promise<string[]> {
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: string[] = []
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...(await filesUnder(p)))
    else out.push(p)
  }
  return out
}

/**
 * Drop every saved config older than `KEEP_DAYS`, its record with it; and any file no record
 * names that is as old (a save whose record failed and whose cleanup did too, or a temporary
 * file a crash left). Run at each save and when Outpost starts (serve.mjs).
 */
export async function pruneSaved(now = Date.now()): Promise<number> {
  const cut = now - KEEP_MS
  const r = await readRecords()
  let dropped = 0
  const named = new Set<string>()
  for (const [job, list] of Object.entries(r.jobs)) {
    const keep: Saved[] = []
    for (const rec of list) {
      if (Date.parse(rec.at) < cut) {
        await fsp.rm(path.join(CONFIGS_DIR, rec.file), { force: true })
        dropped++
      } else {
        keep.push(rec)
        named.add(path.join(CONFIGS_DIR, rec.file))
      }
    }
    r.jobs[job] = keep
  }
  if (dropped) await writeRecords(r)
  for (const file of await filesUnder(CONFIGS_DIR)) {
    if (named.has(file)) continue
    const stat = await fsp.stat(file).catch(() => null)
    if (stat && stat.mtimeMs < cut) {
      await fsp.rm(file, { force: true })
      dropped++
    }
  }
  await removeEmptyUnder(CONFIGS_DIR)
  return dropped
}

/** Every empty folder under `dir`, bottom up; `dir` itself stays. Answers whether `dir` is empty. */
async function removeEmptyUnder(dir: string, top = true): Promise<boolean> {
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return false
  }
  let empty = true
  for (const e of entries) if (!e.isDirectory() || !(await removeEmptyUnder(path.join(dir, e.name), false))) empty = false
  if (empty && !top) await fsp.rmdir(dir).catch(() => {
    /* filled again meanwhile: it stays */
  })
  return empty
}
