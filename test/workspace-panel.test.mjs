// The Workspace section draws a chat's `workspace.json`, which the chat can write
// (docs/modules/ui-details.md): no field of it is markup.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { WorkspacePanel } from '../src/ui/workspace.js'

const had = globalThis.location
globalThis.location = { hostname: '127.0.0.1' }
after(() => (globalThis.location = had))

/** The section's markup for `ws`, painted into just enough of an element to hold it. */
function paint(ws) {
  const body = { innerHTML: '' }
  const panel = new WorkspacePanel({ innerHTML: '', addEventListener() {}, querySelector: () => body, querySelectorAll: () => [] }, {})
  panel.ws = ws
  panel.logOpen = true
  panel.paint()
  return body.innerHTML
}

const repo = { id: 'web', name: 'web', base: 'main', branch: 'outpost/x', work: 'x', git: { exists: true, clean: true, changed: 0, ahead: 1, behind: 0, pushed: false } }
const port = { repo: 'web', repoName: 'web', label: 'App', internal: 3000, host: 20001 }
const chat = { id: 'ab12cd34', name: 'A chat', status: 'ready', repos: [{ ...repo, pr: { number: 12, url: 'https://github.com/o/r/pull/12' } }], container: { image: 'i', ports: [port] } }

test('a pull request and a port are links with their numbers', () => {
  const html = paint(chat)
  assert.ok(html.includes('PR <a href="https://github.com/o/r/pull/12" target="_blank" rel="noopener">#12</a>'))
  assert.ok(html.includes('3000 → <a href="http://127.0.0.1:20001" target="_blank" rel="noopener">127.0.0.1:20001</a>'))
})

test('an address that is not a web one is no link', () => {
  for (const url of ['javascript:void(0)', 'data:text/html,x', '/x', undefined]) {
    const html = paint({ ...chat, container: null, repos: [{ ...repo, pr: { number: 12, url } }] })
    assert.ok(html.includes('PR #12<') && !html.includes('<a '), String(url))
  }
})

test('markup in any field of the manifest is never drawn as markup', () => {
  const evil = `1"'><i class=evil>`
  // Every leaf at once would hide one state behind another, so each field is spoiled alone, in
  // each state the section draws.
  const full = {
    ...chat,
    model: 'opus',
    permissionMode: 'default',
    prompt: 'p',
    promptError: 'e',
    tools: ['github'],
    step: 's',
    error: 'e',
    startFailure: null,
    repos: [{ ...chat.repos[0], landedAt: 1, finish: 'push', data: [{ kind: 'copy', env: 'prod', to: 'data/x', bytes: 5, at: 1 }] }],
    container: { image: 'i', why: 'w', ports: [port, { ...port, repo: 'api', repoName: 'api', clash: true }] },
  }
  const spoil = (value, at = []) =>
    value && typeof value === 'object'
      ? Object.keys(value).flatMap((k) => spoil(value[k], [...at, k]))
      : [at]
  let drawn = 0
  for (const at of spoil(full)) {
    // The git status is the server's, read afresh for each roster; `status` picks the state.
    if (at.includes('git') || at[0] === 'status') continue
    for (const status of ['ready', 'preparing', 'failed']) {
      const ws = structuredClone({ ...full, status })
      const last = at.at(-1)
      at.slice(0, -1).reduce((o, k) => o[k], ws)[last] = evil
      const html = paint(ws)
      assert.ok(!html.includes('<i class=evil'), `${at.join('.')}, ${status}`)
      if (html.includes('&lt;i class=evil')) drawn++
    }
  }
  assert.ok(drawn > 20, 'the fields were drawn, escaped')
})
