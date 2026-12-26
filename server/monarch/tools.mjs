/**
 * The `monarch_*` tools: Monarch Money's own MCP tools, reached through Outpost
 * (integrations-monarch.md). Three, not one per Monarch tool: `monarch_tools` says what Monarch
 * offers, `monarch_call` calls one that reads, and `monarch_change` one that changes — the last
 * only on the person's yes, asked in `dispatch` (mcp/index.mjs) from `change(args)`. Monarch's
 * list is Monarch's to change, and every name in a group is paid on every request of a chat that
 * has it; fixed names cost the same whatever Monarch ships, and a tool Monarch adds is there the
 * next time a chat asks.
 */
import { readSettings } from '../config.mjs'
import { scrub } from '../search/index.mjs'
import { MONARCH_CAP, MONARCH_MAX } from '../mcp/caps.mjs'
import { mayWrite, monarchCall, monarchTools, readsOnly } from './client.mjs'

const trim = (v) => String(v ?? '').trim()
const clamp = (v, lo, hi, d) => Math.min(hi, Math.max(lo, Math.trunc(Number(v)) || d))
const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s)

/** Whether this chat may change Monarch: granted `monarch:write`, and Monarch granted the sign-in `mcp:write`. */
const mayChange = async (grant) => (grant?.groups || []).includes('monarch:write') && mayWrite((await readSettings()).integrations.monarch)

/** A tool's arguments in one line: `start, end, account_id?`, the required ones bare. */
function argsLine(t) {
  const props = Object.keys(t?.inputSchema?.properties || {})
  const need = new Set(t?.inputSchema?.required || [])
  return props.map((p) => (need.has(p) ? p : `${p}?`)).join(', ')
}

/**
 * The first sentence of a description: the list is read back on every later request. "e.g." and
 * "i.e." end no sentence — Monarch's GetBusinesses was cut at "(e.g.".
 */
const firstSentence = (s) => {
  const t = trim(s).replace(/\s+/g, ' ')
  for (const m of t.matchAll(/[.!?](?=\s|$)/g)) {
    if (m.index < 20 || /\b(e\.g|i\.e)$/i.test(t.slice(0, m.index))) continue
    return m.index <= 200 ? t.slice(0, m.index + 1) : t.slice(0, 200)
  }
  return t.slice(0, 200)
}

const line = (t) => `${t.name}(${argsLine(t)}) — ${firstSentence(t.description)}`

/** Monarch's tool `name`, or the error that says why there is none. */
async function find(name) {
  const t = (await monarchTools()).find((x) => x.name === trim(name))
  if (!t) throw new Error(`Monarch has no tool "${trim(name)}" — monarch_tools lists them`)
  return t
}

/** One of Monarch's tools called: its text, scrubbed and cut; an error in Monarch's words when it marks one. */
async function answer(t, args, max_bytes) {
  const r = await monarchCall(t.name, args && typeof args === 'object' ? args : {})
  const text = scrub(r.text)
  const cap = clamp(max_bytes, 1000, MONARCH_MAX, MONARCH_CAP)
  const body = Buffer.byteLength(text) > cap ? `${Buffer.from(text).subarray(0, cap).toString('utf8')}…\n(cut at ${cap} bytes of ${Buffer.byteLength(text)}: narrow the arguments, or max_bytes up to ${MONARCH_MAX})` : text
  if (r.isError) throw new Error(`Monarch: ${body || 'the call failed, with no reason given'}`)
  return body || '(Monarch answered nothing)'
}

/** A change tool `monarch_change` may call: Monarch's, and not one that only reads. */
async function changeTool(name) {
  const t = await find(name)
  if (readsOnly(t)) throw new Error(`${t.name} only reads — call it with monarch_call, which asks nobody`)
  return t
}

export const MONARCH_READ = ['monarch_tools', 'monarch_call']
export const MONARCH_WRITE = ['monarch_change']

export const MONARCH_TOOLS = {
  monarch_tools: {
    description: "Monarch Money's own tools — accounts, balances, transactions, budgets, cash flow and more — each with its arguments; with name, that one's full description and schema. Call one with monarch_call, or monarch_change for one that changes.",
    inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
    async run({ name = '' }, grant) {
      const all = await monarchTools()
      const writer = await mayChange(grant)
      const list = writer ? all : all.filter(readsOnly)
      if (trim(name)) {
        const t = list.find((x) => x.name === trim(name))
        if (!t) throw new Error(`Monarch has no ${writer ? '' : 'read '}tool "${trim(name)}" — monarch_tools lists them`)
        return `${t.name}${readsOnly(t) ? '' : ' (changes: monarch_change)'}: ${trim(t.description)}\n${JSON.stringify(t.inputSchema || {})}`
      }
      const reads = list.filter(readsOnly).map(line)
      const changes = list.filter((t) => !readsOnly(t)).map(line)
      if (!reads.length && !changes.length) return 'Monarch offers no tools to this sign-in.'
      return [...reads, ...(changes.length ? ['Changes — monarch_change, each asked of the person first:', ...changes] : [])].join('\n')
    },
  },
  monarch_call: {
    description: 'Call one of Monarch Money’s read tools (monarch_tools lists them) with its arguments; its answer, cut at max_bytes.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        arguments: { type: 'object' },
        max_bytes: { type: 'integer', minimum: 1000, maximum: MONARCH_MAX },
      },
      required: ['name'],
    },
    async run({ name, arguments: args = {}, max_bytes = MONARCH_CAP }, grant) {
      const t = await find(name)
      if (!readsOnly(t)) throw new Error(`${t.name} changes Monarch — ${(await mayChange(grant)) ? 'call it with monarch_change, which asks the person first' : 'this chat may only read'}`)
      return answer(t, args, max_bytes)
    },
  },
  monarch_change: {
    description: 'Change something in Monarch Money with one of its tools that changes (monarch_tools lists them). The person is asked first, shown summary and the call: summary says in plain words what changes — which transaction (merchant, date, amount), budget or account — and what it becomes.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        arguments: { type: 'object' },
        summary: { type: 'string' },
        max_bytes: { type: 'integer', minimum: 1000, maximum: MONARCH_MAX },
      },
      required: ['name', 'summary'],
    },
    /** The question `dispatch` asks; throws first whatever would stop the change, so nobody is asked about one that cannot be. */
    async change({ name, arguments: args = {}, summary }) {
      const t = await changeTool(name)
      if (!trim(summary)) throw new Error('Say in summary what changes and what it becomes: the person is asked with it')
      return { question: `In Monarch: ${cut(trim(summary).replace(/\s+/g, ' '), 300)} — ${t.name} with ${cut(JSON.stringify(args ?? {}), 400)}. Go ahead?`, yes: 'go ahead' }
    },
    async run({ name, arguments: args = {}, max_bytes = MONARCH_CAP }) {
      return answer(await changeTool(name), args, max_bytes)
    },
  },
}
