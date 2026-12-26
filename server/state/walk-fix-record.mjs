/**
 * The server's own record of the issues it filed for a failed walk test (docs/modules/lane.md, *The
 * walk-fix issue*): what makes an issue a walk-fix, never a label. It lives in the data dir, which
 * no container mounts. Two things are decided by it: whether the server's own `agent:ready` counts
 * (integrations.mjs), and that a build of the issue changes the docs alone (lane-build.mjs).
 *
 * Kept apart from walk-fix.mjs, which files and follows them, so that the GitHub calls can read it
 * without importing the lane.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJsonFile } from '../lib/fsutil.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = process.env.OUTPOST_DATA || path.join(here, '..', '..', 'data')
const STATE_FILE = path.join(DATA_DIR, 'walk-fixes.json')

let state = null
let saving = Promise.resolve()

/**
 * `{ fixes, stops }`, to be changed in place and then saved. A file that will not parse is set aside
 * and its issues are ordinary ones from then on, which need the owner's label; one that cannot be
 * read throws, and whoever asked holds.
 */
export async function loadFixes() {
  if (state) return state
  const raw = await readJsonFile(STATE_FILE, { aside: true })
  const list = (v) => (Array.isArray(v) ? v : [])
  state ||= { fixes: list(raw?.fixes), stops: list(raw?.stops) }
  return state
}

/** On disk before it answers, one write at a time: the walks and the lane both keep things here. */
export function saveFixes() {
  const text = JSON.stringify({ version: 1, ...state }, null, 2) + '\n'
  saving = saving.catch(() => {}).then(async () => {
    await fsp.mkdir(DATA_DIR, { recursive: true })
    await fsp.writeFile(`${STATE_FILE}.tmp`, text)
    await fsp.rename(`${STATE_FILE}.tmp`, STATE_FILE)
  })
  return saving
}

/** The record of issue `number` on `repo`, `owner/name` in any case, or null. Ended ones too: a build of one reopened is held to the docs all the same. */
export async function walkFixAt(repo, number) {
  const { fixes } = await loadFixes()
  return fixes.find((f) => f.repo.toLowerCase() === repo.toLowerCase() && f.number === Number(number)) || null
}

/** Whether an issue, open and in the record, still reads exactly as the server wrote it. GitHub may answer with its own line ends. */
export const asWritten = (fix, { title, body }) => Boolean(fix && !fix.ended && fix.title && title === fix.title && String(body || '').replace(/\r\n/g, '\n') === fix.body)

/** Everything held in memory dropped, as a restart does (tests). */
export function forgetFixes() {
  state = null
}
