#!/usr/bin/env node
/**
 * Every workspace moved into a workspace store (docs/modules/workspaces-data.md, *Clones*), for
 * deploy/make-store.sh --migrate, with every session and Outpost stopped:
 *
 *   node tools/store-migrate.mjs --from ~/.outpost/workspaces --to ~/.outpost/workspaces.new
 *
 * Each write dataset's base is made in the store from its source (never from a chat's copy, so
 * a base holds nothing the source did not). Then, per workspace, everything but its write
 * datasets is copied as it is, and each write dataset is cloned from the base and the chat's own
 * copy replayed over the clone with `rsync --delete`: a file the same as the base's is skipped
 * and stays shared, so only what the chat changed takes new space. Copied inside `podman
 * unshare`, since a container leaves files owned by ids only its namespace maps.
 *
 * Nothing in `--from` is changed. Each workspace is checked afterwards with a dry run that must
 * print nothing; any difference fails the move, and make-store.sh then swaps nothing.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function argOf(name) {
  const i = process.argv.indexOf(name)
  return i > 0 ? path.resolve(process.argv[i + 1] || '') : ''
}
const from = argOf('--from')
const to = argOf('--to')
if (!from || !to || from === to) {
  console.error('usage: node tools/store-migrate.mjs --from <workspaces> --to <store>')
  process.exit(2)
}

const { repoById } = await import('../server/workspaces/catalogue.mjs')
const { manifestOf, ensureBase } = await import('../server/workspaces/datasets.mjs')
const { clonedMarker } = await import('../server/workspaces/store.mjs')

const run = async (cmd, args) => (await execFileAsync(cmd, args, { maxBuffer: 64 * 1024 * 1024, timeout: 2 * 60 * 60 * 1000 })).stdout
const unshared = (args) => run('podman', ['unshare', ...args])
const isDir = (p) =>
  fsp.lstat(p).then(
    (s) => s.isDirectory(),
    () => false
  )
const say = (line) => console.log(line)

/** The write datasets a workspace holds a folder for: `[{ recipe, name }]`. */
async function writeDatasetsOf(dir) {
  let m
  try {
    m = JSON.parse(await fsp.readFile(path.join(dir, 'workspace.json'), 'utf8'))
  } catch {
    return []
  }
  const out = []
  for (const entry of (m.repos || []).filter((r) => !r.oneOff)) {
    const recipe = await repoById(entry.id)
    if (!recipe) continue
    const declared = await manifestOf(recipe)
    if (!declared.ok) continue
    for (const ds of declared.datasets.filter((d) => d.access === 'write')) {
      if (await isDir(path.join(dir, 'data', recipe.id, ds.name))) out.push({ recipe, name: ds.name })
    }
  }
  return out
}

const failed = []
let moved = 0
for (const name of (await fsp.readdir(from)).sort()) {
  // Probes and anything else Outpost keeps beside the workspaces, never a workspace.
  if (name.startsWith('.')) continue
  const src = path.join(from, name)
  const dst = path.join(to, name)
  if (!(await isDir(src))) continue
  try {
    const datasets = await writeDatasetsOf(src)
    say(`${name}: copying${datasets.length ? `, ${datasets.map((d) => d.name).join(', ')} cloned` : ''}`)
    const skip = datasets.map((d) => `--exclude=/data/${d.recipe.id}/${d.name}/`)
    await unshared(['rsync', '-aH', '--numeric-ids', ...skip, `${src}/`, `${dst}/`])
    for (const d of datasets) {
      const base = await ensureBase(d.recipe, d.name, to, async (line) => say(`  ${line}`))
      const target = path.join(dst, 'data', d.recipe.id, d.name)
      await run('cp', ['-a', '--reflink=always', base, target])
      await run('chmod', ['-R', 'u+w', target])
      await unshared(['rsync', '-aH', '--numeric-ids', '--delete', `${path.join(src, 'data', d.recipe.id, d.name)}/`, `${target}/`])
      await fsp.writeFile(path.join(dst, 'data', d.recipe.id, clonedMarker(d.name)), JSON.stringify({ at: Date.now(), migrated: true }))
    }
    // Once more over everything, so the folders the clones and markers went into carry their old
    // times again; then the check, a dry run from the old to the new that must have nothing to do.
    const markers = datasets.map((d) => `--exclude=/data/${d.recipe.id}/${clonedMarker(d.name)}`)
    await unshared(['rsync', '-aH', '--numeric-ids', ...markers, `${src}/`, `${dst}/`])
    const diff = (await unshared(['rsync', '-aHn', '--numeric-ids', '-i', '--delete', ...markers, `${src}/`, `${dst}/`])).trim()
    if (diff) throw new Error(`differs after the move:\n${diff.split('\n').slice(0, 20).join('\n')}`)
    moved++
  } catch (err) {
    failed.push(name)
    console.error(`${name}: ${err?.message || err}`)
  }
}

const df = (await run('df', ['-h', to])).trim().split('\n').pop()
say(`\n${moved} moved, ${failed.length} failed. The store: ${df}`)
if (failed.length) {
  console.error(`Not moved: ${failed.join(', ')}`)
  process.exit(1)
}
