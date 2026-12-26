// Asides (docs/modules/launchers.md *Asides*): a question asked of a working session beside its
// turn, by the CLI's `side_question`, kept per session and handed to it with the person's next
// message. The shapes below are the CLI's own, recorded by probes against 2.1.322 (2026-12-22).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-asides-'))
process.env.OUTPOST_DATA = path.join(tmp, 'data')
process.env.OUTPOST_SESSIONS = path.join(tmp, 'sessions')
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })

const SID = '11111111-2222-4333-8444-555555555555'
const unit = (id) => path.join(process.env.OUTPOST_SESSIONS, id)
for (const id of ['u1', 'u2']) fs.mkdirSync(unit(id), { recursive: true })
// Two units of one session, as a restart leaves it; `model` set so nothing reads a stream for it.
fs.writeFileSync(
  path.join(process.env.OUTPOST_DATA, 'structured.json'),
  JSON.stringify({
    version: 1,
    sessions: {
      u1: { id: 'u1', dir: unit('u1'), unit: 'outpost-session-asides-test-u1', workspaceId: 'w1', sessionId: SID, model: 'opus', startedAt: 1 },
      u2: { id: 'u2', dir: unit('u2'), unit: 'outpost-session-asides-test-u2', workspaceId: 'w1', sessionId: SID, model: 'opus', startedAt: 2 },
    },
  })
)
const line = (id, e) => fs.appendFileSync(path.join(unit(id), 'asides.jsonl'), JSON.stringify(e) + '\n')
const now = new Date().toISOString()
const longAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
line('u1', { id: 'a1', ts: longAgo, q: 'What is still not ready?' })
line('u1', { id: 'a1', a: 'The phase 3 builder.' })
line('u1', { id: 'a1', told: true })
line('u1', { id: 'a2', ts: longAgo, q: 'Lost one' })
line('u2', { id: 'a3', ts: now, q: 'How long left?' })
line('u2', { id: 'a3', a: 'About five minutes.' })
line('u2', { id: 'a4', ts: now, q: 'Still asking' })
line('u2', { id: 'a5', ts: now, q: 'Broke' })
line('u2', { id: 'a5', err: 'The session ended before it answered' })

const { asideLead, askAside, heldAsides, listAsides, markTold } = await import('../server/launchers/asides.mjs')
const { MID_TURN_LEAD, midTurnLead, sideAnswer } = await import('../server/launchers/structured.mjs')
const { recordHookEvent } = await import('../server/state/hooks.mjs')

test('a session’s asides are folded by id across its units, oldest first', async () => {
  const list = await listAsides(SID)
  assert.deepEqual(
    list.map((a) => [a.id, a.answer, a.error, a.told, a.pending]),
    [
      ['a1', 'The phase 3 builder.', '', true, false],
      // Asked an hour ago and never answered: Outpost restarted while it waited.
      ['a2', '', 'No answer came back', false, false],
      ['a3', 'About five minutes.', '', false, false],
      ['a4', '', '', false, true],
      ['a5', '', 'The session ended before it answered', false, false],
    ]
  )
  assert.deepEqual(await listAsides(''), [])
})

test('only answered asides not yet handed over ride with the next message, and once', async () => {
  const held = await heldAsides(SID)
  assert.deepEqual(held.map((a) => a.id), ['a3'])
  const lead = asideLead(held)
  assert.match(lead, /^<system-reminder>Outpost sent this, not the person: /)
  assert.match(lead, /Asked: How long left\?\nAnswered: About five minutes\./)
  assert.match(lead, /<\/system-reminder>$/)
  assert.equal(asideLead([]), '')
  await markTold(SID, ['a3'])
  assert.deepEqual(await heldAsides(SID), [])
  // Marked on the newest unit, which is where the next restart reads from too.
  assert.match(fs.readFileSync(path.join(unit('u2'), 'asides.jsonl'), 'utf8'), /"id":"a3","told":true/)
})

test('a long answer is cut in the lead, and several are said as several', () => {
  const lead = asideLead([
    { question: 'one?', answer: 'x'.repeat(4000) },
    { question: 'two?', answer: 'short' },
  ])
  assert.match(lead, /asked these aside/)
  assert.ok(lead.length < 4000, 'the 4000-character answer was cut')
  assert.match(lead, /x…\n\nAsked: two\?/)
})

test('an aside is refused for a session that is not running, empty, or too long, and nothing is kept', async () => {
  const before = fs.readFileSync(path.join(unit('u2'), 'asides.jsonl'), 'utf8')
  const asleep = await askAside(SID, 'Are you there?')
  assert.equal(asleep.ok, false)
  assert.equal(asleep.refused, true)
  assert.match(asleep.error, /asleep/)
  assert.equal((await askAside(SID, '   ')).ok, false)
  assert.match((await askAside(SID, 'x'.repeat(2001))).error, /at most 2000 characters/)
  assert.match((await askAside('not-a-session', 'hi')).error, /not a session Outpost started/)
  assert.equal(fs.readFileSync(path.join(unit('u2'), 'asides.jsonl'), 'utf8'), before)
})

test('the answer is read off the stream by its request id, as the CLI writes it', () => {
  const ok = '{"type":"control_response","response":{"subtype":"success","request_id":"abc123","response":{"response":"I\'m waiting on the 45-second loop.","synthetic":false}}}'
  assert.deepEqual(sideAnswer(ok, 'abc123'), { ok: true, answer: "I'm waiting on the 45-second loop." })
  assert.equal(sideAnswer(ok, 'zzz999'), null, 'another request’s answer')
  assert.equal(sideAnswer('{"type":"system","subtype":"control_request_progress","request_id":"abc123","status":"started"}', 'abc123'), null)
  assert.equal(sideAnswer('{"type":"stream_event","event":{"type":"content_block_delta"}}', 'abc123'), null)
  const busy = '{"type":"control_response","response":{"subtype":"error","request_id":"abc123","error":"the session already runs as many side questions as it may"}}'
  assert.deepEqual(sideAnswer(busy, 'abc123'), { ok: false, error: 'the session already runs as many side questions as it may' })
  const synthetic = '{"type":"control_response","response":{"subtype":"success","request_id":"abc123","response":{"response":"(No answer available for this side question.)","synthetic":true}}}'
  assert.equal(sideAnswer(synthetic, 'abc123').ok, false)
})

// A message sent mid-turn (launchers.md): the CLI hands it over inside the turn, where a session
// read it and carried on without a word, so it goes with a line asking for a reply — only then.
test('a message sent while the turn runs asks for a reply; any other does not', () => {
  assert.equal(midTurnLead({ status: 'running' }), MID_TURN_LEAD)
  assert.match(MID_TURN_LEAD, /^<system-reminder>Outpost sent this, not the person: .*Reply to it in a line or two before your next tool call/)
  // A `Stop` held for agents still out: the turn is over, and the message starts the next one.
  assert.equal(midTurnLead({ status: 'running', pendingStop: true }), '')
  for (const status of ['done', 'idle', 'waiting', 'stalled', 'ended']) assert.equal(midTurnLead({ status }), '')
  assert.equal(midTurnLead(undefined), '')
})

// The one hook a side question fires: a `SubagentStop` when it is answered, with no
// `SubagentStart` before it and an agent id nothing recorded. It must leave a working chat working
// and its agents as they were.
test('a side question’s SubagentStop leaves the status and the agents alone', async () => {
  const id = 'aside-hook-0001'
  const ev = (extra) => recordHookEvent({ session_id: id, cwd: '/tmp', ...extra })
  await ev({ hook_event_name: 'UserPromptSubmit', prompt: 'build it' })
  await ev({ hook_event_name: 'SubagentStart', agent_id: 'builder1', agent_type: 'general-purpose' })
  const before = await ev({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'make' } })
  assert.equal(before.status, 'running')
  const after = await ev({ hook_event_name: 'SubagentStop', agent_id: 'a0000111122223333', agent_type: '', last_assistant_message: 'The main agent is waiting on make.' })
  assert.equal(after.status, 'running')
  assert.deepEqual(after.subagents.map((a) => a.id), ['builder1'])
})
