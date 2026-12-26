// Monarch from a chat (docs/modules/integrations-monarch.md): Monarch's own MCP server reached
// through Outpost's real MCP handler, client and secret store, against a Monarch faked here at the
// fetch seam. What it holds: nothing is offered until Monarch is connected; connecting registers
// Outpost once per scope, asks to read and change, and checks PKCE and the state; the tokens are
// refreshed when they lapse or are refused, and a withdrawn sign-in says to connect again;
// monarch_call runs only a tool Monarch marks read-only; every change asks the person, a no or a
// chat nobody watches changes nothing, and a sign-in Monarch let only read is offered no change;
// and answers are scrubbed and cut.
import { test, mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-monarch-'))
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_CONFIG = path.join(tmp, 'config')
process.env.OUTPOST_SECRETS = path.join(tmp, 'secrets')
process.env.OUTPOST_SESSIONS = path.join(tmp, 'sessions')
process.env.OUTPOST_WORKSPACES = path.join(tmp, 'workspaces')
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })

/** What the approval bar was asked, and how the person answers. */
const asked = []
let answer = 'allow'
const structured = await import('../server/launchers/structured.mjs')
mock.module('../server/launchers/structured.mjs', {
  namedExports: { ...structured, awaitApproval: async (_ws, req) => (asked.push(req.input), { behavior: answer }) },
})

const { readSettings, saveIntegrations } = await import('../server/config.mjs')
const { integrationsView, saveIntegration } = await import('../server/integrations.mjs')
const { addToken, listSecrets, tokenValue } = await import('../server/secrets/index.mjs')
const { configureMcp, handleMcp, mintMcpToken, promoteMcpToken } = await import('../server/mcp/index.mjs')
const { REDIRECT_URI, finishMonarchSignIn, startMonarchSignIn, testMonarch } = await import('../server/monarch/client.mjs')

// ── a Monarch ─────────────────────────────────────────────────────────────────────────

const TOOLS = [
  { name: 'get_accounts', description: 'List all accounts with balances (e.g. checking, i.e. not closed). Includes hidden ones on request.', inputSchema: { type: 'object', properties: { include_hidden: { type: 'boolean' } } }, annotations: { readOnlyHint: true } },
  { name: 'get_transactions', description: 'Transactions between dates.', inputSchema: { type: 'object', properties: { start_date: { type: 'string' }, end_date: { type: 'string' }, limit: { type: 'integer' } }, required: ['start_date'] }, annotations: { readOnlyHint: true } },
  { name: 'update_transaction', description: 'Change a transaction’s category.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, category_id: { type: 'string' } }, required: ['id'] }, annotations: { readOnlyHint: false } },
  // Marked neither way: a change, as the MCP spec presumes.
  { name: 'mark_reviewed', description: 'Mark transactions reviewed.', inputSchema: { type: 'object', properties: { ids: { type: 'array' } } } },
]

let monarch
const fresh = () => ({
  registrations: [],
  /** Codes the approval page has handed out: code → its challenge. */
  codes: new Map(),
  /** Tokens Monarch accepts: access → true; refresh tokens it will exchange. */
  access: new Set(),
  refresh: new Set(),
  issued: 0,
  sessions: new Set(),
  calls: [],
  revoked: [],
  /** Answer in an SSE stream rather than JSON, as a streamable-HTTP server may. */
  sse: false,
  /** What the approval page grants, whatever was asked: the owner may allow reading alone. */
  grants: null,
  /** The scope each refresh token was granted, answered again on its refresh. */
  scopes: new Map(),
})

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
const issue = (scope) => {
  monarch.issued++
  const a = `acc${monarch.issued}`
  const r = `ref${monarch.issued}`
  monarch.access.add(a)
  monarch.refresh.add(r)
  monarch.scopes.set(r, scope)
  return { access_token: a, refresh_token: r, token_type: 'Bearer', expires_in: 3600, scope }
}
/** What Monarch's approval page does when the owner allows it: a code, and the address the browser lands on. */
function approve(url) {
  const u = new URL(url)
  const code = `code${monarch.codes.size + 1}`
  monarch.codes.set(code, { challenge: u.searchParams.get('code_challenge'), client: u.searchParams.get('client_id'), scope: monarch.grants ?? u.searchParams.get('scope') })
  return `${u.searchParams.get('redirect_uri')}?code=${code}&state=${u.searchParams.get('state')}`
}

function mcpAnswer(m) {
  if (m.method === 'initialize') return { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'monarch', version: '1' } }
  if (m.method === 'tools/list') return m.params?.cursor ? { tools: TOOLS.slice(2) } : { tools: TOOLS.slice(0, 2), nextCursor: 'p2' }
  if (m.method === 'tools/call') {
    monarch.calls.push(m.params)
    if (m.params.name === 'get_accounts') return { content: [{ type: 'text', text: JSON.stringify({ accounts: [{ name: 'Everyday Checking', balance: 2500.5 }], note: 'token=aaaabbbb1111' }) }] }
    if (m.params.name === 'get_transactions') {
      if (!m.params.arguments?.start_date) return { content: [{ type: 'text', text: 'start_date is required' }], isError: true }
      return { content: [{ type: 'text', text: 'x'.repeat(50_000) }] }
    }
    if (m.params.name === 'update_transaction') return { content: [{ type: 'text', text: '{"updated":true}' }] }
  }
  return null
}

const realFetch = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url))
  if (u.hostname !== 'api.monarch.com') return realFetch(url, init)
  if (u.pathname === '/oauth/register') {
    const body = JSON.parse(init.body)
    monarch.registrations.push(body)
    return json(201, { client_id: `client${monarch.registrations.length}`, redirect_uris: body.redirect_uris })
  }
  if (u.pathname === '/oauth/token/') {
    const f = new URLSearchParams(init.body)
    if (f.get('grant_type') === 'authorization_code') {
      const c = monarch.codes.get(f.get('code'))
      if (!c || c.client !== f.get('client_id') || createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') !== c.challenge || f.get('redirect_uri') !== REDIRECT_URI) return json(400, { error: 'invalid_grant', error_description: 'bad code' })
      monarch.codes.delete(f.get('code'))
      return json(200, issue(c.scope))
    }
    if (f.get('grant_type') === 'refresh_token') {
      if (!monarch.refresh.has(f.get('refresh_token'))) return json(400, { error: 'invalid_grant', error_description: 'refresh token revoked' })
      monarch.refresh.delete(f.get('refresh_token'))
      // A refresh answer may leave the scope out: it is the one granted before.
      const { scope: _same, ...t } = issue(monarch.scopes.get(f.get('refresh_token')))
      return json(200, t)
    }
  }
  if (u.pathname === '/oauth/revoke/') {
    monarch.revoked.push(new URLSearchParams(init.body).get('token'))
    return new Response(null, { status: 200 })
  }
  if (u.pathname === '/mcp') {
    const token = String(init.headers.Authorization || '').replace(/^Bearer /, '')
    if (!monarch.access.has(token)) return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="https://api.monarch.com/.well-known/oauth-protected-resource/mcp"' } })
    const m = JSON.parse(init.body)
    if (m.method === 'initialize') {
      const sid = `s${monarch.sessions.size + 1}`
      monarch.sessions.add(sid)
      return json(200, { jsonrpc: '2.0', id: m.id, result: mcpAnswer(m) }, { 'Mcp-Session-Id': sid })
    }
    if (!monarch.sessions.has(init.headers['Mcp-Session-Id'])) return json(404, { error: 'no such session' })
    if (m.id === undefined) return new Response(null, { status: 202 })
    const answer = { jsonrpc: '2.0', id: m.id, result: mcpAnswer(m) }
    if (monarch.sse) return new Response(`event: message\ndata: ${JSON.stringify(answer)}\n\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    return json(200, answer)
  }
  return json(404, {})
}

// ── Outpost's MCP endpoint ────────────────────────────────────────────────────────────

/** Chats nobody watches: a routine's run, a Jenkins failure's chat. */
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

const chat = await mintMcpToken('wsMoney', ['work', 'monarch:read'])
const writer = await mintMcpToken('wsWriter', ['work', 'monarch:read', 'monarch:write'])
const run = await mintMcpToken('wsRun', ['work', 'monarch:read', 'monarch:write'])
const other = await mintMcpToken('wsOther', ['work', 'homeassistant:read'])

const connect = async () => {
  const s = await startMonarchSignIn()
  assert.ok(s.ok, s.error)
  return finishMonarchSignIn(approve(s.url))
}

beforeEach(async () => {
  monarch = fresh()
  asked.length = 0
  answer = 'allow'
  await saveIntegration('monarch', { clear: true })
})

// ── the tests ─────────────────────────────────────────────────────────────────────────

test('connecting registers Outpost once, asks to read and change, and keeps the tokens in the store', async () => {
  const s = await startMonarchSignIn()
  const u = new URL(s.url)
  assert.equal(u.origin + u.pathname, 'https://api.monarch.com/oauth/authorize/')
  assert.equal(u.searchParams.get('scope'), 'mcp:read mcp:write')
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(u.searchParams.get('resource'), 'https://api.monarch.com/mcp')
  assert.deepEqual(monarch.registrations[0].redirect_uris, [REDIRECT_URI])
  assert.equal(monarch.registrations[0].token_endpoint_auth_method, 'none')
  assert.equal(monarch.registrations[0].scope, 'mcp:read mcp:write')
  assert.deepEqual(await finishMonarchSignIn(approve(s.url)), { ok: true })
  assert.deepEqual((await integrationsView()).monarch, { configured: true, writes: true })
  assert.equal((await readSettings()).integrations.monarch.clientId, 'client1')
  assert.ok(!JSON.stringify(await integrationsView()).includes('acc1'), 'the page is never shown a token')
  assert.ok(!(await listSecrets()).some((x) => /acc1|ref1/.test(x.hint)))
  assert.equal(JSON.parse(await tokenValue('monarch-oauth')).refresh, 'ref1')
  // Connecting again reuses the registration.
  await connect()
  assert.equal(monarch.registrations.length, 1)
})

test('a client the first build registered to read alone is registered again, and its sign-in reads only until then', async () => {
  const now = (await readSettings()).integrations
  // The first build's sign-in: tokens held, no scope recorded.
  await addToken('monarch-oauth', JSON.stringify({ access: 'old', refresh: 'oldref', expiresAt: 0 }))
  await saveIntegrations({ ...now, monarch: { ...now.monarch, clientId: 'readOnlyClient', clientScope: '', secret: 'monarch-oauth', scope: '' } })
  assert.deepEqual((await integrationsView()).monarch, { configured: true, writes: false })
  const s = await startMonarchSignIn()
  assert.equal(monarch.registrations.length, 1)
  assert.notEqual(new URL(s.url).searchParams.get('client_id'), 'readOnlyClient')
  assert.deepEqual(await finishMonarchSignIn(approve(s.url)), { ok: true })
  assert.equal((await integrationsView()).monarch.writes, true)
})

test('a pasted address is checked: its state, its code, and a refusal said in Monarch’s words', async () => {
  const s = await startMonarchSignIn()
  const landed = approve(s.url)
  assert.match((await finishMonarchSignIn(landed.replace(/state=[^&]+/, 'state=forged'))).error, /not one this Outpost is waiting for/)
  assert.match((await finishMonarchSignIn(`${REDIRECT_URI}?error=access_denied&error_description=The+user+denied`)).error, /did not approve it: The user denied/)
  assert.match((await finishMonarchSignIn(`${REDIRECT_URI}?state=x`)).error, /no code in it/)
  // The code alone does when only one approval is waiting.
  assert.deepEqual(await finishMonarchSignIn(new URL(landed).searchParams.get('code')), { ok: true })
  assert.match((await finishMonarchSignIn(landed)).error, /not one this Outpost is waiting for/, 'an approval is finished once')
})

test('nothing is offered until Monarch is connected, and only to a chat granted the group', async () => {
  assert.ok(!(await names(chat)).some((n) => n.startsWith('monarch_')))
  await connect()
  assert.deepEqual((await names(chat)).filter((n) => n.startsWith('monarch_')).sort(), ['monarch_call', 'monarch_tools'])
  assert.deepEqual((await names(writer)).filter((n) => n.startsWith('monarch_')).sort(), ['monarch_call', 'monarch_change', 'monarch_tools'])
  assert.ok(!(await names(other)).some((n) => n.startsWith('monarch_')), 'not every chat')
  assert.match(await call(other, 'monarch_call', { name: 'get_accounts' }), /Unknown tool/)
})

test('Monarch’s read tools are listed and called through one session; monarch_call never changes anything', async () => {
  await connect()
  const list = await call(chat, 'monarch_tools')
  assert.equal(list, 'get_accounts(include_hidden?) — List all accounts with balances (e.g. checking, i.e. not closed).\nget_transactions(start_date, end_date?, limit?) — Transactions between dates.')
  assert.match(await call(chat, 'monarch_tools', { name: 'get_transactions' }), /^get_transactions: Transactions between dates\.\n\{"type":"object"/)
  const out = await call(chat, 'monarch_call', { name: 'get_accounts', arguments: { include_hidden: true } })
  assert.match(out, /Everyday Checking/)
  assert.ok(!out.includes('aaaabbbb1111'), 'scrubbed')
  assert.deepEqual(monarch.calls[0], { name: 'get_accounts', arguments: { include_hidden: true } })
  assert.match(await call(chat, 'monarch_call', { name: 'update_transaction', arguments: { id: '1' } }), /update_transaction changes Monarch — this chat may only read/)
  assert.match(await call(writer, 'monarch_call', { name: 'mark_reviewed', arguments: { ids: ['1'] } }), /mark_reviewed changes Monarch — call it with monarch_change, which asks the person first/, 'unmarked is a change')
  assert.equal(monarch.calls.length, 1, 'the writes never reached Monarch')
  assert.equal(asked.length, 0)
  assert.match(await call(chat, 'monarch_call', { name: 'get_transactions' }), /^Error: Monarch: start_date is required/)
  const big = await call(chat, 'monarch_call', { name: 'get_transactions', arguments: { start_date: '2026-12-01' } })
  assert.match(big, /cut at 32000 bytes of 50000: narrow the arguments, or max_bytes up to 64000\)$/)
  assert.equal(monarch.sessions.size, 1, 'one session for every call')
  monarch.sse = true
  assert.match(await call(chat, 'monarch_call', { name: 'get_accounts' }), /Everyday Checking/, 'a streamed answer reads the same')
})

test('a run whose routine says readsMonarch reads with nobody watching, and nothing is asked', async () => {
  await connect()
  assert.match(await call(run, 'monarch_call', { name: 'get_accounts' }), /Everyday Checking/)
  assert.equal(asked.length, 0)
})

test('every change asks the person first, worded with the chat’s summary and the call; a no changes nothing', async () => {
  await connect()
  const list = await call(writer, 'monarch_tools')
  assert.match(list, /Changes — monarch_change, each asked of the person first:\nupdate_transaction\(id, category_id\?\) — Change a transaction’s category\.\nmark_reviewed\(ids\?\) — Mark transactions reviewed\.$/)
  assert.ok(!(await call(chat, 'monarch_tools')).includes('update_transaction'), 'a chat that may only read is not shown the changes')
  assert.match(await call(writer, 'monarch_tools', { name: 'update_transaction' }), /^update_transaction \(changes: monarch_change\): /)

  const change = { name: 'update_transaction', arguments: { id: 't1', category_id: 'c9' }, summary: 'Recategorize the Acme Foods charge of Mar 3, $40.00, from Shopping to Groceries' }
  assert.equal(await call(writer, 'monarch_change', change), '{"updated":true}')
  assert.equal(asked.length, 1)
  assert.equal(asked[0].question, 'In Monarch: Recategorize the Acme Foods charge of Mar 3, $40.00, from Shopping to Groceries — update_transaction with {"id":"t1","category_id":"c9"}. Go ahead?')
  assert.deepEqual(monarch.calls.at(-1), { name: 'update_transaction', arguments: { id: 't1', category_id: 'c9' } })

  answer = 'deny'
  const before = monarch.calls.length
  assert.match(await call(writer, 'monarch_change', change), /The owner said no; nothing was done/)
  assert.equal(monarch.calls.length, before, 'a no reaches nothing')

  // Whatever would stop a change is said before anyone is asked.
  asked.length = 0
  assert.match(await call(writer, 'monarch_change', { name: 'get_accounts', summary: 'read the accounts' }), /get_accounts only reads — call it with monarch_call/)
  assert.match(await call(writer, 'monarch_change', { name: 'update_transaction', arguments: { id: 't1' }, summary: '  ' }), /Say in summary what changes/)
  assert.match(await call(writer, 'monarch_change', { name: 'delete_everything', summary: 'x' }), /Monarch has no tool "delete_everything"/)
  assert.equal(asked.length, 0)

  // Nobody watches a routine's run, so nobody can say yes: refused, and nothing changed.
  answer = 'allow'
  assert.match(await call(run, 'monarch_change', change), /nobody watching cannot ask the owner, so nothing was done/)
  assert.equal(asked.length, 0)
  assert.equal(monarch.calls.length, before)
  assert.match(await call(chat, 'monarch_change', change), /Unknown tool/, 'a chat granted reading alone has no change tool')
})

test('a run whose routine says changesMonarchInChat changes nothing until promoted; then each change asks', async () => {
  await connect()
  const later = await mintMcpToken('wsLater', ['work', 'monarch:read'], { monarchInChat: true })
  unattended.add('wsLater')
  const change = { name: 'update_transaction', arguments: { id: 't2', category_id: 'c4' }, summary: 'Recategorize the Acme Books charge of Mar 9, $12.00, to Books' }
  assert.ok(!(await names(later)).includes('monarch_change'), 'the run is offered no change tool')
  assert.match(await call(later, 'monarch_change', change), /Unknown tool/)

  // Only a token minted for it gains the groups: a run, a chat, a writer, all unchanged.
  assert.equal(await promoteMcpToken('wsRun'), false)
  assert.equal(await promoteMcpToken('wsMoney'), false)
  assert.ok(!(await names(chat)).includes('monarch_change'))

  // Promoted: watched now, the same token lists the change tool, and a change asks the person.
  unattended.delete('wsLater')
  assert.equal(await promoteMcpToken('wsLater'), true)
  assert.ok((await names(later)).includes('monarch_change'))
  const before = monarch.calls.length
  assert.equal(await call(later, 'monarch_change', change), '{"updated":true}')
  assert.equal(asked.length, 1)
  assert.match(asked[0].question, /^In Monarch: Recategorize the Acme Books charge of Mar 9, \$12\.00, to Books — update_transaction/)
  assert.equal(monarch.calls.length, before + 1)
  answer = 'deny'
  assert.match(await call(later, 'monarch_change', change), /The owner said no; nothing was done/)
  assert.equal(monarch.calls.length, before + 1)
})

test('a sign-in Monarch let only read is offered no change tool, and says so', async () => {
  monarch.grants = 'mcp:read'
  await connect()
  assert.deepEqual((await integrationsView()).monarch, { configured: true, writes: false })
  assert.ok(!(await names(writer)).includes('monarch_change'))
  assert.ok(!(await call(writer, 'monarch_tools')).includes('update_transaction'))
  assert.match(await call(writer, 'monarch_call', { name: 'update_transaction', arguments: { id: '1' } }), /this chat may only read/)
  assert.deepEqual(await testMonarch(), { ok: true, tools: 4, reads: 2, changes: 2, writes: false })
  // A refresh that names no scope keeps the one granted.
  monarch.access.clear()
  assert.match(await call(writer, 'monarch_call', { name: 'get_accounts' }), /Everyday Checking/)
  assert.equal((await readSettings()).integrations.monarch.scope, 'mcp:read')
})

test('a lapsed or refused token is refreshed once; a withdrawn sign-in says to connect again', async () => {
  await connect()
  await call(chat, 'monarch_tools')
  // Monarch forgets the access token (it lapsed early): one refresh, and the call goes through.
  monarch.access.clear()
  assert.match(await call(chat, 'monarch_call', { name: 'get_accounts' }), /Everyday Checking/)
  assert.equal(JSON.parse(await tokenValue('monarch-oauth')).refresh, 'ref2', 'the new refresh token is kept')
  // A session Monarch has forgotten is started again.
  monarch.sessions.clear()
  assert.match(await call(chat, 'monarch_call', { name: 'get_accounts' }), /Everyday Checking/)
  // The owner removes Outpost in Monarch's settings: nothing refreshes it.
  monarch.access.clear()
  monarch.refresh.clear()
  assert.match(await call(chat, 'monarch_call', { name: 'get_accounts' }), /withdrew Outpost’s sign-in, or it ran out — Connect again/)
  assert.match((await testMonarch()).error, /Connect again/)
})

test('Test lists the tools; Disconnect revokes and forgets, and clears an older build’s password', async () => {
  await addToken('monarch', 'an old password')
  await connect()
  assert.equal(await tokenValue('monarch'), '', 'the password an earlier build kept is gone once connected')
  assert.deepEqual(await testMonarch(), { ok: true, tools: 4, reads: 2, changes: 2, writes: true })
  monarch.revoked.length = 0
  await saveIntegration('monarch', { clear: true })
  assert.deepEqual(monarch.revoked.sort(), ['acc1', 'ref1'])
  assert.equal(await tokenValue('monarch-oauth'), '')
  assert.ok(!(await integrationsView()).monarch.configured)
  assert.ok(!(await names(chat)).some((n) => n.startsWith('monarch_')))
  await assert.rejects(saveIntegration('monarch', { token: 'x' }), /Connect/)
})
