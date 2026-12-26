/**
 * Asides (launchers.md *Asides*): questions the person asks a working session beside its turn —
 * answered by the CLI's side question (`sideQuestion`) in seconds, without interrupting it — and
 * kept, so the chat shows each where it was asked and the session is handed the answers with the
 * person's next message. Unhanded, the session never knew what it had been asked, and the person's
 * next message could read as coming out of nowhere.
 *
 * One `asides.jsonl` per unit folder, beside `sent.jsonl`, appended to and never rewritten: a line
 * `{ id, ts, q }` as one is asked, `{ id, a }` or `{ id, err }` as it is answered, `{ id, told }`
 * once it went in front of a message. Read across every unit of the session and folded by id, so
 * a restart mid-chat loses none. No container mounts the folder: a session cannot write itself an
 * aside, or mark one told.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { ASIDE_WAIT_MS, allRecords, isAlive, latestForSession, sideQuestion } from './structured.mjs'

/** The longest question taken: an aside is a question, and a longer one is a message. */
export const ASIDE_MAX = 2000
/** Asides a chat answers with, newest last; older ones are on disk and not drawn. */
const LISTED = 100
/** Earlier asides sent along as the side question's history, so a follow-up reads as one. */
const HISTORY = 5
/** Asides handed to the session with one message, newest; each answer cut at `LEAD_ANSWER_MAX`. */
const LEAD_MAX = 5
const LEAD_ANSWER_MAX = 1500

const FILE = 'asides.jsonl'

async function read(rec) {
  const text = await fsp.readFile(path.join(rec.dir, FILE), 'utf8').catch(() => '')
  const out = []
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      /* a line being written */
    }
  }
  return out
}

const append = (rec, entry) => fsp.appendFile(path.join(rec.dir, FILE), JSON.stringify(entry) + '\n')

/**
 * A session's asides, oldest first: `{ id, ts, question, answer, error, told, pending }`. One still
 * pending past the wait is an answer lost — Outpost restarted while it waited, a deploy most often
 * — and is said so rather than spinning for ever.
 */
export async function listAsides(sessionId) {
  if (!sessionId) return []
  const recs = (await allRecords()).filter((r) => r.sessionId === sessionId).sort((a, b) => a.startedAt - b.startedAt)
  const byId = new Map()
  for (const rec of recs) {
    for (const e of await read(rec)) {
      if (!e || typeof e.id !== 'string') continue
      const a = byId.get(e.id) || { id: e.id, ts: '', question: '', answer: '', error: '', told: false, pending: true }
      if (typeof e.q === 'string') Object.assign(a, { question: e.q, ts: String(e.ts || '') })
      if (typeof e.a === 'string') Object.assign(a, { answer: e.a, pending: false })
      if (typeof e.err === 'string') Object.assign(a, { error: e.err, pending: false })
      if (e.told) a.told = true
      byId.set(e.id, a)
    }
  }
  const lost = Date.now() - ASIDE_WAIT_MS - 30_000
  const all = [...byId.values()].filter((a) => a.question)
  for (const a of all) if (a.pending && (Date.parse(a.ts) || 0) < lost) Object.assign(a, { pending: false, error: 'No answer came back' })
  return all.slice(-LISTED)
}

/**
 * Ask the session's running unit an aside and wait for the answer. The question is written down
 * before it is asked, so a page that reads the list meanwhile draws it as asked. Refused while the
 * session is not running: an aside never wakes one (launchers.md).
 */
export async function askAside(sessionId, question) {
  const q = String(question || '').trim()
  if (!q) return { ok: false, error: 'Ask something' }
  if (q.length > ASIDE_MAX) return { ok: false, error: `An aside is at most ${ASIDE_MAX} characters; send a longer one as a message` }
  const rec = await latestForSession(sessionId)
  if (!rec) return { ok: false, error: 'That is not a session Outpost started' }
  if (!(await isAlive(rec))) return { ok: false, refused: true, error: 'The session is asleep: send it a message instead, which wakes it' }
  // Only the asides the session has not been handed: one that was is in its conversation already.
  const history = (await listAsides(sessionId))
    .filter((a) => a.answer && !a.told)
    .slice(-HISTORY)
    .map((a) => ({ question: a.question, response: a.answer }))
  const aside = { id: randomBytes(8).toString('hex'), ts: new Date().toISOString(), question: q, answer: '', error: '', told: false, pending: true }
  try {
    await append(rec, { id: aside.id, ts: aside.ts, q })
  } catch (err) {
    return { ok: false, error: `Could not keep the aside: ${err.message}` }
  }
  const res = await sideQuestion(rec, q, history)
  Object.assign(aside, { pending: false }, res.ok ? { answer: res.answer } : { error: res.error })
  await append(rec, res.ok ? { id: aside.id, a: res.answer } : { id: aside.id, err: res.error }).catch(() => {})
  return res.ok ? { ok: true, aside } : { ok: false, error: res.error, aside }
}

/** The asides answered and not yet handed to the session, newest `LEAD_MAX`: what goes in front of the person's next message. */
export async function heldAsides(sessionId) {
  return (await listAsides(sessionId)).filter((a) => a.answer && !a.told).slice(-LEAD_MAX)
}

/**
 * The block in front of the person's next message that hands the session its asides. A
 * `<system-reminder>`, so the log draws the person's words alone (harnesses.md) — the asides are
 * drawn as their own cards. Not standing text: sent once, only after an aside (check:tokens).
 */
export function asideLead(asides) {
  if (!asides.length) return ''
  const one = asides.length === 1
  const cut = (s) => (s.length > LEAD_ANSWER_MAX ? `${s.slice(0, LEAD_ANSWER_MAX)}…` : s)
  const pairs = asides.map((a) => `Asked: ${a.question}\nAnswered: ${cut(a.answer)}`).join('\n\n')
  return `<system-reminder>Outpost sent this, not the person: while you worked they asked ${one ? 'this' : 'these'} aside, answered from your conversation by a side question you did not see. Context for their message below; no need to answer ${one ? 'it' : 'them'} again.\n\n${pairs}</system-reminder>`
}

/** Mark asides as handed to the session, on its newest unit; a failure only means they ride again. */
export async function markTold(sessionId, ids) {
  const rec = await latestForSession(sessionId)
  if (!rec) return
  for (const id of ids) await append(rec, { id, told: true }).catch(() => {})
}
