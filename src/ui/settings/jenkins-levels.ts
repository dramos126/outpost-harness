/**
 * Settings › Integrations › Jenkins › Jobs: a row per job with its level — whether a chat may
 * start or stop it (integrations-ci-levels.md). The markup, and what the list does (`LevelsList`),
 * with no document, so a test can run both; integrations.js puts them on the page.
 *
 * Every word from Jenkins or a repo is escaped, and what a job changes is said to be its
 * Jenkinsfile's words: a chat that may push there can write them.
 */
import { escape } from './escape.js'

export type LevelRow = {
  name: string
  level: 'free' | 'ask' | 'off'
  /** The owner chose the level; else it is the Jenkinsfile's or the default. */
  set: boolean
  what: string
  /** The level its Jenkinsfile says, or ''. */
  says: string
  waiting: '' | 'file' | 'changed'
  /** A change of the repos' lists that waits for the owner's yes (integrations-ci-lists.md). */
  move: { id: string; name: string; on: boolean }[]
  runs: string
  /** Whether a waiting job can be declined now: one that was free, only once what it runs was read. */
  canDecline: boolean
  /** What the job runs, as read for this row: sent back with `free`, so the server can tell it moved. '' until read. */
  print: string
  /** Why it cannot be free, or ''. */
  why: string
  note: string
}

const CHOICES = [
  ['free', 'Free'],
  ['ask', 'Ask'],
  ['off', 'Off'],
]

export function rowHtml(j: LevelRow): string {
  // Without a fingerprint to send back, `free` would be refused.
  const cannot = !j.print
  const lines = [
    j.what ? `Its Jenkinsfile says it changes: ${j.what}` : '',
    j.runs ? `Runs ${j.runs}` : '',
    !j.set && j.says && j.says === j.level ? `${j.says === 'off' ? 'Off' : 'Asks'} because its Jenkinsfile says so` : '',
    j.why ? `${j.says === 'free' && !j.set ? 'Its Jenkinsfile asks for free, but it' : 'It'} cannot be free: ${j.why}` : '',
    j.note,
  ].filter(Boolean)
  const waits = j.waiting === 'changed' ? 'What it runs has changed since you made it free. It asks until you confirm.' : 'Its Jenkinsfile asks for it to be free. It asks until you confirm.'
  const on = j.move.filter((m) => m.on).map((m) => m.name)
  const off = j.move.filter((m) => !m.on).map((m) => m.name)
  const move = [on.length ? `put it on ${on.join(' and ')}'s jobs` : '', off.length ? `take it off ${off.join(' and ')}'s` : ''].filter(Boolean).join(' and ')
  return `<div class="lvl-row" data-job="${escape(j.name)}"${j.waiting || move ? ' data-waiting' : ''}>
              <div class="lvl-job"><b>${escape(j.name)}</b>${lines.map((l) => `<span class="why">${escape(l)}</span>`).join('')}</div>
              <select class="select" aria-label="Level of ${escape(j.name)}">${CHOICES.map(([v, says]) => `<option value="${v}"${v === j.level ? ' selected' : ''}${v === 'free' && cannot && j.level !== 'free' ? ' disabled' : ''}>${says}</option>`).join('')}</select>${
                j.waiting
                  ? `
              <div class="lvl-wait"><span>${waits}</span><button class="btn sm" type="button" data-level="confirm"${cannot ? ' disabled' : ''}>Confirm free</button><button class="btn sm ghost" type="button" data-level="decline"${j.canDecline ? '' : ' disabled'}>Decline</button></div>`
                  : ''
              }${
                move
                  ? `
              <div class="lvl-wait"><span>${escape(`By what its builds check out, Outpost would ${move}. You set that by hand, so it asks.`)}</span><button class="btn sm" type="button" data-level="move-yes">Approve</button><button class="btn sm ghost" type="button" data-level="move-no">Keep mine</button></div>`
                  : ''
              }
            </div>`
}

/** The list, waiting jobs first as the server sorts them; `lost` is where a store that did not parse was kept. */
export const levelsHtml = ({ jobs, lost = '' }: { jobs: LevelRow[]; lost?: string }): string =>
  (lost
    ? `<div class="lvl-wait"><span>The saved levels could not be read, so every job asks and none you had turned off is known. The file is kept as <code>${escape(lost)}</code>. Set your levels again, then put this note away.</span><button class="btn sm" type="button" data-level="found">Done</button></div>`
    : '') + jobs.map(rowHtml).join('')

type Answer = { ok: boolean; error?: string }
export type LevelsApi = {
  list: (look: boolean) => Promise<Answer & { jobs: LevelRow[]; lost?: string }>
  one: (job: string) => Promise<Answer & { row?: LevelRow }>
  save: (body: object) => Promise<Answer & { row?: LevelRow | null }>
}
export type LevelsView = {
  /** Draw the whole list. */
  all: (html: string) => void
  /** Draw one row again, in its place. */
  one: (job: string, html: string) => void
  /** Take a row's controls out of use while it is saved. */
  hold: (job: string) => void
  say: (text: string, kind?: 'off' | 'err') => void
}

/**
 * The list as the page holds it: read twice — as saved, at once, then with what each job runs, which
 * asks Jenkins for every config and fetches repos — and after that a job at a time.
 */
export class LevelsList {
  rows: LevelRow[] = []
  lost = ''
  api: LevelsApi
  view: LevelsView
  /** Rows being saved, and for each saved one when: a list asked for before that is older than it. */
  busy = new Set<string>()
  savedAt = new Map<string, number>()
  clock = 0
  asked = 0

  constructor(api: LevelsApi, view: LevelsView) {
    this.api = api
    this.view = view
  }

  async load(): Promise<void> {
    const asked = ++this.asked
    this.view.say('Asking Jenkins…')
    try {
      for (const look of [false, true]) {
        const began = ++this.clock
        const res = await this.api.list(look)
        // A slower earlier answer must not paint over a later one.
        if (asked !== this.asked) return
        if (!res.ok) throw new Error(`The jobs could not be read: ${res.error}`)
        this.take(res.jobs, res.lost || '', began)
        this.view.say(!res.jobs.length ? 'Jenkins lists no jobs.' : look ? '' : 'Reading what each job runs…')
      }
    } catch (err) {
      if (asked === this.asked) this.view.say((err as Error).message || 'The jobs could not be read', 'err')
    }
  }

  /** Nothing to list, and any answer on its way is dropped. */
  clear(why: string): void {
    this.asked++
    this.rows = []
    this.lost = ''
    this.drawAll()
    this.view.say(why)
  }

  /** Paint an answer, but for the rows saved since it was asked for. The same jobs keep their places: a row does not move under a finger. */
  take(jobs: LevelRow[], lost: string, began: number): void {
    const old = new Map(this.rows.map((r) => [r.name, r]))
    const now = new Map(jobs.map((j) => [j.name, (this.busy.has(j.name) || (this.savedAt.get(j.name) || 0) > began) && old.get(j.name) || j]))
    const same = lost === this.lost && old.size === now.size && this.rows.every((r) => now.has(r.name))
    this.lost = lost
    if (!same) {
      this.rows = [...now.values()]
      this.drawAll()
      return
    }
    this.rows = this.rows.map((r) => now.get(r.name) as LevelRow)
    for (const r of this.rows) if (JSON.stringify(r) !== JSON.stringify(old.get(r.name))) this.view.one(r.name, rowHtml(r))
  }

  drawAll(): void {
    this.view.all(levelsHtml({ jobs: this.rows, lost: this.lost }))
    for (const name of this.busy) this.view.hold(name)
  }

  /** Save one job's level, a Confirm or a Decline, or the answer on its lists, and draw its row as the server then has it. */
  async send(job: string, body: { level?: string; decline?: boolean; move?: 'yes' | 'no' }): Promise<void> {
    const at = this.rows.find((r) => r.name === job)
    if (!at || this.busy.has(job)) return
    this.busy.add(job)
    this.view.hold(job)
    let row: LevelRow | null | undefined
    let refused = ''
    try {
      row = (await this.api.save({ job, ...body, print: at.print, ...(body.move ? { moves: at.move } : {}) })).row
    } catch (err) {
      refused = (err as Error).message || 'That was not saved'
      // A refusal usually means the row was out of date.
      row = await this.api.one(job).then((r) => r.row, () => null)
    }
    this.busy.delete(job)
    this.savedAt.set(job, ++this.clock)
    // With no answer to either, the row as last known: usable again, not showing what was not saved.
    const now = row || this.rows.find((r) => r.name === job)
    if (now) {
      this.rows = this.rows.map((r) => (r.name === job ? now : r))
      this.view.one(job, rowHtml(now))
    }
    this.view.say(refused, refused ? 'err' : 'off')
  }

  /** Put the note of a lost store away. */
  async found(): Promise<void> {
    try {
      await this.api.save({ found: true })
    } catch (err) {
      return this.view.say((err as Error).message || 'That was not saved', 'err')
    }
    this.lost = ''
    this.drawAll()
  }
}
