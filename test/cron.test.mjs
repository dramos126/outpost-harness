// Cron (docs/modules/routines-triggers.md): `L`, the month's last day, read in the routine's own
// zone; and the jumps `nextMatch` and `matchesBetween` make, held to the minute-by-minute walk
// they replaced, with the repeated hour's rule added to the walk.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describeCron, matches, matchesBetween, nextMatch, nextMatches, parseCron, partsIn } from '../server/state/cron.mjs'

const NY = 'America/New_York'
const at = (iso) => Date.parse(iso)
const MIN = 60000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

test('L is the last day of each month, leap years and short months included', () => {
  const c = parseCron('30 15 L * *')
  const days = nextMatches(c, at('2027-01-01T00:00:00Z'), NY, 4).map((ms) => new Date(ms).toISOString())
  assert.deepEqual(days, ['2027-01-31T20:30:00.000Z', '2027-02-28T20:30:00.000Z', '2027-03-31T19:30:00.000Z', '2027-04-30T19:30:00.000Z'])
  assert.ok(matches(c, at('2028-02-29T20:30:00Z'), NY))
  assert.ok(!matches(c, at('2028-02-28T20:30:00Z'), NY))
})

test('L is read in the zone: 23:30 on the 31st in New York is already the 1st in UTC', () => {
  const c = parseCron('30 23 L * *')
  assert.ok(matches(c, at('2026-11-01T03:30:00Z'), NY))
  assert.ok(!matches(c, at('2026-11-01T03:30:00Z'), 'UTC'))
})

test('L joins a list, stays OR-ed with a weekday, and belongs in day-of-month only', () => {
  const c = parseCron('0 9 15,L * *')
  assert.ok(matches(c, at('2027-06-15T13:00:00Z'), NY))
  assert.ok(matches(c, at('2027-06-30T13:00:00Z'), NY))
  assert.ok(!matches(c, at('2027-06-29T13:00:00Z'), NY))
  assert.ok(matches(parseCron('0 9 L * 1'), at('2027-06-28T13:00:00Z'), NY), 'a Monday matches too')
  assert.throws(() => parseCron('0 9 * * L'), /day-of-month field only/)
  assert.throws(() => parseCron('0 9 L-3 * *'), /not a number/)
})

test('L is said in words', () => {
  assert.equal(describeCron('30 15 L * *'), 'On the last day of every month at 3:30 PM')
})

// ── the jump, against the walk ─────────────────────────────────────────────────────────────

// The walk cron.mjs did until 2026-12, kept as the oracle: every minute in turn, matched by the
// predicate as it was then, less a second pass where the hours are named. Its clock reads are memoised, which changes no answer and makes
// thousands of cases affordable; it is only ever asked inside the windows below.
const reads = new Map()
function partsAt(ms, tz) {
  let zone = reads.get(tz)
  if (!zone) reads.set(tz, (zone = new Map()))
  let p = zone.get(ms)
  if (!p) zone.set(ms, (p = partsIn(ms, tz)))
  return p
}
const daysIn = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate()
// The repeat found the slow way: an earlier minute, up to three hours back, read the same.
function hadAlready(ms, tz) {
  const read = (at) => Object.values(partsAt(at, tz)).join()
  const now = read(ms)
  for (let back = 1; back <= 180; back++) if (read(ms - back * MIN) === now) return true
  return false
}
function oldMatches(cron, ms, tz) {
  const t = partsAt(ms, tz)
  if (!cron.minute.set.has(t.minute) || !cron.hour.set.has(t.hour) || !cron.month.set.has(t.month)) return false
  const domOk = cron.dom.set.has(t.day) || (cron.dom.last && t.day === daysIn(t.year, t.month))
  const dowOk = cron.dow.set.has(t.weekday)
  const dayOk = cron.dom.star ? cron.dow.star || dowOk : cron.dow.star ? domOk : domOk || dowOk
  return dayOk && (cron.hour.set.size === 24 || !hadAlready(ms, tz))
}
/** The old `nextMatch`, its year cut short at `until`. */
function oldNextMatch(cron, fromMs, tz, until) {
  const start = Math.floor(fromMs / 60000) * 60000 + 60000
  const limit = Math.min(start + 366 * 24 * 60 * 60000, until)
  for (let t = start; t < limit; t += 60000) {
    if (oldMatches(cron, t, tz)) return t
  }
  return 0
}
function oldMatchesBetween(cron, fromMs, toMs, tz) {
  const out = []
  const start = Math.floor(fromMs / 60000) * 60000 + 60000
  const end = Math.floor(toMs / 60000) * 60000
  for (let t = start; t <= end; t += 60000) if (oldMatches(cron, t, tz)) out.push(t)
  return out
}

// A seeded generator, so a failure names a case that can be run again.
function mulberry32(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rand = mulberry32(20261211)
const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1))
const pick = (list) => list[Math.floor(rand() * list.length)]

/** One field: `*` or a list of one to three parts, each a value, a range or a step; `hot` values are the edges worth hitting. */
function field(lo, hi, { star, hot, last = false }) {
  if (rand() < star) return rand() < 0.2 ? `*/${int(2, Math.max(2, (hi - lo) >> 1))}` : '*'
  const value = () => (rand() < 0.5 ? pick(hot) : int(lo, hi))
  const part = () => {
    if (last && rand() < 0.3) return 'L'
    const a = value()
    switch (int(0, 3)) {
      case 0:
        return String(a)
      case 1:
        return `${a}-${int(a, hi)}`
      case 2:
        return `${a}-${int(a, hi)}/${int(1, 5)}`
      default:
        return `${a}/${int(2, 10)}`
    }
  }
  return Array.from({ length: int(1, 3) }, part).join(',')
}
const randomCron = () =>
  [
    field(0, 59, { star: 0.05, hot: [0, 1, 15, 29, 30, 31, 45, 59] }),
    field(0, 23, { star: 0.25, hot: [0, 1, 2, 3, 22, 23] }),
    field(1, 31, { star: 0.5, hot: [1, 28, 29, 30, 31], last: true }),
    field(1, 12, { star: 0.6, hot: [1, 2, 3, 4, 10, 11, 12] }),
    field(0, 7, { star: 0.6, hot: [0, 1, 5, 6, 7] }),
  ].join(' ')

// Six shapes people write: quarterly, the month's last day, weekly, weekdays, daily, twice daily.
// The quarterly one falls in the half hour Lord Howe's clocks repeat on 4 April 2027.
const SIX = ['45 1 4 1,4,7,10 *', '30 15 L * *', '0 11 * * 4', '30 13 * * 1-5', '30 0 * * *', '0 6,18 * * *']

// Lord Howe's clocks move by half an hour; Kolkata's never move.
const ZONES = ['America/New_York', 'Europe/London', 'Asia/Kolkata', 'Australia/Lord_Howe']

/** Every clock change in a zone between two instants, as the first minute on the new clock. */
function changesIn(tz, from, to) {
  const offset = (ms) => {
    const p = partsIn(ms, tz)
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - ms
  }
  const out = []
  let before = offset(from)
  for (let t = from + 6 * HOUR; t < to; t += 6 * HOUR) {
    if (offset(t) === before) continue
    let lo = t - 6 * HOUR
    let hi = t
    while (hi - lo > MIN) {
      const mid = lo + Math.floor((hi - lo) / MIN / 2) * MIN
      if (offset(mid) === before) lo = mid
      else hi = mid
    }
    out.push(hi)
    before = offset(hi)
  }
  return out
}

// Around each clock change of 2027, and the ends of a 28-day February, a 30-day month, the year
// and a leap February: four days either side, long enough for a capped week's jump to cross one.
const EDGES = [at('2027-03-01T00:00:00Z'), at('2027-05-01T00:00:00Z'), at('2028-01-01T00:00:00Z'), at('2028-03-01T00:00:00Z')]
const WINDOWS = ZONES.flatMap((tz) => {
  const changes = changesIn(tz, at('2027-01-01T00:00:00Z'), at('2028-01-01T00:00:00Z'))
  return [...changes, ...EDGES].map((anchor) => ({ tz, anchor, from: anchor - 4 * DAY, to: anchor + 4 * DAY, change: changes.includes(anchor) }))
})

/** Starting points in a window: just around its anchor, then anywhere, some off the minute. */
const startsIn = (w) => [w.anchor - 61 * MIN, w.anchor - 30 * MIN, w.anchor - MIN, w.anchor, w.anchor + MIN, ...Array.from({ length: 3 }, () => w.from + int(0, (w.to - w.from) / MIN - 1) * MIN + int(0, 59) * 1000)]

function agrees(expression, w) {
  const cron = parseCron(expression)
  const where = `${expression} in ${w.tz} near ${new Date(w.anchor).toISOString()}`
  for (const from of startsIn(w)) {
    const old = oldNextMatch(cron, from, w.tz, w.to)
    const now = nextMatch(cron, from, w.tz)
    if (old) assert.equal(now, old, `nextMatch of ${where} from ${new Date(from).toISOString()}`)
    else assert.ok(now === 0 || now >= w.to, `nextMatch of ${where} from ${new Date(from).toISOString()}: ${new Date(now).toISOString()}, where the walk found none`)
  }
  const a = w.from + int(0, (w.to - w.from) / MIN) * MIN
  const b = rand() < 0.3 ? w.to : Math.min(w.to, a + int(0, 2 * 24 * 60) * MIN)
  assert.deepEqual(matchesBetween(cron, a, b, w.tz), oldMatchesBetween(cron, a, b, w.tz), `matchesBetween of ${where}, ${new Date(a).toISOString()} to ${new Date(b).toISOString()}`)
  for (let i = 0; i < 10; i++) {
    const t = w.from + int(0, (w.to - w.from) / MIN - 1) * MIN
    assert.equal(matches(cron, t, w.tz), oldMatches(cron, t, w.tz), `matches of ${where} at ${new Date(t).toISOString()}`)
  }
}

test('the windows hold two clock changes in each zone that has them, Lord Howe half an hour', () => {
  for (const tz of ZONES) assert.equal(WINDOWS.filter((w) => w.tz === tz && w.change).length, tz === 'Asia/Kolkata' ? 0 : 2, tz)
  const lordHowe = WINDOWS.find((w) => w.tz === 'Australia/Lord_Howe' && w.change)
  const before = partsIn(lordHowe.anchor - MIN, lordHowe.tz)
  const after = partsIn(lordHowe.anchor, lordHowe.tz)
  assert.equal(Math.abs(after.hour * 60 + after.minute - (before.hour * 60 + before.minute + 1)), 30)
})

test('six everyday expressions agree with the walk, in every zone and window', () => {
  for (const expression of SIX) for (const w of WINDOWS) agrees(expression, w)
})

test('random expressions agree with the walk, around clock changes and month and year ends', () => {
  for (let i = 0; i < 160; i++) {
    const expression = randomCron()
    for (const w of [pick(WINDOWS), pick(WINDOWS)]) agrees(expression, w)
  }
})

// ── the hour the clocks go back ────────────────────────────────────────────────────────────

// 2026-11-01 in New York: 01:00 to 01:59 happens from 05:00Z, and again from 06:00Z.
const between = (expression, from, to, tz = NY) => matchesBetween(parseCron(expression), at(from), at(to), tz).map((ms) => new Date(ms).toISOString())
const nightOf = (expression, tz) => between(expression, '2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', tz)
const onTheFirst = (...times) => times.map((t) => `2026-11-01T${t}:00.000Z`)

test('a schedule that names an hour matches only the first of the two', () => {
  const c = parseCron('0 1 * * *')
  assert.deepEqual(nightOf('0 1 * * *'), onTheFirst('05:00'))
  assert.ok(matches(c, at('2026-11-01T05:00:30Z'), NY))
  assert.ok(!matches(c, at('2026-11-01T06:00:30Z'), NY))
  assert.deepEqual(nextMatches(c, at('2026-11-01T04:00:00Z'), NY, 2).map((ms) => new Date(ms).toISOString()), ['2026-11-01T05:00:00.000Z', '2026-11-02T06:00:00.000Z'])
  // What is owed after a restart between the two, or into the second hour: nothing.
  assert.deepEqual(between('0 1 * * *', '2026-11-01T05:30:00Z', '2026-11-01T06:30:00Z'), [])
  assert.deepEqual(nightOf('*/15 1 * * *'), onTheFirst('05:00', '05:15', '05:30', '05:45'))
  assert.equal(nightOf('0 0-22 * * *').length, 22, 'all hours but one is still naming them')
})

test('a schedule that takes every hour runs through both', () => {
  assert.deepEqual(between('*/15 * * * *', '2026-11-01T04:59:00Z', '2026-11-01T06:59:00Z'), onTheFirst('05:00', '05:15', '05:30', '05:45', '06:00', '06:15', '06:30', '06:45'))
  assert.deepEqual(between('0 * * * *', '2026-11-01T04:59:00Z', '2026-11-01T06:59:00Z'), onTheFirst('05:00', '06:00'))
  assert.ok(matches(parseCron('0 * * * *'), at('2026-11-01T06:00:00Z'), NY))
  assert.deepEqual(nightOf('0 0-23 * * *'), nightOf('0 * * * *'))
  assert.deepEqual(nightOf('0 */1 * * *'), nightOf('0 * * * *'))
})

test('half an hour repeated counts the same, and a zone with no clock change is as before', () => {
  // Lord Howe, 2027-04-04: 02:00 goes back to 01:30.
  assert.deepEqual(between('15,45 1 * * *', '2027-04-03T13:00:00Z', '2027-04-03T17:00:00Z', 'Australia/Lord_Howe'), ['2027-04-03T14:15:00.000Z', '2027-04-03T14:45:00.000Z'])
  assert.deepEqual(nightOf('0 1 * * *', 'Asia/Kolkata'), onTheFirst('19:30'))
})

test('a minute the clocks skip is never matched, and the next day is', () => {
  const runs = nextMatches(parseCron('30 2 * * *'), at('2027-03-13T12:00:00Z'), NY, 2).map((ms) => new Date(ms).toISOString())
  assert.deepEqual(runs, ['2027-03-15T06:30:00.000Z', '2027-03-16T06:30:00.000Z'])
})

test('the next starts of the six are what a walk answers', () => {
  // Worked out by a separate minute-by-minute walk, not by nextMatch.
  const want = {
    '45 1 4 1,4,7,10 *': ['2027-01-04T06:45:00.000Z', '2027-04-04T05:45:00.000Z', '2027-07-04T05:45:00.000Z'],
    '30 15 L * *': ['2026-12-31T20:30:00.000Z', '2027-01-31T20:30:00.000Z', '2027-02-28T20:30:00.000Z'],
    '0 11 * * 4': ['2026-12-17T16:00:00.000Z', '2026-12-24T16:00:00.000Z', '2026-12-31T16:00:00.000Z'],
    '30 13 * * 1-5': ['2026-12-11T18:30:00.000Z', '2026-12-14T18:30:00.000Z', '2026-12-15T18:30:00.000Z'],
    '30 0 * * *': ['2026-12-12T05:30:00.000Z', '2026-12-13T05:30:00.000Z', '2026-12-14T05:30:00.000Z'],
    '0 6,18 * * *': ['2026-12-11T23:00:00.000Z', '2026-12-12T11:00:00.000Z', '2026-12-12T23:00:00.000Z'],
  }
  for (const expression of SIX) assert.deepEqual(nextMatches(parseCron(expression), at('2026-12-11T15:00:00Z'), NY, 3).map((ms) => new Date(ms).toISOString()), want[expression], expression)
})

test('the six together cost well under 50 ms, where the walk takes seconds', () => {
  // The zone's formatter is made once per process, not per minute; make it before the clock starts.
  partsIn(Date.now(), NY)
  const started = performance.now()
  for (const expression of SIX) nextMatches(parseCron(expression), at('2026-12-11T15:00:00Z'), NY, 3)
  const took = performance.now() - started
  assert.ok(took < 50, `${took.toFixed(1)} ms`)
})

test('a date that never comes answers none, without walking a year', () => {
  const started = performance.now()
  assert.equal(nextMatch(parseCron('0 0 30 2 *'), at('2026-12-11T15:00:00Z'), NY), 0)
  assert.deepEqual(matchesBetween(parseCron('0 0 30 2 *'), at('2026-12-11T15:00:00Z'), at('2027-12-11T15:00:00Z'), NY), [])
  assert.ok(performance.now() - started < 50)
})
