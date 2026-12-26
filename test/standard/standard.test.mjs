import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkRepo, readConfig, RULES, workingTreeReader } from '../../server/standard/index.mjs'
import { BREAKS, CONFIG, FACTS, PASSING } from './fixtures.mjs'

const check = ({ tree = {}, config = {}, facts = FACTS, paths } = {}) => {
  const all = { ...PASSING, ...tree }
  for (const [file, text] of Object.entries(all)) if (text === null) delete all[file]
  return checkRepo('/repo', {
    files: Object.keys(all),
    read: (f) => all[f] ?? null,
    config: config === null ? null : { ...CONFIG, ...config },
    facts,
    paths,
  })
}
const broken = (id, extra = {}) => {
  const b = BREAKS[id]
  return check({ tree: b.tree, config: { ...b.config, ...extra }, facts: { ...FACTS, ...b.facts } })
}
const failing = (out) => out.results.filter((r) => !r.ok).map((r) => r.rule)
const texts = (out, rule) => out.results.find((r) => r.rule === rule).findings.map((f) => f.text)

test('a conforming tree reaches L3 with nothing reported', async () => {
  const out = await check()
  assert.deepEqual(out.results.flatMap((r) => r.findings), [])
  assert.deepEqual([out.level, out.claimed], [3, 3])
  assert.deepEqual(out.results.map((r) => r.rule), RULES.map((r) => r.id))
})

test('every rule that can fail has a fixture that breaks it', () => {
  assert.deepEqual(Object.keys(BREAKS).sort(), RULES.filter((r) => !r.advisory).map((r) => r.id).sort())
})

describe('each rule fails alone, and a waiver covers it', () => {
  for (const rule of RULES.filter((r) => !r.advisory)) {
    test(rule.id, async () => {
      const out = await broken(rule.id)
      assert.deepEqual(failing(out), [rule.id])
      assert.equal(out.level, rule.level - 1)
      for (const f of out.results.find((r) => r.rule === rule.id).findings) assert.deepEqual(Object.keys(f), ['path', 'line', 'text'])

      const waived = await broken(rule.id, { waivers: [{ rule: rule.id, why: 'test' }] })
      const result = waived.results.find((r) => r.rule === rule.id)
      assert.deepEqual([result.ok, result.waived], [false, true])
      assert.equal(waived.level, 3)
    })
  }
})

test('a doc over the split threshold is reported and costs no level, waived or not', async () => {
  const tree = { 'docs/modules/app.md': PASSING['docs/modules/app.md'] + 'x'.repeat(600) }
  const out = await check({ tree })
  assert.match(texts(out, 'doc-size')[0], /over the split threshold of 500/)
  assert.deepEqual([out.level, failing(out)], [3, []])
  const waived = await check({ tree, config: { waivers: [{ rule: 'doc-size', why: 'test' }] } })
  assert.equal(waived.results.find((r) => r.rule === 'doc-size').waived, true)
})

test('no config is level 0 and nothing is checked', async () => {
  assert.deepEqual(await check({ config: null }), { level: 0, claimed: 0, results: [] })
  assert.equal(await readConfig(() => null), null)
})

test('a config it cannot take at its word throws', async () => {
  await assert.rejects(check({ config: { version: 2 } }), /"version" must be 1/)
  await assert.rejects(check({ config: { level: 4 } }), /"level"/)
  await assert.rejects(readConfig(() => '{'), /is not JSON/)
})

test('a rule whose fact was not given is unknown: not ok, and not a pass toward the level', async () => {
  const out = await check({ facts: {} })
  assert.deepEqual(out.results.filter((r) => r.unknown).map((r) => r.rule), ['check-command', 'walk-test', 'ruleset'])
  assert.deepEqual(failing(out), ['check-command', 'walk-test', 'ruleset'])
  assert.equal(out.level, 2)
})

test('ownership: orphan, ambiguous, stale overlay, and also_covers owns nothing', async () => {
  const overlay = '---\nalso_covers:\n  - server/app.mjs\n  - server/no.mjs\n---\n## Hard rules\n## How it works\n## Decisions\n'
  const only = await check({ tree: { 'docs/modules/app.md': overlay } })
  assert.deepEqual(texts(only, 'owned-paths'), [
    'orphan: server/app.mjs has no owning doc',
    "stale: docs/modules/app.md declares 'server/no.mjs' which matches nothing tracked",
  ])
  const two = await check({ tree: { 'docs/modules/more.md': PASSING['docs/modules/app.md'] } })
  assert.deepEqual(texts(two, 'owned-paths'), ['ambiguous: server/app.mjs is claimed by docs/modules/app.md and docs/modules/more.md'])
})

test('map: a non-negotiable that wraps or names no doc, and tables in fences do not count', async () => {
  const wrapped = PASSING['CLAUDE.md'] + '- A rule that runs on\n  to a second line, app.md\n- A rule with no owner\n'
  assert.deepEqual(texts(await check({ tree: { 'CLAUDE.md': wrapped } }), 'map'), [
    'non-negotiable is more than one line: A rule that runs on',
    'non-negotiable names no owning doc: A rule with no owner',
  ])
  const fenced = PASSING['CLAUDE.md'].replace('| Area', '```\n| Area').replace('## Non', '```\n\n## Non')
  assert.match(texts(await check({ tree: { 'CLAUDE.md': fenced } }), 'map')[0], /no routing table/)
})

test('names: a link must resolve, a bare name must exist, and fences and skipped docs are exempt', async () => {
  const tree = {
    'docs/modules/app.md': PASSING['docs/modules/app.md'] + [
      'See [the server](../../server/app.mjs) and [a folder](../../server/) and [a bare](app.md).',
      'See [gone](../gone.md) and [out](../../../x.md).',
      'Named `app.md` and `missing.md`, and not in a fence:',
      '```',
      'missing.md',
      '```',
      'A URL https://example.com/x.md is not a name.',
    ].join('\n') + '\n',
    'docs/history.md': 'Old: gone.md and [x](nowhere.md)\n',
  }
  const out = await check({ tree, config: { names: { skip: ['docs/history.md'] } } })
  const found = out.results.find((r) => r.rule === 'names').findings
  assert.deepEqual(found.map((f) => f.path), ['docs/modules/app.md', 'docs/modules/app.md', 'docs/modules/app.md'])
  assert.deepEqual(found.map((f) => f.line), [...found.map((f) => f.line)].sort((a, b) => a - b))
  assert.match(found[0].text, /link to \.\.\/gone\.md names no file/)
  assert.match(found[1].text, /leaves the repo/)
  assert.match(found[2].text, /missing\.md names no file/)
  // Without the skip, the retired history doc is read too.
  const unskipped = await check({ tree })
  assert.equal(unskipped.results.find((r) => r.rule === 'names').findings.length, 5)
})

test('a budget nobody recorded is a fault', async () => {
  const out = await check({ config: { budgets: {} } })
  assert.deepEqual(failing(out), ['claude-budget', 'start-budget', 'descriptions-budget'])
  assert.match(texts(out, 'claude-budget')[0], /no budget recorded/)
})

test('the allow list is read as Claude Code reads it', async () => {
  const ok = async (rule, command = CONFIG.check) =>
    !failing(await check({ config: { check: command }, facts: { ...FACTS, allow: [rule] } })).includes('check-command')
  for (const rule of ['Bash', 'Bash(node run.mjs check)', 'Bash(node run.mjs:*)', 'Bash(node *)', 'Bash(node run.mjs check *)']) {
    assert.equal(await ok(rule), true, rule)
  }
  for (const rule of ['Bash(node)', 'Bash(node run *)', 'Read(node run.mjs check)']) assert.equal(await ok(rule), false, rule)
  assert.equal(await ok('Bash(node *)', 'node a.mjs && rm x'), false)
})

test('paths narrows the findings to what bears on them, not the level', async () => {
  const tree = { 'server/new.mjs': '', 'docs/modules/app.md': PASSING['docs/modules/app.md'].replace('server/', 'server/app.mjs') }
  assert.deepEqual(failing(await check({ tree, paths: ['server/new.mjs'] })), ['owned-paths'])
  assert.deepEqual(failing(await check({ tree, paths: ['./docs/modules/app.md'] })), ['owned-paths'])
  const elsewhere = await check({ tree, paths: ['/repo/server/app.mjs'] })
  assert.deepEqual([failing(elsewhere), elsewhere.level], [[], 1])
  // A deletion that stales a pattern is named by the file that is gone.
  const gone = await check({ tree: { 'server/app.mjs': null }, paths: ['server/app.mjs'] })
  assert.deepEqual(failing(gone), ['owned-paths'])
})

describe('over a working tree', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'standard-'))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'standard-outside-'))
  after(() => [root, outside].forEach((d) => fs.rmSync(d, { recursive: true, force: true })))
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), text)
  }
  const git = (...a) => execFileSync('git', a, { cwd: root, stdio: 'ignore' })

  test('a link out of the tree reads as absent', () => {
    fs.writeFileSync(path.join(outside, 'secret'), 'no')
    fs.symlinkSync(path.join(outside, 'secret'), path.join(root, 'out'))
    assert.equal(workingTreeReader(root)('out'), null)
    assert.equal(workingTreeReader(root)('absent'), null)
  })

  const script = fileURLToPath(new URL('../../scripts/check-standard.mjs', import.meta.url))
  test('the script exits 1 only under --strict', () => {
    const run = (...a) => spawnSync(process.execPath, [script, '--root', root, ...a], { encoding: 'utf8' })
    git('init', '-q')
    assert.match(run('--strict').stdout, /level 0, nothing checked/)

    for (const [file, text] of Object.entries(PASSING)) write(file, text)
    write('.outpost/standard.json', JSON.stringify({ ...CONFIG, level: 2 }))
    git('add', '.')
    const clean = run('--strict')
    assert.equal(clean.status, 0, clean.stdout)
    assert.match(clean.stdout, /level 2, claims 2/)
    const unseen = /\n  Not checked from here: check-command, walk-test, ruleset\. Outpost's scan checks them\.\n/
    assert.match(clean.stdout, unseen)

    // Claiming what only Outpost can confirm is no failure, and does not read as one.
    write('.outpost/standard.json', JSON.stringify({ ...CONFIG, level: 3 }))
    const claims3 = run('--strict')
    assert.equal(claims3.status, 0, claims3.stdout)
    assert.match(claims3.stdout, /^check-standard: claims level 3, and every rule for it that can be checked from here passes\n/)
    assert.match(claims3.stdout, unseen)
    write('.outpost/standard.json', JSON.stringify({ ...CONFIG, level: 2 }))

    write('server/orphan/x.mjs', '')
    write('docs/modules/app.md', PASSING['docs/modules/app.md'].replace('server/', 'server/app.mjs'))
    git('add', '.')
    assert.equal(run('--strict').status, 1)
    assert.match(run('--strict').stdout, /FAIL +owned-paths: orphan: server\/orphan\/x\.mjs/)
    assert.equal(run('--strict', '--paths', 'server/app.mjs').status, 0)
    assert.equal(run().status, 0)

    write('.outpost/standard.json', '{')
    assert.equal(run('--strict').status, 1)
    assert.equal(run().status, 0)
    assert.equal(run('--nonsense').status, 0)
  })
})
