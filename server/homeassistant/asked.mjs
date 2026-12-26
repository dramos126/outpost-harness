/**
 * Whether the person asked for a change in their own words — the test a Home Assistant write
 * passes to run without a second yes on the approval bar (integrations-homeassistant.md).
 *
 * The chat quotes the words (`asked`); they are looked for in what the person sent, never taken
 * on the chat's say-so. A device name, a log line or a template result the chat has read can
 * carry text telling it to act, and only text the person sent can stand in for the person.
 *
 * Being in the message is not enough: "the" is in nearly every message, and "is the front door
 * locked?" is not a request to unlock it. So the quote must also name what changes and say the
 * change — `need`, from the tool: `targets`, groups of names any one of which names a thing (an
 * entity's id or friendly name, an automation's alias, a room), and `actions`, sets of words
 * that say the change ("unlock"; "turn" and "off"). Each rule errs towards asking: a request
 * worded some other way is asked about, which costs a yes, never a change nobody wanted.
 */

/** A quote shorter than this says too little to tell one request from another. */
export const MIN_WORDS = 3

/**
 * What Outpost puts inside a person's message that the person did not write: its own reminders
 * (the held setup note, an added repo's note) and, where a client marks one, a paste.
 */
const NOT_THEIRS = [/<system-reminder>[\s\S]*?<\/system-reminder>/g, /<pasted_content\b[\s\S]*?<\/pasted_content>/g, /<outpost-note\b[\s\S]*?<\/outpost-note>/g]

/** Case, curly quotes and runs of space do not make words different words. */
const plain = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()

/** Words, `_` and `.` as spaces, so `light.front_door` reads as the words a person types. */
export const wordsOf = (s) =>
  plain(s)
    .replace(/[_.]/g, ' ')
    .split(/[^\p{L}\p{N}']+/u)
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter(Boolean)

/** `term`'s words, in order and next to each other, in `q`; a plural counts ("lights"). */
function names(q, term) {
  const t = wordsOf(term)
  if (!t.length) return false
  for (let i = 0; i + t.length <= q.length; i++) if (t.every((w, j) => q[i + j] === w || q[i + j] === `${w}s` || q[i + j] === `${w}es`)) return true
  return false
}

/**
 * The quote's words when `words` are in `said`, the person's own text (what Outpost put in it
 * left out), and say enough to tell one request from another; else null. Google's edits ask no
 * more of a quote than this and a word that says a change (integrations-google.md).
 */
export function quotedFrom(said, words) {
  const quote = plain(words)
    .replace(/^["'`\s]+/, '')
    .replace(/["'`\s.,!?;:]+$/, '')
  const q = wordsOf(quote)
  if (q.length < MIN_WORDS) return null
  let theirs = String(said || '')
  for (const re of NOT_THEIRS) theirs = theirs.replace(re, ' ')
  return plain(theirs).includes(quote) ? q : null
}

/**
 * True when `words` are in `said`, the person's text, and — given `need` — name every target
 * group (`every`) or one of them, and carry every word of one of the `actions`. A `need` of null
 * is a change no quote can vouch for: always false.
 */
export function askedIn(said, words, need) {
  if (!need) return false
  const q = quotedFrom(said, words)
  if (!q) return false
  const groups = (need.targets || []).filter((g) => g.some((t) => wordsOf(t).length))
  if (!groups.length) return false
  const named = (g) => g.some((t) => names(q, t))
  if (need.every ? !groups.every(named) : !groups.some(named)) return false
  return (need.actions || []).some((a) => a.length && a.every((w) => q.includes(w) || q.includes(`${w}s`) || q.includes(`${w}ed`)))
}
