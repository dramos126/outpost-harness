// A card goes with the call that put it up (docs/modules/launchers.md, *A card goes with its
// call*), through Outpost's real MCP handler and the real approval queue. What it holds: a call
// that is cancelled (an interrupted turn) or hung up takes its own card off the bar and its action
// never runs, even on a Yes in the same moment; the cards behind it keep their order and are still
// answerable; a chat cancels none of another's calls; and a standing question stays.
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-withdrawn-'))
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_CONFIG = path.join(tmp, 'config')
process.env.OUTPOST_SECRETS = path.join(tmp, 'secrets')
process.env.OUTPOST_SESSIONS = path.join(tmp, 'sessions')
process.env.OUTPOST_WORKSPACES = path.join(tmp, 'workspaces')
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })

const { answer, awaitApproval, denyAll, describePrompt, isAsking, OUTPOST_ASK } = await import('../server/launchers/structured.mjs')
const { configureMcp, handleMcp, mintMcpToken } = await import('../server/mcp/index.mjs')

/** The tags a Yes pushed, and what each ask was answered with: a stand-in for any asking tool. */
const pushed = []
const answered = []
configureMcp({
  routineContextFor: async () => ({ unattended: false, repos: [], model: '' }),
  tagWork: async (_ws, { tag }, ask) => {
    const a = await ask(`Push the tag ${tag}?`, `push ${tag}`)
    answered.push(a)
    if (a !== true) return { ok: false, refused: a }
    pushed.push(tag)
    return { ok: true, repo: 'r', tag, commit: 'abc1234', subject: 's' }
  },
})
const mcp = http.createServer(handleMcp)
await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
after(() => {
  mcp.close()
  mcp.closeAllConnections()
  fs.rmSync(tmp, { recursive: true, force: true })
})

const chat = await mintMcpToken('wsChat', ['work', 'approval'])
const other = await mintMcpToken('wsOther', ['work'])
const rec = { workspaceId: 'wsChat' }

const post = (token, body, signal) =>
  fetch(`http://127.0.0.1:${mcp.address().port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', ...body }),
    signal,
  })
const call = (id, name, args, signal) => post(chat, { id, method: 'tools/call', params: { name, arguments: args } }, signal)
const tagCall = (id, tag, signal) => call(id, 'push_tag', { tag }, signal)
const textOf = async (res) => (await (await res).json()).result.content[0].text
const cancel = (token, requestId) => post(token, { method: 'notifications/cancelled', params: { requestId, reason: 'AbortError: remote-cancel' } })

async function until(what) {
  for (let i = 0; i < 500; i++) {
    if (what()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.fail('timed out')
}
const onBar = (q) => until(() => describePrompt(rec).question === q)

beforeEach(() => {
  pushed.length = 0
  answered.length = 0
})

test('a cancelled call’s card leaves the queue, and a late Yes does nothing', async () => {
  const res = tagCall(1, 'v1')
  await onBar('Push the tag v1?')
  const { id } = describePrompt(rec)
  assert.equal((await cancel(chat, 1)).status, 202)
  assert.equal(await textOf(res), 'The call ended before the owner answered, so nothing was done.')
  assert.equal(isAsking(rec), false)
  assert.deepEqual(answer('wsChat', 'allow', { id }), { ok: false, error: 'Nothing is being asked' })
  assert.deepEqual(pushed, [])
})

test('a hung-up call’s card leaves the queue, and its action never runs', async () => {
  const gone = new AbortController()
  const res = tagCall(2, 'v2', gone.signal).catch((e) => e.name)
  await onBar('Push the tag v2?')
  gone.abort()
  assert.equal(await res, 'AbortError')
  await until(() => answered.length === 1)
  assert.equal(isAsking(rec), false)
  assert.notEqual(answered[0], true)
  assert.deepEqual(pushed, [])
})

test('only its own card goes: the others keep their order and are answerable', async () => {
  const first = tagCall(3, 'first')
  await onBar('Push the tag first?')
  const second = tagCall(4, 'second')
  await until(() => describePrompt(rec).more === 1)
  const third = tagCall(5, 'third')
  await until(() => describePrompt(rec).more === 2)

  // From the middle, then another chat’s same request id, which is nobody’s here.
  await cancel(chat, 4)
  await textOf(second)
  await cancel(other, 3)
  assert.equal(describePrompt(rec).question, 'Push the tag first?')
  assert.equal(describePrompt(rec).more, 1)

  // From the head: the one behind it comes up.
  await cancel(chat, 3)
  await textOf(first)
  assert.equal(describePrompt(rec).question, 'Push the tag third?')
  assert.equal(answer('wsChat', 'allow', { id: describePrompt(rec).id }).ok, true)
  assert.match(await textOf(third), /pushed the tag third/)
  assert.deepEqual(pushed, ['third'])
})

test('the CLI’s own permission card goes with its call too', async () => {
  const res = call(6, 'approve', { tool_name: 'WebFetch', input: { url: 'https://example.com' }, tool_use_id: 'toolu_1' })
  await until(() => isAsking(rec))
  await cancel(chat, 6)
  assert.deepEqual(JSON.parse(await textOf(res)), { behavior: 'deny', message: 'withdrawn' })
  assert.equal(isAsking(rec), false)
})

test('a Yes in the same moment as the hang-up is still withdrawn', async () => {
  const gone = new AbortController()
  const done = awaitApproval('wsChat', { toolName: OUTPOST_ASK, input: { question: 'q', yes: 'y' }, signal: gone.signal })
  assert.equal(answer('wsChat', 'allow').ok, true)
  gone.abort()
  assert.deepEqual(await done, { behavior: 'deny', message: 'withdrawn' })
})

test('a call already gone puts up no card', async () => {
  const done = awaitApproval('wsChat', { toolName: OUTPOST_ASK, input: { question: 'q', yes: 'y' }, signal: AbortSignal.abort() })
  assert.equal(isAsking(rec), false)
  assert.deepEqual(await done, { behavior: 'deny', message: 'withdrawn' })
})

test('a standing question stays, whatever becomes of the signal', async () => {
  const gone = new AbortController()
  const done = awaitApproval('wsChat', { toolName: OUTPOST_ASK, input: { question: 'Remove them?', yes: 'remove' }, standing: true, signal: gone.signal })
  gone.abort()
  denyAll('wsChat', 'ended')
  assert.equal(describePrompt(rec).question, 'Remove them?')
  assert.equal(answer('wsChat', 'allow').ok, true)
  assert.equal((await done).behavior, 'allow')
})
