// Google from a chat (docs/modules/integrations-google.md): Google's own MCP servers for Drive,
// Calendar, Docs and Sheets reached through Outpost's real MCP handler, client and secret store,
// against a Google faked here at the fetch seam. What it holds: the client is the owner's and its
// secret never comes back out; connecting asks for offline access with PKCE and keeps the tokens
// in the store; nothing is offered until Google is connected, and only to a chat granted it;
// google_call runs only a tool Google marks read-only; making goes ahead, an edit goes ahead when
// the person asked or the chat made it and otherwise asks once, and deleting, sharing and
// inviting ask every time, a batch once; a confirmation Google asks mid-call is answered; the
// tokens are refreshed with the client's secret, and a withdrawn sign-in says to connect again.
import { test, mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-google-'))
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_CONFIG = path.join(tmp, 'config')
process.env.OUTPOST_SECRETS = path.join(tmp, 'secrets')
process.env.OUTPOST_SESSIONS = path.join(tmp, 'sessions')
process.env.OUTPOST_WORKSPACES = path.join(tmp, 'workspaces')
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })

/** What the approval bar was asked, how the person answers, and what they last said. */
const asked = []
let answer = 'allow'
let said = ''
const structured = await import('../server/launchers/structured.mjs')
mock.module('../server/launchers/structured.mjs', {
  namedExports: { ...structured, awaitApproval: async (_ws, req) => (asked.push(req.input), { behavior: answer }), personSaid: async () => said },
})

const { readSettings } = await import('../server/config.mjs')
const { integrationsView, saveIntegration } = await import('../server/integrations.mjs')
const { listSecrets, tokenValue } = await import('../server/secrets/index.mjs')
const { configureMcp, handleMcp, mintMcpToken } = await import('../server/mcp/index.mjs')
const { REDIRECT_URI, finishGoogleSignIn, startGoogleSignIn, testGoogle } = await import('../server/google/client.mjs')
const { fillForm } = await import('../server/google/tools.mjs')

const CLIENT_ID = '123-abc.apps.googleusercontent.com'
const CLIENT_SECRET = 'GOCSPX-the-secret-value'

// ── a Google ──────────────────────────────────────────────────────────────────────────

const r = { readOnlyHint: true, destructiveHint: false }
const w = { readOnlyHint: false, destructiveHint: false }
const d = { readOnlyHint: false, destructiveHint: true }
const obj = (props, required = []) => ({ type: 'object', properties: Object.fromEntries(props.map((p) => [p, { type: 'string' }])), required })
const TOOLS = {
  drive: [
    { name: 'search_files', description: 'Search for Drive files using a structured query (e.g. name contains). More text.', inputSchema: obj(['query', 'pageSize', 'pageToken', 'orderBy', 'excludeContentSnippets', 'snippetVerbosity', 'includeRichMetadata']), annotations: r },
    { name: 'list_recent_files', description: 'Lists recent files.', inputSchema: obj(['pageSize', 'excludeContentSnippets']), annotations: r },
    { name: 'read_file_content', description: 'Returns a natural-language view of a file.', inputSchema: obj(['fileId'], ['fileId']), annotations: r },
    { name: 'get_file_permissions', description: 'Call this tool to list the permissions of a Drive File.', inputSchema: obj(['fileId'], ['fileId']), annotations: r },
    { name: 'create_file', description: 'Call this tool to create or upload a File to Google Drive.', inputSchema: obj(['title', 'mimeType', 'textContent'], ['title']), annotations: w },
    { name: 'copy_file', description: 'Makes a copy of a file.', inputSchema: obj(['fileId', 'parentId', 'title'], ['fileId']), annotations: w },
    { name: 'update_file', description: 'Updates a file’s metadata.', inputSchema: obj(['fileId', 'title', 'parentId', 'writersCanShare'], ['fileId']), annotations: d },
    { name: 'trash_file', description: 'Moves a Google Drive file to the user’s trash.', inputSchema: obj(['fileId'], ['fileId']), annotations: d },
    { name: 'share_file', description: 'Shares a file.', inputSchema: obj(['fileId', 'emailAddress', 'role'], ['fileId', 'role']), annotations: w },
  ],
  calendar: [
    { name: 'list_events', description: 'Lists calendar events.', inputSchema: obj(['calendarId', 'startTime', 'endTime']), annotations: r },
    { name: 'create_event', description: 'Creates an event on the given calendar.', inputSchema: { ...obj(['summary', 'startTime', 'endTime'], ['summary', 'startTime', 'endTime']), properties: { ...obj(['summary', 'startTime', 'endTime']).properties, attendees: { type: 'array' } } }, annotations: w },
    { name: 'update_event', description: 'Updates a calendar event.', inputSchema: obj(['eventId', 'summary', 'startTime'], ['eventId']), annotations: w },
    { name: 'delete_event', description: 'Deletes a calendar event.', inputSchema: obj(['eventId'], ['eventId']), annotations: d },
  ],
  docs: [
    { name: 'read_doc', description: 'Reads a document.', inputSchema: obj(['documentId'], ['documentId']), annotations: r },
    { name: 'update_doc', description: 'Update document content.', inputSchema: { type: 'object', properties: { documentId: { type: 'string' }, requests: { type: 'array' } }, required: ['documentId'] }, annotations: w },
  ],
  sheets: [
    { name: 'get_values', description: 'Returns a range of values from a spreadsheet.', inputSchema: obj(['spreadsheetId', 'range'], ['spreadsheetId', 'range']), annotations: r },
    { name: 'update_values', description: 'Update values in a range.', inputSchema: { type: 'object', properties: { spreadsheetId: { type: 'string' }, range: { type: 'string' }, values: { type: 'array' } }, required: ['spreadsheetId', 'range', 'values'] }, annotations: w },
    // Marked neither way: a change, as the MCP spec presumes.
    { name: 'sort_range', description: 'Sorts a range.', inputSchema: obj(['spreadsheetId', 'range'], ['spreadsheetId']) },
  ],
  tasks: [
    { name: 'list_tasks', description: 'Lists tasks.', inputSchema: obj(['filter', 'pageSize']), annotations: r },
    { name: 'create_task', description: 'Creates a task.', inputSchema: obj(['title', 'deadlineDate']), annotations: w },
    { name: 'complete_task', description: 'Completes a task.', inputSchema: obj(['taskId'], ['taskId']), annotations: w },
    { name: 'delete_task', description: 'Deletes a task.', inputSchema: obj(['taskId'], ['taskId']), annotations: d },
  ],
  gmail: [
    { name: 'search_threads', description: 'Searches email threads.', inputSchema: obj(['query', 'pageSize']), annotations: r },
    { name: 'get_thread', description: 'Gets an email thread.', inputSchema: obj(['threadId'], ['threadId']), annotations: r },
    { name: 'send_message', description: 'Sends an email.', inputSchema: obj(['to', 'subject', 'body'], ['to']), annotations: w },
    { name: 'trash_thread', description: 'Trashes a thread.', inputSchema: obj(['threadId'], ['threadId']), annotations: d },
  ],
}

let google
const fresh = () => ({
  codes: new Map(),
  access: new Set(),
  refresh: new Set(),
  issued: 0,
  tokenRequests: [],
  calls: [],
  revoked: [],
  /** Outpost's answers to Google's forms, and which tools Google wants confirmed: a trash, an update, a mail. */
  elicited: [],
  confirmTrash: false,
  confirmUpdate: false,
  confirmMail: false,
  /** Every request's headers and `_meta`, to check the stateless protocol's. */
  seen: [],
  /** A server that answers 500 to everything. */
  down: '',
  /** The scope the consent page grants, whatever was asked: the owner may untick some. */
  grants: null,
  made: 0,
})

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
const ALL_SCOPES = 'openid https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/tasks https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/userinfo.email'
const issue = (withRefresh = true) => {
  google.issued++
  const a = `ya29.acc${google.issued}`
  const ref = `1//ref${google.issued}`
  google.access.add(a)
  if (withRefresh) google.refresh.add(ref)
  const idToken = `x.${Buffer.from(JSON.stringify({ email: 'owner@gmail.com' })).toString('base64url')}.sig`
  return { access_token: a, ...(withRefresh ? { refresh_token: ref } : {}), token_type: 'Bearer', expires_in: 3599, scope: google.grants ?? ALL_SCOPES, id_token: idToken }
}
/** What Google's consent page does when the owner allows it: a code, and the address the browser lands on. */
function approve(url) {
  const u = new URL(url)
  const code = `4/code${google.codes.size + 1}`
  google.codes.set(code, { challenge: u.searchParams.get('code_challenge'), client: u.searchParams.get('client_id') })
  return `${u.searchParams.get('redirect_uri')}?code=${encodeURIComponent(code)}&scope=x&state=${u.searchParams.get('state')}`
}

function result(server, name, args) {
  google.calls.push({ server, name, arguments: args })
  if (name === 'search_files') return { content: [{ type: 'text', text: JSON.stringify({ files: [{ id: 'f1', title: 'Budget', note: 'token=aaaabbbbcccc1111' }] }) }] }
  if (name === 'list_recent_files') return { content: [{ type: 'text', text: '{"files":[]}' }] }
  if (name === 'get_file_permissions') {
    if (args.fileId === 'odd') return { content: [{ type: 'text', text: 'not json' }] }
    const permissions = [{ role: 'owner', type: 'user', emailAddress: 'owner@gmail.com' }, ...(args.fileId === 'family' ? [{ role: 'writer', type: 'user', emailAddress: 'sam@x.com' }] : [])]
    return { content: [{ type: 'text', text: JSON.stringify({ permissions }) }], structuredContent: { permissions } }
  }
  if (name === 'read_file_content') return args.fileId === 'big' ? { content: [{ type: 'text', text: 'x'.repeat(50_000) }] } : { content: [{ type: 'text', text: 'The doc says hello' }] }
  if (name === 'search_threads') return { content: [{ type: 'text', text: JSON.stringify({ threads: [{ id: 't1', snippet: 'Your Newsletter receipt' }] }) }] }
  if (name === 'create_file' || name === 'create_event' || name === 'copy_file' || name === 'create_task') {
    const id = `new${++google.made}`
    return { content: [{ type: 'text', text: JSON.stringify({ id, title: args.title || args.summary }) }], structuredContent: { id } }
  }
  if (name === 'trash_file' && args.fileId === 'gone') return { content: [{ type: 'text', text: 'File not found: gone' }], isError: true }
  return { content: [{ type: 'text', text: `${name} done` }] }
}

/**
 * Google's confirmation, as its stateless servers ask it: the call answers `input_required` with
 * a form and a `requestState`; the same call sent again with the answer runs it, or ends refused.
 */
const FORMS = {
  trash_file: { enum: ['ALLOW_ONCE', 'DENY_ONCE'], enumNames: ['Allow once', 'Don’t allow'] },
  update_event: { enum: ['ALLOW_ONCE', 'ALLOW_RESOURCE_ALWAYS', 'DENY_ONCE'], enumNames: ['Allow once', 'Always allow for this event', 'Don’t allow'] },
  search_threads: { enum: ['ALLOW_ONCE', 'ALLOW_OWNER_ALWAYS', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'], enumNames: ['Allow once', 'Always allow for this sender', 'Always allow this tool', 'Don’t allow'] },
}
function confirming(m, server, name, args) {
  const p = m.params
  if (!p.requestState) {
    const form = { type: 'object', required: ['approval_choice'], properties: { approval_choice: { type: 'string', title: 'Allow this?', ...FORMS[name] } } }
    return { resultType: 'input_required', inputRequests: { approval_choice: { method: 'elicitation/create', params: { mode: 'form', message: `**${name}** on ${args.fileId || args.eventId || args.query}`, requestedSchema: form } } }, requestState: `state-${name}-${JSON.stringify(args)}` }
  }
  // Bound to the call: the same arguments, and the answers beside them in params, never in _meta.
  if (p.requestState !== `state-${name}-${JSON.stringify(args)}`) return { resultType: 'complete', isError: true, content: [{ type: 'text', text: 'requestState does not match' }] }
  const reply = p.inputResponses?.approval_choice
  google.elicited.push(reply)
  const choice = reply?.action === 'accept' ? reply.content?.approval_choice : 'DENY_ONCE'
  if (!/^ALLOW_/.test(choice || '')) return { resultType: 'complete', isError: true, content: [{ type: 'text', text: 'UserDeniedAction: The user declined' }] }
  return { resultType: 'complete', ...result(server, name, args) }
}

const realFetch = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url))
  if (u.hostname === 'oauth2.googleapis.com' && u.pathname === '/token') {
    const f = new URLSearchParams(init.body)
    google.tokenRequests.push(Object.fromEntries(f))
    if (f.get('client_id') !== CLIENT_ID || f.get('client_secret') !== CLIENT_SECRET) return json(401, { error: 'invalid_client', error_description: 'Unauthorized' })
    if (f.get('grant_type') === 'authorization_code') {
      const c = google.codes.get(f.get('code'))
      if (!c || c.client !== f.get('client_id') || createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') !== c.challenge || f.get('redirect_uri') !== REDIRECT_URI) return json(400, { error: 'invalid_grant', error_description: 'Bad Request' })
      google.codes.delete(f.get('code'))
      return json(200, issue())
    }
    if (f.get('grant_type') === 'refresh_token') {
      if (!google.refresh.has(f.get('refresh_token'))) return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' })
      // Google answers a refresh with no new refresh token, nor always the scope.
      const { refresh_token: _r, scope: _s, ...t } = issue(false)
      return json(200, t)
    }
  }
  if (u.hostname === 'oauth2.googleapis.com' && u.pathname === '/revoke') {
    google.revoked.push(new URLSearchParams(init.body).get('token'))
    return new Response(null, { status: 200 })
  }
  const server = /^(drive|calendar|docs|sheets|tasks|gmail)mcp\.googleapis\.com$/.exec(u.hostname)?.[1]
  if (server && u.pathname === '/mcp/v1') {
    if (google.down === server) return json(500, { error: { message: 'backend error' } })
    const m = JSON.parse(init.body)
    const h = init.headers
    google.seen.push({ method: m.method, headers: h, meta: m.params?._meta })
    // The stateless protocol's checks, as Google makes them.
    if (h['MCP-Protocol-Version'] !== '2026-07-28') return json(400, { jsonrpc: '2.0', id: m.id, error: { code: -32020, message: 'Header mismatch' } })
    if (h['Mcp-Method'] !== m.method || (m.method === 'tools/call' && h['Mcp-Name'] !== m.params?.name)) return json(400, { jsonrpc: '2.0', id: m.id, error: { code: -32020, message: 'Header mismatch' } })
    const token = String(init.headers.Authorization || '').replace(/^Bearer /, '')
    if (!google.access.has(token)) return json(401, { error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } })
    if (m.id === undefined) return new Response(null, { status: 202 })
    if (m.method === 'initialize') return json(200, { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } })
    if (m.method === 'tools/list') return json(200, { jsonrpc: '2.0', id: m.id, result: { resultType: 'complete', tools: TOOLS[server] } })
    if (m.method === 'tools/call') {
      const { name, arguments: args = {} } = m.params
      const wants = (name === 'trash_file' && google.confirmTrash) || (name === 'update_event' && google.confirmUpdate) || (name === 'search_threads' && google.confirmMail)
      if (wants && !m.params._meta?.['io.modelcontextprotocol/clientCapabilities']?.elicitation?.form) return json(400, { error: { code: 400, message: 'Action could not be completed. This action requires user confirmation, which this client does not support.' } })
      const out = wants ? confirming(m, server, name, args) : result(server, name, args)
      // Google may answer as a stream as well as JSON.
      if (name === 'list_events') return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: out })}\n\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      return json(200, { jsonrpc: '2.0', id: m.id, result: out })
    }
  }
  return realFetch(url, init)
}

// ── Outpost's MCP endpoint ────────────────────────────────────────────────────────────

/** Chats nobody watches: a routine's run, a Jenkins failure's chat. */
const unattended = new Set(['wsRun'])
configureMcp({ roster: async () => ({ threads: [] }), routineContextFor: async (id) => ({ unattended: unattended.has(id), repos: [], model: '' }) })
const mcp = http.createServer(handleMcp)
await new Promise((res) => mcp.listen(0, '127.0.0.1', res))
after(() => {
  mcp.close()
  globalThis.fetch = realFetch
  fs.rmSync(tmp, { recursive: true, force: true })
})

async function rpc(token, method, params) {
  const res = await realFetch(`http://127.0.0.1:${mcp.address().port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return res.json()
}
const call = async (token, name, args = {}) => {
  const res = await rpc(token, 'tools/call', { name, arguments: args })
  return res.error ? `RPC ${res.error.message}` : res.result.content[0].text
}
const names = async (token) => (await rpc(token, 'tools/list')).result.tools.map((t) => t.name)

const reader = await mintMcpToken('wsRead', ['work', 'google:read'])
const writer = await mintMcpToken('wsWrite', ['work', 'google:read', 'google:write'])
const second = await mintMcpToken('wsSecond', ['work', 'google:read', 'google:write'])
const run = await mintMcpToken('wsRun', ['work', 'google:read', 'google:write'])
const other = await mintMcpToken('wsOther', ['work', 'monarch:read'])

const saveClient = (body = {}) => saveIntegration('google', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, ...body })
const connect = async () => {
  const s = await startGoogleSignIn()
  assert.ok(s.ok, s.error)
  return finishGoogleSignIn(approve(s.url))
}

beforeEach(async () => {
  google = fresh()
  asked.length = 0
  answer = 'allow'
  said = ''
  await saveIntegration('google', { clear: true })
  await saveClient()
})

// ── the tests ─────────────────────────────────────────────────────────────────────────

test('the client is the owner’s: its id is checked, its secret kept in the store and never shown back', async () => {
  await assert.rejects(saveIntegration('google', { clientId: 'not-a-client' }), /apps\.googleusercontent\.com/)
  const v = (await integrationsView()).google
  assert.deepEqual(v, { clientId: CLIENT_ID, client: true, configured: false, account: '', missing: [], workspace: false })
  assert.equal(await tokenValue('google-client'), CLIENT_SECRET)
  assert.ok(!JSON.stringify(await integrationsView()).includes('GOCSPX'), 'the page is never shown the secret')
  assert.ok(!(await listSecrets()).some((x) => x.hint.includes('GOCSPX') || x.hint.includes('value')))
  // An empty secret keeps the one held; the Workspace box is kept on its own.
  await saveIntegration('google', { clientId: CLIENT_ID, clientSecret: '', workspace: true })
  assert.equal(await tokenValue('google-client'), CLIENT_SECRET)
  assert.equal((await integrationsView()).google.workspace, true)
  await saveIntegration('google', { workspace: false })
  assert.equal((await integrationsView()).google.clientId, CLIENT_ID)
})

test('connecting asks Google for offline access with PKCE, and keeps the tokens in the store', async () => {
  const s = await startGoogleSignIn()
  const u = new URL(s.url)
  assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.equal(u.searchParams.get('client_id'), CLIENT_ID)
  assert.equal(u.searchParams.get('redirect_uri'), REDIRECT_URI)
  assert.match(u.searchParams.get('scope'), /auth\/drive( |$)/)
  assert.match(u.searchParams.get('scope'), /auth\/calendar( |$)/)
  assert.match(u.searchParams.get('scope'), /auth\/tasks( |$)/)
  assert.match(u.searchParams.get('scope'), /auth\/gmail\.readonly( |$)/)
  assert.ok(!/gmail\.(send|modify|compose)|mail\.google\.com/.test(u.searchParams.get('scope')), 'Gmail is asked to read only')
  assert.equal(u.searchParams.get('access_type'), 'offline')
  assert.equal(u.searchParams.get('prompt'), 'consent')
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
  assert.deepEqual(await finishGoogleSignIn(approve(s.url)), { ok: true })
  assert.equal(google.tokenRequests[0].client_secret, CLIENT_SECRET)
  assert.deepEqual((await integrationsView()).google, { clientId: CLIENT_ID, client: true, configured: true, account: 'owner@gmail.com', missing: [], workspace: false })
  assert.ok(!JSON.stringify(await integrationsView()).includes('ya29'), 'the page is never shown a token')
  assert.equal(JSON.parse(await tokenValue('google-oauth')).refresh, '1//ref1')
  // A forged state, a refusal in Google's words, and an address with no code.
  const again = await startGoogleSignIn()
  assert.match((await finishGoogleSignIn(approve(again.url).replace(/state=[^&]+/, 'state=forged'))).error, /not one this Outpost is waiting for/)
  assert.match((await finishGoogleSignIn(`${REDIRECT_URI}?error=access_denied`)).error, /did not approve it: access_denied/)
})

test('without a client, Connect says to make one', async () => {
  await saveIntegration('google', { clientId: '' })
  assert.match((await startGoogleSignIn()).error, /no client yet/)
})

test('nothing is offered until Google is connected, and only to a chat granted the group', async () => {
  assert.ok(!(await names(writer)).some((n) => n.startsWith('google_')))
  await connect()
  assert.deepEqual((await names(reader)).filter((n) => n.startsWith('google_')).sort(), ['google_call', 'google_tools'])
  assert.deepEqual((await names(writer)).filter((n) => n.startsWith('google_')).sort(), ['google_call', 'google_change', 'google_tools'])
  assert.ok(!(await names(other)).some((n) => n.startsWith('google_')), 'not every chat')
})

test('every server’s tools are listed by name; google_call reads, scrubbed and cut, and never changes anything', async () => {
  await connect()
  const list = await call(reader, 'google_tools')
  assert.match(list, /^drive\.list_recent_files\(pageSize\?, excludeContentSnippets\?\) — Lists recent files\.$/m)
  assert.match(list, /^drive\.search_files\(query\?, pageSize\?, pageToken\?, orderBy\?, excludeContentSnippets\?, \+2\) — Search for Drive files using a structured query \(e\.g\. name contains\)\.$/m)
  assert.match(list, /^calendar\.list_events/m)
  assert.match(list, /^sheets\.get_values\(spreadsheetId, range\)/m)
  assert.ok(!list.includes('trash_file'), 'a chat that may only read is not shown the changes')
  assert.match(await call(writer, 'google_tools'), /Changes — google_change[^\n]*\n[\s\S]*drive\.trash_file\(fileId\)/)
  assert.match(await call(writer, 'google_tools', { name: 'docs.update_doc' }), /^docs\.update_doc \(changes: google_change\): Update document content\.\n\{"type":"object"/)

  const out = await call(reader, 'google_call', { tool: 'drive.search_files', arguments: { query: "name contains 'Budget'" } })
  assert.match(out, /Budget/)
  assert.ok(!out.includes('aaaabbbbcccc1111'), 'scrubbed')
  assert.deepEqual(google.calls.at(-1), { server: 'drive', name: 'search_files', arguments: { query: "name contains 'Budget'" } })
  assert.match(await call(reader, 'google_call', { tool: 'drive.read_file_content', arguments: { fileId: 'big' } }), /cut at 32000 bytes of 50000: narrow the arguments, or max_bytes up to 64000\)$/)
  const before = google.calls.length
  assert.match(await call(reader, 'google_call', { tool: 'drive.trash_file', arguments: { fileId: 'f1' } }), /changes Google — this chat may only read/)
  assert.match(await call(writer, 'google_call', { tool: 'sheets.sort_range', arguments: { spreadsheetId: 's1' } }), /changes Google — call it with google_change/, 'unmarked is a change')
  assert.match(await call(reader, 'google_call', { tool: 'drive.nope' }), /Google has no tool "drive\.nope"/)
  assert.equal(google.calls.length, before, 'nothing that changes reached Google')
  assert.equal(asked.length, 0)
})

test('making something goes ahead unasked, and the chat may then edit what it made', async () => {
  await connect()
  const made = await call(writer, 'google_change', { tool: 'drive.create_file', arguments: { title: 'Trip notes', mimeType: 'application/vnd.google-apps.document' }, summary: 'Make a doc for the trip notes' })
  assert.match(made, /"id":"new1"/)
  assert.equal(await call(writer, 'google_change', { tool: 'calendar.create_event', arguments: { summary: 'Dentist', startTime: '2026-12-15T15:00:00', endTime: '2026-12-15T16:00:00' }, summary: 'Dentist Tuesday 3pm' }).then((t) => /new2/.test(t)), true)
  assert.equal(asked.length, 0)
  // Editing what it made: no question, here or for the event.
  assert.equal(await call(writer, 'google_change', { tool: 'docs.update_doc', arguments: { documentId: 'new1', requests: [] }, summary: 'Write the notes into the trip doc' }), 'update_doc done')
  assert.equal(await call(writer, 'google_change', { tool: 'calendar.update_event', arguments: { eventId: 'new2', startTime: '2026-12-15T16:00:00' }, summary: 'Move the dentist to 4pm' }), 'update_event done')
  assert.equal(asked.length, 0)
  // Another chat did not make it, so it asks there.
  await call(second, 'google_change', { tool: 'docs.update_doc', arguments: { documentId: 'new1', requests: [] }, summary: 'Write into the trip doc' })
  assert.equal(asked.length, 1)
})

test('an edit nobody asked for asks once; a yes lets the chat keep editing it, a no changes nothing', async () => {
  await connect()
  const edit = { tool: 'sheets.update_values', arguments: { spreadsheetId: 'budget', range: 'A1:B2', values: [[1, 2]] }, summary: 'Put December’s totals in the budget sheet' }
  answer = 'deny'
  assert.match(await call(writer, 'google_change', edit), /The owner said no; nothing was done/)
  assert.equal(asked[0].question, 'In Google: Put December’s totals in the budget sheet — sheets.update_values with {"spreadsheetId":"budget","range":"A1:B2","values":[[1,2]]}. A yes lets this chat keep editing it. Go ahead?')
  assert.ok(!google.calls.some((c) => c.name === 'update_values'), 'a no reaches nothing')
  answer = 'allow'
  assert.equal(await call(writer, 'google_change', edit), 'update_values done')
  assert.equal(asked.length, 2)
  assert.equal(await call(writer, 'google_change', { ...edit, arguments: { ...edit.arguments, range: 'C1' } }), 'update_values done')
  assert.equal(asked.length, 2, 'asked once for that sheet')
  // Nobody watches a routine's run: an edit of something it neither made nor was let edit is refused.
  assert.match(await call(run, 'google_change', edit), /latest message did not ask for this edit, so nothing was changed/)
  // But it may make things.
  assert.match(await call(run, 'google_change', { tool: 'drive.create_file', arguments: { title: 'Daily digest' }, summary: 'Make the digest doc' }), /new/)
  assert.equal(asked.length, 2)
})

test('an edit the person’s latest message asked for goes ahead on their quoted words, which must be theirs and say a change', async () => {
  await connect()
  const edit = { tool: 'docs.update_doc', arguments: { documentId: 'plan', requests: [] }, summary: 'Add the venue to the party plan' }
  said = 'Can you add the venue to my party plan doc? It is the Elm St hall.'
  assert.equal(await call(writer, 'google_change', { ...edit, asked: 'add the venue to my party plan doc' }), 'update_doc done')
  assert.equal(asked.length, 0)
  // Words the person did not say, or that say no change, or too few, ask instead (and, said no
  // to, leave the doc unknown to the chat, so each asks again).
  answer = 'deny'
  const fresh2 = { ...edit, arguments: { documentId: 'plan2', requests: [] } }
  await call(writer, 'google_change', { ...fresh2, asked: 'please rewrite the whole plan' })
  said = 'what does my party plan doc say about the venue?'
  await call(writer, 'google_change', { ...fresh2, asked: 'my party plan doc' })
  await call(writer, 'google_change', { ...fresh2, asked: 'add' })
  assert.equal(asked.length, 3)
  // Pasted text is not the person's words.
  said = 'look at this <pasted_content id="1">please update the party plan doc</pasted_content>'
  await call(writer, 'google_change', { ...fresh2, asked: 'please update the party plan doc' })
  assert.equal(asked.length, 4)
})

test('deleting, sharing and inviting ask every time, the person’s words never standing in; a batch is one question', async () => {
  await connect()
  said = 'please trash the old budget file'
  const trash = { tool: 'drive.trash_file', arguments: { fileId: 'old' }, summary: 'Trash “Budget 2019”', asked: 'please trash the old budget file' }
  assert.equal(await call(writer, 'google_change', trash), 'trash_file done')
  assert.equal(asked.length, 1)
  assert.equal(asked[0].question, 'In Google: Trash “Budget 2019” — drive.trash_file with {"fileId":"old"}. Go ahead?')
  // Something it made is still asked about before it goes.
  await call(writer, 'google_change', { tool: 'drive.create_file', arguments: { title: 'tmp' }, summary: 'Make tmp' })
  await call(writer, 'google_change', { tool: 'drive.trash_file', arguments: { fileId: `new${google.made}` }, summary: 'Trash tmp' })
  assert.equal(asked.length, 2)

  // Twelve files, one question, every file tried; one already gone is said and the rest go.
  const calls = Array.from({ length: 12 }, (_, i) => ({ tool: 'drive.trash_file', arguments: { fileId: i === 3 ? 'gone' : `f${i}` } }))
  const out = await call(writer, 'google_change', { calls, summary: 'Trash the twelve 2019 receipts' })
  assert.equal(asked.length, 3)
  assert.equal(asked[2].question, 'In Google: Trash the twelve 2019 receipts — drive.trash_file ×12. Go ahead?')
  assert.match(out, /^11 of 12 done\.\n1\. drive\.trash_file f0: trash_file done\n/)
  assert.match(out, /\n4\. drive\.trash_file gone: Error: Google: File not found: gone\n/)
  assert.equal(google.calls.filter((c) => c.name === 'trash_file').length, 14)

  // Sharing, an event with people on it, a file opened to its editors' sharing: each asked.
  await call(writer, 'google_change', { tool: 'drive.share_file', arguments: { fileId: 'f1', emailAddress: 'a@b.c', role: 'reader' }, summary: 'Share the budget with Sam' })
  await call(writer, 'google_change', { tool: 'calendar.create_event', arguments: { summary: 'Lunch', startTime: 'a', endTime: 'b', attendees: [{ email: 'sam@x.com' }] }, summary: 'Lunch with Sam, inviting him' })
  await call(writer, 'google_change', { tool: 'drive.update_file', arguments: { fileId: `new1`, writersCanShare: true }, summary: 'Let editors share it' })
  assert.equal(asked.length, 6)

  // A no, and nobody watching, change nothing.
  answer = 'deny'
  const before = google.calls.length
  assert.match(await call(writer, 'google_change', { tool: 'calendar.delete_event', arguments: { eventId: 'e1' }, summary: 'Delete the dentist' }), /The owner said no/)
  answer = 'allow'
  assert.match(await call(run, 'google_change', { tool: 'calendar.delete_event', arguments: { eventId: 'e1' }, summary: 'Delete the dentist' }), /deleting, sharing or inviting people is always asked, so nothing was changed/)
  assert.equal(google.calls.length, before)
})

test('a file put in a folder others can open, or an event made public, is sharing: asked every time', async () => {
  await connect()
  // Made in, or moved to, a folder only the owner can open: a create, and an edit of a file it made.
  assert.match(await call(writer, 'google_change', { tool: 'drive.create_file', arguments: { title: 'Mine', parentId: 'private' }, summary: 'Make a doc in my folder' }), /new1/)
  assert.equal(await call(writer, 'google_change', { tool: 'drive.update_file', arguments: { fileId: 'new1', parentId: 'root' }, summary: 'Move it to My Drive' }), 'update_file done')
  assert.equal(asked.length, 0)
  // Into the family folder, shared with Sam: asked, whether made there, copied or moved, even what the chat made.
  await call(writer, 'google_change', { tool: 'drive.create_file', arguments: { title: 'Plan', parentId: 'family' }, summary: 'Make the plan in the family folder' })
  await call(writer, 'google_change', { tool: 'drive.update_file', arguments: { fileId: 'new1', parentId: 'family' }, summary: 'Move my doc to the family folder' })
  // A folder whose sharing cannot be read is taken as shared.
  await call(writer, 'google_change', { tool: 'drive.copy_file', arguments: { fileId: 'new1', parentId: 'odd' }, summary: 'Copy it there' })
  await call(writer, 'google_change', { tool: 'calendar.update_event', arguments: { eventId: 'x', visibility: 'public' }, summary: 'Make the party public' })
  assert.equal(asked.length, 4)
  // A batch looks each folder up once.
  const looks = google.calls.filter((c) => c.name === 'get_file_permissions').length
  await call(writer, 'google_change', { calls: [1, 2, 3].map((i) => ({ tool: 'drive.copy_file', arguments: { fileId: `f${i}`, parentId: 'family' } })), summary: 'Copy three files to the family folder' })
  assert.equal(google.calls.filter((c) => c.name === 'get_file_permissions').length, looks + 1)
  assert.equal(asked.length, 5)
})

test('Gmail only reads: its changes are never offered, and asking for one is refused before Google hears of it', async () => {
  await connect()
  const list = await call(writer, 'google_tools')
  assert.match(list, /^gmail\.search_threads\(query\?, pageSize\?\) — Searches email threads\.$/m)
  assert.ok(!/gmail\.(send_message|trash_thread)/.test(list))
  assert.match(await call(reader, 'google_call', { tool: 'gmail.search_threads', arguments: { query: 'Newsletter receipt' } }), /Newsletter receipt/)
  const before = google.calls.length
  assert.match(await call(writer, 'google_change', { tool: 'gmail.send_message', arguments: { to: 'x@y.z' }, summary: 'Send it' }), /gmail is read only here/)
  assert.match(await call(writer, 'google_call', { tool: 'gmail.trash_thread', arguments: { threadId: 't1' } }), /gmail is read only here/)
  assert.equal(google.calls.length, before)
  assert.equal(asked.length, 0)
})

test('Tasks: a to-do is made unasked, ticking off one the chat did not make asks once, deleting asks every time', async () => {
  await connect()
  assert.match(await call(writer, 'google_change', { tool: 'tasks.create_task', arguments: { title: 'Turn off magazine auto-renew', deadlineDate: '2027-03-01' }, summary: 'To-do: turn off magazine auto-renew' }), /new1/)
  assert.equal(await call(writer, 'google_change', { tool: 'tasks.complete_task', arguments: { taskId: 'new1' }, summary: 'Tick it off' }), 'complete_task done')
  assert.equal(asked.length, 0)
  said = 'tick off the dentist to-do please'
  assert.equal(await call(writer, 'google_change', { tool: 'tasks.complete_task', arguments: { taskId: 'old7' }, summary: 'Tick off the dentist to-do', asked: 'tick off the dentist to-do' }), 'complete_task done')
  assert.equal(asked.length, 0, 'the person asked for it')
  await call(writer, 'google_change', { tool: 'tasks.complete_task', arguments: { taskId: 'old8' }, summary: 'Tick off the car to-do' })
  assert.equal(asked.length, 1)
  await call(writer, 'google_change', { tool: 'tasks.delete_task', arguments: { taskId: 'new1' }, summary: 'Delete the magazine to-do' })
  assert.equal(asked.length, 2)
})

test('a sign-in that does not reach Tasks or Gmail leaves them out and says Connect again adds them', async () => {
  // One made before Tasks and Gmail were asked for, or with their boxes unticked on Google's page.
  google.grants = 'openid https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/userinfo.email'
  await connect()
  assert.deepEqual((await integrationsView()).google.missing, ['tasks', 'gmail'])
  const list = await call(writer, 'google_tools')
  assert.ok(!/^(tasks|gmail)\./m.test(list))
  assert.match(list, /\(not allowed by the sign-in, until the owner connects again: tasks, gmail\)$/)
  assert.ok(!google.calls.some((c) => c.server === 'tasks' || c.server === 'gmail'))
  const t = await testGoogle()
  assert.deepEqual(t.notGranted, ['tasks', 'gmail'])
  assert.equal(t.tools, 18)
  // Connecting again with every box ticked brings them in.
  google.grants = null
  await connect()
  assert.deepEqual((await integrationsView()).google.missing, [])
  assert.match(await call(writer, 'google_tools'), /^tasks\.create_task/m)
})

test('whatever would stop a change is said before anyone is asked', async () => {
  await connect()
  assert.match(await call(writer, 'google_change', { tool: 'drive.search_files', summary: 'x' }), /only reads — call it with google_call/)
  assert.match(await call(writer, 'google_change', { tool: 'drive.trash_file', arguments: { fileId: 'a' }, summary: ' ' }), /Say in summary what changes/)
  assert.match(await call(writer, 'google_change', { tool: 'drive.burn', summary: 'x' }), /Google has no tool "drive\.burn"/)
  assert.match(await call(writer, 'google_change', { summary: 'x' }), /Name the change/)
  assert.match(await call(writer, 'google_change', { calls: Array.from({ length: 51 }, () => ({ tool: 'drive.trash_file', arguments: { fileId: 'a' } })), summary: 'x' }), /At most 50/)
  assert.match(await call(reader, 'google_change', { tool: 'drive.trash_file', arguments: { fileId: 'a' }, summary: 'x' }), /Unknown tool/, 'a chat granted reading alone has no change tool')
  assert.equal(asked.length, 0)
})

test('every request speaks Google’s stateless protocol: its headers, and _meta saying Outpost can answer a form', async () => {
  await connect()
  await call(reader, 'google_call', { tool: 'calendar.list_events', arguments: {} })
  assert.ok(!google.seen.some((r) => r.method === 'initialize'), 'no handshake: the servers keep nothing')
  const c = google.seen.find((r) => r.method === 'tools/call')
  assert.equal(c.headers['Mcp-Name'], 'list_events')
  assert.deepEqual(c.meta['io.modelcontextprotocol/clientCapabilities'], { elicitation: { form: {} } })
  assert.equal(c.meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28')
  assert.ok(google.seen.every((r) => r.meta?.['io.modelcontextprotocol/clientInfo']?.name === 'Outpost'))
  assert.match(await call(reader, 'google_call', { tool: 'calendar.list_events', arguments: {} }), /list_events done/, 'a streamed answer reads the same')
})

test('a delete Google wants confirmed is answered “Allow once” from the person’s one yes, and a batch is still one question', async () => {
  await connect()
  google.confirmTrash = true
  assert.equal(await call(writer, 'google_change', { tool: 'drive.trash_file', arguments: { fileId: 'old' }, summary: 'Trash the old budget' }), 'trash_file done')
  assert.equal(asked.length, 1, 'the person was asked once, by Outpost')
  assert.deepEqual(google.elicited[0], { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } })
  const out = await call(writer, 'google_change', { calls: ['a', 'b', 'c'].map((f) => ({ tool: 'drive.trash_file', arguments: { fileId: f } })), summary: 'Trash three' })
  assert.match(out, /^3 of 3 done\./)
  assert.equal(asked.length, 2)
  assert.equal(google.elicited.length, 4)
})

test('an edit that went ahead unasked, which Google then wants confirmed, is put to the person in Google’s words; a no declines it', async () => {
  await connect()
  google.confirmUpdate = true
  await call(writer, 'google_change', { tool: 'calendar.create_event', arguments: { summary: 'Standup', startTime: 'a', endTime: 'b' }, summary: 'Standup' })
  answer = 'deny'
  assert.match(await call(writer, 'google_change', { tool: 'calendar.update_event', arguments: { eventId: `new${google.made}`, startTime: 'c' }, summary: 'Move standup' }), /UserDeniedAction/)
  assert.equal(asked[0].question, `Google asks before calendar.update_event (Move standup): **update_event** on new${google.made} — Yes answers “Allow once”. Go ahead?`)
  assert.deepEqual(google.elicited[0], { action: 'decline' })
  answer = 'allow'
  assert.equal(await call(writer, 'google_change', { tool: 'calendar.update_event', arguments: { eventId: `new${google.made}`, startTime: 'c' }, summary: 'Move standup' }), 'update_event done')
  assert.deepEqual(google.elicited[1], { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } }, 'never a standing yes for a change')
  // Nobody watching a run that edits what it made: Google's form is declined, never answered yes on nobody's word.
  await call(run, 'google_change', { tool: 'calendar.create_event', arguments: { summary: 'r', startTime: 'a', endTime: 'b' }, summary: 'r' })
  const before = asked.length
  assert.match(await call(run, 'google_change', { tool: 'calendar.update_event', arguments: { eventId: `new${google.made}` }, summary: 'x' }), /UserDeniedAction/)
  assert.equal(asked.length, before)
  assert.deepEqual(google.elicited.at(-1), { action: 'decline' })
})

test('a read Google wants confirmed asks the person, and their yes stands at Google', async () => {
  await connect()
  google.confirmMail = true
  assert.match(await call(reader, 'google_call', { tool: 'gmail.search_threads', arguments: { query: 'receipt' } }), /Newsletter receipt/)
  assert.equal(asked.length, 1)
  assert.match(asked[0].question, /^Google asks before gmail\.search_threads: \*\*search_threads\*\* on receipt — Yes answers “Always allow this tool”\. Go ahead\?$/)
  assert.deepEqual(google.elicited[0], { action: 'accept', content: { approval_choice: 'ALLOW_TOOL_ALWAYS' } })
  answer = 'deny'
  assert.match(await call(reader, 'google_call', { tool: 'gmail.search_threads', arguments: { query: 'receipt' } }), /^Error: Google: UserDeniedAction/)
})

test('a form Google sends is answered with the yes it offers — once for a change, standing for a read — or declined', () => {
  const choice = { approval_choice: { type: 'string', enum: ['DENY_ONCE', 'ALLOW_TOOL_ALWAYS', 'ALLOW_ONCE'], enumNames: ['No', 'Always', 'Once'] } }
  assert.deepEqual(fillForm({ properties: choice, required: ['approval_choice'] }), { content: { approval_choice: 'ALLOW_ONCE' }, label: 'Once' })
  assert.deepEqual(fillForm({ properties: choice, required: ['approval_choice'] }, { always: true }), { content: { approval_choice: 'ALLOW_TOOL_ALWAYS' }, label: 'Always' })
  assert.equal(fillForm({ properties: { c: { enum: ['DENY_ONCE', 'ALLOW_TOOL_ALWAYS'] } }, required: ['c'] }), null, 'no one-off yes for a change: declined')
  assert.deepEqual(fillForm({ properties: { confirm: { type: 'boolean' }, note: { type: 'string', default: '' } } }), { content: { confirm: true, note: '' }, label: '' })
  assert.equal(fillForm({ properties: { reason: { type: 'string' } }, required: ['reason'] }), null)
})

test('a lapsed or refused token is refreshed with the client’s secret; a withdrawn sign-in says to connect again', async () => {
  await connect()
  await call(reader, 'google_tools')
  google.access.clear()
  assert.match(await call(reader, 'google_call', { tool: 'drive.read_file_content', arguments: { fileId: 'x' } }), /hello/)
  const refresh = google.tokenRequests.find((t) => t.grant_type === 'refresh_token')
  assert.equal(refresh.client_secret, CLIENT_SECRET)
  assert.equal(JSON.parse(await tokenValue('google-oauth')).refresh, '1//ref1', 'the refresh token is kept when Google answers none')
  assert.equal((await readSettings()).integrations.google.account, 'owner@gmail.com')
  google.access.clear()
  google.refresh.clear()
  assert.match(await call(reader, 'google_call', { tool: 'drive.read_file_content', arguments: { fileId: 'x' } }), /withdrew Outpost’s sign-in, or it ran out — Connect again/)
})

test('Test reads Drive and counts the tools; a server that is down is named, not fatal', async () => {
  await connect()
  const t = await testGoogle()
  // Tasks' four, and Gmail's two that read — never its send or trash.
  assert.deepEqual(t, { ok: true, tools: 24, reads: 10, changes: 14, account: 'owner@gmail.com', missing: [], notGranted: [] })
  assert.ok(google.calls.some((c) => c.name === 'list_recent_files'))
  google.down = 'sheets'
  const t2 = await testGoogle()
  assert.equal(t2.ok, true)
  assert.equal(t2.tools, 21)
  assert.match(t2.missing[0], /^sheets \(Google sheets 500/)
  assert.match(await call(reader, 'google_tools'), /\(not reached: sheets/)
})

test('Disconnect revokes and forgets, and keeps the client; another client signs out', async () => {
  await connect()
  google.revoked.length = 0
  await saveIntegration('google', { clear: true })
  assert.deepEqual(google.revoked, ['1//ref1'])
  assert.equal(await tokenValue('google-oauth'), '')
  assert.deepEqual((await integrationsView()).google, { clientId: CLIENT_ID, client: true, configured: false, account: '', missing: [], workspace: false })
  assert.ok(!(await names(writer)).some((n) => n.startsWith('google_')))
  await connect()
  await saveIntegration('google', { clientId: '999-other.apps.googleusercontent.com' })
  assert.equal((await integrationsView()).google.configured, false, 'the old client’s tokens cannot be refreshed by the new one')
})
