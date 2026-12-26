/**
 * Five-field cron, matched against wall-clock time in a named timezone.
 *
 * `minute hour day-of-month month day-of-week`, with `*`, lists, ranges, steps and the usual
 * names; day-of-month and day-of-week are OR-ed when both are restricted, as cron has always
 * done. `L` in day-of-month is the month's last day, as in Quartz: `28-31` with a "stop unless
 * tomorrow is the 1st" in the prompt started a full session, and copied a 9 GB dataset, three
 * days in four only to end it. The timezone is the one the schedule was written in, carried beside the expression,
 * because this server runs in UTC and the one time Outpost formatted a time in its own zone it
 * was four hours wrong (resilience.md). No library: the whole of what a schedule needs is a
 * parser for one line and a question — does this minute match — asked once a minute.
 */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

const RANGES = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [0, 7], // day of week, 7 = Sunday too
]

function parseField(text, index) {
  const [lo, hi] = RANGES[index]
  const names = index === 3 ? MONTHS : index === 4 ? DAYS : null
  const value = (s) => {
    const t = s.toLowerCase()
    if (names) {
      const i = names.indexOf(t.slice(0, 3))
      if (i >= 0) return index === 3 ? i + 1 : i
    }
    if (!/^\d+$/.test(t)) throw new Error(`"${s}" is not a number in a cron field`)
    return Number(t)
  }
  const set = new Set()
  const star = text === '*'
  let last = false
  for (const part of text.split(',')) {
    if (part.toUpperCase() === 'L') {
      if (index !== 2) throw new Error('"L" (the last day) goes in the day-of-month field only')
      last = true
      continue
    }
    const [rangeText, stepText] = part.split('/')
    const step = stepText === undefined ? 1 : Number(stepText)
    if (!Number.isInteger(step) || step < 1) throw new Error(`"${part}" has a bad step`)
    let from
    let to
    if (rangeText === '*') {
      from = lo
      to = hi
    } else if (rangeText.includes('-')) {
      const [a, b] = rangeText.split('-')
      from = value(a)
      to = value(b)
    } else {
      from = value(rangeText)
      to = stepText === undefined ? from : hi
    }
    if (from < lo || to > hi || from > to) throw new Error(`"${part}" is outside ${lo}-${hi}`)
    for (let v = from; v <= to; v += step) set.add(index === 4 && v === 7 ? 0 : v)
  }
  return { set, star, last }
}

/** Parse an expression. Throws with a sentence a person can act on. */
export function parseCron(expression) {
  const fields = String(expression || '')
    .trim()
    .split(/\s+/)
  if (fields.length !== 5) throw new Error('A cron expression is five fields: minute hour day month weekday')
  const [minute, hour, dom, month, dow] = fields.map(parseField)
  return { minute, hour, dom, month, dow, expression: fields.join(' ') }
}

const formatters = new Map()
function formatter(tz) {
  let f = formatters.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      minute: 'numeric',
      hour: 'numeric',
      day: 'numeric',
      month: 'numeric',
      year: 'numeric',
      weekday: 'short',
    })
    formatters.set(tz, f)
  }
  return f
}

/** Whether a timezone name is one this runtime knows. */
export function validTimezone(tz) {
  try {
    formatter(tz)
    return true
  } catch {
    return false
  }
}

/** The wall-clock fields of an instant in a timezone. */
export function partsIn(ms, tz) {
  const parts = {}
  for (const p of formatter(tz).formatToParts(new Date(ms))) parts[p.type] = p.value
  return {
    minute: Number(parts.minute),
    hour: Number(parts.hour) % 24,
    day: Number(parts.day),
    month: Number(parts.month),
    year: Number(parts.year),
    weekday: DAYS.indexOf(String(parts.weekday || '').toLowerCase().slice(0, 3)),
  }
}

/** The days in a month, by the calendar rather than by adding a day to an instant, which a DST change can skew. */
const daysIn = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate()

/** Does the day of these wall-clock fields match: day-of-month and day-of-week, OR-ed when both are restricted. */
function dayMatches(cron, t) {
  const domOk = cron.dom.set.has(t.day) || (cron.dom.last && t.day === daysIn(t.year, t.month))
  const dowOk = cron.dow.set.has(t.weekday)
  if (cron.dom.star && cron.dow.star) return true
  if (cron.dom.star) return dowOk
  if (cron.dow.star) return domOk
  return domOk || dowOk
}

const MINUTE = 60000
const DAY = 1440 * MINUTE

/**
 * The most wall-clock minutes one jump may cover: a week. A jump is checked by the zone's offset
 * at its two ends, which cannot see two clock changes inside it that cancel out; the closest two
 * in any zone are 35 days apart (Morocco's hour off for Ramadan, in this runtime's data for
 * 2026-2029), so a week holds at most one.
 */
const MAX_JUMP = 7 * 24 * 60

/** Wall-clock fields read as if they were UTC: less the instant, the zone's offset then. */
const wallMs = (t) => Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute)

/**
 * Is the minute at `ms`, reading `p`, a second pass the schedule should not have: the clocks went
 * back and it names its hours? `0 1 * * *` started two runs an hour apart. A schedule that takes
 * every hour keeps both, or it would go quiet for the repeated stretch. The offset a day earlier
 * says how far the clocks went back (changes are weeks apart, `MAX_JUMP`), and the minute is a
 * repeat if the instant that far before it reads the same.
 */
function isRepeat(cron, ms, p, tz) {
  if (cron.hour.set.size === 24) return false
  const wall = wallMs(p)
  const back = wallMs(partsIn(ms - DAY, tz)) - (ms - DAY) - (wall - ms)
  return back > 0 && wallMs(partsIn(ms - back, tz)) === wall
}

/** Does the minute containing `ms` match, read in `tz`? */
export function matches(cron, ms, tz) {
  const start = Math.floor(ms / MINUTE) * MINUTE
  const t = partsIn(start, tz)
  return cron.minute.set.has(t.minute) && cron.hour.set.has(t.hour) && cron.month.set.has(t.month) && dayMatches(cron, t) && !isRepeat(cron, start, t, tz)
}

/**
 * Wall-clock minutes from these fields to the first that could match, 0 when they do. Every
 * minute skipped fails on the field these fail on: the rest of the month, the days up to the next
 * that matches this month, the hours up to the next listed today, the minutes up to the next
 * listed this hour. Days are counted by the calendar, so a month of them costs no clock reads.
 */
function minutesToCandidate(cron, t) {
  const restOfDay = 1440 - t.hour * 60 - t.minute
  const last = daysIn(t.year, t.month)
  if (!cron.month.set.has(t.month)) return (last - t.day) * 1440 + restOfDay
  if (!dayMatches(cron, t)) {
    let days = 1
    while (t.day + days <= last && !dayMatches(cron, { ...t, day: t.day + days, weekday: (t.weekday + days) % 7 })) days++
    return (days - 1) * 1440 + restOfDay
  }
  if (!cron.hour.set.has(t.hour)) {
    for (let h = t.hour + 1; h < 24; h++) if (cron.hour.set.has(h)) return (h - t.hour) * 60 - t.minute
    return restOfDay
  }
  if (cron.minute.set.has(t.minute)) return 0
  for (let m = t.minute + 1; m < 60; m++) if (cron.minute.set.has(m)) return m - t.minute
  return 60 - t.minute
}

/**
 * The first matching minute in `[start, limit)`, `start` on a minute, or 0. The answer is the
 * same as asking every minute in turn, which is what this did until 2026-12: a quarterly cron
 * walked 390,000 minutes for its next three starts, four seconds of the event loop every minute
 * (bugs-fixed.md). It jumps instead, by the wall clock, to the next minute that could match. A
 * clock change inside a jump puts the wall clock somewhere the sum did not — past midnight on a
 * 23-hour day — so the offset is compared at both ends, and on a change the jump stops at the
 * change itself: every minute before it is still on the old clock, inside the field that failed.
 */
function firstMatch(cron, start, limit, tz) {
  let p = null
  for (let t = start; t < limit; ) {
    p ||= partsIn(t, tz)
    const skip = Math.min(minutesToCandidate(cron, p), MAX_JUMP)
    if (!skip) {
      if (!isRepeat(cron, t, p, tz)) return t
      t += MINUTE
      p = null
      continue
    }
    const offset = wallMs(p) - t
    let next = t + skip * MINUTE
    let q = partsIn(next, tz)
    if (wallMs(q) - next !== offset) {
      // The first minute on the new clock: at most one change lies in (t, next].
      let lo = t
      while (next - lo > MINUTE) {
        const mid = lo + Math.floor((next - lo) / MINUTE / 2) * MINUTE
        const r = partsIn(mid, tz)
        if (wallMs(r) - mid === offset) lo = mid
        else [next, q] = [mid, r]
      }
    }
    t = next
    p = q
  }
  return 0
}

/** The next matching minute strictly after `fromMs`, within a year, or 0. */
export function nextMatch(cron, fromMs, tz) {
  const start = Math.floor(fromMs / MINUTE) * MINUTE + MINUTE
  return firstMatch(cron, start, start + 366 * 24 * 60 * MINUTE, tz)
}

/** Up to `n` matching minutes after `fromMs`, soonest first — what a person checks a routine by. */
export function nextMatches(cron, fromMs, tz, n) {
  const out = []
  for (let t = fromMs; out.length < n; ) {
    t = nextMatch(cron, t, tz)
    if (!t) break
    out.push(t)
  }
  return out
}

const clock12 = (h, m) => `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
const DAY_WORDS = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays']
const ordinal = (n) => `${n}${[11, 12, 13].includes(n % 100) ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`
const and = (words) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`)

/**
 * An expression in words, in the routine's own wall clock: "Weekdays at 9:00 AM". Only the
 * shapes people write; anything else is said as the expression itself, because a sentence that
 * is nearly right about when a run happens is worse than the cron a person can read.
 */
export function describeCron(expression) {
  let c
  try {
    c = parseCron(expression)
  } catch {
    return `cron \`${String(expression || '').trim()}\``
  }
  const [mi, h, dom, mon, dow] = c.expression.split(' ')
  const single = (s) => /^\d+$/.test(s)
  const fallback = `cron \`${c.expression}\``
  if (mon !== '*') return fallback
  if (single(mi) && single(h)) {
    const at = `at ${clock12(Number(h), Number(mi))}`
    if (dom === '*') {
      const days = [...c.dow.set].sort((a, b) => a - b)
      if (dow === '*' || days.length === 7) return `Every day ${at}`
      if (days.join() === '1,2,3,4,5') return `Weekdays ${at}`
      if (days.join() === '0,6') return `Weekends ${at}`
      return `${and(days.map((d) => DAY_WORDS[d]))} ${at}`
    }
    if (dow === '*' && single(dom)) return `On the ${ordinal(Number(dom))} of every month ${at}`
    if (dow === '*' && dom.toUpperCase() === 'L') return `On the last day of every month ${at}`
    return fallback
  }
  if (dom !== '*' || dow !== '*') return fallback
  if (single(mi) && h === '*') return `Every hour at :${mi.padStart(2, '0')}`
  if (h === '*' && mi === '*') return 'Every minute'
  const step = /^\*\/(\d+)$/.exec(mi)
  if (step && h === '*') return `Every ${step[1]} minutes`
  return fallback
}

/** An instant as ISO 8601 in a timezone, with its offset: `2026-10-06T09:00-04:00`. */
export function isoIn(ms, tz) {
  const parts = {}
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZoneName: 'longOffset' })
  for (const p of f.formatToParts(new Date(ms))) parts[p.type] = p.value
  const offset = String(parts.timeZoneName || '').replace('GMT', '') || '+00:00'
  return `${parts.year}-${parts.month}-${parts.day}T${String(Number(parts.hour) % 24).padStart(2, '0')}:${parts.minute}${offset}`
}

/**
 * Every matching minute in `(fromMs, toMs]`, oldest first — what a runner owes after a gap. The
 * same jumps as `nextMatch`: the tick asks for one minute, but the first after a night down asks
 * for hundreds per trigger.
 */
export function matchesBetween(cron, fromMs, toMs, tz) {
  const out = []
  const limit = Math.floor(toMs / MINUTE) * MINUTE + MINUTE
  for (let t = Math.floor(fromMs / MINUTE) * MINUTE + MINUTE; (t = firstMatch(cron, t, limit, tz)); t += MINUTE) out.push(t)
  return out
}
