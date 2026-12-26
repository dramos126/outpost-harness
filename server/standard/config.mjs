/** `.outpost/standard.json`: where it is, and what its absent keys mean. */

export const CONFIG_PATH = '.outpost/standard.json'

const DEFAULTS = {
  docs: 'docs',
  modules: 'docs/modules',
  sources: [],
  extensions: [],
  startOfSession: ['CLAUDE.md'],
  budgets: {},
  splitAt: 15000,
  check: '',
  waivers: [],
  // History docs the names check does not read: they name retired files as they were.
  names: { skip: [] },
}

const bare = (dir) => dir.replace(/\/+$/, '')

/**
 * Throws on a config it cannot take at its word. A version it does not know, or no claimed
 * level, would otherwise check a repo against nothing and say it passed.
 */
export function normalise(config) {
  if (config?.version !== 1) throw new Error(`${CONFIG_PATH}: "version" must be 1`)
  if (![0, 1, 2, 3].includes(config.level)) throw new Error(`${CONFIG_PATH}: "level" must be 0, 1, 2 or 3`)
  const out = { ...DEFAULTS, ...config }
  for (const key of ['sources', 'extensions', 'startOfSession', 'waivers']) {
    if (!Array.isArray(out[key])) throw new Error(`${CONFIG_PATH}: "${key}" must be a list`)
  }
  const names = { ...DEFAULTS.names, ...config.names }
  if (!Array.isArray(names.skip)) throw new Error(`${CONFIG_PATH}: "names.skip" must be a list`)
  return { ...out, docs: bare(out.docs), modules: bare(out.modules), sources: out.sources.map(bare), names }
}

/** The config as the tree holds it, or null when it has none. `read` as `checkRepo` takes it. */
export async function readConfig(read) {
  const text = await read(CONFIG_PATH)
  if (text === null || text === undefined) return null
  try {
    return JSON.parse(text)
  } catch (err) {
    throw new Error(`${CONFIG_PATH} is not JSON: ${err.message}`)
  }
}
