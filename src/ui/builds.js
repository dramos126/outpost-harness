/**
 * The Builds tab (ui.md *Builds*): the agent lane in the sidebar, to see how far a build has come,
 * stop it or take it over, pick up one that failed or stopped short, and resume merging after a deploy
 * that did. One short list across repos, with a chip a repo to see one alone: what needs you, what is
 * running, each stack of pull requests, what is up next, what finished. Its data is `GET /api/builds`
 * (lane.md, *The page*), read while the tab shows or a build is being watched.
 *
 * Every title, reason and error here is GitHub's or a run's words: all of it goes through `escape`,
 * and a link is drawn only for an `https://` address.
 */
import { checkRepoBuilds, fetchBuilds, pauseBuilds, resumeMerging, stopBuildRun, takeOverBuildRun } from '../api.js'
import { STATUS_LABEL, statusFor } from '../state/threads.js'
import { until } from './chat-list.js'
import { took } from './flow.js'
import { GLYPH, statusMark } from './marks.js'
import { modelLabel } from './models.js'
import { when } from './when.js'

const escape = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

/** While the tab shows: the queue's "looked" time, and whatever a push did not carry. */
const REFRESH_MS = 30000
/** A build's chat moves several times a second; its card does not need to. */
const GAP_MS = 2000
/** A reason longer than this, or of more lines, is cut to three lines with a button for the rest. */
const CUT_AT = 160

const NEEDS = {
  stuck: { word: 'Stuck', mark: 'blocked', lead: 'The build could not finish.' },
  aside: { word: 'Set aside', mark: 'blocked', lead: 'Outpost cannot read how its pull request stands, so it is set aside and the rest goes on. It is asked again, and goes on by itself once there is an answer. To give it up, close its issue. The last answer:' },
  'needs-you': { word: 'For you to check', mark: 'waiting', lead: 'A draft pull request waits for you to check it.' },
  review: { word: 'For you to merge', mark: 'waiting', lead: 'Its pull request waits for you to read and merge.' },
  taken: { word: 'Taken over', mark: 'waiting', lead: 'You took this over, and it is yours in its chat.' },
}

/** What a run that goes on with a pull request is doing. */
const DOING = { answer: () => 'answering your comment', review: (r) => `reviewing PR #${Number(r.pr?.number)}`, fix: () => 'changing what its review asked', red: () => 'fixing its failed checks', carry: (r) => `resolving a conflict with ${r.on ? 'what it stands on' : 'the branch it goes into'}` }

/** The five steps of a build, as the server words a stage; a review's also says its round. */
const STEPS = ['building', 'waiting for CI', 'review', 'fixing', 'waiting for you']

const capital = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '')

/** A stage in words; an `unknown` one is said to be, never guessed past. */
export const stageWord = (stage) => (stage === 'unknown' ? 'Stage not known' : capital(stage || ''))

/** Five small bars, past, current and to come; only the words beside them are read out. None for no stage or an unknown one. */
export function stageBars(stage) {
  const now = STEPS.indexOf(stage?.startsWith('review') ? 'review' : stage)
  if (now < 0) return ''
  return `<span class="lb-bars" aria-hidden="true">${STEPS.map((_, i) => (i < now ? '<i class="past"></i>' : i === now ? '<i class="now"></i>' : '<i></i>')).join('')}</span>`
}

/** How long something has waited, one unit of it: `now`, `20m`, `3h`, `2d`. */
export function age(ms) {
  const m = Math.floor(ms / 60000)
  if (!(m >= 1)) return 'now'
  if (m < 60) return `${m}m`
  return m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`
}

/** A session's tokens, short: `850`, `34k`, `1.2M`. */
const count = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n))

const link = (url, label) =>
  /^https:\/\//.test(url || '') ? `<a class="btn sm ghost" href="${escape(url)}" target="_blank" rel="noopener noreferrer">${escape(label)}</a>` : ''
const button = (act, label, { cls = '', data = {}, off = false } = {}) =>
  `<button type="button" class="btn sm${cls ? ` ${cls}` : ''}" data-act="${act}"${Object.entries(data)
    .map(([k, v]) => ` data-${k}="${escape(v)}"`)
    .join('')}${off ? ' disabled' : ''}>${escape(label)}</button>`
const note = (tone, html) => `<div class="lb-note ${tone}">${html}</div>`
const date = (iso) => escape(when(iso ? Date.parse(iso) : 0))

/** What a running build's session is doing, in the chat list's words: the hooks' and nothing else's. */
export function runningStatus(running, now = Date.now()) {
  if (running.taking) return { key: 'working', word: 'Taking over…', activity: '' }
  if (running.ended) return { key: '', word: 'The run has ended', activity: '' }
  if (running.stopping) return { key: 'working', word: 'Stopping…', activity: '' }
  const t = running.thread
  if (!t) return { key: 'working', word: running.preparing ? 'Making its chat ready' : 'Starting', activity: '' }
  const key = statusFor(t, now)
  // Not an end: a plan limit or an outage stopped it, and Outpost sends it on by itself.
  if (key === 'stalled' && t.retry?.nextAt) return { key, word: `${t.failure?.label || 'Stalled'} · goes on by itself ${until(t.retry.nextAt, now)}`, activity: '' }
  return { key, word: STATUS_LABEL[key] || key, activity: t.running ? t.activity || '' : '' }
}

/** The way into a row's chat: the chat itself where the list has it, else its run read only. */
function into(row, chatOf) {
  const chat = row.workspaceId ? chatOf(row.workspaceId) : null
  if (chat) return button('chat', chat.archived ? 'Restore chat' : 'Open chat', { cls: chat.archived ? '' : 'primary', data: { chat: chat.id } })
  return row.readable ? button('read', 'Read run', { data: { run: row.runId } }) : ''
}

/** A chat's pull request is its row's own number, and has no issue to link. */
const issueLink = (row) => (row.pr?.number === row.issue ? '' : link(row.url, `Issue #${row.issue}`))
const links = (row) => issueLink(row) + (row.pr ? link(row.pr.url, `PR #${row.pr.number}`) : '')

/** A reason in somebody's words, cut to three lines with a button for the rest; `key` remembers it open. */
function reasonBlock(why, key, open) {
  if (!why) return ''
  const long = why.length > CUT_AT || why.split('\n').length > 3
  const all = open.has(key)
  return (
    `<div class="lb-why${long && !all ? ' cut' : ''}">${escape(why)}</div>` +
    (long ? `<button type="button" class="lb-more" data-act="more" data-key="${escape(key)}">${all ? 'Show less' : 'Show all'}</button>` : '')
  )
}

/**
 * A row: a button of two lines, or of one without `words`, and under it, while open, what `detail()`
 * draws. `side` is HTML, `title` and `words` text.
 */
function item(key, { row }, { mark, issue, title, side = '', name = '', words = '', stage = '', cls = '', current = false, detail }) {
  const open = row === key
  return (
    `<div class="lb-item${cls}"${current ? ' aria-current="true"' : ''}>` +
    `<button type="button" class="lb-btn" data-act="row" data-key="${escape(key)}" aria-expanded="${open}">` +
    `<span class="lb-line">${mark}<span class="lb-title">${issue === undefined ? '' : `#${Number(issue)} `}${escape(title)}</span>${side ? `<span class="lb-side">${side}</span>` : ''}</span>` +
    (words ? `<span class="lb-line lb-under"><span class="lb-tag">${escape(name)}</span><span class="lb-words">${escape(words)}</span>${stageBars(stage)}</span>` : '') +
    `</button>` +
    (open ? `<div class="lb-open">${detail()}</div>` : '') +
    `</div>`
  )
}

const line = (text, cls = '') => (text ? `<div class="lb-sub${cls}">${escape(text)}</div>` : '')

function runningRow(r, ctx) {
  const { watching, busy } = ctx
  const status = runningStatus(r)
  const stopping = r.stopping || busy.has(`stop ${r.runId}`)
  const taking = r.taking || busy.has(`take ${r.runId}`)
  // One of the two is under way, or there is nothing left to do either to.
  const settled = stopping || taking || r.ended || !r.runId
  // The stage alone, but for what says it is not simply going on.
  const odd = r.stopping || r.taking || r.ended || status.key === 'stalled'
  return item(`running:${r.repo}#${r.issue}`, ctx, {
    mark: statusMark(status.key, status.word),
    issue: r.issue,
    title: r.title,
    side: `<span data-since="${Number(r.startedAt)}"></span>`,
    name: r.name,
    words: [stageWord(r.stage), odd || !r.stage ? status.word : ''].filter(Boolean).join(' · '),
    stage: r.stage,
    current: Boolean(watching) && watching === r.runId,
    detail: () => {
      const spent = [modelLabel(r.model), r.tokens ? `${count(r.tokens)} tokens` : ''].filter(Boolean)
      return (
        `<div class="lb-sub">running <span data-since="${Number(r.startedAt)}"></span>${spent.length ? ` · ${escape(spent.join(' · '))}` : ''}</div>` +
        line(DOING[r.kind]?.(r)) +
        line([status.word, status.activity].filter(Boolean).join(' · ')) +
        line(r.branch, ' mono') +
        `<div class="lb-acts">${button('read', 'Watch', { data: { run: r.runId }, off: !r.runId })}${links(r)}` +
        `<span class="far">${button('take', taking ? 'Taking over…' : 'Take over', { data: { run: r.runId }, off: settled || r.preparing })}` +
        `${button('stop', stopping ? 'Stopping…' : 'Stop', { cls: 'danger', data: { run: r.runId }, off: settled })}</span></div>`
      )
    },
  })
}

/** A repo whose deploy did not pass after a merge Outpost made: nothing more is merged by itself until the press. */
function stoppedRow(s, ctx) {
  return item(`stopped:${s.repo}`, ctx, {
    mark: statusMark('blocked'),
    title: 'Merging by itself stopped',
    side: s.at ? `<span data-age="${Number(s.at)}"></span>` : '',
    name: s.name,
    words: 'The deploy did not pass',
    cls: ' needs',
    detail: () =>
      line(s.at ? when(s.at) : '') +
      `<div class="lb-why">The deploy after a merge did not pass, so nothing more is merged by itself here. Nothing was reverted; builds and reviews go on.</div>` +
      s.jobs.map((j) => `<div class="lb-why">${escape(j.line)}</div>`).join('') +
      `<div class="lb-acts">${button('resume', 'Resume merging', { cls: 'primary', data: { repo: s.repo }, off: ctx.busy.has(`resume ${s.repo}`) })}` +
      s.pulls.map((p) => link(p.url, `PR #${p.number}`)).join('') +
      s.jobs.map((j) => link(j.url, 'Jenkins build')).join('') +
      `</div>`,
  })
}

function needsRow(n, ctx) {
  // A chat's the server merges by itself and has not (lane-review.md, *Merged by itself*).
  const held = n.hold ? `Outpost does not merge it by itself for now: ${n.hold}.` : ''
  const kind = held ? { ...NEEDS.review, lead: '' } : NEEDS[n.state] || NEEDS.stuck
  const key = `${n.repo}#${n.issue}`
  return item(`needs:${key}`, ctx, {
    mark: statusMark(kind.mark),
    issue: n.issue,
    title: n.title,
    side: n.at ? `<span data-age="${Number(n.at)}"></span>` : '',
    name: n.name,
    words: n.stage === 'unknown' ? `${kind.word} · stage not known` : kind.word,
    stage: n.stage,
    cls: ' needs',
    detail: () => {
      // What the state means, then why in the run's words or Outpost's; a stuck one's reason says both.
      const why = n.known ? n.summary : `Labelled agent:${n.state} on GitHub. Outpost has no record of its build.`
      const merge = n.state === 'taken' && n.pr ? ' Its pull request is yours to merge.' : ''
      const lead = n.known && (n.state !== 'stuck' || !why) ? `${kind.lead}${merge}` : ''
      const first = n.first ? `Merge PR #${Number(n.first)} first: this one stands on it.` : ''
      return (
        line(n.at ? when(n.at) : '') +
        (lead ? `<div class="lb-why">${escape(lead)}</div>` : '') +
        (held ? `<div class="lb-why">${escape(held)}</div>` : '') +
        (first ? `<div class="lb-why">${escape(first)}</div>` : '') +
        reasonBlock(why, key, ctx.open) +
        line(n.pending ? 'GitHub does not have this yet; Outpost is still trying.' : '') +
        `<div class="lb-acts">${into(n, ctx.chatOf)}${links(n)}</div>`
      )
    },
  })
}

/** Why a queued row waits, shut or open. In one list of every repo, "the one above" may be another repo's. */
function nextWhy(i) {
  const why = String(i.why || '')
  return i.pr ? why : why.replace(/^(PR #\d+: )?after the one above/, '$1ready to build')
}

/** A queued row's second line: a pull request's stage and what it waits for, else why the issue waits. */
function nextWords(i) {
  // The right of the row already names the pull request.
  const why = nextWhy(i).replace(/^PR #\d+: /, '')
  if (!i.pr) return capital(why)
  if (!i.stage) return capital(why)
  if (i.stage.startsWith('review') && why === 'its review is next') return `${stageWord(i.stage)} is next`
  const checks = 'waiting for its checks'
  if (i.stage === 'waiting for CI' && why.startsWith(checks)) return `${stageWord(i.stage)}${why.slice(checks.length)}`
  return [stageWord(i.stage), why].filter(Boolean).join(' · ')
}

function nextRow({ repo, i }, ctx) {
  return item(`next:${repo.repo}#${i.number}`, ctx, {
    mark: statusMark(''),
    issue: i.number,
    title: i.title,
    side: i.pr ? `PR #${Number(i.pr.number)}` : '',
    name: repo.name,
    words: nextWords(i) || 'Ready to build',
    stage: i.stage,
    detail: () => line([i.priority, nextWhy(i)].filter(Boolean).join(' · ')) +`<div class="lb-acts">${issueLink({ ...i, issue: i.number })}${i.pr ? link(i.pr.url, `PR #${i.pr.number}`) : ''}</div>`,
  })
}

/** A stack of pull requests, the first to merge first, and the whole of it on GitHub against the main branch. */
function stackSection(s) {
  const rows = s.rows
    .map((r) => {
      const place = r.on ? `merge after PR #${Number(r.on)}` : r.pr ? 'first to merge' : ''
      return (
        `<li class="lb-row"><span class="lb-title">#${Number(r.issue)} ${escape(r.title)}</span>` +
        `<div class="lb-sub">${escape([r.pr ? `PR #${r.pr.number}` : '', r.state].filter(Boolean).join(' · '))}</div>` +
        (place ? `<div class="lb-sub${r.on ? '' : ' lb-first'}">${escape(place)}</div>` : '') +
        (r.why ? `<div class="lb-sub">${escape(r.why)}</div>` : '') +
        `<div class="lb-acts">${link(r.url, `Issue #${r.issue}`)}${r.pr ? link(r.pr.url, `PR #${r.pr.number}`) : ''}</div></li>`
      )
    })
    .join('')
  const whole = s.compare.map((c) => link(c.url, s.compare.length > 1 ? `All up to PR #${c.pr} against ${s.trunk}` : `All of it against ${s.trunk}`)).join('')
  return `<div class="sec">Stack · ${escape(s.name)}</div><ol class="lb-stack" aria-label="Pull requests in the order to merge them">${rows}</ol>${whole ? `<div class="lb-bar"><span class="lb-acts">${whole}</span></div>` : ''}`
}

/** Every repo's queue as one list, pull requests on their way first, each repo's own order kept. */
function nextSection(repos, ctx) {
  const all = repos.flatMap((repo) => (repo.queue || []).map((i) => ({ repo, i })))
  const rows = [...all.filter((x) => x.i.pr), ...all.filter((x) => !x.i.pr)]
  const rest = repos.flatMap((r) => {
    if (!r.queue) return [`${r.name}: ${r.trouble ? 'the queue has not been read.' : 'not read yet.'}`]
    return [r.unchecked ? `${r.name}: ${Number(r.unchecked)} more ready, not checked yet.` : '', r.more ? `${r.name}: more are labelled ready than were read.` : ''].filter(Boolean)
  })
  // Said empty only of queues all read, each by a GitHub that is answering.
  const empty = !rows.length && !rest.length && !repos.some((r) => r.trouble)
  if (!rows.length && !rest.length && !empty) return ''
  return (
    `<div class="sec">Up next${rows.length ? ` · ${rows.length}` : ''}</div>` +
    rows.map((x) => nextRow(x, ctx)).join('') +
    (empty ? `<div class="nothing">${repos.length && repos.every((r) => r.reviewsOnly) ? 'No pull request of a chat is on its way.' : 'Nothing is labelled agent:ready.'}</div>` : '') +
    rest.map((t) => `<div class="lb-note">${escape(t)}</div>`).join('')
  )
}

/** What stops the lane, above the list, only when it applies. */
function notices(repos, all) {
  return (
    (all ? note('warn', 'All builds are paused: nothing new starts. A build in hand finishes first.') : '') +
    repos
      .map((r) => {
        const name = escape(r.name)
        const t = r.trouble
        return (
          (r.paused && !all ? note('warn', `${name} is paused: nothing new starts there. A build in hand finishes first.`) : '') +
          (r.hold ? note('warn', `${name}${r.hold.issue ? ` #${Number(r.hold.issue)}` : ''} is waiting: ${escape(r.hold.why)}`) : '') +
          (t
            ? note(
                'bad',
                // Not "GitHub is down": an app not installed is an answer too, and the line below says which.
                `Could not read GitHub for ${name} since ${date(t.since)}. Outpost tries again ${date(t.retryAt)}.${r.queueAt && r.queue ? ` The queue shown is an old one, as read ${date(r.queueAt)}.` : ''}<div class="lb-err">${escape(t.error)}</div>`
              )
            : '')
        )
      })
      .join('')
  )
}

/**
 * A chip's marks, every one that applies, worst first, each a shape of its own with its meaning in
 * words; `!` and `?` are counted past one. A quiet repo has none.
 */
function chipMarks(repo, view) {
  const needs = view.needs.filter((n) => n.repo === repo.repo)
  const stuck = needs.filter((n) => n.state === 'stuck' || n.state === 'aside').length
  const builds = (n) => `${n} build${n === 1 ? '' : 's'}`
  const flag = (words, mark, n = 0) =>
    `<span class="lb-flag" role="img" aria-label="${words}" title="${words}">${mark}${n > 1 ? `<span class="lb-n">${n}</span>` : ''}</span>`
  const glyph = (tone, kind) => `<i class="mark ${tone}">${GLYPH[kind]}</i>`
  const asking = needs.length - stuck
  // A stopped merge is one more of the worst: nothing of that repo goes in until the press.
  const stopped = (view.stopped || []).some((s) => s.repo === repo.repo)
  const bad = [stuck && `${builds(stuck)} stuck or set aside`, stopped && 'merging by itself stopped'].filter(Boolean).join(', ')
  return [
    bad && flag(capital(bad), statusMark('blocked'), stuck + (stopped ? 1 : 0)),
    repo.trouble && flag('GitHub could not be read', glyph('blocked', 'cross')),
    asking && flag(`${builds(asking)} waiting for you`, statusMark('waiting'), asking),
    view.running.some((r) => r.repo === repo.repo && !r.ended) && flag('A build is running', statusMark('working')),
    (repo.paused || view.paused.all) && flag('Paused', statusMark('stalled')),
  ]
    .filter(Boolean)
    .join('')
}

/** The `⋯` menu: pause all, then each repo with when it was looked at, Check now and Pause. */
function menuBlock(view, busy) {
  const all = view.paused.all
  const row = (name, under, acts) => `<div class="lb-menu-row"><span class="lb-menu-name">${escape(name)}<span class="lb-sub">${under}</span></span><span class="lb-acts">${acts}</span></div>`
  return (
    `<div class="lb-menu" role="group" aria-label="Pause and check">` +
    row('All repos', all ? 'All are paused.' : 'Pausing lets a build in hand finish.', button('pause', all ? 'Resume all' : 'Pause all', { data: { repo: '', on: all ? '' : '1' }, off: busy.has('pause ') })) +
    view.repos
      .map((r) =>
        row(
          r.name,
          r.looking ? 'Checking now…' : r.lookedAt ? `Looked ${date(r.lookedAt)}` : 'Not looked yet',
          button('check', 'Check now', { data: { repo: r.repo }, off: busy.has(`check ${r.repo}`) || r.looking }) +
            button('pause', r.paused ? 'Resume' : 'Pause', { data: { repo: r.repo, on: r.paused ? '' : '1' }, off: busy.has(`pause ${r.repo}`) })
        )
      )
      .join('') +
    `</div>`
  )
}

/** The repo a chip chose, while it is there and there are chips to choose by; else ''. */
export const chosenRepo = (view, repo) => (view.repos.length > 1 && view.repos.some((r) => r.repo === repo) ? repo : '')

/** The chips, one a repo and All, where there is more than one repo; the `⋯` at the end of their row. */
function topRow(view, chosen, { busy, menu }) {
  const chip = (id, name, marks) =>
    `<button type="button" class="lb-chip" data-act="repo" data-repo="${escape(id)}" aria-pressed="${chosen === id}"><span class="lb-name">${escape(name)}</span>${marks}</button>`
  const chips = view.repos.length > 1 ? chip('', 'All', '') + view.repos.map((r) => chip(r.repo, r.name, chipMarks(r, view))).join('') : ''
  return (
    `<div class="lb-top"><div class="lb-chips">${chips}</div>` +
    `<button type="button" class="btn sm ghost lb-dots" data-act="menu" aria-expanded="${menu}" aria-label="Pause and check" title="Pause and check">⋯</button>` +
    (menu ? menuBlock(view, busy) : '') +
    `</div>`
  )
}

/** A finish time short enough for a row's end: today's by the clock, an earlier one by its day. */
export function finishedAt(ts, now = Date.now()) {
  const d = new Date(ts)
  return d.toDateString() === new Date(now).toDateString() ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' })
}

function finishedRow(e, ctx) {
  const long = e.startedAt && e.at > e.startedAt ? took(e.at - e.startedAt) : ''
  const rounds = e.rounds ? `${Number(e.rounds)} review round${e.rounds === 1 ? '' : 's'}` : ''
  const done = e.outcome === 'merged' || e.outcome === 'waiting for your merge'
  const at = when(e.closedAt || e.at)
  return item(`done:${e.repo}#${e.issue}`, ctx, {
    mark: `<span class="lb-mk" role="img" aria-label="${escape(e.outcome)}" title="${escape(e.outcome)}">${done ? statusMark('done') : `<i class="mark idle">${GLYPH.dash}</i>`}</span>`,
    issue: e.issue,
    title: e.title,
    side: `<span title="${escape(at)}">${escape(finishedAt(e.closedAt || e.at))}</span>`,
    detail: () =>
      line([e.name, e.outcome, rounds, at, long].filter(Boolean).join(' · ')) +
      reasonBlock(e.why, `done:${e.repo}#${e.issue}`, ctx.open) +
      `<div class="lb-acts">${into(e, ctx.chatOf)}${links(e)}</div>`,
  })
}

/**
 * The whole list, a string. `chatOf(workspaceId)` is the chat the list has for a workspace, or
 * null; `watching` the run being read; `open` the reasons shown whole; `busy` the buttons on
 * their way; `repo` the chip chosen; `row` the one row open; `folded` Finished shut; `menu` the
 * `⋯` open.
 */
export function buildsHtml(view, { chatOf = () => null, watching = '', open = new Set(), busy = new Set(), repo = '', row = '', folded = false, menu = false } = {}) {
  const ctx = { chatOf, watching, open, busy, row }
  const chosen = chosenRepo(view, repo)
  const mine = (list) => (chosen ? list.filter((x) => x.repo === chosen) : list)
  const repos = mine(view.repos)
  const running = mine(view.running)
  const needs = mine(view.needs)
  const recent = mine(view.recent)
  const stopped = mine(view.stopped || [])
  const waiting = stopped.length + needs.length
  return (
    topRow(view, chosen, { busy, menu }) +
    notices(repos, view.paused.all) +
    (waiting ? `<div class="sec needs">Needs you · ${waiting}</div>${stopped.map((s) => stoppedRow(s, ctx)).join('')}${needs.map((n) => needsRow(n, ctx)).join('')}` : '') +
    `<div class="sec">Running</div>` +
    (running.map((r) => runningRow(r, ctx)).join('') || `<div class="nothing">Nothing is being built.</div>`) +
    mine(view.stacks || []).map(stackSection).join('') +
    (view.repos.length ? nextSection(repos, ctx) : `<div class="nothing">No repo is built automatically. Turn on “Build issues automatically” in Settings › Repos.</div>`) +
    (recent.length
      ? `<button type="button" class="sec lb-fold" data-act="fold" aria-expanded="${!folded}"><span>Finished</span><span>${folded ? 'Show' : 'Hide'}</span></button>` +
        (folded ? '' : recent.map((e) => finishedRow(e, ctx)).join(''))
      : '')
  )
}

/**
 * Why a server's answer cannot be drawn, or ''. A deploy has the new page up minutes before the new
 * server, so the two may not agree: kept, such an answer left the tab blank and failed on every paint.
 */
export function undrawable(view) {
  try {
    buildsHtml(view)
    return ''
  } catch {
    return 'Outpost is being updated, and the builds show again once that is done. If this stays for more than ten minutes, reload the page.'
  }
}

export class BuildList {
  /**
   * `onRead(runId)` opens a run's conversation read only; `onChat(threadId)` a chat the list has;
   * `chatOf(workspaceId)` finds one; `onView(view)` hears each read.
   */
  constructor(el, { onRead, onChat, chatOf, onView, onToast }) {
    this.el = el
    this.onRead = onRead
    this.onChat = onChat
    this.chatOf = chatOf
    this.onView = onView || (() => {})
    this.onToast = onToast
    this.view = null
    this.watching = ''
    this.sig = ''
    this.html = ''
    this.following = false
    this.held = false
    this.open = new Set()
    this.busy = new Set()
    // For the life of the page: the chip chosen, the row open, Finished folded, the ⋯ open.
    this.repo = ''
    this.row = ''
    this.folded = false
    this.menu = false
    this.readAt = 0
    this.el.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-act]')
      if (b && !b.disabled) this.act(b.dataset)
    })
    // A press anywhere else closes the ⋯. After the list's own, so a redraw is not under the press.
    document.addEventListener('click', (e) => {
      if (this.menu && !e.target.closest?.('.lb-menu, [data-act=menu]')) this.closeMenu()
    })
    // Not redrawn under a finger or a held mouse: the press would land on whatever moved in.
    this.el.addEventListener('pointerdown', () => (this.held = true))
    for (const type of ['pointerup', 'pointercancel'])
      window.addEventListener(type, () => {
        if (!this.held) return
        this.held = false
        // After the click this release makes, which reads the button under it.
        setTimeout(() => this.paint(), 0)
      })
    // The one question of Stop and of Take over, in the dialog a routine's Delete asks in.
    this.confirm = document.createElement('div')
    this.confirm.className = 'modal rv-confirm'
    this.confirm.hidden = true
    this.confirm.innerHTML = `
      <div class="sheet" role="alertdialog" aria-modal="true" aria-labelledby="lb-ask-title" aria-describedby="lb-ask-why">
        <header><h2 id="lb-ask-title"></h2></header>
        <div class="body"><p class="why" id="lb-ask-why"></p></div>
        <footer class="row"><button class="btn" type="button" data-confirm="no">Cancel</button><button class="btn" type="button" data-confirm="yes"></button></footer>
      </div>`
    document.body.appendChild(this.confirm)
    this.confirm.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-confirm]')
      if (b?.dataset.confirm === 'yes') {
        this.confirm.hidden = true
        this.confirmed?.()
      } else if (b || e.target === this.confirm) this.confirm.hidden = true
    })
    // While it is up its keys are its own: Esc cancels, and the page's shortcuts do not fire.
    document.addEventListener('keydown', (e) => {
      if (!this.confirm.hidden) {
        e.stopPropagation()
        if (e.key === 'Escape') this.confirm.hidden = true
      } else if (this.menu && e.key === 'Escape' && !this.el.hidden) {
        e.stopPropagation()
        this.closeMenu()
        this.el.querySelector('[data-act=menu]')?.focus({ preventScroll: true })
      }
    })
  }

  /** The roster's `builds.sig` moved: there is something new to read. */
  setSig(sig) {
    if (sig === this.sig) return
    this.sig = sig
    if (this.following) this.load()
  }

  /** Whether anybody is looking: the tab shows, or a build is being watched. */
  follow(on) {
    if (on === this.following) return
    this.following = on
    clearInterval(this.refresh)
    clearInterval(this.clock)
    if (!on) return
    this.refresh = setInterval(() => document.hidden || this.load(), REFRESH_MS)
    this.clock = setInterval(() => this.tickTimes(), 1000)
    this.load()
  }

  /** The run being read, for its card to say so; the chat rows are the list's. */
  setWatching(runId) {
    this.watching = runId
    this.paint()
  }

  /** One read at a time, and no closer than `GAP_MS`: a push during one is one more after it. */
  async load() {
    if (this.reading) return void (this.again = true)
    const wait = this.readAt + GAP_MS - Date.now()
    if (wait > 0) {
      clearTimeout(this.later)
      this.later = setTimeout(() => this.load(), wait)
      return
    }
    this.reading = true
    this.again = false
    this.readAt = Date.now()
    try {
      const view = await fetchBuilds()
      const why = undrawable(view)
      if (why) {
        // What was drawn before stays; the next read asks again.
        if (!this.view) this.el.innerHTML = `<div class="nothing">${escape(why)}</div>`
        return
      }
      this.view = view
      this.paint()
      this.onView(view)
    } catch (err) {
      if (!this.view) this.el.innerHTML = `<div class="nothing">Could not read the builds: ${escape(err.message)}</div>`
    } finally {
      this.reading = false
      if (this.again) this.load()
    }
  }

  /** Redrawn only when what it says moves, and where it was scrolled. */
  paint() {
    if (!this.view || this.held) return
    this.repo = chosenRepo(this.view, this.repo)
    const { chatOf, watching, open, busy, repo, row, folded, menu } = this
    const html = buildsHtml(this.view, { chatOf, watching, open, busy, repo, row, folded, menu })
    if (html !== this.html) {
      const top = this.el.scrollTop
      // A redraw replaces the button the keyboard is on; the same one is given it back.
      const which = (b) => ['act', 'key', 'repo', 'run', 'chat'].map((k) => b.dataset[k] ?? '').join('|')
      const focused = this.el.contains(document.activeElement) ? which(document.activeElement) : ''
      this.html = html
      this.el.innerHTML = html
      this.el.scrollTop = top
      if (focused) [...this.el.querySelectorAll('button[data-act]')].find((b) => which(b) === focused)?.focus({ preventScroll: true })
    }
    this.tickTimes()
  }

  /** How long each build has run, and each row has waited, written into its place so a second passing redraws nothing. */
  tickTimes() {
    for (const s of this.el.querySelectorAll('[data-since]')) s.textContent = took(Date.now() - Number(s.dataset.since))
    for (const s of this.el.querySelectorAll('[data-age]')) s.textContent = age(Date.now() - Number(s.dataset.age))
  }

  closeMenu() {
    this.menu = false
    this.paint()
  }

  act({ act, run, chat, repo, on, key }) {
    if (act === 'read') this.onRead(run)
    else if (act === 'chat') this.onChat(chat)
    else if (act === 'stop') this.askStop(run)
    else if (act === 'take') this.askTake(run)
    else if (act === 'pause') this.pause(repo, Boolean(on))
    else if (act === 'check') this.check(repo)
    else if (act === 'resume') this.resume(repo)
    else {
      if (act === 'more' && !this.open.delete(key)) this.open.add(key)
      else if (act === 'row') this.row = this.row === key ? '' : key
      else if (act === 'repo') this.repo = repo
      else if (act === 'fold') this.folded = !this.folded
      else if (act === 'menu') this.menu = !this.menu
      this.held = false
      this.paint()
    }
  }

  /** `go` runs only on a press of `yes`, for the run that was shown when the question was asked. */
  ask({ title, why, yes, tone, go }) {
    this.confirm.querySelector('h2').textContent = title
    this.confirm.querySelector('.why').textContent = why
    const b = this.confirm.querySelector('[data-confirm=yes]')
    b.textContent = yes
    b.className = `btn ${tone}`
    this.confirmed = go
    this.confirm.hidden = false
    // Cancel has the focus, so an Enter pressed out of habit lets the build go on.
    this.confirm.querySelector('[data-confirm=no]').focus()
  }

  askStop(runId) {
    const r = this.view?.running.find((x) => x.runId === runId)
    if (!r) return
    const what = r.kind === 'review' ? 'review' : 'build'
    this.ask({
      title: `Stop the ${what} of #${r.issue}?`,
      why: `“${r.title}” in ${r.name}. The ${what} ends and the issue is marked stuck. Its branch and any pull request stay as they are.`,
      yes: `Stop ${what}`,
      tone: 'danger',
      go: () => this.stop(r.runId),
    })
  }

  askTake(runId) {
    const r = this.view?.running.find((x) => x.runId === runId)
    if (!r) return
    const review = r.kind === 'review'
    const after = review
      ? 'The review stops and Outpost acts on no verdict of it. The pull request is yours to merge.'
      : `The run stops where it is, and Outpost does nothing more with it by itself. ${r.pr ? 'Its pull request' : 'A pull request you open from it'} is yours to merge.`
    this.ask({
      title: `Take over the ${review ? 'review' : 'build'} of #${r.issue}?`,
      why: `“${r.title}” in ${r.name} becomes your chat, asking you before it does what needs a yes. ${after} The issue is labelled agent:needs-you.`,
      yes: 'Take over',
      tone: 'primary',
      go: () => this.take(r.runId),
    })
  }

  /** `key` marks the button on its way; `job` answers `{ ok, error }`, then everything is read again. `then` follows one that worked. */
  async send(key, job, done, then) {
    this.busy.add(key)
    this.held = false
    this.paint()
    try {
      const res = await job()
      if (!res.ok) this.onToast(res.retryAt ? `${res.error}; it tries again ${when(Date.parse(res.retryAt))}` : res.error || 'That did not work', 'err')
      else {
        if (done) this.onToast(done)
        then?.()
      }
    } catch (err) {
      this.onToast(err.message || 'That did not work', 'err')
    }
    this.readAt = 0
    await this.load()
    this.busy.delete(key)
    this.paint()
  }

  stop(runId) {
    this.send(`stop ${runId}`, () => stopBuildRun(runId))
  }

  /** Into it at once: the run's conversation, which turns into the chat as the list gets it. */
  take(runId) {
    this.send(`take ${runId}`, () => takeOverBuildRun(runId), 'Taken over: the run becomes your chat', () => this.onRead(runId))
  }

  pause(repo, on) {
    this.send(`pause ${repo}`, () => pauseBuilds(repo, on), on ? 'Paused. A build in hand finishes first.' : 'Resumed')
  }

  resume(repo) {
    this.send(`resume ${repo}`, () => resumeMerging(repo), 'Merging by itself again')
  }

  check(repo) {
    this.send(`check ${repo}`, () => checkRepoBuilds(repo), 'Checking GitHub…')
  }
}
