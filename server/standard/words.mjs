/** How failing rules are listed to a session: the commit-time report's and the push gate's lines. */

/**
 * A line per finding, `room` bytes at most: whole lines only, then how many were left out.
 * `failing` is `[{ rule, findings, count? }]`, a finding its text; `count` when `findings` was
 * already cut short.
 */
export function findingLines(failing, room) {
  const lines = failing.flatMap((r) => r.findings.map((f) => `- ${r.rule}: ${f}`.replace(/\s+/g, ' ').slice(0, 300)))
  const total = failing.reduce((n, r) => n + (r.count ?? r.findings.length), 0)
  const more = (n) => `…and ${n} more. Failing: ${failing.map((r) => r.rule).join(', ')}.`
  const kept = []
  // Room is kept for the longest last line there could be, so a cut never drops a rule's name.
  let left = room - Buffer.byteLength(more(total))
  for (const line of lines) {
    left -= Buffer.byteLength(line) + 1
    if (left < 0) break
    kept.push(line)
  }
  return total > kept.length ? [...kept, more(total - kept.length)] : kept
}
