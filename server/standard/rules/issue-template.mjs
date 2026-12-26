/**
 * L3: an issue template carries the contract shape (proposals/agent-lane.md, *The issue
 * contract*), as markdown headings or as an issue form's labels.
 */
const isTemplate = (f) => /^\.github\/(issue_template\/[^/]+\.(md|ya?ml)|issue_template\.md)$/i.test(f) && !/\/config\.ya?ml$/i.test(f)

const HEAD = String.raw`^(?:[ \t]*#{1,6}[ \t]+|[ \t]*label:[ \t]*["']?)`
const part = (name, pattern) => ({ name, re: new RegExp(pattern, 'mi') })
const PARTS = [
  part('One job', `(?:${HEAD}|^[ \\t]*)One job\\b`),
  part('Inputs', `${HEAD}Inputs\\b`),
  part('Do NOT load', `(?:${HEAD}|^[ \\t]*)Do NOT load\\b`),
  part('Steps', `${HEAD}Steps\\b`),
  part('Outputs', `${HEAD}Outputs\\b`),
  part('Check', `${HEAD}Check\\b`),
]

export default {
  id: 'issue-template',
  level: 3,
  async check({ files, read }) {
    const short = []
    for (const file of files.filter(isTemplate)) {
      const text = (await read(file)) ?? ''
      const missing = PARTS.filter((p) => !p.re.test(text)).map((p) => p.name)
      if (!missing.length) return []
      short.push({ path: file, line: null, text: `${file} lacks ${missing.join(', ')}`, bears: isTemplate })
    }
    if (short.length) return short
    return [{ path: '.github/ISSUE_TEMPLATE', line: null, text: 'no issue template carrying the contract shape', bears: isTemplate }]
  },
}
