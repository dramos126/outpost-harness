// The person's memory (docs/modules/integrations.md, *The person's memory*): a profile every chat
// starts with and topics a chat loads by name, through Outpost's real MCP handler. What it holds:
// the default profile stands until one is saved, an empty one is no profile, and a reset brings
// the default back; a topic needs a description to be made and its version to be changed, so a
// save made from an older version is refused; edits land only where their text is found once;
// the limits hold; a session granted the memory tools is told the topics, one line each; a chat
// changing the profile asks the person, with the new text on the bar, and a no saves nothing; a
// run nobody watches saves nothing; and a search finds a topic.
import { test, mock, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-memory-'))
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

const memory = await import('../server/memory/index.mjs')
const { DEFAULT_PROFILE, PROFILE_MAX, TOPIC_MAX, MEMORY_DIR, applyEdits, deleteTopic, listTopics, memoryRule, profileForLaunch, readProfile, readTopic, saveProfile, saveTopic, topicName } = memory
const { REPLY_RULE } = await import('../server/launchers/reply.mjs')
const { configureMcp, handleMcp, mintMcpToken } = await import('../server/mcp/index.mjs')
const { refresh, search } = await import('../server/search/index.mjs')

const unattended = new Set(['wsRun'])
configureMcp({ roster: async () => ({ threads: [{ title: 'Monarch budget review', workspace: { id: 'wsChat' } }] }), routineContextFor: async (id) => ({ unattended: unattended.has(id), repos: [], model: '' }) })
const mcp = http.createServer(handleMcp)
await new Promise((r) => mcp.listen(0, '127.0.0.1', r))
after(() => {
  mcp.close()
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

const chat = await mintMcpToken('wsChat', ['memory', 'work'])
const run = await mintMcpToken('wsRun', ['memory', 'work'])
const bare = await mintMcpToken('wsBare', ['catalogue'])

test('the store lives under the config folder unless told otherwise', () => {
  assert.equal(MEMORY_DIR, path.join(process.env.OUTPOST_CONFIG, 'memory'))
})

test('the default profile is the reply rule until one is saved; empty is none; reset brings the default back', async () => {
  assert.equal(DEFAULT_PROFILE, REPLY_RULE)
  let p = await readProfile()
  assert.equal(p.text, REPLY_RULE)
  assert.equal(p.custom, false)
  assert.equal(await profileForLaunch(), REPLY_RULE)

  p = await saveProfile({ text: '  Answer in Spanish.\n', base: p.version })
  assert.equal(p.text, 'Answer in Spanish.')
  assert.equal(p.custom, true)
  assert.equal(await profileForLaunch(), 'Answer in Spanish.')

  await assert.rejects(saveProfile({ text: 'stale', base: 'aaaaaaaaaaaa' }), /changed since/)
  await assert.rejects(saveProfile({ text: 'x'.repeat(PROFILE_MAX + 1) }), /the most is/)

  p = await saveProfile({ text: '' })
  assert.equal(p.text, '')
  assert.equal(p.custom, true)
  assert.equal(await profileForLaunch(), '', 'an empty profile is the person choosing none')

  p = await saveProfile({ reset: true })
  assert.equal(p.text, REPLY_RULE)
  assert.equal(p.custom, false)
})

test('topic names are made file names, and "profile" is not one', () => {
  assert.equal(topicName(' Monarch Budget! '), 'monarch-budget')
  assert.equal(topicName('../../etc/passwd'), 'etc-passwd')
  assert.equal(topicName('---'), '')
  assert.equal(topicName('x'.repeat(60)).length, 40)
})

test('a topic is made with a description, and changed only from its current version', async () => {
  await assert.rejects(saveTopic('monarch', { text: 'notes' }), /needs a description/)
  await assert.rejects(saveTopic('profile', { text: 'x', description: 'y' }), /is the profile/)
  await assert.rejects(saveTopic('monarch', { text: 'x', description: 'y', base: 'abc' }), /no topic monarch/)

  const made = await saveTopic('Monarch', { text: 'Budget starts 2026-01.\nPlanned $4,200.\n', description: 'Monarch budget, accounts and how we work in it', by: 'a test' })
  assert.equal(made.name, 'monarch')
  assert.equal(made.by, 'a test')
  assert.equal(made.text, 'Budget starts 2026-01.\nPlanned $4,200.\n')

  await assert.rejects(saveTopic('monarch', { text: 'over' }), /already exists: load it first/)
  await assert.rejects(saveTopic('monarch', { text: 'over', base: 'aaaaaaaaaaaa' }), /changed since version aaaaaaaaaaaa/)

  const edited = await saveTopic('monarch', { edits: [{ old: '$4,200', new: '$4,250' }], base: made.version })
  assert.equal(edited.text, 'Budget starts 2026-01.\nPlanned $4,250.\n')
  assert.equal(edited.description, 'Monarch budget, accounts and how we work in it', 'the description is kept when none is given')
  await assert.rejects(saveTopic('monarch', { text: 'x', base: made.version }), /changed since/, 'the version before the edit is stale now')

  await assert.rejects(saveTopic('monarch', { text: 'x'.repeat(TOPIC_MAX + 1), base: edited.version }), /the most is/)
  assert.deepEqual(
    (await listTopics()).map((t) => t.name),
    ['monarch']
  )
})

test('an edit lands only where its text is found exactly once', () => {
  assert.equal(applyEdits('a b c', [{ old: 'b', new: 'B' }]), 'a B c')
  assert.throws(() => applyEdits('a b b', [{ old: 'b', new: 'B' }]), /more than once/)
  assert.throws(() => applyEdits('a b', [{ old: 'z', new: 'Z' }]), /not in the topic/)
  assert.throws(() => applyEdits('a b', [{ old: '', new: 'Z' }]), /no old text/)
})

test('two saves from one version at once: one lands, the other is refused', async () => {
  const t = await saveTopic('race', { text: 'start', description: 'a race' })
  const results = await Promise.allSettled([saveTopic('race', { text: 'one', base: t.version }), saveTopic('race', { text: 'two', base: t.version })])
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected'])
  assert.ok(await deleteTopic('race'))
  assert.equal(await readTopic('race'), null)
})

test('the standing lines name each topic in one line, and say when there are none', () => {
  assert.match(memoryRule([]), /No topics yet\.$/)
  const rule = memoryRule([{ name: 'monarch', description: 'Monarch budget' }, { name: 'taxes', description: '2026 taxes' }])
  assert.match(rule, /memory_load/)
  assert.match(rule, /- monarch: Monarch budget\n- taxes: 2026 taxes$/)
  const many = memoryRule(Array.from({ length: 45 }, (_, i) => ({ name: `t${i}`, description: 'd' })))
  assert.match(many, /…and 5 more, loadable by name$/)
})

test('a session granted the memory tools is told the topics at its start; one without them is not', async () => {
  const told = (await rpc(chat, 'initialize', {})).result.instructions
  assert.match(told, /^Outpost, the harness/)
  assert.match(told, /- monarch: Monarch budget, accounts and how we work in it/)
  const other = (await rpc(bare, 'initialize', {})).result.instructions
  assert.doesNotMatch(other, /monarch/)
})

test('memory_load gives a topic whole with its version, the profile, or the names there are', async () => {
  const t = await readTopic('monarch')
  const loaded = await call(chat, 'memory_load', { topic: 'monarch' })
  assert.match(loaded, new RegExp(`^Topic monarch \\(version ${t.version}, saved .+ by a chat\\): Monarch budget`))
  assert.match(loaded, /Planned \$4,250\./)
  assert.match(await call(chat, 'memory_load', { topic: 'nope' }), /No topic "nope"\. Topics: monarch\./)
  assert.match(await call(chat, 'memory_load', { topic: 'profile' }), /^The profile \(version [0-9a-f]{12}, the default\)/)
})

test('memory_save changes a topic from its version, says who saved it, and refuses a stale one', async () => {
  const t = await readTopic('monarch')
  const saved = await call(chat, 'memory_save', { topic: 'monarch', base: t.version, edits: [{ old: '$4,250', new: '$4,200' }] })
  assert.match(saved, /^Saved topic monarch \(version [0-9a-f]{12}\)/)
  const now = await readTopic('monarch')
  assert.equal(now.by, 'chat "Monarch budget review"')
  assert.match(now.text, /\$4,200/)
  assert.match(await call(chat, 'memory_save', { topic: 'monarch', base: t.version, text: 'clobber' }), /^Error: Topic monarch changed since/)
  assert.equal((await readTopic('monarch')).text, now.text)
})

test('a run nobody watches saves nothing, topic or profile', async () => {
  const t = await readTopic('monarch')
  assert.match(await call(run, 'memory_save', { topic: 'monarch', base: t.version, text: 'planted' }), /nobody watching does not save memory/)
  assert.match(await call(run, 'memory_save', { topic: 'profile', base: (await readProfile()).version, text: 'planted' }), /nobody watching/)
  assert.equal((await readTopic('monarch')).text, t.text)
  assert.equal((await readProfile()).custom, false)
  assert.equal(asked.length, 0, 'nothing was put to the person')
})

test('changing the profile from a chat asks the person with the new text, and a no saves nothing', async () => {
  const base = (await readProfile()).version
  assert.match(await call(chat, 'memory_save', { topic: 'profile', text: 'x' }), /load it with memory_load first/)
  assert.equal(asked.length, 0)

  answer = 'deny'
  assert.match(await call(chat, 'memory_save', { topic: 'profile', base, text: 'Short answers.\nNo jargon.' }), /said no/)
  assert.equal(asked.length, 1)
  assert.match(asked[0].question, /Change your profile\?/)
  assert.deepEqual(asked[0].card, { kind: 'files', title: 'The new profile', files: ['Short answers.', 'No jargon.'] })
  assert.equal((await readProfile()).custom, false)

  answer = 'allow'
  assert.match(await call(chat, 'memory_save', { topic: 'profile', base, text: 'Short answers.\nNo jargon.' }), /^Saved the profile/)
  assert.equal((await readProfile()).text, 'Short answers.\nNo jargon.')
  assert.equal(await profileForLaunch(), 'Short answers.\nNo jargon.')

  assert.match(await call(chat, 'memory_save', { topic: 'profile', base: (await readProfile()).version, text: 'x'.repeat(PROFILE_MAX + 1) }), /the most is/)
  assert.equal(asked.length, 2, 'a profile over the limit is refused before asking')
  await saveProfile({ reset: true })
})

test('a search finds a topic and says how to load it', async () => {
  await refresh({ force: true })
  const hits = await search('4,200', { kinds: ['memory'] })
  assert.ok(hits.some((h) => h.ref?.file === 'monarch.md'))
  assert.match(await call(chat, 'memory_search', { query: '4,200', kinds: ['memory'] }), /topic monarch, memory_load for all of it/)
})
