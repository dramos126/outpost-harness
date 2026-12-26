// The one conditional request the look makes (lane.md, *The look*). GitHub is a stubbed fetch;
// settings and the token are real, in a temp folder.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-ghc-'))
for (const k of ['DATA', 'CONFIG', 'WORKSPACES', 'MIRRORS', 'SECRETS', 'SESSIONS']) process.env[`OUTPOST_${k}`] = path.join(tmp, k.toLowerCase())
fs.mkdirSync(process.env.OUTPOST_DATA, { recursive: true })
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const { githubChanges, saveIntegration } = await import('../server/integrations.mjs')
await saveIntegration('github', { token: 'tok' })

const calls = []
let answer
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), method: init.method, match: init.headers['If-None-Match'] })
  return answer()
}

test('the list is asked with the last ETag, and a 304 is nothing changed', async () => {
  answer = () => new Response('[]', { headers: { etag: 'W/"one"' } })
  assert.deepEqual(await githubChanges('https://github.com/o/r.git'), { unchanged: false, etag: 'W/"one"' })
  assert.deepEqual(calls[0], { url: 'https://api.github.com/repos/o/r/issues?state=all&sort=updated&direction=desc&per_page=100', method: 'GET', match: undefined })

  answer = () => new Response(null, { status: 304 })
  assert.deepEqual(await githubChanges('https://github.com/o/r.git', 'W/"one"'), { unchanged: true, etag: 'W/"one"' })
  assert.equal(calls[1].match, 'W/"one"')
})

test('a refusal is thrown with its status, never read as unchanged', async () => {
  answer = () => new Response(JSON.stringify({ message: 'API rate limit exceeded' }), { status: 403 })
  await assert.rejects(githubChanges('https://github.com/o/r.git', 'W/"one"'), { status: 403, message: /rate limit/ })
})
