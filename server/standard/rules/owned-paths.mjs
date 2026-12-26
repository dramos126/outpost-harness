/**
 * L2: every tracked source path has exactly one owning module doc, and every declared pattern
 * still matches something. `also_covers:` is checked for staleness and never counts as an owner.
 */
import { frontmatter, matcher, moduleDocs, sourceTest } from '../lib.mjs'

export default {
  id: 'owned-paths',
  level: 2,
  async check({ files, read, config }) {
    const docs = moduleDocs(files, config)
    const isDoc = (p) => moduleDocs([p], config).length > 0
    if (!docs.length) return [{ path: config.modules, line: null, text: `no docs under ${config.modules}`, bears: isDoc }]

    const owners = [] // { doc, pattern, match }
    const overlays = []
    for (const doc of docs) {
      const fm = frontmatter((await read(doc)) ?? '')
      for (const p of fm.covers) owners.push({ doc, pattern: p, match: matcher(p) })
      for (const p of fm.also) overlays.push({ doc, pattern: p, match: matcher(p) })
    }

    const sources = files.filter(sourceTest(config))
    const findings = []
    const fail = (file, text, bears) => findings.push({ path: file, line: null, text, bears })

    for (const f of sources) {
      const hits = owners.filter((o) => o.match(f)).map((o) => o.doc)
      const unique = [...new Set(hits)]
      // An edit to any module doc can orphan a file, so it bears on every orphan.
      if (unique.length === 0) fail(f, `orphan: ${f} has no owning doc`, isDoc)
      else if (unique.length > 1) fail(f, `ambiguous: ${f} is claimed by ${unique.join(' and ')}`, (p) => unique.includes(p))
    }

    for (const o of [...owners, ...overlays]) {
      // `bears` takes the pattern's own matches: the deletion that staled it is not in `files`.
      if (!sources.some(o.match)) fail(o.doc, `stale: ${o.doc} declares '${o.pattern}' which matches nothing tracked`, o.match)
    }
    return findings
  },
}
