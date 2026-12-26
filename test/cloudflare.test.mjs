// Cloudflare from a chat (docs/modules/integrations-cloudflare.md): the `cloudflare_*` tools
// through Outpost's real MCP handler, client and secret store, against a Cloudflare faked here at
// the fetch seam — its REST API and its MCP server. What it holds: nothing is offered until a token
// is saved, and a chat that may only read is offered no change; a read never changes anything, a
// credential is never answered and a path off the API never called; a plan is asked once, with what
// each change replaces, and a no changes nothing; it runs unasked only when the person's own latest
// message names every change; it stops at the first change refused and says what went through; and
// money is always asked.
import { test, mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-cloudflare-'))
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_CONFIG = path.join(tmp, 'config')
process.env.OUTPOST_SECRETS = path.join(tmp, 'secrets')
process.env.OUTPOST_SESSIONS = path.join(tmp, 'sessions')
process.env.OUTPOST_WORKSPACES = path.join(tmp, 'workspaces')
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })

// Each chat's newest session, with the folder its `sent.jsonl` is in (launchers `personSaid`).
const sessionDir = (ws) => path.join(process.env.OUTPOST_SESSIONS, ws)
const chats = ['wsA', 'wsReader', 'wsRun', 'wsOther']
for (const ws of chats) fs.mkdirSync(sessionDir(ws), { recursive: true })
fs.writeFileSync(
  path.join(process.env.OUTPOST_DATA, 'structured.json'),
  JSON.stringify({ version: 1, sessions: Object.fromEntries(chats.map((ws, i) => [ws, { id: ws, dir: sessionDir(ws), unit: `outpost-session-${ws}`, workspaceId: ws, startedAt: i + 1 }])) })
)
const outOf = (ws) => path.join(sessionDir(ws), 'out.jsonl')
/** The person's message, as the composer sends it, its turn still running. */
const says = (ws, text) => {
  const at = fs.existsSync(outOf(ws)) ? fs.statSync(outOf(ws)).size : 0
  fs.appendFileSync(path.join(sessionDir(ws), 'sent.jsonl'), JSON.stringify({ id: String(Math.random()), at, ts: '', content: [{ type: 'text', text }], person: true }) + '\n')
}

const asked = []
let answer = 'allow'
const structured = await import('../server/launchers/structured.mjs')
mock.module('../server/launchers/structured.mjs', {
  namedExports: { ...structured, awaitApproval: async (_ws, req) => (asked.push(req.input), { behavior: answer }) },
})

const { saveIntegration } = await import('../server/integrations.mjs')
const { configureMcp, handleMcp, mintMcpToken } = await import('../server/mcp/index.mjs')
const { testCloudflare, apiPath, withhold, WITHHELD } = await import('../server/cloudflare/client.mjs')

// ── a Cloudflare ──────────────────────────────────────────────────────────────────────

const A = 'a'.repeat(32)
const Z = '0123456789abcdef0123456789abcdef'
const T = 'f'.repeat(32)
const R1 = '1'.repeat(32)
const R2 = '2'.repeat(32)

let cf
const fresh = () => ({
  calls: [],
  mcp: [],
  sessions: new Set(),
  records: new Map([
    [R1, { id: R1, zone_id: Z, zone_name: 'example.com', name: 'app.example.com', type: 'A', content: '1.2.3.4', proxied: false, ttl: 1, created_on: 'x', modified_on: 'x', meta: {} }],
    [R2, { id: R2, zone_id: Z, zone_name: 'example.com', name: 'old.example.com', type: 'CNAME', content: 'app.example.com', proxied: true, ttl: 1, created_on: 'x', modified_on: 'x', meta: {} }],
  ]),
  ssl: { id: 'ssl', value: 'full', editable: true },
  tunnel: { tunnel_id: T, version: 3, config: { ingress: [{ hostname: 'app.example.com', service: 'http://10.0.0.5:80' }, { service: 'http_status:404' }] } },
})

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
const ok = (result, extra = {}) => json(200, { success: true, errors: [], messages: [], result, ...extra })
const refuse = (status, code, message) => json(status, { success: false, errors: [{ code, message }], messages: [], result: null })

/** The tokens this Cloudflare takes: a user token, and an account token that `/user/tokens/verify` refuses. */
const USER = 'cf-user-token-0123456789'
const ACCOUNT = 'cf-account-token-0123456789'
/** A user token without User Details: Read — the API takes it, Cloudflare's MCP server does not. */
const NO_DETAILS = 'cf-user-no-details-0123456789'

function api(method, p, body, token) {
  if (token !== USER && token !== ACCOUNT && token !== NO_DETAILS) return refuse(401, 10000, 'Authentication error')
  if (p === '/user/tokens/verify') return token !== ACCOUNT ? ok({ id: 't1', status: 'active', expires_on: '2027-06-30T00:00:00Z' }) : refuse(401, 1000, 'Invalid API Token')
  if (p === `/accounts/${A}/tokens/verify`) return ok({ id: 't2', status: 'active' })
  if (p === '/accounts') return ok([{ id: A, name: 'Home' }])
  if (p === '/zones') return ok([{ id: Z, name: 'example.com' }], { result_info: { page: 1, per_page: 50, count: 1, total_count: 1, total_pages: 1 } })
  if (p === `/zones/${Z}/dns_records` && method === 'GET') return ok([...cf.records.values()].slice(0, 1), { result_info: { page: 1, per_page: 1, count: 1, total_count: 2, total_pages: 2 } })
  if (p === `/zones/${Z}/dns_records` && method === 'POST') {
    if (body.name === 'bad.example.com') return refuse(400, 9005, 'Content for A record is invalid')
    const id = String(cf.records.size + 1).repeat(32).slice(0, 32)
    cf.records.set(id, { id, zone_id: Z, ...body })
    return ok(cf.records.get(id))
  }
  const rec = /^\/zones\/[0-9a-f]{32}\/dns_records\/([0-9a-f]{32})$/.exec(p)
  if (rec) {
    const r = cf.records.get(rec[1])
    if (!r) return refuse(404, 81044, 'Record does not exist.')
    if (method === 'GET') return ok(r)
    if (method === 'PATCH') return ok(Object.assign(r, body))
    if (method === 'PUT') return ok(cf.records.set(rec[1], { id: r.id, zone_id: Z, zone_name: 'example.com', ...body }).get(rec[1]))
    if (method === 'DELETE') return cf.records.delete(rec[1]), ok({ id: rec[1] })
  }
  if (p === `/accounts/${A}/cfd_tunnel/${T}/configurations`) {
    if (method === 'GET') return ok(cf.tunnel)
    if (method === 'PUT') return ok((cf.tunnel = { ...cf.tunnel, version: cf.tunnel.version + 1, config: body.config }))
  }
  if (p === `/accounts/${A}/cfd_tunnel`) return ok([{ id: T, name: 'home', credentials_file: { TunnelSecret: 'c2VjcmV0' }, tunnel_secret: 'c2VjcmV0', status: 'healthy', connections: 2 }])
  if (p === `/accounts/${A}/registrar/domains/example.net` && method === 'PUT') return ok({ name: 'example.net', auto_renew: true })
  if (p === `/accounts/${A}/registrar/domains/example.net` && method === 'GET') return ok({ name: 'example.net', auto_renew: false })
  if (p === `/zones/${Z}/settings/ssl`) return ok(method === 'PATCH' ? (cf.ssl = { id: 'ssl', value: body.value, editable: true }) : cf.ssl)
  if (p === '/graphql') return json(200, { data: { viewer: { zones: [{ httpRequests1dGroups: [{ sum: { requests: 42 } }] }] } }, errors: null })
  return refuse(404, 7003, 'Could not route to ' + p)
}

const realFetch = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url))
  const token = String(init.headers?.Authorization || '').replace(/^Bearer /, '')
  if (u.hostname === 'api.cloudflare.com') {
    const p = u.pathname.replace(/^\/client\/v4/, '')
    cf.calls.push(`${init.method || 'GET'} ${p}${u.search}`)
    return api(init.method || 'GET', p, init.body ? JSON.parse(init.body) : undefined, token)
  }
  if (u.hostname === 'mcp.cloudflare.com') {
    if (token === NO_DETAILS) return json(403, { error: 'insufficient_scope', error_description: 'Token lacks required user:read or account:read scope' })
    if (token !== USER && token !== ACCOUNT) return new Response(null, { status: 401 })
    const m = JSON.parse(init.body)
    if (m.method === 'initialize') {
      const sid = `s${cf.sessions.size + 1}`
      cf.sessions.add(sid)
      return json(200, { jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'cloudflare', version: '1' } } }, { 'Mcp-Session-Id': sid })
    }
    if (!cf.sessions.has(init.headers['Mcp-Session-Id'])) return json(404, { error: 'no such session' })
    if (m.id === undefined) return new Response(null, { status: 202 })
    cf.mcp.push(m.params)
    const text = m.params.name === 'search' ? JSON.stringify([['/accounts/{account_id}/cfd_tunnel', ['get', 'post']]]) : '<result><url>https://developers.cloudflare.com/tunnel/</url></result>'
    // A stream, as a streamable-HTTP server may answer.
    return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text }] } })}\n\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  }
  return realFetch(url, init)
}

// ── Outpost's MCP endpoint ────────────────────────────────────────────────────────────

const unattended = new Set(['wsRun'])
configureMcp({ roster: async () => ({ threads: [] }), routineContextFor: async (id) => ({ unattended: unattended.has(id), repos: [], model: '' }) })
const mcp = http.createServer(handleMcp)
await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
after(() => {
  mcp.close()
  globalThis.fetch = realFetch
  fs.rmSync(tmp, { recursive: true, force: true })
})

async function rpc(token, method, params) {
  const r = await realFetch(`http://127.0.0.1:${mcp.address().port}/mcp`, {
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
const names = async (token) => (await rpc(token, 'tools/list')).result.tools.map((t) => t.name)

const chat = await mintMcpToken('wsA', ['work', 'cloudflare:read', 'cloudflare:write'])
const reader = await mintMcpToken('wsReader', ['work', 'cloudflare:read'])
const run = await mintMcpToken('wsRun', ['work', 'cloudflare:read', 'cloudflare:write'])
const other = await mintMcpToken('wsOther', ['work'])

const changesOf = (calls) => calls.filter((c) => !c.startsWith('GET '))

beforeEach(async () => {
  cf = fresh()
  asked.length = 0
  answer = 'allow'
  await saveIntegration('cloudflare', { token: USER })
})

// ── the tests ─────────────────────────────────────────────────────────────────────────

test('nothing is offered until a token is saved, and a chat that may only read is offered no change', async () => {
  await saveIntegration('cloudflare', { clear: true })
  assert.deepEqual((await names(chat)).filter((n) => n.startsWith('cloudflare_')), [])
  await saveIntegration('cloudflare', { token: USER })
  assert.deepEqual((await names(chat)).filter((n) => n.startsWith('cloudflare_')), ['cloudflare_find', 'cloudflare_call', 'cloudflare_change'])
  assert.deepEqual((await names(reader)).filter((n) => n.startsWith('cloudflare_')), ['cloudflare_find', 'cloudflare_call'])
  assert.deepEqual((await names(other)).filter((n) => n.startsWith('cloudflare_')), [])
  // The token is in the store, under the integration's own name, and settings name it only.
  const settings = JSON.parse(fs.readFileSync(path.join(process.env.OUTPOST_CONFIG, 'settings.json'), 'utf8'))
  assert.equal(settings.integrations.cloudflare.secret, 'cloudflare')
  assert.ok(!JSON.stringify(settings).includes(USER))
})

test('a read answers compact JSON with credentials withheld, and says where a paged list stands', async () => {
  const zones = await call(chat, 'cloudflare_call', { path: '/client/v4/zones' })
  assert.equal(zones, JSON.stringify([{ id: Z, name: 'example.com' }]))
  const records = await call(chat, 'cloudflare_call', { path: `/zones/${Z}/dns_records`, query: { per_page: 1, type: ['A', 'CNAME'] } })
  assert.match(records, /app\.example\.com/)
  assert.match(records, /page 1 of 2, 1 of 2 — query\.page for the next/)
  assert.ok(cf.calls.includes(`GET /zones/${Z}/dns_records?per_page=1&type=A&type=CNAME`), cf.calls.join('\n'))
  const tunnels = await call(chat, 'cloudflare_call', { path: `/accounts/${A}/cfd_tunnel` })
  assert.ok(!tunnels.includes('c2VjcmV0'), tunnels)
  assert.match(tunnels, /"tunnel_secret":"\[withheld by Outpost\]"/)
  assert.match(tunnels, /"credentials_file":"\[withheld by Outpost\]"/)
  assert.match(tunnels, /"connections":2/)
  const graph = await call(chat, 'cloudflare_call', { path: '/graphql', method: 'POST', body: { query: '{ viewer { zones { httpRequests1dGroups { sum { requests } } } } }' } })
  assert.match(graph, /"requests":42/)
})

test('a read never changes anything, never answers a credential, and never leaves the API', async () => {
  assert.match(await call(chat, 'cloudflare_call', { path: `/zones/${Z}/dns_records`, method: 'POST' }), /only reads.*cloudflare_change/)
  assert.match(await call(reader, 'cloudflare_call', { path: `/zones/${Z}/dns_records/${R1}`, method: 'DELETE' }), /this chat may only read/)
  assert.match(await call(chat, 'cloudflare_call', { path: '/graphql', method: 'POST', body: { query: 'mutation { x }' } }), /only reads/)
  assert.match(await call(chat, 'cloudflare_call', { path: '/user/tokens' }), /answers a credential/)
  assert.match(await call(chat, 'cloudflare_call', { path: `/accounts/${A}/cfd_tunnel/${T}/token` }), /answers a credential/)
  assert.match(await call(chat, 'cloudflare_call', { path: 'https://evil.example/zones' }), /Give path as/)
  assert.match(await call(chat, 'cloudflare_call', { path: '/zones/../../x' }), /no empty, \. or \.\. part/)
  assert.match(await call(chat, 'cloudflare_call', { path: '/zones?name=x' }), /query in query/)
  // An escaped "..", or an escaped letter, would reach a token by another spelling.
  assert.match(await call(chat, 'cloudflare_call', { path: '/user/x/%2e%2e/tokens' }), /escapes only/)
  assert.match(await call(chat, 'cloudflare_call', { path: '/user/%74okens' }), /escapes only/)
  assert.match(await call(chat, 'cloudflare_call', { path: '/user//tokens' }), /no empty/)
  assert.match(await call(chat, 'cloudflare_call', { path: '/User/Tokens' }), /answers a credential/)
  assert.deepEqual(cf.calls, [])
  assert.equal(apiPath('https://api.cloudflare.com/client/v4/zones/'), '/zones')
})

test('find passes a spec search or a docs question to Cloudflare’s own server, and nothing else', async () => {
  const found = await call(chat, 'cloudflare_find', { search: "async () => Object.keys(spec.paths).filter((p) => p.includes('cfd_tunnel'))" })
  assert.match(found, /cfd_tunnel/)
  assert.match(await call(chat, 'cloudflare_find', { docs: 'tunnel public hostname' }), /developers\.cloudflare\.com\/tunnel/)
  assert.deepEqual(cf.mcp.map((p) => p.name), ['search', 'docs'])
  assert.equal(cf.mcp[1].arguments.query, 'tunnel public hostname')
  assert.match(await call(chat, 'cloudflare_find', {}), /Give one of search/)
  assert.match(await call(chat, 'cloudflare_find', { search: 'x', docs: 'y' }), /Give one of search/)
})

test('a plan is asked once, every change on the card with what it replaces, and runs in order on a yes', async () => {
  const r = await call(chat, 'cloudflare_change', {
    summary: 'Move app to the new box, add a record for notebook and drop the old CNAME',
    changes: [
      { method: 'PATCH', path: `/zones/${Z}/dns_records/${R1}`, body: { content: '5.6.7.8' } },
      { method: 'POST', path: `/zones/${Z}/dns_records`, body: { type: 'A', name: 'notebook.example.com', content: '5.6.7.8', proxied: true } },
      { method: 'DELETE', path: `/zones/${Z}/dns_records/${R2}` },
      { method: 'PUT', path: `/accounts/${A}/cfd_tunnel/${T}/configurations`, body: { config: { ingress: [{ hostname: 'app.example.com', service: 'http://10.0.0.9:80' }, { hostname: 'notebook.example.com', service: 'http://10.0.0.9:8090' }, { service: 'http_status:404' }] } } },
    ],
  })
  assert.equal(asked.length, 1)
  const q = asked[0]
  assert.match(q.question, /^In Cloudflare: Move app to the new box.* — 4 changes, in order\. Go ahead\?$/)
  assert.equal(q.yes, 'make all 4')
  assert.equal(q.card.kind, 'files')
  const card = q.card.files.join('\n')
  assert.match(card, /1\. PATCH \/zones\/012345…\/dns_records\/111111… — app\.example\.com/)
  assert.match(card, /content: "1\.2\.3\.4" → "5\.6\.7\.8"/)
  assert.match(card, /2\. POST .* — notebook\.example\.com\n {3}\+ type: "A"/)
  assert.match(card, /3\. DELETE .*\n {3}- type CNAME, name old\.example\.com, content app\.example\.com/)
  assert.match(card, /4\. PUT .*configurations — app\.example\.com, notebook\.example\.com\n {3}config\.ingress app\.example\.com: service "http:\/\/10\.0\.0\.5:80" → "http:\/\/10\.0\.0\.9:80"/)
  assert.match(card, /\+ config\.ingress: hostname notebook\.example\.com, service http:\/\/10\.0\.0\.9:8090/)
  assert.match(r, /^All 4 done\./)
  assert.deepEqual(changesOf(cf.calls), [`PATCH /zones/${Z}/dns_records/${R1}`, `POST /zones/${Z}/dns_records`, `DELETE /zones/${Z}/dns_records/${R2}`, `PUT /accounts/${A}/cfd_tunnel/${T}/configurations`])
  assert.equal(cf.records.get(R1).content, '5.6.7.8')
  assert.equal(cf.records.has(R2), false)
  assert.equal(cf.tunnel.version, 4)
})

test('a no, and a chat nobody watches, change nothing', async () => {
  answer = 'deny'
  const no = await call(chat, 'cloudflare_change', { summary: 'Point app elsewhere', changes: [{ method: 'PATCH', path: `/zones/${Z}/dns_records/${R1}`, body: { content: '9.9.9.9' } }] })
  assert.match(no, /said no; nothing was done/)
  answer = 'allow'
  const unwatched = await call(run, 'cloudflare_change', { summary: 'Point app elsewhere', changes: [{ method: 'PATCH', path: `/zones/${Z}/dns_records/${R1}`, body: { content: '9.9.9.9' } }] })
  assert.match(unwatched, /nobody watching cannot ask/)
  assert.deepEqual(changesOf(cf.calls), [])
  assert.equal(cf.records.get(R1).content, '1.2.3.4')
})

test('the person’s own words run a plan unasked only when they name every change and say one', async () => {
  const plan = {
    summary: 'Point app and old at the new box',
    changes: [
      { method: 'PATCH', path: `/zones/${Z}/dns_records/${R1}`, body: { content: '5.6.7.8' } },
      { method: 'PATCH', path: `/zones/${Z}/dns_records/${R2}`, body: { content: '5.6.7.8', type: 'A' } },
    ],
  }
  // Every record named, and the change said: runs with no question.
  says('wsA', 'please point app.example.com and old.example.com at 5.6.7.8')
  const r = await call(chat, 'cloudflare_change', { ...plan, asked: 'point app.example.com and old.example.com at 5.6.7.8' })
  assert.equal(asked.length, 0)
  assert.match(r, /^All 2 done\./)
  // One record left out of the quote: asked.
  says('wsA', 'point app.example.com at 5.6.7.8')
  await call(chat, 'cloudflare_change', { ...plan, asked: 'point app.example.com at 5.6.7.8' })
  assert.equal(asked.length, 1)
  // Words the person never sent: asked.
  await call(chat, 'cloudflare_change', { ...plan, asked: 'point app.example.com and old.example.com at 5.6.7.8' })
  assert.equal(asked.length, 2)
  // A question names both but asks for nothing.
  says('wsA', 'are app.example.com and old.example.com on the same box?')
  await call(chat, 'cloudflare_change', { ...plan, asked: 'are app.example.com and old.example.com on the same box' })
  assert.equal(asked.length, 3)
  // A tunnel's routes are named route by route: the one whose service changes, by its hostname.
  const route = (asked) => call(chat, 'cloudflare_change', {
    summary: 'app on port 81, and a route for notebook',
    asked,
    changes: [{ method: 'PUT', path: `/accounts/${A}/cfd_tunnel/${T}/configurations`, body: { config: { ingress: [{ hostname: 'app.example.com', service: 'http://10.0.0.5:81' }, { hostname: 'notebook.example.com', service: 'http://10.0.0.9:8090' }, { service: 'http_status:404' }] } } }],
  })
  // Only the new route named: asked, since app.example.com's changes too — and the person says no.
  says('wsA', 'route notebook.example.com through the tunnel')
  answer = 'deny'
  await route('route notebook.example.com through the tunnel')
  answer = 'allow'
  assert.equal(asked.length, 4)
  assert.equal(cf.tunnel.version, 3)
  says('wsA', 'change app.example.com to port 81 and route notebook.example.com through the tunnel')
  assert.match(await route('change app.example.com to port 81 and route notebook.example.com through the tunnel'), /"version":4/)
  assert.equal(asked.length, 4)
  // A change to something no word names — a zone setting — is always asked.
  says('wsA', 'change the ssl setting for example.com to strict')
  await call(chat, 'cloudflare_change', { summary: 'SSL strict', asked: 'change the ssl setting for example.com to strict', changes: [{ method: 'PATCH', path: `/zones/${Z}/settings/ssl`, body: { value: 'strict' } }] })
  assert.equal(asked.length, 5)
  assert.match(asked[4].card.files.join('\n'), /value: "full" → "strict"/)
})

test('money is always asked, even when the person asked for it', async () => {
  says('wsA', 'turn on auto renew for example.net, update it')
  await call(chat, 'cloudflare_change', { summary: 'Auto-renew example.net', asked: 'turn on auto renew for example.net, update it', changes: [{ method: 'PUT', path: `/accounts/${A}/registrar/domains/example.net`, body: { name: 'example.net', auto_renew: true } }] })
  assert.equal(asked.length, 1)
  assert.match(asked[0].question, /This spends money\. Go ahead\?$/)
})

test('a plan stops at the first change refused, and says what went through', async () => {
  const r = await call(chat, 'cloudflare_change', {
    summary: 'Three records',
    changes: [
      { method: 'POST', path: `/zones/${Z}/dns_records`, body: { type: 'A', name: 'one.example.com', content: '5.6.7.8' } },
      { method: 'POST', path: `/zones/${Z}/dns_records`, body: { type: 'A', name: 'bad.example.com', content: 'nope' } },
      { method: 'POST', path: `/zones/${Z}/dns_records`, body: { type: 'A', name: 'three.example.com', content: '5.6.7.8' } },
    ],
  })
  assert.match(r, /^Stopped at change 2 of 3: 1 done, 1 not tried\./)
  assert.match(r, /9005: Content for A record is invalid/)
  assert.equal(changesOf(cf.calls).length, 2)
  // One change alone: an error in Cloudflare's words.
  const one = await rpc(chat, 'tools/call', { name: 'cloudflare_change', arguments: { summary: 'bad', changes: [{ method: 'POST', path: `/zones/${Z}/dns_records`, body: { name: 'bad.example.com' } }] } })
  assert.equal(one.result.isError, true)
  assert.match(one.result.content[0].text, /Cloudflare 400: 9005/)
})

test('a change that cannot be is refused before anyone is asked', async () => {
  const refusedFor = async (changes) => call(chat, 'cloudflare_change', { summary: 'x', changes })
  assert.match(await refusedFor([{ method: 'GET', path: '/zones' }]), /a read is cloudflare_call/)
  assert.match(await refusedFor([{ method: 'POST', path: '/user/tokens', body: { name: 'mine' } }]), /answers a credential/)
  assert.match(await refusedFor([{ method: 'PUT', path: `/accounts/${A}/cfd_tunnel/${T}`, body: { tunnel_secret: WITHHELD } }]), /a value kept from you/)
  assert.match(await refusedFor([]), /changes is a list/)
  assert.match(await call(chat, 'cloudflare_change', { summary: ' ', changes: [{ method: 'DELETE', path: `/zones/${Z}/dns_records/${R1}` }] }), /Say in summary/)
  assert.equal(asked.length, 0)
  assert.deepEqual(changesOf(cf.calls), [])
})

test('withholding keeps numbers and flags, and every credential-named string', () => {
  assert.deepEqual(withhold({ token: 'x', require_token: true, clientSecret: 'y', private_key: 'z', secretAccessKey: 'w', ttl: 1, name: 'token' }), { token: WITHHELD, require_token: true, clientSecret: WITHHELD, private_key: WITHHELD, secretAccessKey: WITHHELD, ttl: 1, name: 'token' })
  assert.deepEqual(withhold([{ pem: 'p', jwk: 'j', destination_conf: 's3://b?secret-access-key=k', dataset: 'http_requests' }]), [{ pem: WITHHELD, jwk: WITHHELD, destination_conf: WITHHELD, dataset: 'http_requests' }])
})

test('Test says the token is active, when it lapses and the zones it reaches; an account token is verified on its account', async () => {
  const r = await testCloudflare()
  assert.equal(r.ok, true, r.error)
  assert.equal(r.expires, '2027-06-30')
  assert.deepEqual(r.zones, ['example.com'])
  assert.equal(r.zoneCount, 1)
  assert.deepEqual(r.accounts, ['Home'])
  assert.equal(r.docs, undefined)
  await saveIntegration('cloudflare', { token: ACCOUNT })
  const a = await testCloudflare()
  assert.equal(a.ok, true, a.error)
  assert.ok(cf.calls.includes(`GET /accounts/${A}/tokens/verify`))
  // A user token the API takes and Cloudflare's MCP server refuses: said in its words, with the permission it wants.
  await saveIntegration('cloudflare', { token: NO_DETAILS })
  const partial = await testCloudflare()
  assert.equal(partial.ok, true, partial.error)
  assert.match(partial.docs, /refused the token: Token lacks required user:read or account:read scope — a user token needs User Details: Read/)
  await saveIntegration('cloudflare', { token: 'wrong-token-0123456789' })
  const bad = await testCloudflare()
  assert.equal(bad.ok, false)
  assert.match(bad.error, /refused the token/)
})
