/** L2: a module doc over the split threshold is reported. Advisory: it never costs a level. */
import { bytes, moduleDocs } from '../lib.mjs'

export default {
  id: 'doc-size',
  level: 2,
  advisory: true,
  async check({ files, read, config }) {
    const findings = []
    for (const doc of moduleDocs(files, config)) {
      const size = bytes(await read(doc))
      if (size > config.splitAt) {
        findings.push({ path: doc, line: null, text: `${doc}: ${size} bytes, over the split threshold of ${config.splitAt}` })
      }
    }
    return findings
  },
}
