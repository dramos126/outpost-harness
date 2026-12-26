/**
 * What each Home Assistant write replaced, so "undo that" puts it back without restoring a
 * Home Assistant backup — which would take every other change since with it.
 *
 * One file in the data dir, `homeassistant-versions.json`: `{ "<kind>:<id>": [entry, …] }`,
 * oldest first, `KEEP` an item. An entry is `{ at, chat, config, meta?, after? }`; `config: null`
 * says the item did not exist before, so undoing that write deletes it. `ha_organize` keeps its
 * own under `organize:<chat>`: `config` is `{ undo, made }`, each change's fields as they were
 * and the rooms, floors and labels it made — or, for a delete, `{ deleted, gone }`: the rooms
 * deleted, which undo makes again, and the lines of what went for good, which it cannot.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJsonFile } from '../lib/fsutil.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const file = () => path.join(process.env.OUTPOST_DATA || path.join(here, '..', '..', 'data'), 'homeassistant-versions.json')

/**
 * Versions kept an item. Undo goes back one write at a time; five is a chat's back-and-forth
 * on one automation, and a dashboard's config can be tens of KB, so not unlimited.
 */
export const KEEP = 5

/** Writes one after another, so two chats saving at once cannot drop each other's entry. */
let chain = Promise.resolve()
const serial = (fn) => {
  const run = chain.then(fn, fn)
  chain = run.catch(() => {})
  return run
}

async function load() {
  // No catch: a file that cannot be read stops the write rather than being saved over empty.
  const data = await readJsonFile(file(), { aside: true })
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
}

async function save(data) {
  const f = file()
  await fsp.mkdir(path.dirname(f), { recursive: true })
  const tmp = `${f}.${process.pid}.tmp`
  await fsp.writeFile(tmp, JSON.stringify(data), { mode: 0o600 })
  await fsp.rename(tmp, f)
}

/**
 * Keep what a write is about to replace. `after` is the fingerprint of what the write leaves,
 * so an undo can tell the item was changed in Home Assistant since and refuse (tools.mjs).
 * Answers the entry's `at`, which `reviseVersion` finds it by.
 */
export const keepVersion = (kind, id, config, { chat = '', meta = null, after = '' } = {}) =>
  serial(async () => {
    const data = await load()
    const key = `${kind}:${id}`
    const at = Date.now()
    const list = [...(data[key] || []), { at, chat, config: config ?? null, ...(meta ? { meta } : {}), ...(after ? { after } : {}) }]
    data[key] = list.slice(-KEEP)
    await save(data)
    return at
  })

/** The newest kept version of an item, taken off the list; null when none is kept. */
export const takeVersion = (kind, id) =>
  serial(async () => {
    const data = await load()
    const key = `${kind}:${id}`
    const list = data[key] || []
    const last = list.pop() || null
    if (list.length) data[key] = list
    else delete data[key]
    if (last) await save(data)
    return last
  })

/**
 * Amend the version a write kept — found by its `at` and chat, not as the newest, since another
 * chat's write to the same item may have kept one since: a helper's `after` once Home Assistant
 * has said what it saved, which can differ from what was sent (tools.mjs, `helperRun`).
 */
export const reviseVersion = (kind, id, { at, chat = '' }, patch) =>
  serial(async () => {
    const data = await load()
    const entry = (data[`${kind}:${id}`] || []).find((v) => v.at === at && v.chat === chat)
    if (!entry) return
    Object.assign(entry, patch)
    await save(data)
  })

/** Drop the version a write kept, found as `reviseVersion` finds it: the write turned out to change nothing. */
export const dropVersion = (kind, id, { at, chat = '' }) =>
  serial(async () => {
    const data = await load()
    const key = `${kind}:${id}`
    const list = (data[key] || []).filter((v) => !(v.at === at && v.chat === chat))
    if (list.length === (data[key] || []).length) return
    if (list.length) data[key] = list
    else delete data[key]
    await save(data)
  })

/** The newest kept version without taking it: what an undo's question names. */
export const peekVersion = async (kind, id) => ((await load())[`${kind}:${id}`] || []).at(-1) || null
