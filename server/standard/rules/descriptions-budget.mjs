/**
 * L1: the agent and skill descriptions in `.claude/`, listed in every request, are within their
 * byte budget.
 */
import { budgetFaults, bytes } from '../lib.mjs'

const described = (f) => /^\.claude\/agents\/.+\.md$/.test(f) || /^\.claude\/skills\/.+\/SKILL\.md$/.test(f)

/**
 * One scalar key of the frontmatter, with the indented lines it runs onto. Its own few lines
 * rather than a widening of `frontmatter`, which stays the two list keys it is.
 */
function description(text) {
  const head = /^---\n([\s\S]*?)\n---/.exec(text ?? '')?.[1]
  const lines = head?.split('\n') ?? []
  const i = lines.findIndex((l) => l.startsWith('description:'))
  if (i < 0) return ''
  const value = [lines[i].slice('description:'.length).trim().replace(/^[|>][+-]?$/, '')]
  for (let j = i + 1; j < lines.length && /^\s+\S/.test(lines[j]); j++) value.push(lines[j].trim())
  return value.filter(Boolean).join(' ').replace(/^(["'])(.*)\1$/, '$2')
}

export default {
  id: 'descriptions-budget',
  level: 1,
  async check({ files, read, config }) {
    let size = 0
    for (const file of files.filter(described)) size += bytes(description(await read(file)))
    if (!size) return []
    return budgetFaults('agent and skill descriptions', size, config.budgets.descriptions).map((text) => ({
      path: '.claude',
      line: null,
      text,
      bears: described,
    }))
  },
}
