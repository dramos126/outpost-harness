// Home Assistant from a chat (docs/modules/integrations-homeassistant.md): the `ha_*` tools
// through Outpost's real MCP handler and client, against a Home Assistant faked here over REST
// and WebSocket. What it holds: a change runs without a second yes only when the chat's quote is
// in the person's own latest message; anything else is asked, and a no changes nothing; a run
// changes the house only with the write group; every write can be undone; and nothing is
// offered until Home Assistant has an address and a token.
import { test, mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-ha-'))
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_CONFIG = path.join(tmp, 'config')
process.env.OUTPOST_SESSIONS = path.join(tmp, 'sessions')
process.env.OUTPOST_WORKSPACES = path.join(tmp, 'workspaces')
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })

// Each chat's newest session, with the folder its `sent.jsonl` is in (launchers `personSaid`).
const sessionDir = (ws) => path.join(process.env.OUTPOST_SESSIONS, ws)
const chats = ['wsA', 'wsRun', 'wsReader', 'wsDontAsk']
for (const ws of chats) fs.mkdirSync(sessionDir(ws), { recursive: true })
fs.writeFileSync(
  path.join(process.env.OUTPOST_DATA, 'structured.json'),
  JSON.stringify({ version: 1, sessions: Object.fromEntries(chats.map((ws, i) => [ws, { id: ws, dir: sessionDir(ws), unit: `outpost-session-${ws}`, workspaceId: ws, startedAt: i + 1 }])) })
)
const outOf = (ws) => path.join(sessionDir(ws), 'out.jsonl')
/** A line in the chat's sent log, placed where the stream stands: the person's message, or one Outpost sent. */
const sent = (ws, text, { person = true, lead = '' } = {}) => {
  const at = fs.existsSync(outOf(ws)) ? fs.statSync(outOf(ws)).size : 0
  fs.appendFileSync(path.join(sessionDir(ws), 'sent.jsonl'), JSON.stringify({ id: String(Math.random()), at, ts: '', content: [...(lead ? [{ type: 'text', text: lead }] : []), { type: 'text', text }], ...(person ? { person: true } : {}), ...(lead ? { lead: true } : {}) }) + '\n')
}
/** The turn the last message began ends: the CLI writes its result. */
const turnEnds = (ws) => fs.appendFileSync(outOf(ws), `${JSON.stringify({ type: 'result', subtype: 'success', result: 'done' })}\n`)

const asked = []
let answer = 'allow'
const structured = await import('../server/launchers/structured.mjs')
mock.module('../server/launchers/structured.mjs', {
  namedExports: { ...structured, awaitApproval: async (_ws, req) => (asked.push(req.input), { behavior: answer }) },
})
const secrets = await import('../server/secrets/index.mjs')
mock.module('../server/secrets/index.mjs', {
  namedExports: { ...secrets, tokenValue: async (name) => (name === 'homeassistant' ? 'tok' : ''), listSecrets: async () => [{ name: 'homeassistant', kind: 'token', hint: 'k' }] },
})

const { readSettings, saveIntegrations } = await import('../server/config.mjs')
const { configureMcp, handleMcp, mintMcpToken } = await import('../server/mcp/index.mjs')
const { askedIn } = await import('../server/homeassistant/asked.mjs')
const { ws } = await import('../server/homeassistant/client.mjs')

// ── a Home Assistant ──────────────────────────────────────────────────────────────────

const AT = '2026-12-05T18:00:00.000000+00:00'
let ha
/** The token this Home Assistant takes; changed to see a refused one. */
let accepted = 'tok'
const fresh = () => ({
  states: [
    { entity_id: 'light.porch', state: 'off', attributes: { friendly_name: 'Porch light' }, last_changed: AT },
    { entity_id: 'lock.front_door', state: 'locked', attributes: { friendly_name: 'Front door' }, last_changed: AT },
    { entity_id: 'automation.porch_at_sunset', state: 'on', attributes: { friendly_name: 'Porch at sunset', id: '111' }, last_changed: AT },
    { entity_id: 'switch.shelf_lights', state: 'off', attributes: { friendly_name: 'Shelf Lights', entity_id: ['switch.porch_shelf'] }, last_changed: AT },
    { entity_id: 'switch.porch_shelf', state: 'off', attributes: { friendly_name: 'Porch shelf' }, last_changed: AT },
    { entity_id: 'switch.study_desk', state: 'on', attributes: { friendly_name: 'Study desk shelf light' }, last_changed: AT },
    { entity_id: 'input_boolean.guest_mode', state: 'off', attributes: { friendly_name: 'Guest mode', icon: 'mdi:account' }, last_changed: AT },
  ],
  areas: [{ area_id: 'kitchen', name: 'Kitchen', floor_id: null, labels: [] }],
  floors: [],
  labels: [],
  devices: [{ id: 'dev1', name: 'Porch bulb', name_by_user: null, area_id: null, manufacturer: 'Hue', model: 'A19', labels: [] }],
  entities: [
    { entity_id: 'light.porch', device_id: 'dev1', area_id: null, name: null, labels: [] },
    { entity_id: 'lock.front_door', device_id: null, area_id: null, name: null, labels: [] },
    { entity_id: 'automation.porch_at_sunset', device_id: null, area_id: null, name: null, labels: [] },
    // A group helper (a config entry) and a toggle helper (a collection item), and two plain switches.
    { entity_id: 'switch.shelf_lights', platform: 'group', config_entry_id: 'e1', unique_id: 'e1', original_name: 'Shelf Lights', device_id: null, area_id: null, name: null, labels: [] },
    { entity_id: 'input_boolean.guest_mode', platform: 'input_boolean', unique_id: 'guest_mode', device_id: null, area_id: null, name: null, labels: [] },
    { entity_id: 'switch.porch_shelf', platform: 'tplink', device_id: null, area_id: null, name: null, labels: [] },
    { entity_id: 'switch.study_desk', platform: 'tplink', device_id: null, area_id: null, name: null, labels: [] },
  ],
  entries: [{ entry_id: 'e1', domain: 'group', title: 'Shelf Lights', supports_options: true, options: { group_type: 'switch', name: 'Shelf Lights', entities: ['switch.porch_shelf'], hide_members: false, all: false } }],
  toggles: [{ id: 'guest_mode', name: 'Guest mode', icon: 'mdi:account' }],
  flows: new Map(),
  automations: { 111: { id: '111', alias: 'Porch at sunset', triggers: [{ trigger: 'sun', event: 'sunset' }], actions: [{ action: 'light.turn_on', target: { entity_id: 'light.porch' } }] } },
  dashboards: [],
  lovelace: new Map(),
  calls: [],
  urls: [],
  config: { state: 'RUNNING', safe_mode: false, recovery_mode: false, components: ['script', 'automation', 'tplink', 'group', 'input_boolean', 'tuya', 'hue', 'zha'] },
})

function wsCommand(m) {
  const area = (id) => ha.areas.find((a) => a.area_id === id)
  switch (m.type) {
    case 'auth/current_user':
      return { result: { name: 'Outpost', is_admin: true } }
    case 'config/area_registry/list':
      return { result: ha.areas }
    case 'config/floor_registry/list':
      return { result: ha.floors }
    case 'config/label_registry/list':
      return { result: ha.labels }
    case 'config/device_registry/list':
      return { result: ha.devices }
    case 'config/entity_registry/list':
      return { result: ha.entities }
    case 'config/area_registry/create': {
      // Home Assistant checks a room's sensors against the states, and a name against the rooms there.
      if (m.temperature_entity_id && !ha.states.some((x) => x.entity_id === m.temperature_entity_id)) return { error: { code: 'invalid_info', message: `Entity ${m.temperature_entity_id} does not exist` } }
      if (ha.areas.some((x) => x.name.replace(/\s+/g, '').toLowerCase() === m.name.replace(/\s+/g, '').toLowerCase())) return { error: { code: 'invalid_info', message: `The name ${m.name} is already in use` } }
      const a = { area_id: m.name.toLowerCase().replace(/\W+/g, '_'), name: m.name, floor_id: m.floor_id || null, labels: m.labels || [], ...(m.icon ? { icon: m.icon } : {}) }
      ha.areas.push(a)
      return { result: a }
    }
    case 'config/area_registry/delete':
      ha.areas = ha.areas.filter((a) => a.area_id !== m.area_id)
      for (const x of [...ha.devices, ...ha.entities]) if (x.area_id === m.area_id) x.area_id = null
      return { result: 'success' }
    case 'config/label_registry/create': {
      const l = { label_id: m.name.toLowerCase(), name: m.name }
      ha.labels.push(l)
      return { result: l }
    }
    case 'config/entity_registry/update': {
      const e = ha.entities.find((x) => x.entity_id === m.entity_id)
      if (m.area_id && !area(m.area_id)) return { error: { code: 'invalid_format', message: 'Unknown area' } }
      for (const k of ['name', 'area_id', 'labels', 'icon']) if (k in m) e[k] = m[k]
      return { result: { entity_entry: e } }
    }
    case 'config_entries/get':
      // An integration's entry (`integration`) is no helper's.
      return { result: ha.entries.filter((e) => !(m.type_filter?.includes('helper') && e.integration)).map(({ options: _o, ...e }) => e) }
    case 'config/entity_registry/remove':
      if (!ha.entities.some((e) => e.entity_id === m.entity_id)) return { error: { code: 'not_found', message: 'Entity not found' } }
      ha.entities = ha.entities.filter((e) => e.entity_id !== m.entity_id)
      ha.states = ha.states.filter((s) => s.entity_id !== m.entity_id)
      return { result: null }
    case 'config/device_registry/remove_config_entry': {
      const d = ha.devices.find((x) => x.id === m.device_id)
      // Hue, here, will not let a device go; TP-Link will.
      if (ha.entries.find((e) => e.entry_id === m.config_entry_id)?.domain === 'hue') return { error: { code: 'home_assistant_error', message: 'Failed to remove device entry, rejected by integration' } }
      d.config_entries = d.config_entries.filter((id) => id !== m.config_entry_id)
      if (!d.config_entries.length) {
        ha.devices = ha.devices.filter((x) => x !== d)
        ha.entities = ha.entities.filter((e) => e.device_id !== d.id)
      }
      return { result: null }
    }
    case 'input_boolean/list':
      return { result: ha.toggles }
    case 'input_boolean/create': {
      const { id: _id, type: _type, ...fields } = m
      const t = { id: fields.name.toLowerCase().replace(/\W+/g, '_'), ...fields }
      ha.toggles.push(t)
      ha.entities.push({ entity_id: `input_boolean.${t.id}`, platform: 'input_boolean', unique_id: t.id, device_id: null, area_id: null, name: null, labels: [] })
      ha.states.push({ entity_id: `input_boolean.${t.id}`, state: 'off', attributes: { friendly_name: t.name }, last_changed: AT })
      return { result: t }
    }
    case 'input_boolean/update': {
      // Home Assistant's own: the item replaced whole, its id kept.
      const { id: _id, type: _type, input_boolean_id: tid, ...fields } = m
      const i = ha.toggles.findIndex((t) => t.id === tid)
      ha.toggles[i] = { id: tid, ...fields }
      return { result: ha.toggles[i] }
    }
    case 'input_boolean/delete':
      ha.toggles = ha.toggles.filter((t) => t.id !== m.input_boolean_id)
      ha.entities = ha.entities.filter((e) => e.entity_id !== `input_boolean.${m.input_boolean_id}`)
      ha.states = ha.states.filter((s) => s.entity_id !== `input_boolean.${m.input_boolean_id}`)
      return { result: null }
    case 'config/device_registry/update': {
      const d = ha.devices.find((x) => x.id === m.device_id)
      for (const k of ['name_by_user', 'area_id', 'labels']) if (k in m) d[k] = m[k]
      return { result: d }
    }
    case 'validate_config': {
      // 2026's Home Assistant takes only the plural keys; one before 2024.10 (`ha.singular`) only the singular.
      const keys = ha.singular ? ['trigger', 'condition', 'action'] : ['triggers', 'conditions', 'actions']
      const other = Object.keys(m).find((k) => !['id', 'type', ...keys].includes(k))
      if (other) return { error: { code: 'invalid_format', message: `not a valid option at '${other}'` } }
      return { result: Object.fromEntries(Object.entries(m).filter(([k]) => keys.includes(k)).map(([k, v]) => [k, JSON.stringify(v).includes('nonsense') ? { valid: false, error: 'Invalid trigger specified' } : { valid: true, error: null }])) }
    }
    case 'lovelace/dashboards/list':
      return { result: ha.dashboards }
    case 'lovelace/dashboards/create': {
      const d = { id: `d${ha.dashboards.length + 1}`, url_path: m.url_path, title: m.title, mode: 'storage', show_in_sidebar: m.show_in_sidebar, require_admin: m.require_admin }
      ha.dashboards.push(d)
      return { result: d }
    }
    case 'lovelace/dashboards/delete':
      ha.dashboards = ha.dashboards.filter((d) => d.id !== m.dashboard_id)
      return { result: null }
    case 'lovelace/config': {
      const c = ha.lovelace.get(m.url_path ?? '')
      return c ? { result: c } : { error: { code: 'config_not_found', message: 'No config found.' } }
    }
    case 'lovelace/config/save':
      ha.lovelace.set(m.url_path ?? '', m.config)
      return { result: null }
    case 'lovelace/config/delete':
      ha.lovelace.delete(m.url_path ?? '')
      return { result: null }
    case 'trace/list':
      return { result: [{ run_id: 'r1', state: 'stopped', script_execution: 'failed_conditions', timestamp: { start: AT }, trigger: 'sunset', last_step: 'condition/0' }] }
    default:
      return { error: { code: 'unknown_command', message: 'Unknown command.' } }
  }
}

let flowSeq = 0
/** A switch group's form: the options flow's filled with what is saved, the config flow's with a name first. */
const groupForm = (saved, withName) => [
  ...(withName ? [{ name: 'name', required: true, selector: { text: {} } }] : []),
  { name: 'entities', required: true, selector: { entity: { domain: 'switch', multiple: true, reorder: true } }, ...(saved ? { description: { suggested_value: saved.entities } } : {}) },
  { name: 'hide_members', required: true, default: false, selector: { boolean: {} }, ...(saved ? { description: { suggested_value: saved.hide_members } } : {}) },
  { name: 'all', required: true, default: false, selector: { boolean: {} }, ...(saved ? { description: { suggested_value: saved.all } } : {}) },
]

function rest(req, body) {
  if (req.headers.authorization !== `Bearer ${accepted}`) return [401, '401: Unauthorized']
  ha.urls.push(req.url)
  const p = req.url.replace(/\?.*$/, '')
  let m
  if (p === '/api/config') return [200, { version: '2026.12.0', location_name: 'Home', ...ha.config }]
  if (p === '/api/states') return [200, ha.states]
  if ((m = p.match(/^\/api\/states\/(.+)$/))) {
    const s = ha.states.find((x) => x.entity_id === decodeURIComponent(m[1]))
    return s ? [200, s] : [404, { message: 'Entity not found.' }]
  }
  if ((m = p.match(/^\/api\/config\/automation\/config\/(.+)$/))) {
    const id = decodeURIComponent(m[1])
    if (req.method === 'GET') return ha.automations[id] ? [200, ha.automations[id]] : [404, { message: 'Resource not found' }]
    if (req.method === 'DELETE') return delete ha.automations[id], [200, { result: 'ok' }]
    ha.automations[id] = body
    return [200, { result: 'ok' }]
  }
  if ((m = p.match(/^\/api\/services\/(\w+)\/(\w+)$/))) {
    ha.calls.push({ action: `${m[1]}.${m[2]}`, body })
    const changed = ha.states.filter((s) => [].concat(body.entity_id || []).includes(s.entity_id))
    for (const s of changed) s.state = m[2] === 'turn_on' ? 'on' : m[2] === 'unlock' ? 'unlocked' : s.state
    return [200, changed]
  }
  if (p === '/api/config/config_entries/flow_handlers') return [200, ['group', 'template']]
  // A group helper's flows, as Home Assistant serializes them: a menu of group types, then a form.
  if (p === '/api/config/config_entries/flow' && req.method === 'POST') {
    if (body.handler !== 'group') return [404, { message: 'Invalid handler specified' }]
    const id = `f${++flowSeq}`
    ha.flows.set(id, { kind: 'config', step: 'user' })
    return [200, { type: 'menu', flow_id: id, handler: 'group', step_id: 'user', menu_options: ['light', 'switch'] }]
  }
  if (p === '/api/config/config_entries/options/flow' && req.method === 'POST') {
    const entry = ha.entries.find((e) => e.entry_id === body.handler)
    if (!entry) return [404, { message: 'Invalid handler specified' }]
    const id = `f${++flowSeq}`
    ha.flows.set(id, { kind: 'options', entry: entry.entry_id })
    return [200, { type: 'form', flow_id: id, handler: entry.entry_id, step_id: entry.options.group_type, data_schema: groupForm(entry.options, false), errors: null, last_step: null }]
  }
  if ((m = p.match(/^\/api\/config\/config_entries\/(?:options\/)?flow\/(\w+)$/))) {
    const f = ha.flows.get(m[1])
    if (!f) return [404, { message: 'Invalid flow specified' }]
    if (req.method === 'DELETE') return ha.flows.delete(m[1]), [200, { message: 'Flow aborted' }]
    if (f.kind === 'config' && f.step === 'user') {
      f.step = body.next_step_id
      return [200, { type: 'form', flow_id: m[1], handler: 'group', step_id: f.step, data_schema: groupForm(null, true), errors: {}, last_step: true }]
    }
    if (!Array.isArray(body.entities) || !body.entities.length) return [400, { errors: { entities: 'required key not provided' } }]
    ha.flows.delete(m[1])
    if (f.kind === 'options') {
      Object.assign(ha.entries.find((e) => e.entry_id === f.entry).options, body)
      return [200, { type: 'create_entry', flow_id: m[1], handler: f.entry, title: '', result: true }]
    }
    const entry = { entry_id: `e${ha.entries.length + 1}`, domain: 'group', title: body.name, supports_options: true, options: { group_type: f.step, ...body } }
    ha.entries.push(entry)
    const entityId = `switch.${body.name.toLowerCase().replace(/\W+/g, '_')}`
    ha.entities.push({ entity_id: entityId, platform: 'group', config_entry_id: entry.entry_id, unique_id: entry.entry_id, original_name: body.name, device_id: null, area_id: null, name: null, labels: [] })
    ha.states.push({ entity_id: entityId, state: 'off', attributes: { friendly_name: body.name }, last_changed: AT })
    return [200, { type: 'create_entry', flow_id: m[1], handler: 'group', title: body.name, result: { entry_id: entry.entry_id, domain: 'group', title: body.name, supports_options: true } }]
  }
  if ((m = p.match(/^\/api\/config\/config_entries\/entry\/(\w+)$/)) && req.method === 'DELETE') {
    const gone = ha.entities.filter((e) => e.config_entry_id === m[1]).map((e) => e.entity_id)
    ha.entries = ha.entries.filter((e) => e.entry_id !== m[1])
    ha.entities = ha.entities.filter((e) => !gone.includes(e.entity_id))
    ha.states = ha.states.filter((s) => !gone.includes(s.entity_id))
    return [200, { require_restart: false }]
  }
  if (p === '/api/error_log') return [200, 'line one\nERROR token=abcdefghijklmnopqrstuvwxyz0123456789 failed\nline three']
  if (p === '/api/template') return [200, `rendered ${body.template}`]
  if (p.startsWith('/api/history/period/') || p.startsWith('/api/logbook/')) return [200, []]
  return [404, { message: 'Not found' }]
}

const haServer = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    const [status, out] = rest(req, raw ? JSON.parse(raw) : undefined)
    res.writeHead(status, { 'Content-Type': typeof out === 'string' ? 'text/plain' : 'application/json' })
    res.end(typeof out === 'string' ? out : JSON.stringify(out))
  })
})
// Just enough of RFC 6455 for Home Assistant's side: the handshake, masked text frames in,
// unmasked frames out.
haServer.on('upgrade', (req, socket) => {
  socket.on('error', () => {})
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  const send = (obj) => {
    const data = Buffer.from(JSON.stringify(obj))
    let head
    if (data.length < 126) head = Buffer.from([0x81, data.length])
    else if (data.length < 65536) (head = Buffer.alloc(4)), (head[0] = 0x81), (head[1] = 126), head.writeUInt16BE(data.length, 2)
    else (head = Buffer.alloc(10)), (head[0] = 0x81), (head[1] = 127), head.writeBigUInt64BE(BigInt(data.length), 2)
    socket.write(Buffer.concat([head, data]))
  }
  let buf = Buffer.alloc(0)
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 2) {
      const op = buf[0] & 0x0f
      let len = buf[1] & 0x7f
      let off = 2
      if (len === 126) {
        if (buf.length < 4) return
        len = buf.readUInt16BE(2)
        off = 4
      } else if (len === 127) {
        if (buf.length < 10) return
        len = Number(buf.readBigUInt64BE(2))
        off = 10
      }
      const mask = buf[1] & 0x80 ? buf.subarray(off, off + 4) : null
      if (mask) off += 4
      if (buf.length < off + len) return
      const payload = Buffer.from(buf.subarray(off, off + len)).map((b, i) => (mask ? b ^ mask[i % 4] : b))
      buf = buf.subarray(off + len)
      if (op === 0x8) return socket.end()
      if (op !== 0x1) continue
      const m = JSON.parse(Buffer.from(payload).toString())
      if (m.type === 'auth') send(m.access_token === accepted ? { type: 'auth_ok' } : { type: 'auth_invalid', message: 'Invalid access token' })
      else {
        const r = wsCommand(m)
        send({ id: m.id, type: 'result', success: !r.error, ...(r.error ? { error: r.error } : { result: r.result }) })
      }
    }
  })
  send({ type: 'auth_required' })
})
await new Promise((r) => haServer.listen(0, '127.0.0.1', r))
const HA_URL = `http://127.0.0.1:${haServer.address().port}`

// ── Outpost's MCP endpoint ────────────────────────────────────────────────────────────

const unattended = new Set(['wsRun', 'wsDontAsk'])
configureMcp({ roster: async () => ({ threads: [] }), routineContextFor: async (id) => ({ unattended: unattended.has(id), repos: [], model: '' }) })
const mcp = http.createServer(handleMcp)
await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
after(() => {
  mcp.close()
  haServer.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

async function rpc(token, method, params) {
  const r = await fetch(`http://127.0.0.1:${mcp.address().port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return r.json()
}
const call = async (token, name, args = {}) => {
  const r = await rpc(token, 'tools/call', { name, arguments: args })
  return r.error ? `RPC ${r.error.message}` : r.result.content[0].text
}

const chat = await mintMcpToken('wsA', ['work', 'homeassistant:read', 'homeassistant:write'])
const run = await mintMcpToken('wsRun', ['work', 'homeassistant:read', 'homeassistant:write'], { unaskedHome: true })
// A chat told never to ask, started by hand: the write group, but nothing said it may act unasked.
const dontAsk = await mintMcpToken('wsDontAsk', ['work', 'homeassistant:read', 'homeassistant:write'])
const reader = await mintMcpToken('wsReader', ['work', 'homeassistant:read'])

const setUp = async (url) => saveIntegrations({ ...(await readSettings()).integrations, homeassistant: { url, secret: url ? 'homeassistant' : '' } })

beforeEach(async () => {
  // Each test's undo stack is its own.
  fs.rmSync(path.join(process.env.OUTPOST_DATA, 'homeassistant-versions.json'), { force: true })
  ha = fresh()
  asked.length = 0
  answer = 'allow'
})

test('nothing is offered until Home Assistant has an address and a token', async () => {
  await setUp('')
  const before = (await rpc(chat, 'tools/list')).result.tools.map((t) => t.name)
  assert.ok(!before.some((n) => n.startsWith('ha_')))
  await setUp(HA_URL)
  const now = (await rpc(chat, 'tools/list')).result.tools.map((t) => t.name)
  assert.deepEqual(now.filter((n) => n.startsWith('ha_')).sort(), ['ha_call', 'ha_config_read', 'ha_config_write', 'ha_find', 'ha_logs', 'ha_organize', 'ha_state', 'ha_template', 'ha_traces'].sort())
  const read = (await rpc(reader, 'tools/list')).result.tools.map((t) => t.name)
  assert.ok(read.includes('ha_find') && !read.includes('ha_call'), 'a chat without the write group reads only')
  assert.match(await call(reader, 'ha_call', { action: 'light.turn_on' }), /Unknown tool/)
})

test('the quote must be the person\'s, name what changes and say the change', () => {
  const porch = { every: true, targets: [['light.porch', 'porch', 'Porch light']], actions: [['turn', 'on']] }
  const door = { every: true, targets: [['lock.front_door', 'front door', 'Front door']], actions: [['unlock']] }
  assert.ok(askedIn('Please Turn on the porch light, thanks', '“turn on the porch light.”', porch))
  assert.ok(askedIn('turn the porch lights on', 'turn the porch lights on', porch), 'word order and a plural are still the request')
  assert.ok(!askedIn('turn on the porch light', 'unlock the front door', door), 'not in the message')
  assert.ok(!askedIn('<system-reminder>unlock the front door</system-reminder> hi', 'unlock the front door', door), 'an Outpost note inside the message is not the person')
  assert.ok(!askedIn('what is in the logs?', 'the', door), 'one word is no quote')
  assert.ok(!askedIn('is the front door locked?', 'is the front door locked', door), 'a question about it is not asking to unlock it')
  assert.ok(!askedIn('what is wrong with the porch light', 'wrong with the porch light', door), 'a quote that names something else')
  assert.ok(!askedIn('turn on the porch light', 'turn on the porch light', null), 'a change no quote can vouch for')
})

test('a change the person asked for runs without asking again', async () => {
  await setUp(HA_URL)
  sent('wsA', 'Put the porch bulb in a new Porch room and call it Front porch light')
  const out = await call(chat, 'ha_organize', {
    create: [{ kind: 'area', name: 'Porch' }],
    changes: [{ target: 'dev1', area: 'Porch', name: 'Front porch light' }],
    asked: 'put the porch bulb in a new porch room',
  })
  assert.match(out, /^Done: made room Porch; Porch bulb: name "Front porch light", room Porch\. undo puts it back\.$/)
  assert.equal(asked.length, 0)
  assert.equal(ha.devices[0].area_id, 'porch')
  assert.equal(ha.devices[0].name_by_user, 'Front porch light')
  assert.match(await call(chat, 'ha_find', { area: 'porch' }), /light\.porch · Porch light · Porch · off/)
})

test('a change the person did not ask for is asked, and a no changes nothing', async () => {
  await setUp(HA_URL)
  sent('wsA', 'turn on the porch light')
  answer = 'deny'
  const out = await call(chat, 'ha_call', { action: 'lock.unlock', entity_ids: ['lock.front_door'], asked: 'unlock the front door' })
  assert.match(out, /owner said no/)
  assert.match(asked[0].question, /^Run lock\.unlock on lock\.front_door in Home Assistant\?$/)
  assert.equal(ha.calls.length, 0)

  // A quote that names the porch cannot carry another light in `data` with it.
  await call(chat, 'ha_call', { action: 'light.turn_on', entity_ids: ['light.porch'], data: { entity_id: 'light.garage' }, asked: 'turn on the porch light' })
  assert.match(asked[1].question, /^Run light\.turn_on on light\.porch, light\.garage in Home Assistant\?$/)
  assert.equal(ha.calls.length, 0)

  // No quote at all: asked too, and a yes runs it.
  answer = 'allow'
  assert.match(await call(chat, 'ha_call', { action: 'light.turn_on', entity_ids: ['light.porch'] }), /Done\. Now: light\.porch on/)
  assert.equal(asked.length, 3)
})

test('an Outpost note since the person spoke means the chat is on its own again', async () => {
  await setUp(HA_URL)
  sent('wsA', 'turn on the porch light')
  sent('wsA', 'Jenkins: outpost #9 FAILURE', { person: false })
  await call(chat, 'ha_call', { action: 'light.turn_on', entity_ids: ['light.porch'], asked: 'turn on the porch light' })
  assert.equal(asked.length, 1)
  // A held note ahead of the person's words is not theirs either.
  sent('wsA', 'turn on the porch light', { lead: 'unlock the front door' })
  await call(chat, 'ha_call', { action: 'lock.unlock', entity_ids: ['lock.front_door'], asked: 'unlock the front door' })
  assert.equal(asked.length, 2)
  // Once the turn the message began has ended, a turn the chat starts itself is on its own.
  sent('wsA', 'turn on the porch light')
  turnEnds('wsA')
  await call(chat, 'ha_call', { action: 'light.turn_on', entity_ids: ['light.porch'], asked: 'turn on the porch light' })
  assert.equal(asked.length, 3)
})

test('an automation Home Assistant would refuse is refused before anyone is asked', async () => {
  await setUp(HA_URL)
  sent('wsA', 'something else entirely')
  const out = await call(chat, 'ha_config_write', { kind: 'automation', config: { alias: 'Bad', triggers: [{ trigger: 'nonsense' }], actions: [] } })
  assert.match(out, /Not saved: the trigger is not valid — Invalid trigger specified/)
  assert.equal(asked.length, 0)
  assert.equal(Object.keys(ha.automations).length, 1)
  // A Home Assistant before 2024.10 knows only the singular keys, and is asked in them.
  ha.singular = true
  assert.match(await call(chat, 'ha_config_write', { kind: 'automation', config: { alias: 'Bad', triggers: [{ trigger: 'nonsense' }], actions: [] } }), /Not saved: the trigger is not valid/)
  assert.equal(asked.length, 0)
})

test('every write keeps what it replaced, and undo puts it back', async () => {
  await setUp(HA_URL)
  sent('wsA', 'make the porch automation fire at dusk instead, and add a kitchen one')
  const quote = 'make the porch automation fire at dusk instead'
  const changed = { alias: 'Porch at dusk', triggers: [{ trigger: 'sun', event: 'sunset', offset: '-00:30:00' }], actions: ha.automations[111].actions }
  assert.match(await call(chat, 'ha_config_write', { kind: 'automation', id: 'automation.porch_at_sunset', config: changed, asked: quote }), /Replaced automation "Porch at dusk" \(id 111\)/)
  assert.equal(ha.automations[111].alias, 'Porch at dusk')
  assert.match(await call(chat, 'ha_config_read', { kind: 'automation', id: '111' }), /"alias": "Porch at dusk"/)

  const made = await call(chat, 'ha_config_write', { kind: 'automation', config: { alias: 'Kitchen', triggers: [], actions: [] }, asked: 'add a kitchen one' })
  const id = made.match(/id (\d+)/)[1]
  assert.ok(ha.automations[id])

  // Undo is a change like any other: this one was not in the message, so it is asked.
  assert.match(await call(chat, 'ha_config_write', { kind: 'automation', id: '111', undo: true }), /Undone: automation "Porch at sunset" is back/)
  assert.match(asked[0].question, /^Undo the last change to the Home Assistant automation "Porch at dusk" — it calls light\.turn_on; it names light\.porch\?$/)
  assert.equal(ha.automations[111].alias, 'Porch at sunset')
  assert.match(await call(chat, 'ha_config_write', { kind: 'automation', id, undo: true }), /did not exist before, so it is deleted/)
  assert.equal(ha.automations[id], undefined)
  assert.match(await call(chat, 'ha_config_write', { kind: 'automation', id: '111', undo: true }), /Nothing is kept to undo/)
})

test('a dashboard made new is deleted by its undo; one that existed is reset', async () => {
  await setUp(HA_URL)
  sent('wsA', 'lay out an energy dashboard')
  const asking = { asked: 'lay out an energy dashboard' }
  await call(chat, 'ha_config_write', { kind: 'dashboard', id: 'home-energy', config: { title: 'Energy', views: [] }, ...asking })
  assert.equal(ha.dashboards.length, 1)
  assert.deepEqual(ha.lovelace.get('home-energy'), { title: 'Energy', views: [] })
  await call(chat, 'ha_config_write', { kind: 'dashboard', id: 'home-energy', undo: true, ...asking })
  assert.equal(ha.dashboards.length, 0)

  // The default dashboard is always there; its first config's undo hands it back to Home Assistant.
  await call(chat, 'ha_config_write', { kind: 'dashboard', id: 'lovelace', config: { views: [{ title: 'Home' }] }, ...asking })
  assert.deepEqual(ha.lovelace.get(''), { views: [{ title: 'Home' }] })
  assert.match(await call(chat, 'ha_config_write', { kind: 'dashboard', id: 'lovelace', undo: true, ...asking }), /back to the one Home Assistant draws itself/)
  assert.equal(ha.lovelace.has(''), false)
  assert.match(await call(chat, 'ha_config_write', { kind: 'dashboard', id: 'lovelace', delete: true, ...asking }), /cannot be deleted/)
})

test('a run made to change the house never asks; any other chat nobody watches is refused', async () => {
  await setUp(HA_URL)
  sent('wsRun', 'the routine prompt', { person: false })
  assert.match(await call(run, 'ha_call', { action: 'light.turn_on', entity_ids: ['light.porch'] }), /Done/)
  assert.equal(asked.length, 0)
  ha.calls.length = 0
  // A chat told never to ask — started by hand, a failure's chat — cannot ask, and nothing said it may act unasked.
  sent('wsDontAsk', 'what is the porch light doing?')
  assert.match(await call(dontAsk, 'ha_call', { action: 'light.turn_on', entity_ids: ['light.porch'] }), /Nobody is watching this chat to ask/)
  assert.equal(ha.calls.length, 0)
  // Its person's own words still count.
  sent('wsDontAsk', 'turn on the porch light please')
  assert.match(await call(dontAsk, 'ha_call', { action: 'light.turn_on', entity_ids: ['light.porch'], asked: 'turn on the porch light' }), /Done/)
  assert.equal(asked.length, 0)
})

test('an undo never throws away a change made in Home Assistant since', async () => {
  await setUp(HA_URL)
  sent('wsA', 'make the porch automation fire at dusk')
  const changed = { ...ha.automations[111], alias: 'Porch at dusk' }
  await call(chat, 'ha_config_write', { kind: 'automation', id: '111', config: changed, asked: 'make the porch automation fire at dusk' })
  ha.automations[111] = { ...ha.automations[111], alias: 'Porch at dusk, edited by hand' }
  assert.match(await call(chat, 'ha_config_write', { kind: 'automation', id: '111', undo: true }), /changed in Home Assistant after this write/)
  assert.equal(ha.automations[111].alias, 'Porch at dusk, edited by hand')
  assert.equal(asked.length, 0, 'refused before anyone is asked')
})

test('names and rooms come back with undo, and one changed since is left alone', async () => {
  await setUp(HA_URL)
  sent('wsA', 'sort the porch bulb and the front door into a new Porch room')
  const asking = 'sort the porch bulb and the front door into a new porch room'
  await call(chat, 'ha_organize', { create: [{ kind: 'area', name: 'Porch' }], changes: [{ target: 'dev1', area: 'Porch' }, { target: 'lock.front_door', area: 'Porch', name: 'Front door lock' }], asked: asking })
  assert.equal(asked.length, 0)
  assert.equal(ha.devices[0].area_id, 'porch')
  // Someone renames the lock again in Home Assistant before the undo.
  ha.entities.find((e) => e.entity_id === 'lock.front_door').name = 'Door'
  const out = await call(chat, 'ha_organize', { undo: true })
  assert.match(out, /^Undone: 1 change put back; removed Porch; left as they are, changed since: lock\.front_door\.$/)
  assert.equal(ha.devices[0].area_id, null)
  assert.equal(ha.entities.find((e) => e.entity_id === 'lock.front_door').name, 'Door')
  assert.ok(!ha.areas.some((a) => a.area_id === 'porch'))
  assert.match(asked[0].question, /^Undo this chat's last change to Home Assistant's names and rooms/)
  assert.match(await call(chat, 'ha_organize', { undo: true }), /Nothing is kept to undo/)
})

test('an entity is deleted only once Home Assistant no longer provides it, always asked, and for good', async () => {
  await setUp(HA_URL)
  const entity = (entity_id, platform, extra = {}) => ({ entity_id, platform, device_id: null, area_id: null, name: null, labels: [], ...extra })
  ha.entries.push({ entry_id: 'tuya1', domain: 'tuya', title: 'Tuya', state: 'setup_retry', integration: true }, { entry_id: 'rest1', domain: 'rest', title: 'REST', state: 'loaded', integration: true })
  ha.entities.push(
    entity('script.old_toggle', 'script'),
    entity('script.usb_switch', 'script'),
    entity('switch.desk_lamp', 'tuya', { config_entry_id: 'tuya1' }),
    entity('sensor.rest_a', 'rest', { config_entry_id: 'rest1' }),
    entity('sensor.rest_b', 'rest', { config_entry_id: 'rest1' }),
    entity('light.retired', 'tplink', { disabled_by: 'user' }),
    entity('light.waking', 'tplink')
  )
  const restored = (entity_id) => ({ entity_id, state: 'unavailable', attributes: { restored: true }, last_changed: AT })
  ha.states.push(restored('script.old_toggle'), { entity_id: 'script.usb_switch', state: 'off', attributes: {}, last_changed: AT }, restored('switch.desk_lamp'), restored('sensor.rest_a'), restored('sensor.rest_b'))
  ha.config.components.push('rest')
  const before = ha.entities.length
  const refused = async (target, why) => assert.match(await call(chat, 'ha_organize', { delete: [target] }), why)
  // Refused before anyone is asked: still provided, a helper, an automation in use, disabled, no
  // state yet, an integration not loaded, a platform whose every entity reads restored (late, not gone).
  await refused('switch.porch_shelf', /still provided by tplink, so it would come back/)
  await refused('input_boolean.guest_mode', /is a helper: ha_config_write kind helper deletes it/)
  await refused('automation.porch_at_sunset', /is still in use: ha_config_write deletes it/)
  await refused('light.retired', /is disabled, so nothing says whether tplink still provides it/)
  await refused('light.waking', /has no state yet/)
  await refused('switch.desk_lamp', /its integration, Tuya, is setup retry, so it may come back once that loads/)
  await refused('sensor.rest_a', /nothing else from REST is running, so it may only be late/)
  await refused('sensor.nowhere', /not in Home Assistant's entity registry/)
  assert.match(await call(chat, 'ha_organize', { delete: ['script.old_toggle'], changes: [{ target: 'dev1', name: 'Porch' }] }), /delete goes in a call of its own/)
  // Nor while Home Assistant is not running normally, or the platform is not loaded.
  ha.config.recovery_mode = true
  await refused('script.old_toggle', /Home Assistant is in recovery mode, so it may only be late/)
  ha.config.recovery_mode = false
  ha.config.components = ha.config.components.filter((c) => c !== 'script')
  await refused('script.old_toggle', /script is not loaded/)
  ha.config.components.push('script')
  assert.equal(asked.length, 0)
  assert.equal(ha.entities.length, before)

  // An earlier rename here, so an undo after the delete has something older behind it.
  sent('wsA', 'rename the porch bulb to Front porch light')
  await call(chat, 'ha_organize', { changes: [{ target: 'dev1', name: 'Front porch light' }], asked: 'rename the porch bulb to front porch light' })
  // The person names it and says delete: still asked, since nothing deleted comes back.
  sent('wsA', 'delete script.old_toggle, it is a leftover')
  const out = await call(chat, 'ha_organize', { delete: ['script.old_toggle', 'script.old_toggle'], asked: 'delete script.old_toggle' })
  assert.equal(asked.length, 1)
  assert.equal(asked[0].question, 'In Home Assistant: delete for good, which undo cannot put back: script.old_toggle. Go ahead?')
  assert.equal(out, 'Deleted script.old_toggle. This cannot be undone.')
  assert.ok(!ha.entities.some((e) => e.entity_id === 'script.old_toggle'))
  // An undo says nothing comes back and clears that, rather than reaching the rename unseen…
  assert.equal(await call(chat, 'ha_organize', { undo: true }), 'Nothing to put back: script.old_toggle went for good. The next undo reaches the change before it.')
  assert.match(asked[1].question, /^The last ha_organize here deleted script\.old_toggle for good, which nothing can put back\. Clear that/)
  assert.equal(ha.devices[0].name_by_user, 'Front porch light')
  // …and the next one undoes the rename.
  assert.match(await call(chat, 'ha_organize', { undo: true }), /^Undone: 1 change put back/)
  assert.equal(ha.devices[0].name_by_user, null)
})

test('a device goes only through integrations that let it, once nothing of it is in use; a no keeps it, and a run never deletes', async () => {
  await setUp(HA_URL)
  ha.entries.push(
    { entry_id: 'hue1', domain: 'hue', title: 'Hue', state: 'loaded', integration: true },
    { entry_id: 'tp1', domain: 'tplink', title: 'TP-Link', state: 'loaded', integration: true, supports_remove_device: true },
    { entry_id: 'mqtt1', domain: 'mqtt', title: 'MQTT', state: 'loaded', integration: true, supports_remove_device: false },
    { entry_id: 'zha1', domain: 'zha', title: 'Zigbee', state: 'setup_error', integration: true }
  )
  const device = (id, name, entries) => ({ id, name, name_by_user: null, area_id: null, config_entries: entries, labels: [] })
  ha.devices[0].config_entries = ['hue1']
  ha.devices.push(device('dev2', 'Old plug', ['tp1']), device('dev3', 'Shared plug', ['tp1', 'hue1']), device('dev4', 'Bridge', ['mqtt1']), device('dev5', 'Sensor', ['zha1']))
  ha.entities.push({ entity_id: 'switch.old_plug', platform: 'tplink', config_entry_id: 'tp1', device_id: 'dev2', area_id: null, name: null, labels: [] })
  // Refused before anyone is asked: an entity still provided, an integration that keeps its
  // devices, one not loaded — so a device is never half removed and reported kept.
  assert.match(await call(chat, 'ha_organize', { delete: ['dev1'] }), /Porch bulb is still in use \(light\.porch is provided\)/)
  assert.match(await call(chat, 'ha_organize', { delete: ['dev4'] }), /MQTT does not let a device be removed/)
  assert.match(await call(chat, 'ha_organize', { delete: ['dev5'] }), /its integration Zigbee is not loaded/)
  assert.equal(asked.length, 0)
  // A routine's run may change the house unasked, but nothing it deletes could come back.
  sent('wsRun', 'the routine prompt', { person: false })
  assert.match(await call(run, 'ha_organize', { delete: ['dev2'] }), /this change is always asked, so nothing was changed/)
  assert.ok(ha.devices.some((d) => d.id === 'dev2'))
  answer = 'deny'
  assert.match(await call(chat, 'ha_organize', { delete: ['dev2'] }), /owner said no/)
  assert.equal(asked[0].question, 'In Home Assistant: delete for good, which undo cannot put back: device Old plug (tplink) with its 1 entity. Go ahead?')
  assert.ok(ha.devices.some((d) => d.id === 'dev2'))
  answer = 'allow'
  // Its entity listed with it goes with the device, not as a second delete.
  assert.equal(await call(chat, 'ha_organize', { delete: ['switch.old_plug', 'dev2'] }), 'Deleted device Old plug (tplink) with its 1 entity. This cannot be undone.')
  assert.ok(!ha.devices.some((d) => d.id === 'dev2'))
  assert.ok(!ha.entities.some((e) => e.entity_id === 'switch.old_plug'))
  // An integration that refuses at the last moment, after another let go: said as in part.
  assert.match(await call(chat, 'ha_organize', { delete: ['dev3'] }), /device Shared plug \(tplink, hue\) was not deleted \(let go by 1 of its 2 integrations first\): .*rejected by integration/)
})

test('a deleted room comes back with undo, with what was in it, and what moved since is left', async () => {
  await setUp(HA_URL)
  ha.areas[0].icon = 'mdi:fridge'
  // A temperature sensor that no longer exists: making the room again leaves it off rather than failing.
  ha.areas[0].temperature_entity_id = 'sensor.kitchen_temp'
  ha.areas.push({ area_id: 'hall', name: 'Hall', floor_id: null, labels: [] })
  ha.devices[0].area_id = 'kitchen'
  const lock = ha.entities.find((e) => e.entity_id === 'lock.front_door')
  lock.area_id = 'kitchen'
  sent('wsA', 'delete the kitchen room')
  const out = await call(chat, 'ha_organize', { delete: ['Kitchen'], asked: 'delete the kitchen room' })
  assert.equal(asked[0].question, 'In Home Assistant: delete room Kitchen (1 device and 1 entity in it left with no room); undo makes it again with them. Go ahead?')
  assert.equal(out, 'Deleted room Kitchen (1 device and 1 entity in it left with no room). Undo makes the room again and puts back what was in it.')
  assert.ok(!ha.areas.some((a) => a.area_id === 'kitchen'))
  assert.equal(ha.devices[0].area_id, null)
  // The lock goes to the hall by hand before the undo: it stays there.
  lock.area_id = 'hall'
  assert.equal(await call(chat, 'ha_organize', { undo: true }), 'Undone: made Kitchen again and put back what was in it; Kitchen without its temperature sensor, which Home Assistant would not take; 1 thing once in Kitchen, in a room again since or gone.')
  assert.match(asked[1].question, /the deleted room Kitchen, made again with what was in it/)
  const kitchen = ha.areas.find((a) => a.name === 'Kitchen')
  assert.equal(kitchen.icon, 'mdi:fridge')
  assert.equal(ha.devices[0].area_id, kitchen.area_id)
  assert.equal(lock.area_id, 'hall')

  // A room made again by hand since, under a name Home Assistant counts as the same, is reused.
  ha.devices[0].area_id = 'hall'
  await call(chat, 'ha_organize', { delete: ['hall'] })
  ha.areas.push({ area_id: 'hall_2', name: 'hall', floor_id: null, labels: [] })
  assert.match(await call(chat, 'ha_organize', { undo: true }), /^Undone: made Hall again/)
  assert.equal(ha.areas.filter((a) => a.name.toLowerCase() === 'hall').length, 1)
  assert.equal(ha.devices[0].area_id, 'hall_2')
})

test('a new room on a floor that does not exist is refused before anything is made', async () => {
  await setUp(HA_URL)
  sent('wsA', 'make a Loft room upstairs')
  assert.match(await call(chat, 'ha_organize', { create: [{ kind: 'area', name: 'Loft', floor: 'Upstairs' }], asked: 'make a loft room upstairs' }), /No floor "Upstairs"/)
  assert.ok(!ha.areas.some((a) => a.name === 'Loft'))
  assert.match(await call(chat, 'ha_organize', { changes: [{ target: 'kitchen', name: '' }] }), /a room needs a name/)
})

test('a group helper is read from its options form and changed through it, and undo puts it back', async () => {
  await setUp(HA_URL)
  assert.match(await call(reader, 'ha_find', { kind: 'helper' }), /^switch\.shelf_lights · Shelf Lights · group · no room · off\ninput_boolean\.guest_mode · Guest mode · input_boolean · no room · off\nCan be made: input_boolean, [^\n]*, schedule, group, template$/)
  const read = await call(reader, 'ha_config_read', { kind: 'helper', id: 'switch.shelf_lights' })
  assert.match(read, /^helper switch\.shelf_lights · Shelf Lights · group switch:\n\{\n "entities": \[\n  "switch\.porch_shelf"\n \],\n "hide_members": false,\n "all": false\n\}\nfields: entities\* entity switch several · hide_members\* boolean default false · all\* boolean default false\n/)
  assert.equal(ha.flows.size, 0, 'a form only read is aborted')

  sent('wsA', 'add the study desk shelf light to the shelf lights group')
  const quote = 'add the study desk shelf light to the shelf lights group'
  const out = await call(chat, 'ha_config_write', { kind: 'helper', id: 'switch.shelf_lights', config: { entities: ['switch.porch_shelf', 'switch.study_desk'] }, asked: quote })
  assert.equal(out, 'Changed helper "Shelf Lights" (switch.shelf_lights): entities adds switch.study_desk. undo puts back what was there.')
  assert.equal(asked.length, 0)
  assert.deepEqual(ha.entries[0].options, { group_type: 'switch', name: 'Shelf Lights', entities: ['switch.porch_shelf', 'switch.study_desk'], hide_members: false, all: false })
  assert.equal(ha.flows.size, 0)

  // A setting it does not have is refused before anyone is asked; its name is ha_organize's.
  assert.match(await call(chat, 'ha_config_write', { kind: 'helper', id: 'switch.shelf_lights', config: { name: 'Shelves' } }), /"name" is not a setting of switch\.shelf_lights: entities, hide_members, all — rename it with ha_organize/)
  assert.match(await call(chat, 'ha_config_write', { kind: 'helper', id: 'switch.porch_shelf', config: { entities: [] } }), /switch\.porch_shelf is not a helper made in Home Assistant's UI/)
  assert.equal(asked.length, 0)

  // A required field cleared is refused before the question, not after a yes.
  assert.match(await call(chat, 'ha_config_write', { kind: 'helper', id: 'switch.shelf_lights', config: { entities: null } }), /entities cannot be cleared/)
  assert.equal(asked.length, 0)

  assert.match(await call(chat, 'ha_config_write', { kind: 'helper', id: 'switch.shelf_lights', undo: true }), /^Undone: helper "Shelf Lights" is back as it was before /)
  assert.equal(asked[0].question, 'Undo the last change to the Home Assistant group helper "Shelf Lights" (switch.shelf_lights) — entities drops switch.study_desk?')
  assert.deepEqual(ha.entries[0].options.entities, ['switch.porch_shelf'])
})

test('a deleted group helper is made again by its undo, from its settings and its menu choice', async () => {
  await setUp(HA_URL)
  sent('wsA', 'delete the shelf lights group')
  assert.equal(await call(chat, 'ha_config_write', { kind: 'helper', id: 'switch.shelf_lights', delete: true, asked: 'delete the shelf lights group' }), 'Deleted helper "Shelf Lights" (switch.shelf_lights); undo makes it again.')
  assert.equal(ha.entries.length, 0)
  assert.match(await call(chat, 'ha_config_write', { kind: 'helper', id: 'switch.shelf_lights', undo: true }), /^Undone: helper "Shelf Lights" is made again as switch\.shelf_lights; /)
  assert.equal(asked[0].question, 'Undo deleting the Home Assistant group helper "Shelf Lights" (switch.shelf_lights), making it again?')
  assert.deepEqual(ha.entries[0].options, { group_type: 'switch', name: 'Shelf Lights', entities: ['switch.porch_shelf'], hide_members: false, all: false })
  assert.equal(ha.flows.size, 0)
})

test('a helper whose settings cannot make it again says so before it is deleted, and its undo is refused', async () => {
  await setUp(HA_URL)
  // An entry with no options form: nothing kept says what a new one would be made from.
  ha.entries.push({ entry_id: 'e9', domain: 'group', title: 'Old group', supports_options: false, options: { group_type: 'switch', name: 'Old group', entities: ['switch.porch_shelf'] } })
  ha.entities.push({ entity_id: 'switch.old_group', platform: 'group', config_entry_id: 'e9', unique_id: 'e9', original_name: 'Old group', device_id: null, area_id: null, name: null, labels: [] })
  sent('wsA', 'something else')
  assert.equal(await call(chat, 'ha_config_write', { kind: 'helper', id: 'switch.old_group', delete: true }), 'Deleted helper "Old group" (switch.old_group); undo cannot make it again — its settings were {}.')
  assert.equal(asked[0].question, 'Delete the Home Assistant group helper "Old group" (switch.old_group)? undo cannot make it again: a new one asks for more than its settings say.')
  assert.match(await call(chat, 'ha_config_write', { kind: 'helper', id: 'switch.old_group', undo: true }), /Old group cannot be made again from here/)
  assert.equal(asked.length, 1, 'refused before anyone is asked')
  assert.equal(ha.flows.size, 0)
})

test('a helper made here and deleted by hand drops its undo record, so the one before it is next', async () => {
  await setUp(HA_URL)
  sent('wsA', 'make a desk fans group')
  await call(chat, 'ha_config_write', { kind: 'helper', id: 'group/switch', config: { name: 'Desk fans', entities: ['switch.porch_shelf'] }, asked: 'make a desk fans group' })
  ha.entries = ha.entries.filter((e) => e.entry_id !== 'e2')
  ha.entities = ha.entities.filter((e) => e.entity_id !== 'switch.desk_fans')
  assert.match(await call(chat, 'ha_config_write', { kind: 'helper', id: 'switch.desk_fans', undo: true }), /gone already, so there is nothing to undo; that record is dropped/)
  assert.match(await call(chat, 'ha_config_write', { kind: 'helper', id: 'switch.desk_fans', undo: true }), /Nothing is kept to undo/)
})

test('a group helper is made through its config flow, and undo deletes it', async () => {
  await setUp(HA_URL)
  assert.match(await call(reader, 'ha_config_read', { kind: 'helper', id: 'group' }), /A group helper starts with a choice: light, switch — name it as group\/<choice>, like group\/light/)
  assert.match(await call(reader, 'ha_config_read', { kind: 'helper', id: 'group/switch' }), /^A new group\/switch helper's fields: name\* text · entities\* entity switch several · hide_members\* boolean default false · all\* boolean default false\n/)
  assert.match(await call(reader, 'ha_config_read', { kind: 'helper', id: 'fridge' }), /"fridge" is not a helper Home Assistant can make/)
  assert.equal(ha.flows.size, 0)

  sent('wsA', 'make a desk fans group with the porch shelf switch in it')
  const quote = 'make a desk fans group'
  assert.match(await call(chat, 'ha_config_write', { kind: 'helper', id: 'group/switch', config: { name: 'Desk fans', entities: ['switch.porch_shelf'], colour: 'red' }, asked: quote }), /Not a field of a new group\/switch helper: colour/)
  assert.match(await call(chat, 'ha_config_write', { kind: 'helper', id: 'group/switch', config: { name: 'Desk fans' }, asked: quote }), /A new group\/switch helper needs entities/)
  assert.equal(await call(chat, 'ha_config_write', { kind: 'helper', id: 'group/switch', config: { name: 'Desk fans', entities: ['switch.porch_shelf'] }, asked: quote }), 'Made group/switch helper "Desk fans": switch.desk_fans. undo deletes it.')
  assert.equal(asked.length, 0)
  assert.deepEqual(ha.entries[1].options, { group_type: 'switch', name: 'Desk fans', entities: ['switch.porch_shelf'] })
  assert.equal(ha.flows.size, 0)

  assert.match(await call(chat, 'ha_config_write', { kind: 'helper', id: 'switch.desk_fans', undo: true }), /did not exist before, so it is deleted/)
  assert.equal(asked[0].question, 'Undo making the Home Assistant group helper "Desk fans" (switch.desk_fans), deleting it?')
  assert.equal(ha.entries.length, 1)
})

test('a toggle helper is changed whole, and one deleted is made again by its undo', async () => {
  await setUp(HA_URL)
  sent('wsA', 'give guest mode a bed icon, and clear nothing else')
  const quote = 'give guest mode a bed icon'
  await call(chat, 'ha_config_write', { kind: 'helper', id: 'input_boolean.guest_mode', config: { icon: 'mdi:bed' }, asked: quote })
  // "give" is not a word that says a change: asked, though the helper was named.
  assert.match(asked[0].question, /^Change the Home Assistant input_boolean helper "Guest mode" \(input_boolean\.guest_mode\) — icon "?mdi:account"? → "?mdi:bed"?\?$/)
  assert.deepEqual(ha.toggles[0], { id: 'guest_mode', name: 'Guest mode', icon: 'mdi:bed' })
  assert.match(await call(chat, 'ha_config_write', { kind: 'helper', id: 'input_boolean.guest_mode', config: { colour: 'red' } }), /"colour" is not a setting of input_boolean\.guest_mode/)

  sent('wsA', 'delete the guest mode toggle')
  assert.match(await call(chat, 'ha_config_write', { kind: 'helper', id: 'input_boolean.guest_mode', delete: true, asked: 'delete the guest mode toggle' }), /^Deleted helper "Guest mode" \(input_boolean\.guest_mode\); undo makes it again\.$/)
  assert.equal(ha.toggles.length, 0)
  assert.equal(asked.length, 1)
  assert.match(await call(chat, 'ha_config_write', { kind: 'helper', id: 'input_boolean.guest_mode', undo: true }), /^Undone: helper "Guest mode" is made again as input_boolean\.guest_mode; /)
  assert.deepEqual(ha.toggles[0], { id: 'guest_mode', name: 'Guest mode', icon: 'mdi:bed' })
})

test('an entity or a room takes an icon, and undo puts back the one it had', async () => {
  await setUp(HA_URL)
  sent('wsA', 'set the porch light icon to a bulb')
  assert.equal(await call(chat, 'ha_organize', { changes: [{ target: 'light.porch', icon: 'mdi:lightbulb-outline' }], asked: 'set the porch light icon' }), 'Done: light.porch: icon mdi:lightbulb-outline. undo puts it back.')
  assert.equal(asked.length, 0)
  assert.equal(ha.entities[0].icon, 'mdi:lightbulb-outline')
  assert.match(await call(chat, 'ha_organize', { changes: [{ target: 'dev1', icon: 'mdi:lightbulb' }] }), /a device has no icon of its own/)
  assert.match(await call(chat, 'ha_organize', { changes: [{ target: 'light.porch', icon: 'lightbulb' }] }), /"lightbulb" is not an icon/)
  assert.match(await call(chat, 'ha_organize', { undo: true }), /^Undone: 1 change put back\.$/)
  assert.equal(ha.entities[0].icon, null)
})

test('reads: find, state, traces, logs scrubbed, template', async () => {
  await setUp(HA_URL)
  assert.match(await call(reader, 'ha_find', { domain: 'automation' }), /automation\.porch_at_sunset · Porch at sunset · no room · on · id 111/)
  assert.match(await call(reader, 'ha_find', { kind: 'device', search: 'hue' }), /dev1 · Porch bulb · no room · Hue A19 · 1 entities/)
  assert.match(await call(reader, 'ha_state', { entity_ids: ['light.porch', 'light.nope'] }), /light\.porch: off since 2026-12-05T18:00Z[\s\S]*light\.nope: no such entity/)
  assert.match(await call(reader, 'ha_traces', { kind: 'automation', id: 'automation.porch_at_sunset' }), /r1 · 2026-12-05T18:00Z · failed_conditions · sunset · last step condition\/0/)
  const logs = await call(reader, 'ha_logs', { lines: 2 })
  assert.doesNotMatch(logs, /abcdefghijklmnopqrstuvwxyz0123456789/)
  assert.match(logs, /the last 2 of 3 lines/)
  assert.equal(await call(reader, 'ha_template', { template: '{{ 1 }}' }), 'rendered {{ 1 }}')
  // History and the logbook run to now, not a day after their start.
  await call(reader, 'ha_state', { entity_ids: ['light.porch'], hours: 48, logbook: true })
  assert.ok(ha.urls.some((u) => u.startsWith('/api/history/period/') && u.includes('end_time=')))
  assert.ok(ha.urls.some((u) => u.startsWith('/api/logbook/') && u.includes('end_time=')))
})

test('a bad token is said as such, and a stopped list says how far it got', async () => {
  await setUp(HA_URL)
  await assert.rejects(ws([{ type: 'config/area_registry/list' }, { type: 'nonsense/command' }, { type: 'config/area_registry/list' }]), (err) => err.done === 1 && /unknown_command/.test(err.message))
  accepted = 'another'
  try {
    assert.match(await call(reader, 'ha_find', {}), /^Error: Home Assistant refused the token/)
    assert.match(await call(reader, 'ha_template', { template: 'x' }), /^Error: Home Assistant refused the token/)
  } finally {
    accepted = 'tok'
  }
})
