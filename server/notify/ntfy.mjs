/**
 * Publishing to an ntfy server.
 *
 * The sibling of `discord.mjs`: an address, a topic, a payload shape and ntfy's own limits.
 * Which events are worth a message, what they say and how loud each is stays `index.mjs`'s. That
 * writes Discord's markdown; ntfy's phone app shows a message exactly as it was sent, so turning
 * the markdown into plain text is here.
 */
import { tablesAsLists } from './discord.mjs'

/** How long to wait on the network before giving up, the answer's body included. */
const TIMEOUT_MS = 10_000
/**
 * Bytes, not characters. ntfy turns a longer message into an attachment, which many servers have
 * off. One under its 4096: before v2.39.0 it took a message that reached the limit as over it.
 */
export const MAX_MESSAGE = 4095
/** Bytes of JSON ntfy reads, escapes included, one under its 8192 likewise: a message of quotes reaches this one first. */
export const MAX_BODY = 8191
/** Bytes; ours, so a title cannot crowd out the message. */
const MAX_TITLE = 250
/**
 * Characters converted at most, of a message and of a title or footer: a hook's error has no
 * length of its own, and the conversion holds up the whole server while it runs.
 */
const MAX_SOURCE = 20_000
const MAX_LINE = 1000
const CUT = '\n… (cut here; the rest is in the chat in Outpost)'

/**
 * The server's address as it is kept, its origin, or `''` for one that will not do. ntfy lives at
 * the root of its host, so a path is a topic pasted along with it; a user and password in it
 * would be a credential in `settings.json`, which is exported.
 */
export function ntfyAddress(text) {
  const s = String(text ?? '').trim()
  if (!/^https?:\/\//i.test(s)) return ''
  try {
    const u = new URL(s)
    if (u.username || u.password || u.search || u.hash || u.pathname !== '/') return ''
    return u.origin
  } catch {
    return ''
  }
}

export const validTopic = (text) => /^[-_A-Za-z0-9]{1,64}$/.test(String(text ?? ''))

/** What an HTTP header can carry. Node's own refusal of anything else quotes the whole header, token and all. */
export const validNtfyToken = (text) => /^[\x21-\x7e]+$/.test(String(text ?? ''))

const day = (date, year) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', ...(year ? { year: 'numeric' } : {}) }).format(date)

/**
 * Discord's `<t:seconds:style>`, which only Discord draws in the reader's own zone. This process
 * does not know that zone, so the time is said twice: in UTC, named as UTC, and as the distance
 * from now, which needs no zone and is right against the time the phone shows on the message.
 */
function timeText(raw, seconds, style, now) {
  const at = new Date(Number(seconds) * 1000)
  if (Number.isNaN(at.getTime())) return raw
  if (style === 'd' || style === 'D') return day(at, true)
  const minutes = Math.round(Math.abs(at.getTime() - now) / 60_000)
  const days = Math.round(minutes / 1440)
  const span = minutes < 60 ? `${minutes} min` : minutes < 1440 ? `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}` : `${days} day${days === 1 ? '' : 's'}`
  const away = !minutes ? 'now' : at.getTime() > now ? `in ${span}` : `${span} ago`
  if (style === 'R') return away
  const clock = `${at.toISOString().slice(11, 16)} UTC`
  // Past most of a day the clock alone could be either day's.
  return `${style === 'f' || style === 'F' || minutes >= 1200 ? `${day(at)}, ` : ''}${clock} (${away})`
}

/**
 * One line without its markup. Code, escaped characters and addresses are put aside first, so
 * `__init__` in backticks and an address with underscores come through whole. A link's text stays
 * in place and its address goes to the end of the line, where the app makes it tappable.
 *
 * What a pattern may span is bounded: a line of 20,000 `[`, each looking for its `]` to the end,
 * took a second.
 */
function plainLine(line, now) {
  const kept = []
  const keep = (s) => `\uE000${kept.push(s) - 1}\uE001`
  const restore = (s) => s.replace(/\uE000(\d+)\uE001/g, (_, i) => restore(kept[i]))
  const links = []
  const out = line
    .replace(/[\uE000\uE001]/g, '')
    .replace(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (_, ticks, code) => keep(code))
    .replace(/\\([\\*_~|`>#[\]()-])/g, (_, c) => keep(c))
    .replace(/!?\[([^[\]]{1,300})\]\(<?(https?:\/\/(?:[^\s()<>]|\([^\s()<>]*\))+)>?\)/g, (_, text, url) => {
      if (text !== url) links.push(url)
      return text
    })
    .replace(/<(https?:\/\/[^\s<>]+)>/g, (_, url) => keep(url))
    .replace(/https?:\/\/[^\s<>]+/g, (url) => {
      let end = url.length
      while ('*~|_'.includes(url[end - 1])) end--
      return keep(url.slice(0, end)) + url.slice(end)
    })
    .replace(/\*\*(?=\S)(.{1,1000}?)(?<=\S)\*\*/g, '$1')
    .replace(/(?<!\w)__(?=\S)(.{1,1000}?)(?<=\S)__(?!\w|\.\w)/g, '$1')
    .replace(/~~(?=\S)(.{1,1000}?)(?<=\S)~~/g, '$1')
    .replace(/\|\|(?=\S)(.{1,1000}?)(?<=\S)\|\|/g, '$1')
    .replace(/(?<![\w*])\*(?![\s*])([^*]+)(?<!\s)\*(?![\w*])/g, '$1')
    .replace(/(?<!\w)_(?![\s_])([^_]+)(?<!\s)_(?!\w)/g, '$1')
    .replace(/<t:(-?\d{1,11})(?::([tTdDfFR]))?>/g, (raw, seconds, style) => timeText(raw, seconds, style, now))
  return restore([out, ...new Set(links)].join(' '))
}

const ITEM = /^(?:[-*+•]|\d{1,3}[.)])\s+/

/**
 * Discord markdown as plain text. Tables become lists (`tablesAsLists`), and a blank line goes
 * between the items of a list, which on a phone is otherwise one block of text; the lines under
 * an item stay with it. A code block loses its fence and nothing else. A quote keeps its `>`: it
 * marks words that are not Outpost's (`quote`, discord.mjs).
 */
export function plainText(text, now = Date.now()) {
  const out = []
  let inList = false
  let inCode = false
  for (const line of tablesAsLists(String(text ?? '').slice(0, MAX_SOURCE).replace(/\r\n?/g, '\n')).split('\n')) {
    const fences = line.match(/```/g)?.length || 0
    if (inCode || fences % 2) {
      if (fences % 2) inCode = !inCode
      const code = fences % 2 ? line.replace(/```(?:[\w+#.-]+\s*$)?/, '') : line
      if (!(fences % 2) || code.trim()) out.push(code)
      continue
    }
    const item = ITEM.test(line)
    if (item && inList && out.at(-1)) out.push('')
    inList = item || (inList && /^\s+\S/.test(line))
    const [, mark, rest] = /^(\s*(?:[-*+•]\s+|>>>\s+|>\s+|#{1,6}\s+|-#\s+)?)(.*)$/s.exec(line)
    const lead = mark.trimStart().startsWith('#') || mark.trimStart().startsWith('-#') ? '' : mark.replace(/[*+](?=\s)/, '-')
    out.push(lead + plainLine(rest, now))
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * At most `limit` bytes of UTF-8, never half a character. One that had to be cut ends with
 * `note`, after a whole line where that costs less than half of what is kept.
 */
export function cutBytes(text, limit, note = '…') {
  const raw = Buffer.from(text)
  if (raw.length <= limit) return text
  let end = Math.max(0, limit - Buffer.byteLength(note))
  // A byte of the form 10xxxxxx continues a character that began before it.
  while (end > 0 && (raw[end] & 0xc0) === 0x80) end--
  let kept = raw.subarray(0, end).toString()
  const line = kept.lastIndexOf('\n')
  if (note === CUT && line > kept.length / 2) kept = kept.slice(0, line)
  return kept.trimEnd() + note
}

/** The JSON ntfy takes, as text, inside both of its limits. */
export function ntfyBody(topic, { title, description, footer = '', priority = 2, tag = '' }, now = Date.now()) {
  // Half an emoji, as a cut by characters leaves one, is a replacement character here.
  const line = (s) => plainLine(String(s ?? '').slice(0, MAX_LINE).toWellFormed().replace(/\s+/g, ' ').trim(), now)
  const head = cutBytes(line(title) || 'Outpost', MAX_TITLE)
  const foot = footer ? `\n\n— ${cutBytes(line(footer), MAX_TITLE)}` : ''
  const text = plainText(String(description ?? '').toWellFormed(), now) || head
  let limit = MAX_MESSAGE - Buffer.byteLength(foot)
  for (;;) {
    const body = JSON.stringify({ topic, title: head, message: cutBytes(text, limit, CUT) + foot, priority, ...(tag ? { tags: [tag] } : {}) })
    const over = Buffer.byteLength(body) - MAX_BODY
    if (over <= 0) return body
    // 6: the most bytes the escape of one byte takes (`\u0000`), so this never cuts too much.
    limit -= Math.max(1, Math.floor(over / 6))
  }
}

/**
 * Publish one message. Never throws, like `postDiscord`, and never retries: a second destination
 * is what a refusal falls back to (`notify`).
 *
 * An error says what happened and never the token: a server's own words have it taken out, and
 * the text of what Node threw is not passed on at all, only its code.
 */
export async function postNtfy({ server, topic, token = '' }, message) {
  if (!server || !topic) return { ok: false, error: 'No ntfy server is configured' }
  if (token && !validNtfyToken(token)) return { ok: false, error: 'the saved token has characters no token has — paste it again' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(`${server}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: ntfyBody(topic, message),
      // Followed, a redirect turns the POST into a GET of a web page, which answers 200.
      redirect: 'manual',
      signal: controller.signal,
    })
    const text = await res.text()
    let answer = null
    try {
      answer = JSON.parse(text)
    } catch {
      /* not JSON: a proxy's page, or another program at that address */
    }
    if (res.status >= 300 && res.status < 400) return { ok: false, error: `it answered ${res.status}, a redirect — save the address it redirects to` }
    if (!res.ok) {
      const said = typeof answer?.error === 'string' ? answer.error : ''
      const why = (token ? said.replaceAll(token, '[token]') : said).slice(0, 200)
      return { ok: false, error: `it answered ${res.status}${why ? `: ${why}` : ''}` }
    }
    // A login page or a catch-all site answers 200 to anything.
    if (answer?.event !== 'message') return { ok: false, error: 'what answered at that address is not ntfy' }
    return { ok: true }
  } catch (err) {
    if (err?.name === 'AbortError') return { ok: false, error: 'it did not answer in time' }
    const code = err?.cause?.code
    return { ok: false, error: `it could not be reached${typeof code === 'string' ? ` (${code})` : ''}` }
  } finally {
    clearTimeout(timer)
  }
}
