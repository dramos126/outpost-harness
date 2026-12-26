// What the search box found in the index (ui.md *Chat list*), drawn under the list: a chat's
// hits were rows of plain text, one per message, with nothing to press — the chat could be
// found but not reached, and one chat that said the words ten times filled the section
// (2026-12-21). Now one entry per chat, matched to the roster: open, archived or gone.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { foundEntries } from '../src/state/threads.js'
import { foundRow } from '../src/ui/shell.js'
import { scrub } from '../server/search/index.mjs'

const SID = '11111111-1111-4111-8111-111111111111'
const chatHit = (sid, snippet = 'about «sourdough»', extra = {}) => ({ kind: 'chat', title: 'I have recently started baking sourdough', snippet, ref: { sessionId: sid, cwd: 'w', file: `${sid}.jsonl` }, ...extra })
const docHit = { kind: 'doc', title: 'outpost/docs/x.md', snippet: '«sourdough» in a doc', ref: { repo: 'r' } }

test('one entry per chat, at its best hit, counting the rest', () => {
  const other = '22222222-2222-4222-8222-222222222222'
  const hits = [chatHit(SID, 'first'), docHit, chatHit(other), chatHit(SID, 'second'), chatHit(SID, 'third')]
  const out = foundEntries(hits, [{ id: SID, title: 'Sourdough timings' }])
  assert.equal(out.length, 3)
  assert.equal(out[0].hit.snippet, 'first')
  assert.equal(out[0].more, 2)
  assert.equal(out[0].state, 'open')
  assert.equal(out[1].hit, docHit)
  assert.equal(out[1].state, '')
  assert.equal(out[2].state, 'gone')
})

test('a chat on the list opens; the row is a button naming it by its list title', () => {
  const [e] = foundEntries([chatHit(SID)], [{ id: SID, title: 'Sourdough timings', preview: 'I have recently…' }])
  const html = foundRow(e)
  assert.match(html, new RegExp(`^<button class="hit open" data-open="${SID}"`))
  assert.match(html, /Sourdough timings/)
  assert.match(html, /<mark>sourdough<\/mark>/)
  assert.doesNotMatch(html, /data-restore/)
})

test('an archived chat says so and offers Restore, and is not itself a button', () => {
  const [e] = foundEntries([chatHit(SID), chatHit(SID)], [{ id: SID, title: 'Sourdough timings', archived: true }])
  assert.equal(e.state, 'archived')
  const html = foundRow(e)
  assert.match(html, /^<div class="hit"/)
  assert.match(html, /Archived/)
  assert.match(html, new RegExp(`data-restore="${SID}"`))
  assert.match(html, /\+1 more in this chat/)
  assert.doesNotMatch(html, /data-open/)
})

test('a chat the roster no longer has says so, with nothing to press', () => {
  const [e] = foundEntries([chatHit(SID)], [])
  const html = foundRow(e)
  assert.match(html, /class="hit gone"/)
  assert.match(html, /No longer on the list/)
  assert.doesNotMatch(html, /data-open|data-restore/)
})

test('a conversation since started fresh from is found on the chat that carries it, the live one first', () => {
  const next = { id: 'live', title: 'Now', earlier: [{ id: SID }] }
  const old = { id: 'old', title: 'Before', archived: true, earlier: [{ id: SID }] }
  const [e] = foundEntries([chatHit(SID)], [old, next])
  assert.equal(e.chat, next)
  assert.equal(e.state, 'open')
  const [a] = foundEntries([chatHit(SID)], [old])
  assert.equal(a.state, 'archived')
})

test('a hit indexed without its file falls back to the session id', () => {
  const [e] = foundEntries([{ kind: 'chat', title: 't', snippet: 's', ref: { sessionId: SID } }], [{ id: SID, title: 'x' }])
  assert.equal(e.state, 'open')
})

test('a secret becomes [redacted], with a name only where the text gave one, never its position', () => {
  const token = `ghp_${'a'.repeat(36)}`
  assert.equal(scrub(`the remote said ${token} was refused`), 'the remote said [redacted] was refused')
  assert.equal(scrub('log in with password=hunter2hunter2 today'), 'log in with password=[redacted] today')
  assert.equal(scrub(`set token=${token} first`), 'set token=[redacted] first')
})
