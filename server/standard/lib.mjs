/**
 * What more than one caller needs: the frontmatter subset, the patterns, which files are docs
 * and which are source.
 */
import path from 'node:path'

/**
 * `covers:` and `also_covers:` out of a doc's frontmatter. A deliberately small YAML subset:
 * two list keys, `- item` entries. Anything else in the frontmatter is ignored.
 */
export function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---/.exec(text)
  if (!m) return { covers: [], also: [] }
  const out = { covers: [], also: [] }
  let current = null
  for (const raw of m[1].split('\n')) {
    const line = raw.trimEnd()
    if (/^covers:\s*$/.test(line)) current = 'covers'
    else if (/^also_covers:\s*$/.test(line)) current = 'also'
    else if (/^\s+-\s+/.test(line) && current) out[current].push(line.replace(/^\s+-\s+/, '').trim())
    else if (/^\S/.test(line)) current = null
  }
  return out
}

/** A pattern is a directory (trailing slash), an exact file, or a glob with `*` / `**`. */
export function matcher(pattern) {
  if (pattern.endsWith('/')) return (f) => f.startsWith(pattern)
  if (!pattern.includes('*')) return (f) => f === pattern
  const re = new RegExp(
    '^' +
      pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*\//g, '(?:.*/)?')
        .replace(/\*\*/g, '.*')
        .replace(/\*/g, '[^/]*') +
      '$'
  )
  return (f) => re.test(f)
}

/** The module docs among `files`: every `.md` under the config's `modules` folder but a README. */
export const moduleDocs = (files, config) =>
  files.filter((f) => f.startsWith(config.modules + '/') && f.endsWith('.md') && f.split('/').pop() !== 'README.md')

/** Whether a path is source, so must be owned: under a `sources` folder, with a listed extension. */
export function sourceTest(config) {
  const extensions = new Set(config.extensions)
  return (f) => config.sources.some((d) => f.startsWith(d + '/')) && extensions.has(path.posix.extname(f)) && !f.endsWith('README.md')
}

export const bytes = (text) => Buffer.byteLength(text ?? '')

/** The lines of a markdown text with what is inside code fences blanked, so numbers still match. */
export function proseLines(text) {
  let fence = null
  return text.split('\n').map((line) => {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1]
    if (mark && (!fence || fence === mark)) {
      fence = fence ? null : mark
      return ''
    }
    return fence ? '' : line
  })
}

/**
 * One budget, held. A budget nobody recorded is a fault like one overrun: otherwise leaving the
 * number out of the config is how a repo passes.
 */
export function budgetFaults(name, size, budget) {
  if (budget === undefined) return [`${name}: ${size} bytes and no budget recorded — add one to .outpost/standard.json`]
  if (size > budget) return [`${name}: ${size} bytes, over its budget of ${budget} by ${size - budget}`]
  return []
}
