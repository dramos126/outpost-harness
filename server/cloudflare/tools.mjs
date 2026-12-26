/**
 * The `cloudflare_*` tools (integrations-cloudflare.md). Three fixed names: `cloudflare_find`
 * passes a search of the API's spec, or of the docs, to Cloudflare's own MCP server;
 * `cloudflare_call` reads the API; `cloudflare_change` changes it — a plan of one or more changes,
 * judged in `dispatch` (mcp/index.mjs `mayChangeCloudflare`) from `plan(args)`: run when the
 * person's own latest message asked for every one of them by name, else put to the person once,
 * with what each change replaces.
 */
import { scrub } from '../search/index.mjs'
import { CLOUDFLARE_CAP, CLOUDFLARE_MAX } from '../mcp/caps.mjs'
import { wordsOf } from '../homeassistant/asked.mjs'
import { WITHHELD, apiPath, cfFind, cfRequest, errorOf, isCredentialPath, withhold } from './client.mjs'

const trim = (v) => String(v ?? '').trim()
const clamp = (v, lo, hi, d) => Math.min(hi, Math.max(lo, Math.trunc(Number(v)) || d))
const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s)

/** At most this many changes in one plan: a zone's worth of records, asked once. */
export const MAX_CHANGES = 50
const CHANGE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * Paths that spend money — a domain, a plan, a subscription. Always asked, the person's words
 * never standing in: a quote can name a domain, but not the price it is bought at.
 */
const SPENDS = /(^|\/)(registrar|subscriptions?|billing|purchase)(\/|$)/
/**
 * The words that say each kind of change, one of which the person's quote must carry
 * (`askedIn`'s `actions`). Verbs a person asks with, not ones they describe with: "set" and
 * "block" are in "is it set to proxied?" and "what is blocked?".
 */
const UPDATE_WORDS = ['change', 'update', 'point', 'edit', 'move', 'rename', 'replace', 'enable', 'disable', 'route', 'proxy', 'unproxy']
const ACTION_WORDS = { POST: ['add', 'create', 'make', 'point', 'route', 'enable'], PUT: UPDATE_WORDS, PATCH: UPDATE_WORDS, DELETE: ['delete', 'remove', 'drop'] }

/**
 * The fields a thing in Cloudflare is called by — a record's or rule's name, a tunnel route's
 * hostname, a rule's description — first the one the card labels it with. What a person types to
 * name it, so what their quote must carry; an id is never one.
 */
const LABEL_FIELDS = ['hostname', 'name', 'description', 'title']
/** Fields Cloudflare fills in itself, never named as dropped by a PUT that leaves them out. */
const READ_ONLY = /^(id|.*_id|.*_on|.*_at|meta|zone_name|proxiable|locked|version|source|status)$/
/** A line on the approval card, and how many a change shows before saying how many more. */
const SHORT = 160
const CARD_LINES = 40

/** Keys sorted, so the same thing written in another order reads as the same. */
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v)
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b))
const isObj = (v) => Boolean(v) && typeof v === 'object'
const isPlain = (v) => isObj(v) && !Array.isArray(v)
/** A list of things — routes, rules, records — compared item by item, not line by line. */
const isThings = (v) => Array.isArray(v) && v.every(isPlain)
const show = (v) => (v === undefined ? '(none)' : cut(JSON.stringify(v), SHORT))
/** A 32-character id cut to its start: the person reads the names beside it, not the ids. */
const shortPath = (p) => p.replace(/\b([0-9a-f]{6})[0-9a-f]{26}\b/g, '$1…')
/** A thing's names a quote can carry: a word or two of four letters at least, so "@" or "www" never pass. */
const namesOf = (x) => (isPlain(x) ? LABEL_FIELDS.map((k) => x[k]).filter((v) => typeof v === 'string' && wordsOf(v).join('').length >= 4) : [])
const labelOf = (x) => (isPlain(x) ? LABEL_FIELDS.map((k) => x[k]).find((v) => typeof v === 'string' && v) || '' : '')

/** What a thing is, in one line: the fields that say which it is. */
function brief(v) {
  if (!isPlain(v)) return show(v)
  const keys = ['type', 'name', 'hostname', 'path', 'content', 'service', 'description', 'expression', 'action'].filter((k) => v[k] !== undefined)
  return keys.length ? cut(keys.map((k) => `${k} ${typeof v[k] === 'string' ? v[k] : JSON.stringify(v[k])}`).join(', '), SHORT * 2) : show(v)
}

/**
 * Two lists of things compared by what each is called (its label, else its id, else all of it):
 * each one gone, each one new, and each field changed in one on both sides — a tunnel's routes
 * read as "app.example.com: service a → b", not as a JSON line with no hostname beside it. Each
 * thing it touches must be named for the change to run unasked; one with no name, or a new
 * order, cannot be, and asks.
 */
function compareThings(path, was, now, out) {
  const keyed = (list) => {
    const seen = new Map()
    return new Map(
      list.map((x) => {
        const k = labelOf(x) || (x.id !== undefined ? `id ${x.id}` : JSON.stringify(canon(x)))
        seen.set(k, (seen.get(k) || 0) + 1)
        return [`${k}#${seen.get(k)}`, x]
      })
    )
  }
  const before = keyed(was)
  const after = keyed(now)
  const touched = (x) => {
    const n = namesOf(x)
    if (n.length) out.groups.push(n)
    else out.unnamed = true
  }
  for (const [k, x] of before) {
    if (after.has(k)) continue
    out.lines.push(`- ${path}: ${brief(x)}`)
    touched(x)
  }
  for (const [k, x] of after) {
    const y = before.get(k)
    if (!y) {
      out.lines.push(`+ ${path}: ${brief(x)}`)
      touched(x)
      continue
    }
    if (same(y, x)) continue
    const label = cut(labelOf(x) || k.replace(/#\d+$/, ''), 60)
    for (const f of new Set([...Object.keys(y), ...Object.keys(x)])) if (!same(y[f], x[f])) out.lines.push(`${path} ${label}: ${f} ${show(y[f])} → ${show(x[f])}`)
    touched(x)
  }
  const kept = [...before.keys()].filter((k) => after.has(k))
  if (kept.join('\n') !== [...after.keys()].filter((k) => before.has(k)).join('\n')) {
    out.lines.push(`${path}: a new order`)
    out.unnamed = true
  }
}

/**
 * A value replaced: an object field by field, a list of things thing by thing, anything else as
 * what it was and what it becomes. `fields` marks a change to the thing itself rather than to a
 * thing in one of its lists, which only the thing's own name can cover.
 */
function compare(path, was, now, out) {
  if (same(was, now)) return
  if (isPlain(was) && isPlain(now)) {
    for (const k of new Set([...Object.keys(was), ...Object.keys(now)])) compare(`${path}.${k}`, was[k], now[k], out)
    return
  }
  if (isThings(now) && (isThings(was) || was === undefined) && (now.length || was?.length)) return compareThings(path, was || [], now, out)
  out.lines.push(`${path}: ${show(was)} → ${show(now)}`)
  out.fields = true
}

const entriesOf = (body) => (Array.isArray(body) ? body.map((v, i) => [`[${i}]`, v]) : Object.entries(body || {}))

/**
 * One change as the person reads it — its first line the method, the path and what it names,
 * then what it makes, what each thing it replaces becomes, or what it deletes — and `groups`, the
 * names the person's quote must carry for it to run unasked: one name of each group. A thing is
 * named as Cloudflare calls it (`LABEL_FIELDS`), from what is there and from the body. `unnamed`:
 * the change touches something no word names — a zone setting, a route's place in the order, a
 * thing it could not read first — and is always asked.
 */
export function describe(c) {
  const out = { lines: [], groups: [], unnamed: false, fields: false }
  const own = [...new Set([...namesOf(c.before), ...namesOf(c.body)])]
  if (c.method === 'POST') {
    for (const [k, v] of entriesOf(c.body)) {
      if (Array.isArray(v) && v.length && v.every(isObj)) v.forEach((x, i) => out.lines.push(`+ ${k}[${i}]: ${show(x)}`))
      else out.lines.push(`+ ${k}: ${show(v)}`)
    }
    out.fields = true
  } else if (c.method === 'DELETE') {
    out.lines.push(c.before ? `- ${brief(c.before)}` : `(could not read what it deletes: ${c.unread})`)
    if (!c.before) out.unnamed = true
    out.fields = true
  } else if (!isPlain(c.before)) {
    out.lines.push(`(could not read what it replaces${c.unread ? `: ${c.unread}` : ''})`)
    for (const [k, v] of entriesOf(c.body)) out.lines.push(`+ ${k}: ${show(v)}`)
    out.unnamed = true
  } else {
    for (const [k, v] of entriesOf(c.body)) compare(k, c.before[k], v, out)
    if (c.method === 'PUT') {
      const left = Object.keys(c.before).filter((k) => !READ_ONLY.test(k) && !(isPlain(c.body) && k in c.body))
      if (left.length) {
        out.lines.push(`not in the body, so a PUT may reset: ${left.join(', ')}`)
        out.fields = true
      }
    }
    if (!out.lines.length) out.lines.push('(nothing differs from what is there)')
  }
  // A change to the thing itself is covered by its own name; with none, it cannot be named.
  if (out.fields) {
    if (own.length) out.groups.unshift(own)
    else out.unnamed = true
  }
  const label = own.length ? own : out.groups.flat()
  const head = `${c.i + 1}. ${c.method} ${shortPath(c.path)}${label.length ? ` — ${cut([...new Set(label)].slice(0, 3).join(', '), SHORT)}` : ''}`
  const shown = out.lines.length > CARD_LINES ? [...out.lines.slice(0, CARD_LINES), `…and ${out.lines.length - CARD_LINES} more lines`] : out.lines
  return { lines: [head, ...shown.map((l) => `   ${l}`)], groups: out.groups, unnamed: out.unnamed }
}

/**
 * The changes a call asks for, checked, each with what it replaces read first — so the person is
 * shown it, and so nobody is asked about a change that cannot be: a method that only reads, a
 * path off the API or one that answers a credential, a body carrying a value Outpost withheld.
 */
async function resolve(args, signal) {
  const list = Array.isArray(args?.changes) ? args.changes : []
  if (!list.length) throw new Error('changes is a list of { method, path, body? } — every change of the task, asked once')
  if (list.length > MAX_CHANGES) throw new Error(`At most ${MAX_CHANGES} changes in one call — send the rest in another`)
  const out = []
  for (const [i, c] of list.entries()) {
    const method = String(c?.method || '').toUpperCase()
    if (!CHANGE_METHODS.has(method)) throw new Error(`Change ${i + 1}: method is POST, PUT, PATCH or DELETE — a read is cloudflare_call`)
    const path = apiPath(c?.path)
    if (isCredentialPath(path)) throw new Error(`Change ${i + 1}: ${path} answers a credential, which no chat is given`)
    const body = c?.body
    if (body !== undefined && !isObj(body)) throw new Error(`Change ${i + 1}: body is a JSON object`)
    if (body !== undefined && JSON.stringify(body).includes(WITHHELD)) throw new Error(`Change ${i + 1}: the body carries "${WITHHELD}", a value kept from you — leave that field out (a PATCH changes only what it names)`)
    const query = isObj(c?.query) ? c.query : undefined
    let before = null
    let unread = ''
    if (method !== 'POST') {
      const r = await cfRequest('GET', path, { signal })
      if (r.ok && r.json?.result !== undefined && r.json.result !== null) before = withhold(r.json.result)
      else unread = r.ok ? 'it answered nothing' : errorOf(r)
    }
    out.push({ i, method, path, body, query, before, unread })
  }
  return out
}

/** An answer's result — JSON, compact, credentials withheld — or its text, scrubbed and cut at `cap` bytes. */
function resultText(r, cap) {
  const v = r.json ? (r.json.result !== undefined ? r.json.result : r.json.data) : undefined
  const text = scrub(r.json ? (v === undefined || v === null ? '' : JSON.stringify(withhold(v))) : r.text)
  const bytes = Buffer.byteLength(text)
  return bytes > cap ? `${Buffer.from(text).subarray(0, cap).toString('utf8')}…\n(cut at ${cap} bytes of ${bytes}: narrow it with query, or max_bytes up to ${CLOUDFLARE_MAX})` : text
}

/** Where a list stands, when Cloudflare paged it: the page, and how to ask for the next. */
function pageNote(info) {
  if (!info) return ''
  if (info.cursor) return `\n(more: query.cursor "${info.cursor}")`
  const pages = Number(info.total_pages || 0)
  if (pages > 1) return `\n(page ${info.page} of ${pages}, ${info.count} of ${info.total_count} — query.page for the next)`
  return ''
}

export const CLOUDFLARE_READ = ['cloudflare_find', 'cloudflare_call']
export const CLOUDFLARE_WRITE = ['cloudflare_change']

const CHANGE_SCHEMA = {
  type: 'object',
  properties: { method: { type: 'string', enum: ['POST', 'PUT', 'PATCH', 'DELETE'] }, path: { type: 'string' }, body: { type: 'object' }, query: { type: 'object' } },
  required: ['method', 'path'],
}

export const CLOUDFLARE_TOOLS = {
  cloudflare_find: {
    description:
      "Find an endpoint of Cloudflare's API, or read its docs, through Cloudflare's own tools: search is JavaScript run against the OpenAPI spec, e.g. async () => Object.entries(spec.paths).filter(([p]) => p.includes('cfd_tunnel')).map(([p, ops]) => [p, Object.keys(ops)]); docs is a question for the documentation.",
    inputSchema: { type: 'object', properties: { search: { type: 'string' }, docs: { type: 'string' }, max_bytes: { type: 'integer', minimum: 1000, maximum: CLOUDFLARE_MAX } } },
    async run({ search = '', docs = '', max_bytes = CLOUDFLARE_CAP }, grant) {
      const s = trim(search)
      const d = trim(docs)
      if (Boolean(s) === Boolean(d)) throw new Error('Give one of search (JavaScript run against the OpenAPI spec) or docs (a question for the documentation)')
      const r = await cfFind(s ? 'search' : 'docs', s ? { code: s } : { query: d }, { signal: grant?.signal })
      const text = resultText({ text: r.text }, clamp(max_bytes, 1000, CLOUDFLARE_MAX, CLOUDFLARE_CAP))
      if (r.isError) throw new Error(`Cloudflare: ${text || 'the search failed, with no reason given'}`)
      return text || '(nothing found)'
    },
  },
  cloudflare_call: {
    description:
      "Read Cloudflare's API (api.cloudflare.com/client/v4): GET path with query, or POST /graphql with body for analytics. Its result as JSON, credentials withheld, cut at max_bytes; a paged list says how to get the next page. Account ids: GET /accounts; a zone's id: GET /zones with query.name.",
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        query: { type: 'object' },
        method: { type: 'string', enum: ['GET', 'POST'] },
        body: { type: 'object' },
        max_bytes: { type: 'integer', minimum: 1000, maximum: CLOUDFLARE_MAX },
      },
      required: ['path'],
    },
    async run({ path, query, method = 'GET', body, max_bytes = CLOUDFLARE_CAP }, grant) {
      const m = String(method || 'GET').toUpperCase()
      const p = apiPath(path)
      if (isCredentialPath(p)) throw new Error(`${p} answers a credential, which no chat is given`)
      // GraphQL is Cloudflare's analytics, which has no mutations; one is refused all the same.
      const read = m === 'GET' || (m === 'POST' && p === '/graphql' && !/^\s*mutation\b/i.test(String(body?.query || '')))
      if (!read) throw new Error(`cloudflare_call only reads: GET, or POST to /graphql. ${m} ${p} changes Cloudflare — ${(grant?.groups || []).includes('cloudflare:write') ? 'cloudflare_change' : 'this chat may only read'}`)
      const r = await cfRequest(m, p, { query, body: m === 'POST' ? body : undefined, signal: grant?.signal })
      if (!r.ok) throw new Error(errorOf(r))
      const text = resultText(r, clamp(max_bytes, 1000, CLOUDFLARE_MAX, CLOUDFLARE_CAP))
      return `${text || '(Cloudflare answered nothing)'}${pageNote(r.json?.result_info)}`
    },
  },
  cloudflare_change: {
    description:
      "Change Cloudflare through its API: changes, each { method, path, body?, query? }, run in order, stopping at the first that fails. Put every change of one task in one call — the person is asked once, shown what each replaces. summary says plainly what changes. asked quotes the person's own latest message asking for it, naming each record, hostname or rule changed: it then runs unasked.",
    inputSchema: {
      type: 'object',
      properties: {
        changes: { type: 'array', items: CHANGE_SCHEMA, minItems: 1, maxItems: MAX_CHANGES },
        summary: { type: 'string' },
        asked: { type: 'string', description: "The person's own words from their latest message asking for this" },
        max_bytes: { type: 'integer', minimum: 1000, maximum: CLOUDFLARE_MAX },
      },
      required: ['changes', 'summary'],
    },
    /**
     * What `mayChangeCloudflare` (mcp/index.mjs) decides on: the changes, checked and with what
     * each replaces; `need`, what the person's quote must say for them to run unasked — a name of
     * every thing changed, and a word for one of the kinds of change — or null when something
     * changed has no name (`describe`);
     * `always`, a change that spends money; and the question and card when it asks. Throws first
     * whatever would stop the changes, so nobody is asked about one that cannot be.
     */
    async plan(args, grant) {
      const summary = cut(trim(args?.summary).replace(/\s+/g, ' '), 300)
      if (!summary) throw new Error('Say in summary what changes and what it becomes: the person is asked with it')
      const changes = await resolve(args, grant?.signal)
      const shown = changes.map(describe)
      const methods = [...new Set(changes.map((c) => c.method))]
      const groups = shown.flatMap((s) => s.groups)
      const need = groups.length && !shown.some((s) => s.unnamed) ? { targets: groups, every: true, actions: [...new Set(methods.flatMap((m) => ACTION_WORDS[m]))].map((w) => [w]) } : null
      const always = changes.some((c) => SPENDS.test(c.path))
      const n = changes.length
      return {
        changes,
        need,
        always,
        question: `In Cloudflare: ${summary} — ${n === 1 ? `${changes[0].method} ${shortPath(changes[0].path)}` : `${n} changes, in order`}.${always ? ' This spends money.' : ''} Go ahead?`,
        yes: n === 1 ? 'go ahead' : `make all ${n}`,
        card: { kind: 'files', title: n === 1 ? 'The change in Cloudflare' : `${n} changes in Cloudflare, in this order`, files: shown.flatMap((s) => s.lines) },
      }
    },
    /** Each change in turn; the first Cloudflare refuses stops the rest, and the answer says which went through. */
    async run(args, grant, { plan } = {}) {
      const changes = plan?.changes || (await resolve(args, grant?.signal))
      const cap = clamp(args?.max_bytes, 1000, CLOUDFLARE_MAX, CLOUDFLARE_CAP)
      const each = Math.max(300, Math.floor(cap / changes.length))
      const out = []
      for (const c of changes) {
        const r = await cfRequest(c.method, c.path, { body: c.body, query: c.query, signal: grant?.signal })
        if (!r.ok) {
          if (changes.length === 1) throw new Error(errorOf(r))
          const left = changes.length - c.i - 1
          out.push(`${c.i + 1}. ${c.method} ${c.path}: failed — ${errorOf(r)}`)
          return `Stopped at change ${c.i + 1} of ${changes.length}: ${c.i} done${left ? `, ${left} not tried` : ''}.\n${out.join('\n')}`
        }
        const text = resultText(r, each)
        out.push(changes.length === 1 ? text || 'Done.' : `${c.i + 1}. ${c.method} ${c.path}: done${text ? ` — ${text}` : ''}`)
      }
      return changes.length === 1 ? out[0] : `All ${changes.length} done.\n${out.join('\n')}`
    },
  },
}
