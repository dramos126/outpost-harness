/**
 * A wait in the foreground is refused (launchers.md): a Bash call that does nothing but pass time
 * holds the person's messages until it returns, since the CLI hands a message over only as the
 * current call ends. A chat waited on its own background agents in a 9.5-minute
 * `until [ $(date +%s) -ge $end ]; do sleep 10; done`, and a question sent mid-turn sat behind
 * it. The CLI refuses a bare `sleep` itself; a loop around one got past it.
 *
 * Refused through the `PreToolUse` hook's answer (`/api/hook`), for a session Outpost started and
 * its own calls only — a subagent's wait holds no message, and a call sent to the background holds
 * nothing. Deliberately narrow, like `compound.mjs` and for the same reason: a wait it misses runs
 * as before, while a real command taken for a wait would be refused. So "only waits" means every
 * part is a sleep, an echo, clock arithmetic, or a loop whose condition compares numbers; a loop
 * that tests something real (`until curl …`, `while kill -0 …`, `[ -f … ]`) is waiting on a
 * condition and is left alone, and so is anything that does work after the wait.
 */

/** What the session is told instead, as the hook's reason. Sent only when one is refused (check:tokens). */
export const WAIT_REFUSAL =
  "Outpost refused this: a command that only waits holds the person's messages until it returns. End your turn instead; you are woken when your background agents or commands finish. To wait a set time, run the wait with run_in_background, which wakes you when it ends."

/** A sleep this long or longer, on its own, is a wait; a shorter one lets something settle. */
const SLEEP_MIN_S = 30

const UNIT_S = { '': 1, s: 1, m: 60, h: 3600, d: 86400 }
// The words a clock-only condition may hold: comparisons, numbers, variables and quoted text. No
// file test (`-f`), no `!`: a condition can see outside only through those or a command, and every
// command but `date` and `seq` was refused before it got here.
const COND_WORD = /^(?:-(?:ge|gt|le|lt|eq|ne)|[<>]=?|==?|!=|\d+|\$\{?\w+\}?|""|\[\[?|\]\]?|test)$/

/** Whether a Bash command only passes time (see the module comment). */
export function onlyWaits(command) {
  let s = String(command || '')
  if (!/\bsleep\b/.test(s) || s.includes('`')) return false
  // Command substitution only of the clock or a count: anything else runs something real.
  for (const m of s.matchAll(/\$\((?!\()\s*(\w+)/g)) if (m[1] !== 'date' && m[1] !== 'seq') return false
  s = s.replace(/\$\((?!\()[^()]*\)/g, '0')
  s = s.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""')
  s = s.replace(/(^|\s)#[^\n]*/g, '$1')
  // Arithmetic, its own `;` included (`for ((i=0;i<9;i++))`), is a number once nothing runs in it.
  s = s.replace(/\$?\(\([^()]*\)\)/g, '0')
  let loop = false
  let seconds = 0
  let slept = false
  for (let part of s.split(/;|&&|\|\||\||\n/)) {
    part = part.trim().replace(/^(?:do|then|else|\{)\s+/, '').trim()
    if (!part || /^(?:done|fi|\}|do|then)$/.test(part)) continue
    const sleep = /^sleep\s+(?:(\d+(?:\.\d+)?)([smhd]?)|\$\{?\w+\}?)$/.exec(part)
    if (sleep) {
      slept = true
      seconds += sleep[1] ? Number(sleep[1]) * UNIT_S[sleep[2]] : SLEEP_MIN_S
      continue
    }
    if (/^(?:echo|printf)(?:\s|$)/.test(part) || part === 'true' || part === ':') continue
    if (/^[A-Za-z_]\w*=\S*$/.test(part)) continue
    const cond = /^(?:until|while)\s+(.+)$/.exec(part)
    if (cond) {
      if (!clockOnly(cond[1])) return false
      loop = true
      continue
    }
    if (/^for\s+(?:\w+\s+in(?:\s+(?:\d+|\{\d+\.\.\d+\}|""))*|0)$/.test(part)) {
      loop = true
      continue
    }
    return false
  }
  return slept && (loop || seconds >= SLEEP_MIN_S)
}

/** A loop's condition that compares numbers — the clock, a counter — and tests nothing outside. */
function clockOnly(cond) {
  const c = cond.trim()
  if (c === 'true' || c === ':' || c === '0') return true
  if (!/^(?:\[\[?|test\b)/.test(c)) return false
  return c.split(/\s+/).every((w) => COND_WORD.test(w))
}

/**
 * The hook's answer for a `PreToolUse` payload: the CLI's deny with `WAIT_REFUSAL` as the reason
 * when it is the session's own foreground Bash call that only waits, else null. Whether the
 * session is one Outpost started is the caller's to ask: hooks are installed per user, and a
 * session somebody runs by hand reports here too.
 */
export function waitDecision(payload) {
  if (payload?.hook_event_name !== 'PreToolUse' || payload.tool_name !== 'Bash' || payload.agent_id) return null
  const input = payload.tool_input || {}
  if (input.run_in_background === true || !onlyWaits(input.command)) return null
  return { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: WAIT_REFUSAL }
}
