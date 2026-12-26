/**
 * The person's own memory, kept by Outpost and shared by every chat (integrations.md, *The
 * person's memory*): a profile every session is given at its start, and notes by topic that a
 * session loads only when the talk turns to one.
 *
 * Claude Code's auto-memory is keyed per repo, so a chat with no repo
 * kept its notes in a folder of its own that no later chat read. This store is
 * the person's, not a repo's: one folder, read by every chat through Outpost's tools.
 *
 *   profile.md         the profile: plain text, given to every session at launch. Absent, the
 *                      default (`DEFAULT_PROFILE`, the reply rule) stands; present and empty,
 *                      the person chose none.
 *   topics/<name>.md   a topic: a few lines of front matter (description, when, by whom), then
 *                      the notes.
 *
 * Every write is whole-file and atomic (a temp file renamed in), and a save names the version
 * it started from (`base`): one made from an older version is refused, so two chats that both
 * loaded a topic cannot overwrite each other's change.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { CONFIG_DIR } from '../workspaces/catalogue.mjs'
import { REPLY_RULE } from '../launchers/reply.mjs'

export const MEMORY_DIR = process.env.OUTPOST_MEMORY || path.join(CONFIG_DIR, 'memory')
const PROFILE_FILE = path.join(MEMORY_DIR, 'profile.md')
const TOPICS_DIR = path.join(MEMORY_DIR, 'topics')

/** The profile with none saved: the owner's standing ask for short, plain replies (launchers.md). */
export const DEFAULT_PROFILE = REPLY_RULE
/**
 * Characters. Every request of every chat carries the profile, so it is held to about a
 * thousand tokens; what matters only now and then is a topic.
 */
export const PROFILE_MAX = 4000
/** Characters. A topic loaded is read back on every later request of its chat. */
export const TOPIC_MAX = 24000
/** Characters of a topic's one-line description, which every chat with the memory tools carries. */
export const DESCRIPTION_MAX = 140
/** Topics named in the standing list; more are still loadable by name. */
export const TOPICS_LISTED = 40
/** The name the profile goes by in `memory_load` and `memory_save`. */
export const PROFILE_TOPIC = 'profile'

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/

/** A topic name as typed, made a file name: lowercase, letters, digits and dashes. '' if nothing is left. */
export function topicName(raw) {
  const name = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return NAME_RE.test(name) ? name : ''
}

/** A version: what a load hands out and a save names as its base. */
const versionOf = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12)

const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim()

/** `---` front matter of `key: value` lines, then the body. A file without it is all body. */
function parseTopic(raw) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(raw)
  if (!m) return { meta: {}, body: raw }
  const meta = {}
  for (const line of m[1].split('\n')) {
    const kv = /^([a-z]+):\s*(.*)$/.exec(line)
    if (kv) meta[kv[1]] = kv[2].trim()
  }
  return { meta, body: raw.slice(m[0].length) }
}

const formatTopic = ({ description, updated, by, body }) =>
  `---\ndescription: ${oneLine(description)}\nupdated: ${updated}\nby: ${oneLine(by)}\n---\n${body.endsWith('\n') || !body ? body : `${body}\n`}`

async function writeAtomic(file, text) {
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await fsp.writeFile(tmp, text, { mode: 0o600 })
  await fsp.rename(tmp, file)
}

async function readOrNull(file) {
  try {
    return await fsp.readFile(file, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
}

/**
 * One write at a time per file. Two chats saving the same topic at once would otherwise both
 * pass the base check before either wrote, and the second would overwrite the first.
 */
const queues = new Map()
function inTurn(key, fn) {
  const prev = queues.get(key) || Promise.resolve()
  const next = prev.then(fn, fn)
  const settled = next.catch(() => {})
  queues.set(key, settled)
  settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key)
  })
  return next
}

// ── the profile ───────────────────────────────────────────────────────────────────────

/** `{ text, version, custom }`: `custom` false while the default stands. */
export async function readProfile() {
  const raw = await readOrNull(PROFILE_FILE)
  const text = raw === null ? DEFAULT_PROFILE : raw.trim()
  return { text, version: versionOf(text), custom: raw !== null }
}

/** The profile as a session is given it at launch: the text, or '' when the person chose none. */
export async function profileForLaunch() {
  try {
    return (await readProfile()).text.slice(0, PROFILE_MAX)
  } catch (err) {
    // A profile that cannot be read must not stop a chat starting; the default stands.
    console.warn(`[outpost] profile not read, the default given: ${err?.message || err}`)
    return DEFAULT_PROFILE
  }
}

/**
 * Save the profile. `reset` goes back to the default (the file removed). `base`, when given,
 * must be the version the text was made from. Answers the saved profile.
 */
export async function saveProfile({ text = '', base = '', reset = false } = {}) {
  return inTurn(PROFILE_FILE, async () => {
    const now = await readProfile()
    if (base && base !== now.version) throw new Error(`The profile changed since version ${base} was loaded (now ${now.version}): load it again and make the change on that`)
    if (reset) {
      await fsp.rm(PROFILE_FILE, { force: true })
      return readProfile()
    }
    const next = String(text).trim()
    if (next.length > PROFILE_MAX) throw new Error(`The profile is ${next.length} characters; the most is ${PROFILE_MAX}, since every chat carries it on every message. Move what matters only now and then into a topic`)
    await writeAtomic(PROFILE_FILE, next ? `${next}\n` : '')
    return readProfile()
  })
}

// ── topics ────────────────────────────────────────────────────────────────────────────

const topicFile = (name) => path.join(TOPICS_DIR, `${name}.md`)

/** One topic, `{ name, description, text, version, updated, by }`, or null. */
export async function readTopic(rawName) {
  const name = topicName(rawName)
  if (!name || name === PROFILE_TOPIC) return null
  const raw = await readOrNull(topicFile(name))
  if (raw === null) return null
  const { meta, body } = parseTopic(raw)
  return { name, description: meta.description || '', text: body, version: versionOf(raw), updated: meta.updated || '', by: meta.by || '' }
}

/** Every topic, newest first: `{ name, description, bytes, updated, by }`. */
export async function listTopics() {
  let names = []
  try {
    names = await fsp.readdir(TOPICS_DIR)
  } catch {
    return []
  }
  const out = []
  for (const file of names) {
    if (!file.endsWith('.md')) continue
    const name = topicName(file.slice(0, -3))
    if (!name || `${name}.md` !== file) continue
    try {
      const t = await readTopic(name)
      if (t) out.push({ name, description: t.description, bytes: Buffer.byteLength(t.text), updated: t.updated, by: t.by })
    } catch {
      /* unreadable: left out of the list, as it is of the index */
    }
  }
  return out.sort((a, b) => String(b.updated).localeCompare(String(a.updated)) || a.name.localeCompare(b.name))
}

/**
 * Apply `edits`, each `{ old, new }`, to `text`: each `old` must be found exactly once, so an
 * edit never lands somewhere the chat did not mean.
 */
export function applyEdits(text, edits) {
  let out = text
  for (const [i, e] of edits.entries()) {
    const from = String(e?.old ?? '')
    const to = String(e?.new ?? '')
    if (!from) throw new Error(`Edit ${i + 1} has no old text to find`)
    const at = out.indexOf(from)
    if (at < 0) throw new Error(`Edit ${i + 1}'s old text is not in the topic`)
    if (out.indexOf(from, at + 1) >= 0) throw new Error(`Edit ${i + 1}'s old text is in the topic more than once; give more of it`)
    out = out.slice(0, at) + to + out.slice(at + from.length)
  }
  return out
}

/**
 * Save a topic: `text` replaces the notes, or `edits` change them; `description` replaces the
 * one-liner. An existing topic needs `base`, the version this change was made from; a new one
 * needs a description. `by` says who saved it (a chat's title, or "Settings"). Answers the
 * saved topic.
 */
export async function saveTopic(rawName, { text, edits, description, base = '', by = '' } = {}) {
  const name = topicName(rawName)
  if (!name) throw new Error('A topic name is lowercase letters, digits and dashes, up to 40')
  if (name === PROFILE_TOPIC) throw new Error('"profile" is the profile, not a topic')
  return inTurn(topicFile(name), async () => {
    const now = await readTopic(name)
    if (now && base !== now.version) {
      throw new Error(base ? `Topic ${name} changed since version ${base} was loaded (now ${now.version}, saved ${now.updated} by ${now.by || 'someone'}): load it again and make the change on that` : `Topic ${name} already exists: load it first, and save with its version as base`)
    }
    if (!now && base) throw new Error(`There is no topic ${name} any more; save it as new, without a base`)
    const desc = oneLine(description ?? now?.description ?? '')
    if (!desc) throw new Error('A new topic needs a description: one line saying what it covers, which every chat sees')
    if (desc.length > DESCRIPTION_MAX) throw new Error(`The description is ${desc.length} characters; the most is ${DESCRIPTION_MAX}`)
    let body = now?.text ?? ''
    if (typeof text === 'string') body = text
    else if (Array.isArray(edits) && edits.length) body = applyEdits(body, edits)
    else if (!now) body = ''
    if (body.length > TOPIC_MAX) throw new Error(`Topic ${name} would be ${body.length} characters; the most is ${TOPIC_MAX}, since a chat that loads it carries it on every message. Cut what is no longer true, or split it into two topics`)
    await writeAtomic(topicFile(name), formatTopic({ description: desc, updated: new Date().toISOString(), by: by || 'a chat', body }))
    return readTopic(name)
  })
}

/** Delete a topic. True if there was one. */
export async function deleteTopic(rawName) {
  const name = topicName(rawName)
  if (!name || name === PROFILE_TOPIC) return false
  return inTurn(topicFile(name), async () => {
    const had = (await readOrNull(topicFile(name))) !== null
    await fsp.rm(topicFile(name), { force: true })
    return had
  })
}

// ── what a session is told ────────────────────────────────────────────────────────────

/**
 * The standing lines about the memory tools, for a session granted them: when to load and
 * save, then one line per topic. Part of the MCP server's instructions (integrations.md), so a
 * chat knows what there is without loading any of it.
 */
export function memoryRule(topics) {
  const listed = topics.slice(0, TOPICS_LISTED)
  const more = topics.length - listed.length
  const head = "The person's notes by topic: memory_load one once, when the talk turns to it; memory_save what a change makes newly true, for later chats."
  if (!listed.length) return `${head} No topics yet.`
  return `${head} Topics:\n${listed.map((t) => `- ${t.name}: ${t.description}`).join('\n')}${more > 0 ? `\n…and ${more} more, loadable by name` : ''}`
}

/** `memoryRule` over the topics as they are now; '' if they cannot be read. */
export async function currentMemoryRule() {
  try {
    return memoryRule(await listTopics())
  } catch {
    return ''
  }
}
