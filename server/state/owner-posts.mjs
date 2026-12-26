/**
 * What Outpost itself posted on GitHub with the owner's token (docs/modules/lane-review.md, *Whose words*):
 * a chat's comment or review is under the owner's account, and the agent lane builds on what the owner
 * says. Each is written down before it is sent, so a post under way, or one whose answer was lost, is
 * known too. It lives in the data dir, which no container mounts.
 *
 * A chat's edit of an issue's title or text goes out on the same token and is written down the same
 * way, or the lane would build a chat's words as the owner's.
 *
 * Kept apart from the lane, as walk-fix-record.mjs is, so that the GitHub calls can use it.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { readJsonFile } from '../lib/fsutil.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = process.env.OUTPOST_DATA || path.join(here, '..', '..', 'data')
const STATE_FILE = path.join(DATA_DIR, 'owner-posts.json')

/** Longer than any post is under way (each call is given up after 20 s): one not on GitHub by then never got there. */
export const GAP_MS = 5 * 60 * 1000
const KEPT = 2000
/** How much later than its record GitHub may date a post. */
const SLACK_MS = 60 * 1000
/** Every post of this process is written down, so with no file it is what came before that nobody can vouch for. */
const STARTED = Date.now()

let state = null
let saving = Promise.resolve()

/** The words without their spacing, as a hash: enough to know them again, and no copy of what a chat wrote. */
const markOf = (text) => createHash('sha256').update(String(text || '').replace(/\s+/g, ' ').trim()).digest('hex')
const time = (at) => Date.parse(at) || 0

function save() {
  const text = JSON.stringify({ version: 1, ...state }) + '\n'
  saving = saving.catch(() => {}).then(async () => {
    await fsp.mkdir(DATA_DIR, { recursive: true })
    await fsp.writeFile(`${STATE_FILE}.tmp`, text)
    await fsp.rename(`${STATE_FILE}.tmp`, STATE_FILE)
  })
  return saving
}

/**
 * `{ since, posts, edits }`: `since`, the time before which it knows nothing. Throws for a file that cannot be
 * read or does not parse, and leaves it as it is: started empty, it would make every chat's words the
 * owner's. Made as Outpost starts, since each start without a file is one more time nothing is known of.
 */
export async function loadPosts() {
  if (state) return state
  const raw = await readJsonFile(STATE_FILE)
  if (raw !== undefined && !(Number.isFinite(raw?.since) && Array.isArray(raw.posts) && (raw.edits === undefined || Array.isArray(raw.edits)))) throw new Error(`${STATE_FILE} is not a record of posts; it was left as it is`)
  if (state) return state
  state = { since: raw?.since ?? STARTED, posts: raw?.posts || [], edits: raw?.edits || [] }
  if (!raw) await save()
  return state
}

const drop = (st, post) => (st.posts = st.posts.filter((p) => p !== post))

/**
 * Send one post with the owner's token: `kind` `comment` or `review`, `send` answering what GitHub made of
 * it. Written down first, and not sent when that fails. Only GitHub's own refusal takes it out again;
 * any other failure may be a post that is there.
 */
export async function noted({ repo, number, kind, text }, send) {
  const post = { repo: repo.toLowerCase(), number, kind, at: Date.now(), mark: markOf(text), ids: [] }
  let st
  try {
    st = await loadPosts()
    st.posts.push(post)
    while (st.posts.length > KEPT) st.since = Math.max(st.since, st.posts.shift().at + SLACK_MS)
    await save()
  } catch (err) {
    if (st) drop(st, post)
    throw new Error(`Nothing was posted: it could not be written down as a chat's and not the owner's (${err.message})`)
  }
  let made
  try {
    made = await send()
  } catch (err) {
    if (err.status >= 400 && err.status < 500 && err.status !== 408) {
      drop(st, post)
      await save().catch(() => {})
    }
    throw err
  }
  // On an issue, where nobody's comment is ever read as an instruction, there is nothing to keep.
  if (/\/issues\/\d+#/.test(made?.html_url || '')) drop(st, post)
  else if (made?.id) post.ids = [made.id]
  // Unsaved, it is found by its words, as one whose answer was lost is.
  await save().catch(() => {})
  return made
}

/**
 * Send a chat's edit of an issue on the owner's token, `fields` the ones it changes (`title`, `text`, as
 * the lane names them), `send` answering the issue GitHub made of it. Written down first, and not sent
 * when that fails. Taken out again only when nothing was sent (`err.unsent`) or GitHub refused it.
 */
export async function notedEdit({ repo, number, fields }, send) {
  // Until GitHub says when, the latest it could date it.
  const edit = { repo: repo.toLowerCase(), number, fields, at: Date.now() + SLACK_MS }
  let st
  try {
    st = await loadPosts()
    st.edits.push(edit)
    await save()
  } catch (err) {
    if (st) st.edits = st.edits.filter((e) => e !== edit)
    throw new Error(`Nothing was changed: the edit could not be written down as a chat's and not the owner's (${err.message})`)
  }
  let made
  try {
    made = await send()
  } catch (err) {
    if (err.unsent || (err.status >= 400 && err.status < 500 && err.status !== 408)) {
      st.edits = st.edits.filter((e) => e !== edit)
      await save().catch(() => {})
    }
    throw err
  }
  edit.at = time(made?.updated_at) || edit.at
  // An older one of the same fields says nothing this one does not, so the record stays small.
  st.edits = st.edits.filter((e) => e === edit || e.repo !== edit.repo || e.number !== number || e.at > edit.at || !e.fields.every((f) => fields.includes(f)))
  await save().catch(() => {})
  return made
}

/** Which of an issue's `title` and `text` a chat wrote at `from` or later, on the owner's token. */
export async function chatEditedSince(repo, number, from) {
  const st = await loadPosts().catch((err) => {
    throw new Error(`what the owner edited on #${number} cannot be told from what a chat did: ${err.message}`)
  })
  return new Set(st.edits.filter((e) => e.repo === repo.toLowerCase() && e.number === number && e.at >= from).flatMap((e) => e.fields))
}

/**
 * Of what is on a pull request under the owner's account, what they said themselves: `{ theirs, unsure }`,
 * `unsure` being what is older than this record and so nobody's. `items` are `{ kind, id, at, body, owner }`,
 * a line comment being of kind `review` with its review's id; all that GitHub gave, read from `from` on in
 * a reading begun at `asked`. To be called once they are read: a post among them was then written down
 * before. Throws while a post is not accounted for.
 */
export async function tellApart({ repo, number, items, from, asked }) {
  const st = await loadPosts().catch((err) => {
    throw new Error(`what the owner said on #${number} cannot be told from what a chat posted: ${err.message}`)
  })
  const mine = () => st.posts.filter((p) => p.repo === repo.toLowerCase() && p.number === number)
  let moved = false
  for (const post of mine().filter((p) => !p.ids.length)) {
    const ids = items.filter((i) => i.owner && i.kind === post.kind && !i.line && markOf(i.body) === post.mark).map((i) => i.id)
    if (ids.length) post.ids = ids
    else if (asked - post.at < GAP_MS) throw new Error(`a chat's ${post.kind} on #${number} is still on its way to GitHub`)
    else if (post.at - SLACK_MS > from) drop(st, post)
    else continue
    moved = true
  }
  if (moved) await save().catch(() => {})
  const known = mine()
  const owners = items.filter((i) => i.owner && !known.some((p) => p.kind === i.kind && p.ids.includes(i.id)))
  return { theirs: owners.filter((i) => time(i.at) > st.since), unsure: owners.filter((i) => time(i.at) <= st.since) }
}

/** What is held in memory dropped, as a restart does (tests). */
export function forgetPosts() {
  state = null
}
