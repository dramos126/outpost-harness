/**
 * The `google_*` tools: Google's own MCP tools for Drive, Calendar, Docs, Sheets, Tasks and Gmail
 * (only its reading), reached through Outpost (integrations-google.md). Three fixed names, as Monarch's are: `google_tools`
 * says what Google offers, `google_call` calls one that reads, `google_change` one or a batch
 * that change — through `mayChangeGoogle` in `dispatch` (mcp/index.mjs), which reads `plan(args)`.
 *
 * What asks, looser than the house (the owner's, 2026-12-14: Home Assistant still asked too much):
 *
 * - Making something new — a file, a doc, a sheet, an event with nobody invited — goes ahead.
 * - Editing goes ahead when the person's latest message asked for it in words the chat quotes
 *   (`asked`, with a word that says a change — no naming of the file, whose id no message holds),
 *   or when everything it edits is something this chat made or the person already let it edit.
 *   Otherwise the person is asked once, and a yes lets the chat keep editing those.
 * - Deleting, sharing and anything that reaches other people — inviting them to an event, or
 *   taking them off one, making one public, putting a file in a folder others can open — is
 *   asked every time, the person's own words never standing in. A batch of them is one question.
 */
import { scrub } from '../search/index.mjs'
import { GOOGLE_CAP, GOOGLE_MAX } from '../mcp/caps.mjs'
import { quotedFrom } from '../homeassistant/asked.mjs'
import { READ_ONLY_SERVERS, googleCall, googleTools, readsOnly } from './client.mjs'

const trim = (v) => String(v ?? '').trim()
const clamp = (v, lo, hi, d) => Math.min(hi, Math.max(lo, Math.trunc(Number(v)) || d))
const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s)

/** Asked every time: deleting and sharing. */
const ALWAYS = new Set(['drive.trash_file', 'drive.share_file', 'drive.request_access', 'calendar.delete_event'])
/** A tool Google adds later whose name says it deletes or shares is asked the same way. */
const ALWAYS_NAME = /(^|_)(delete|trash|remove|purge|share|unshare|permissions?|acl)(_|$)/
/** Arguments that put other people on an event, or take them off: each of them is emailed. */
const PEOPLE = ['attendees', 'attendeeEmails', 'addedAttendees', 'addedAttendeeEmails', 'removedAttendeeEmails']
/** Arguments that change who may reach a file. */
const SHARING = ['writersCanShare', 'inheritedPermissionsDisabled']
/** Make something new (and a tool named `create_*`, `tasks.create_task` among them); anything else that changes is an edit. */
const CREATES = new Set(['drive.create_file', 'drive.copy_file', 'calendar.create_event'])
/** The argument that names what an edit changes. */
const TARGETS = ['fileId', 'documentId', 'spreadsheetId', 'eventId', 'destinationSpreadsheetId', 'taskId']
/** Calls one `google_change` may make: a bulk delete is one question, not one per file. */
const MAX_CALLS = 50

/**
 * Words that say an edit, any one of which in the person's quote lets it run. Broad on purpose:
 * only the person's own words count, and a request worded some other way costs one yes.
 */
const EDIT_WORDS = new Set(
  'add append update edit change write put fill insert move rename fix replace set mark accept decline rsvp reschedule schedule push postpone shift make create copy format sort clean tidy organize organise star lock unlock upload save log record enter note draft rewrite correct adjust include merge clear highlight bold comment reply resolve tag label track finish complete extend shorten cancel tick untick reopen remind restore'.split(' ')
)
const stems = (w) => [w, w.replace(/s$/, ''), w.replace(/es$/, ''), w.replace(/ed$/, ''), w.replace(/d$/, ''), w.replace(/ing$/, ''), w.replace(/ing$/, 'e'), w.replace(/ied$/, 'y'), w.replace(/ies$/, 'y')]

/** Whether the person's latest message, `said`, asked for an edit in the quoted `words`. */
export function askedFor(said, words) {
  const q = quotedFrom(said, words)
  return Boolean(q?.some((w) => stems(w).some((s) => EDIT_WORDS.has(s))))
}

// ── what each chat made, or was let edit ──────────────────────────────────────────────

/**
 * Per chat, the ids of files and events it made or the person let it edit. Kept in memory: a
 * restart forgets them, which costs one more yes per file at most.
 */
const known = new Map()
const KNOWN_CAP = 500

function remember(workspaceId, ids) {
  if (!workspaceId) return
  const set = known.get(workspaceId) || new Set()
  for (const id of ids) if (id) set.add(String(id))
  while (set.size > KNOWN_CAP) set.delete(set.values().next().value)
  known.set(workspaceId, set)
}
const knows = (workspaceId, id) => Boolean(known.get(workspaceId)?.has(String(id)))

/** The id of what a create made, from its structured answer or its text. */
function madeId(r) {
  let body = r.data
  if (!body) {
    try {
      body = JSON.parse(r.text)
    } catch {
      body = null
    }
  }
  return trim(body?.id || body?.eventId || body?.file?.id || body?.event?.id || body?.documentId || body?.spreadsheetId)
}

// ── the calls ─────────────────────────────────────────────────────────────────────────

/** Google's tool `name` (`drive.search_files`), or the error that says why there is none. */
async function find(name) {
  const n = trim(name)
  const list = await googleTools()
  const t = list.find((x) => x.name === n) || (!n.includes('.') ? list.find((x) => x.tool === n) : null)
  if (!t && READ_ONLY_SERVERS.has(n.split('.')[0])) throw new Error(`${n.split('.')[0]} is read only here: google_tools lists what it offers`)
  if (!t) throw new Error(`Google has no tool "${n}" — google_tools lists them, named like drive.search_files`)
  return t
}

const nonEmpty = (v) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== '')

/**
 * Whether anyone but its owner can reach a Drive folder — then a file made, copied or moved into
 * it is shared with them. Asked of Google (`drive.get_file_permissions`); an answer that cannot
 * be read counts as shared, so it asks. `root`, My Drive itself, is the owner's alone.
 */
async function sharedFolder(id, seen) {
  if (id === 'root') return false
  if (seen.has(id)) return seen.get(id)
  let shared = true
  try {
    const r = await googleCall(await find('drive.get_file_permissions'), { fileId: id })
    let perms = r.data?.permissions
    if (!perms) perms = JSON.parse(r.text)?.permissions
    if (!r.isError && Array.isArray(perms)) shared = perms.some((p) => p?.role !== 'owner')
  } catch {
    /* unknown: asked */
  }
  seen.set(id, shared)
  return shared
}

/**
 * What a call is: `always` (deletes, shares, reaches people), `create`, or `edit`. `seen` caches
 * the folders looked up for one batch; without it no folder is looked up, which only `run` does —
 * it needs a call's kind only to know a create.
 */
async function kindOf(t, a, seen) {
  if (ALWAYS.has(t.name) || ALWAYS_NAME.test(t.tool) || PEOPLE.some((k) => nonEmpty(a[k])) || SHARING.some((k) => k in a)) return 'always'
  // An event made public is shown to everyone who can see the calendar.
  if (t.server === 'calendar' && /^public$/i.test(trim(a.visibility))) return 'always'
  if (seen && t.server === 'drive' && nonEmpty(a.parentId) && (await sharedFolder(trim(a.parentId), seen))) return 'always'
  if (CREATES.has(t.name) || /^create_/.test(t.tool)) return 'create'
  return 'edit'
}

/**
 * `google_change`'s calls, each found and judged, or the error that stops them all before anyone
 * is asked: an unknown tool, one that only reads, too many, no summary. `judge`: look up the
 * folders a call puts a file in (`plan`); `run` has had them judged already.
 */
async function resolve(args, { judge = false } = {}) {
  const raw = Array.isArray(args.calls) && args.calls.length ? args.calls : args.tool ? [{ tool: args.tool, arguments: args.arguments }] : []
  if (!raw.length) throw new Error('Name the change: tool and arguments, or calls for several')
  if (raw.length > MAX_CALLS) throw new Error(`At most ${MAX_CALLS} calls at once`)
  if (!trim(args.summary)) throw new Error('Say in summary what changes, in plain words — which file or event, and what it becomes')
  const calls = []
  const seen = judge ? new Map() : null
  for (const c of raw) {
    const t = await find(c?.tool)
    if (readsOnly(t)) throw new Error(`${t.name} only reads — call it with google_call`)
    const a = c?.arguments && typeof c.arguments === 'object' ? c.arguments : {}
    calls.push({ t, args: a, kind: await kindOf(t, a, seen), targets: TARGETS.map((k) => trim(a[k])).filter(Boolean) })
  }
  return calls
}

/** The calls in a question: one with its arguments, several counted by tool. */
function callsLine(calls) {
  if (calls.length === 1) return `${calls[0].t.name} with ${cut(JSON.stringify(calls[0].args), 300)}`
  const n = new Map()
  for (const c of calls) n.set(c.t.name, (n.get(c.t.name) || 0) + 1)
  return [...n].map(([name, k]) => `${name} ×${k}`).join(', ')
}

const words = (v) => String(v).replace(/[_-]+/g, ' ').toLowerCase()
const YES = /^(allow|yes|approve|accept|confirm|ok|okay|proceed|continue)\b/
const NO = /\b(deny|don't|do not|reject|block|cancel|no)\b/

/**
 * Which of a field's choices says yes: for a change, the one-off yes (`ALLOW_ONCE`) and never a
 * standing one, which the person did not give; for a read the person said yes to (`always`),
 * the broadest standing yes Google offers — the tool's own first — so the same read does not ask
 * again. -1 when none does.
 */
function pick(choices, always) {
  const ok = choices.map((c, i) => ({ i, w: words(c) })).filter((c) => YES.test(c.w) && !NO.test(c.w))
  const once = ok.filter((c) => !/always|forever/.test(c.w))
  const ever = ok.filter((c) => /always|forever/.test(c.w))
  const best = always ? ever.find((c) => /tool/.test(c.w)) || ever[0] || once[0] : once.find((c) => /once/.test(c.w)) || once[0]
  return best ? best.i : -1
}

/**
 * Settle a form Google sends (`requestedSchema`): each choice field the yes `pick` finds, a box
 * ticked, a field with a default left at it. `{ content, label }` — `label` the choice in Google's
 * own words (`enumNames`), for the question — or null when a field cannot be answered yes: one
 * that wants words, or choices none of which agrees.
 */
export function fillForm(schema, { always = false } = {}) {
  const content = {}
  const labels = []
  const need = new Set(schema?.required || [])
  for (const [k, p] of Object.entries(schema?.properties || {})) {
    const alts = p?.oneOf || p?.anyOf || []
    const choices = p?.enum || alts.map((o) => o?.const).filter((v) => v !== undefined)
    if (choices.length) {
      const i = pick(choices, always)
      if (i < 0) {
        if (need.has(k)) return null
        continue
      }
      content[k] = choices[i]
      labels.push(String(p?.enumNames?.[i] || alts[i]?.title || choices[i]))
    } else if (p && 'default' in p) content[k] = p.default
    else if (p?.type === 'boolean') content[k] = true
    else if (need.has(k)) return null
  }
  return { content, label: labels.join(', ') }
}

/**
 * Answer a form Google sends mid-call (client.mjs `googleCall`). With the person's yes to this
 * already (`approved`): answered at once, the one-off yes. Otherwise Google's question is put to
 * the person — its Markdown message cut short, and the answer a yes gives — and a no, or nobody
 * to ask, declines. `always`: a read, whose yes stands (`pick`).
 */
export function answerer({ ask, approved = false, always = false, about = '' }) {
  let yes = approved
  return async (params, t) => {
    const form = fillForm(params.requestedSchema, { always })
    if (!form) return { action: 'decline' }
    if (!yes) {
      const message = cut(trim(params.message).replace(/\s+/g, ' ') || 'Google asks to confirm this', 400)
      const q = `Google asks before ${t.name}${about ? ` (${about})` : ''}: ${message} — Yes answers “${form.label || 'allow'}”. Go ahead?`
      const ok = ask ? await ask(q, form.label || 'go ahead') : 'nobody to ask'
      if (ok !== true) return { action: 'decline' }
      yes = true
    }
    return { action: 'accept', content: form.content }
  }
}

/** An answer, scrubbed and cut at `cap`; Google's error in its words when it marks one. */
function shown(r, cap, max) {
  const text = scrub(r.text)
  const bytes = Buffer.byteLength(text)
  const body = bytes > cap ? `${Buffer.from(text).subarray(0, cap).toString('utf8')}…\n(cut at ${cap} bytes of ${bytes}: narrow the arguments, or max_bytes up to ${max})` : text
  return body
}

export const GOOGLE_READ = ['google_tools', 'google_call']
export const GOOGLE_WRITE = ['google_change']

/** A tool's arguments in one line: the required ones bare, then the first few optional ones. */
function argsLine(t) {
  const props = Object.keys(t?.inputSchema?.properties || {})
  const need = new Set(t?.inputSchema?.required || [])
  const opt = props.filter((p) => !need.has(p))
  const shownOpt = opt.slice(0, 5).map((p) => `${p}?`)
  return [...props.filter((p) => need.has(p)), ...shownOpt, ...(opt.length > 5 ? [`+${opt.length - 5}`] : [])].join(', ')
}

/** The first sentence of a description: the list is read back on every later request. */
const firstSentence = (s) => {
  const t = trim(s).replace(/\s+/g, ' ')
  for (const m of t.matchAll(/[.!?](?=\s|$)/g)) {
    if (m.index < 20 || /\b(e\.g|i\.e)$/i.test(t.slice(0, m.index))) continue
    return m.index <= 200 ? t.slice(0, m.index + 1) : t.slice(0, 200)
  }
  return t.slice(0, 200)
}

const line = (t) => `${t.name}(${argsLine(t)}) — ${firstSentence(t.description)}`

const CALL_SCHEMA = { type: 'object', properties: { tool: { type: 'string' }, arguments: { type: 'object' } }, required: ['tool'] }

export const GOOGLE_TOOLS = {
  google_tools: {
    description:
      "Google's own tools for Drive, Calendar, Docs, Sheets, Tasks and Gmail (reading only), named like drive.search_files, each with its arguments; with name, that one's full description and schema. Call one that reads with google_call, one that changes with google_change.",
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, max_bytes: { type: 'integer', minimum: 1000, maximum: GOOGLE_MAX } } },
    async run({ name = '', max_bytes = GOOGLE_CAP }, grant) {
      const all = await googleTools()
      const writer = (grant?.groups || []).includes('google:write')
      const list = writer ? all : all.filter(readsOnly)
      if (trim(name)) {
        const t = await find(name)
        if (!list.includes(t)) throw new Error(`${t.name} changes Google — this chat may only read`)
        const text = `${t.name}${readsOnly(t) ? '' : ' (changes: google_change)'}: ${trim(t.description)}\n${JSON.stringify(t.inputSchema || {})}`
        return shown({ text }, clamp(max_bytes, 1000, GOOGLE_MAX, GOOGLE_CAP), GOOGLE_MAX)
      }
      const reads = list.filter(readsOnly).map(line)
      const changes = list.filter((t) => !readsOnly(t)).map(line)
      const missing = [...(all.missing?.length ? [`(not reached: ${all.missing.join('; ')})`] : []), ...(all.notGranted?.length ? [`(not allowed by the sign-in, until the owner connects again: ${all.notGranted.join(', ')})`] : [])]
      return [...reads, ...(changes.length ? ['Changes — google_change: making goes ahead, editing when the person asked or the chat made it, deleting, sharing and inviting ask every time:', ...changes] : []), ...missing].join('\n')
    },
  },
  google_call: {
    description: 'Call one of Google’s read tools for Drive, Calendar, Docs, Sheets, Tasks or Gmail (google_tools lists them) with its arguments; its answer, cut at max_bytes.',
    inputSchema: {
      type: 'object',
      properties: { tool: { type: 'string' }, arguments: { type: 'object' }, max_bytes: { type: 'integer', minimum: 1000, maximum: GOOGLE_MAX } },
      required: ['tool'],
    },
    /** A read Google wants confirmed — a mail's content — is put to the person, and their yes stands at Google (`answerer`). */
    async run({ tool, arguments: args = {}, max_bytes = GOOGLE_CAP }, grant, { ask } = {}) {
      const t = await find(tool)
      if (!readsOnly(t)) throw new Error(`${t.name} changes Google — ${(grant?.groups || []).includes('google:write') ? 'call it with google_change' : 'this chat may only read'}`)
      const r = await googleCall(t, args && typeof args === 'object' ? args : {}, { elicit: answerer({ ask, always: true }), signal: grant?.signal })
      const body = shown(r, clamp(max_bytes, 1000, GOOGLE_MAX, GOOGLE_CAP), GOOGLE_MAX)
      if (r.isError) throw new Error(`Google: ${body || 'the call failed, with no reason given'}`)
      return body || '(Google answered nothing)'
    },
  },
  google_change: {
    description:
      'Change Drive, Docs, Sheets, Calendar or Tasks with Google’s tools that change (google_tools lists them): tool and arguments, or calls for several, asked once. summary says plainly which file or event and what it becomes. Making goes ahead; an edit goes ahead when asked quotes the person’s own words asking for it or the chat made it, else asks once per file or event; deleting, sharing and inviting people always ask.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string' },
        arguments: { type: 'object' },
        calls: { type: 'array', items: CALL_SCHEMA, maxItems: MAX_CALLS },
        summary: { type: 'string' },
        asked: { type: 'string', description: "The person's own words from their latest message asking for this" },
        max_bytes: { type: 'integer', minimum: 1000, maximum: GOOGLE_MAX },
      },
      required: ['summary'],
    },
    /**
     * What `mayChangeGoogle` (mcp/index.mjs) decides on: the batch's kind — `always` if any call
     * is, else `edit` if any is, else `create` — whether everything it edits is known to this
     * chat, and the question when it asks. Throws first whatever would stop the change, so nobody
     * is asked about one that cannot be.
     */
    async plan(args, grant) {
      const calls = await resolve(args, { judge: true })
      const kind = calls.some((c) => c.kind === 'always') ? 'always' : calls.some((c) => c.kind === 'edit') ? 'edit' : 'create'
      const edits = calls.filter((c) => c.kind === 'edit')
      const isKnown = kind === 'edit' && edits.every((c) => c.targets.length && c.targets.every((id) => knows(grant?.workspaceId, id)))
      const summary = cut(trim(args.summary).replace(/\s+/g, ' '), 300)
      const after = kind === 'edit' ? ' A yes lets this chat keep editing it.' : ''
      return { kind, known: isKnown, question: `In Google: ${summary} — ${callsLine(calls)}.${after} Go ahead?`, yes: 'go ahead' }
    },
    askedFor,
    /**
     * Each call in turn, every one tried and each answer said, since a bulk delete with one file
     * already gone should still move the rest. `approved`: the person said yes to this change,
     * so a form Google sends mid-call is answered yes; otherwise it is put to the person in
     * Google's words (`answerer`). What it made, and what it edited, are remembered for the chat.
     */
    async run(args, grant, { approved = false, ask } = {}) {
      const calls = await resolve(args)
      const cap = clamp(args.max_bytes, 1000, GOOGLE_MAX, GOOGLE_CAP)
      const each = Math.max(1000, Math.floor(cap / calls.length))
      // One answerer for the batch: a yes Google's form gets from the person covers the rest of it.
      const elicit = answerer({ ask, approved, about: cut(trim(args.summary), 200) })
      const out = []
      let failed = 0
      for (const [i, c] of calls.entries()) {
        let text
        try {
          const r = await googleCall(c.t, c.args, { elicit, signal: grant?.signal })
          text = shown(r, each, GOOGLE_MAX) || '(done)'
          if (r.isError) {
            failed++
            text = `Error: Google: ${text}`
          } else {
            remember(grant?.workspaceId, c.kind === 'create' ? [madeId(r)] : c.targets)
          }
        } catch (err) {
          failed++
          text = `Error: ${err.message}`
        }
        out.push(calls.length === 1 ? text : `${i + 1}. ${c.t.name}${c.targets.length ? ` ${c.targets.join(', ')}` : ''}: ${text}`)
      }
      if (calls.length === 1 && failed) throw new Error(out[0].replace(/^Error: /, ''))
      return calls.length === 1 ? out[0] : `${calls.length - failed} of ${calls.length} done.\n${out.join('\n')}`
    },
  },
}
