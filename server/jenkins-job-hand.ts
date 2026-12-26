/**
 * What the card of a rewrite or a restore says of a job's config (integrations-ci-jobs-hand.md):
 * what it drops or brings back, what it changes, and what it keeps. Pure, and the one place a
 * value of a hand-made config reaches a card — so only the values docs/proposals/jenkins-jobs.md
 * allows, each for its reason: the repo by its name alone (`remoteRepo`), never the address; the
 * branch and script path, which `jenkins_job_info` answers already; a credential's id; a
 * parameter's name when it is an identifier; a cron spec when every line parses. Never a
 * description, display name, parameter default, script, token, extension's settings or address.
 */
import { remoteRepo } from './integrations.mjs'
import { scrub } from './search/index.mjs'
import { capped, first, parseXml, safe, shortName } from './jenkins-job-xml.ts'

/** A parameter's name shown only when it is an identifier: anything else could be any text. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
/** A credential's id, as Jenkins lets one be typed: an id, not a secret. */
const CREDENTIAL_ID = /^[A-Za-z0-9_.-]{1,128}$/
const CRON_WORD = /^@(?:yearly|annually|monthly|weekly|daily|midnight|hourly)$/
const CRON_FIELD = /^(?:[0-9H*/,-]|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|sun|mon|tue|wed|thu|fri|sat)+$/i
const ZONE = /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}$/
const CONTROL = /[\u0000-\u001f\u007f-\u009f\p{Zl}\p{Zp}]/gu

/** A zone Node knows by that name: a fixed list, so no room for anything else. */
function knownZone(z: string): boolean {
  if (!ZONE.test(z)) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: z })
    return true
  } catch {
    return false
  }
}

/**
 * A cron spec as it may be shown, or null: every line that is not a comment five fields of
 * digits, `H`, `*`, `/`, `,`, `-` and month or day names, an `@daily`-style word, or `TZ=<zone>`.
 * A fixed grammar has no room for a token; one line that does not parse hides the whole spec.
 * Comment lines are left out of what is shown.
 */
export function cronShown(spec: string): string | null {
  const lines = String(spec || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
  if (!lines.length) return null
  for (const l of lines) {
    if (CRON_WORD.test(l)) continue
    const tz = /^TZ=(\S+)$/.exec(l)
    if (tz) {
      if (!knownZone(tz[1])) return null
      continue
    }
    const f = l.split(/\s+/)
    if (f.length !== 5 || !f.every((x) => CRON_FIELD.test(x))) return null
  }
  const out = lines.join(', ')
  return scrub(out) === out ? out : null
}

/**
 * A repo, branch or script path as a card shows it: on one line, cut, and not at all when `scrub`
 * would change it (`safe`) — a value shaped like a secret is hidden whole, not half-redacted.
 */
const shown = (v: string): string => {
  const s = safe(String(v || '').replace(CONTROL, ' ').trim())
  return s.length > 120 ? `${s.slice(0, 119)}…` : s
}
const idShown = (v: string): string => (!v ? '(none)' : CREDENTIAL_ID.test(v) ? safe(v) : '(an id Outpost does not show)')

/** A trigger in `<properties>` or the job's own `<triggers>`, by kind; its spec only when it parses as cron. */
function triggerWords(t: { name: string; kids: { name: string; text: string }[] }): string {
  const spec = t.kids.find((k) => k.name === 'spec')?.text || ''
  const cls = shortName(t.name)
  if (cls === 'TimerTrigger') return `a schedule (${cronShown(spec) ?? 'not shown'})`
  if (cls === 'SCMTrigger') return `SCM polling (${cronShown(spec) ?? 'not shown'})`
  if (cls === 'GitHubPushTrigger') return 'a GitHub push trigger'
  return `a trigger (${cls})`
}

/**
 * What `<properties>` holds, by kind — what a rewrite or restore keeps as Jenkins has it:
 * `2 parameters (HOST, DRY_RUN)`, `a schedule (H 3 * * *)`, `a build discarder`.
 */
export function propertiesWords(xml: string): string[] {
  const props = parseXml(xml)?.kids.find((k) => k.name === 'properties')
  const out: string[] = []
  for (const p of props?.kids || []) {
    const cls = shortName(p.name)
    if (cls === 'ParametersDefinitionProperty') {
      const defs = first(p, 'parameterDefinitions')?.kids || []
      const names = defs.map((d) => (d.kids.find((k) => k.name === 'name')?.text || '').trim())
      const ok = names.filter((x) => IDENTIFIER.test(x) && scrub(x) === x)
      const hidden = names.length - ok.length
      const list = [...capped(ok), ...(hidden ? [`${hidden} not shown`] : [])]
      out.push(`${names.length} ${names.length === 1 ? 'parameter' : 'parameters'}${list.length ? ` (${list.join(', ')})` : ''}`)
    } else if (cls === 'PipelineTriggersJobProperty') {
      for (const t of first(p, 'triggers')?.kids || []) out.push(triggerWords(t))
    } else if (cls === 'BuildDiscarderProperty') out.push('a build discarder')
    else if (cls === 'DisableConcurrentBuildsJobProperty') out.push('no concurrent builds')
    else out.push(cls)
  }
  return capped(out)
}

export type Shown = { repo: string; branch: string; script: string; credential: string }

/** A Pipeline from SCM job's fields as a card may show them (`checkJob`'s `fields`). */
export const fieldsShown = (f: { url: string; branch: string; script: string; credential: string }): Shown => ({
  repo: f.url ? safe(remoteRepo(f.url)) : '',
  branch: shown(f.branch),
  script: shown(f.script),
  credential: f.url ? idShown(f.credential) : '',
})

/**
 * `repo a → b; branch a → b; …` for each field both have that differs. A Pipeline script job has
 * none: its inline script is in what is dropped or brought back.
 */
export function fieldChanges(from: Shown, to: Shown): string[] {
  const out: string[] = []
  const pairs: [keyof Shown, string][] = [['repo', 'repo'], ['branch', 'branch'], ['script', 'script'], ['credential', 'checkout credential']]
  for (const [k, words] of pairs) if (from[k] && to[k] && from[k] !== to[k]) out.push(`${words} ${from[k]} → ${to[k]}`)
  return out
}

/** `its description (2 lines)`, or nothing for an empty one; its marker is not a line of it. */
export function descriptionWords(description: string): string[] {
  const lines = String(description || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && l !== 'Made by Outpost.')
  return lines.length ? [`its description (${lines.length} ${lines.length === 1 ? 'line' : 'lines'})`] : []
}
