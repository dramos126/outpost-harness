#!/usr/bin/env node
/**
 * The whole check, by a name that outlives a yarn upgrade: `node scripts/check.mjs`.
 *
 * The command is written in `.outpost/standard.json` and in the repo's allow list, which is kept
 * outside the repo. Named by the vendored file, `yarn-<version>.cjs`, both broke at an upgrade.
 * So yarn is found where `.yarnrc.yml` says it is, which `yarn set version --yarn-path` rewrites.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const yarn = /^yarnPath:\s*["']?([^"'\s]+)/m.exec(fs.readFileSync(path.join(root, '.yarnrc.yml'), 'utf8'))?.[1]
if (!yarn) throw new Error('.yarnrc.yml names no yarnPath, so there is no vendored yarn to run')

const { status, error } = spawnSync(process.execPath, [path.join(root, yarn), 'check'], { cwd: root, stdio: 'inherit' })
if (error) throw error
// Null when a signal ended it, which is no pass.
process.exitCode = status ?? 1
