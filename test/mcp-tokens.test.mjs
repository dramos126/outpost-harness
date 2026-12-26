// The per-workspace MCP tokens on disk (docs/modules/integrations.md): chats made and deleted at once.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-mcp-tokens-'))
process.env.HOME = tmp
process.env.OUTPOST_DATA = path.join(tmp, 'data')
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const { mintMcpToken, revokeMcpTokens } = await import('../server/mcp/index.mjs')

test('tokens minted and revoked at the same moment all save, and the file has what stands', async () => {
  const ids = Array.from({ length: 20 }, (_, i) => `w${i}`)
  // The first ones read the file at once too.
  const minted = await Promise.all(ids.map((id) => mintMcpToken(id, ['work'])))
  await Promise.all(ids.flatMap((id, i) => (i % 2 ? [revokeMcpTokens(id)] : [mintMcpToken(`more${i}`, ['work'])])))
  const { tokens } = JSON.parse(fs.readFileSync(path.join(process.env.OUTPOST_DATA, 'mcp-tokens.json'), 'utf8'))
  assert.deepEqual(minted.map((t) => tokens[t]?.workspaceId), ids.map((id, i) => (i % 2 ? undefined : id)))
  assert.equal(Object.keys(tokens).length, 20)
})
