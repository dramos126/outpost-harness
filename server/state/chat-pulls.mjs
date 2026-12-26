/**
 * Which chat each pull request Outpost opened for one belongs to (docs/modules/lane-review.md, *A
 * chat's pull request*). In the data dir, which no container mounts: a chat can write its own
 * manifest and a pull request's text, and either would let it name another chat to be woken.
 *
 * Kept apart from the lane, as owner-posts.mjs is, so that the workspace layer can write it.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJsonFile } from '../lib/fsutil.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = process.env.OUTPOST_DATA || path.join(here, '..', '..', 'data')
const FILE = path.join(DATA_DIR, 'chat-pulls.json')
const KEPT = 500

let writing = Promise.resolve()

/** `[{ repo, number, chat, at }]`, the oldest first. A file that will not parse is set aside: a lost record costs a review. */
async function read() {
  const raw = await readJsonFile(FILE, { aside: true }).catch(() => undefined)
  return Array.isArray(raw?.pulls) ? raw.pulls : []
}

/** One change at a time, each on the file as it is then. */
function change(edit) {
  const out = writing.then(async () => {
    const pulls = edit(await read()).slice(-KEPT)
    await fsp.mkdir(DATA_DIR, { recursive: true })
    await fsp.writeFile(`${FILE}.tmp`, JSON.stringify({ version: 1, pulls }) + '\n')
    await fsp.rename(`${FILE}.tmp`, FILE)
  })
  writing = out.catch(() => {})
  return out
}

const others = (pulls, repo, number) => pulls.filter((p) => p.repo !== repo || p.number !== number)

export const noteChatPull = ({ repo, number, chat }) => change((pulls) => [...others(pulls, repo, number), { repo, number, chat, at: Date.now() }])
export const forgetChatPull = (repo, number) => change((pulls) => others(pulls, repo, number))
export const chatPulls = async (repo) => (await writing, await read()).filter((p) => p.repo === repo)
