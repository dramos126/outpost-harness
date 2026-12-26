/**
 * The workspace store (workspaces-data.md, *Clones*): whether the folder every chat's workspace
 * lives in can clone a file — a copy that shares the original's blocks until one of them is
 * written — and, where the person made a store for that (deploy/make-store.sh), whether it is
 * mounted right now.
 *
 * Cloning is found by trying it, never by the filesystem's name: XFS made without reflink, ZFS
 * with block cloning off and a home folder on NFS all carry a name that says otherwise. Where it
 * works, a write dataset is one base per dataset beside the workspaces (`.bases/`) and a clone
 * per chat; where it does not, a full copy per chat, as before.
 *
 * A store the person made says so in `~/.outpost/store.json`, machine-local and never in the
 * shipped unit, and carries a marker file at its root. Expected but without its marker is a
 * store that did not mount: the folder underneath is empty, and read as the workspaces it would
 * have every session record forgotten, every checkout's entry swept and every chat look deleted.
 * So nothing that reads the workspaces folder as the truth runs then (`storeReady`).
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Written by deploy/make-store.sh: `{ image, mount, createdAt }`. */
export const STORE_FILE = process.env.OUTPOST_STORE_FILE || path.join(os.homedir(), '.outpost', 'store.json')
/** At the root of a store the person made, so its absence says the store is not mounted. */
export const STORE_MARKER = '.outpost-store'
/** Beside the workspaces, on the same filesystem, so a clone of one is a clone and not a copy. */
export const BASES = '.bases'

async function readStoreFile() {
  try {
    const s = JSON.parse(await fsp.readFile(STORE_FILE, 'utf8'))
    return s && typeof s === 'object' ? s : null
  } catch {
    return null
  }
}

const probes = new Map()

/**
 * Whether `dir` clones: a small file copied with `cp --reflink=always`, which refuses rather
 * than falling back. Asked once per folder per process; a failure to even write the probe is
 * "no", which leaves a full copy per chat, as before.
 */
export function canClone(dir) {
  if (!probes.has(dir)) {
    probes.set(
      dir,
      (async () => {
        const probe = path.join(dir, `.clone-probe-${randomBytes(4).toString('hex')}`)
        try {
          await fsp.mkdir(dir, { recursive: true })
          await fsp.writeFile(probe, randomBytes(64 * 1024))
          await execFileAsync('cp', ['--reflink=always', probe, `${probe}.b`], { timeout: 10000 })
          return true
        } catch {
          return false
        } finally {
          await fsp.rm(probe, { force: true })
          await fsp.rm(`${probe}.b`, { force: true })
        }
      })()
    )
  }
  return probes.get(dir)
}

/**
 * `{ ready, why, expected, image, mode }` for the workspaces folder. `mode` is `clone` or
 * `copy`; `ready` is false only for a store that was made for this folder and is not mounted,
 * `why` saying so.
 */
export async function storeState(dir) {
  // Only for the folder it was made for: a scratch server or a test on another folder would
  // otherwise read this machine's store as one that failed to mount, and refuse everything.
  const file = await readStoreFile()
  const made = file && typeof file.mount === 'string' && path.resolve(file.mount) === path.resolve(dir) ? file : null
  if (made) {
    const marked = await fsp.stat(path.join(dir, STORE_MARKER)).then(
      () => true,
      () => false
    )
    if (!marked) return { ready: false, expected: true, image: String(made.image || ''), mode: 'copy', why: `The workspace store is not mounted at ${dir} (store.json says one was made; its marker is missing). Mount it, then restart Outpost.` }
  }
  return { ready: true, expected: Boolean(made), image: String(made?.image || ''), mode: (await canClone(dir)) ? 'clone' : 'copy', why: '' }
}

/** Throws the reason when the store is not mounted; the callers are the ones that would read its absence as an empty store. */
export async function storeReady(dir) {
  const s = await storeState(dir)
  if (!s.ready) throw new Error(s.why)
  return s
}

/** `{ totalBytes, usedBytes, freeBytes }` of the filesystem `dir` is on, or null. */
export async function filesystemOf(dir) {
  try {
    const s = await fsp.statfs(dir)
    return { totalBytes: s.blocks * s.bsize, usedBytes: (s.blocks - s.bfree) * s.bsize, freeBytes: s.bavail * s.bsize }
  } catch {
    return null
  }
}

/** Beside a write dataset's seed when its copy is a clone of the base (datasets.mjs `cloneIn`). */
export const clonedMarker = (name) => `.cloned-${name}`

/**
 * The bytes in a workspace's cloned write datasets that are still the base's: every file whose
 * size and time still match its seed entry, in a dataset marked cloned (`clonedMarker`). `du`
 * counts each clone at full size, so a workspace's own use is its `du` less this. An estimate:
 * a file rewritten in place shares what it did not change, and one the base has since replaced
 * is the clone's alone. Both err toward counting a workspace as smaller than it is, which the
 * budget meets by deleting one more, never one too few.
 */
export async function sharedBytes(workspaceDir) {
  let shared = 0
  const data = path.join(workspaceDir, 'data')
  for (const repo of await fsp.readdir(data).catch(() => [])) {
    for (const name of await fsp.readdir(path.join(data, repo)).catch(() => [])) {
      const m = name.match(/^\.seed-(.+)\.json$/)
      if (!m) continue
      if (!(await fsp.stat(path.join(data, repo, clonedMarker(m[1]))).catch(() => null))) continue
      let seed
      try {
        seed = JSON.parse(await fsp.readFile(path.join(data, repo, name), 'utf8'))
      } catch {
        continue
      }
      if (typeof seed?.files !== 'object' || !seed.files) continue
      const root = path.join(data, repo, m[1])
      for (const [p, was] of Object.entries(seed.files)) {
        const s = await fsp.lstat(path.join(root, p)).catch(() => null)
        if (s?.isFile() && s.size === was.size && Math.abs(s.mtimeMs - listedMs(was.mtime)) < 2000) shared += s.size
      }
    }
  }
  return shared
}

/** A listing's `YYYY/MM/DD HH:MM:SS`, this machine's zone, as ms (datasets.mjs reads it the same way). */
function listedMs(mtime) {
  const m = String(mtime).match(/^(\d{4})\/(\d\d)\/(\d\d) (\d\d):(\d\d):(\d\d)$/)
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : NaN
}
