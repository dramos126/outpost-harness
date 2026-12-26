/**
 * L2: no doc names a file that does not exist (the *names check*). Two forms are read: a
 * relative markdown link must resolve to a tracked file or folder, and a bare `word.md` outside a
 * code fence must name a file under the docs folder or at the repo root. Path-qualified names in
 * plain prose are not read: only links carry paths. History is excused by path (`names.skip`),
 * never by guess.
 */
import path from 'node:path'
import { proseLines } from '../lib.mjs'

// `[text](target)` and `[text](target "title")`; the target is the group.
const LINK = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
// A bare name: starts with a word character, so `<doc>-history.md` is a pattern and not a name;
// and is not part of a path, a URL or a longer word.
const BARE = /(?<![\w./-])(\w[\w-]*\.md)(?![\w/-])/g

const isScheme = (t) => /^[a-z][a-z0-9+.-]*:/i.test(t)

/** Every folder above a tracked path, so a link to a folder that holds files resolves. */
function folders(files) {
  const out = new Set()
  for (const f of files) {
    for (let d = path.posix.dirname(f); d !== '.' && !out.has(d); d = path.posix.dirname(d)) out.add(d)
  }
  return out
}

export default {
  id: 'names',
  level: 2,
  async check({ files, read, config }) {
    const skip = new Set(config.names.skip)
    const docs = files.filter(
      (f) => !skip.has(f) && ((f.startsWith(config.docs + '/') && f.endsWith('.md')) || f === 'CLAUDE.md')
    )
    // A bare name is checked against the docs folder and the repo root, not the whole tree.
    const named = new Set(files.filter((f) => f.startsWith(config.docs + '/') || !f.includes('/')).map((f) => path.posix.basename(f)))
    const tracked = new Set(files)
    const dirs = folders(files)

    const findings = []
    for (const doc of docs) {
      const text = await read(doc)
      if (text === null) continue
      proseLines(text).forEach((line, i) => {
        const at = (msg, bears) => findings.push({ path: doc, line: i + 1, text: msg, ...(bears && { bears }) })
        for (const [, raw] of line.matchAll(LINK)) {
          if (!raw || isScheme(raw) || raw.startsWith('#')) continue
          const target = raw.replace(/[#?].*$/, '')
          const base = target.startsWith('/') ? '.' : path.posix.dirname(doc)
          const joined = path.posix.normalize(path.posix.join(base, target)).replace(/\/+$/, '')
          // A fix can be the file's coming to exist, so the finding bears on that path.
          const bears = (p) => p === joined || p.startsWith(joined + '/')
          if (joined === '..' || joined.startsWith('../')) at(`${doc}: link to ${raw} leaves the repo`)
          else if (!tracked.has(joined) && !dirs.has(joined)) at(`${doc}: link to ${raw} names no file`, bears)
        }
        // A name inside a link target is the link's, checked above, not a second bare name.
        const prose = line.replace(LINK, (m) => m.replace(/\]\([^)\s]+/, (s) => '](' + ' '.repeat(s.length - 2)))
        for (const [, token] of prose.matchAll(BARE)) {
          if (!named.has(token)) at(`${doc}: ${token} names no file under ${config.docs} or the repo root`, (p) => path.posix.basename(p) === token)
        }
      })
    }
    return findings
  },
}
