/**
 * Fixture trees as path → text, not folders on disk: a CLAUDE.md or `.claude/` checked in under
 * test/ would be picked up by any session that read its way in there.
 */
const doc = (covers) => `---
covers:
  - ${covers}
---

# Area

## Hard rules

## How it works

## Decisions
`

export const CONFIG = {
  version: 1,
  level: 3,
  docs: 'docs',
  modules: 'docs/modules',
  sources: ['server'],
  extensions: ['.mjs'],
  startOfSession: ['CLAUDE.md', 'docs/punchlist.md'],
  budgets: { 'CLAUDE.md': 600, startOfSession: 800, descriptions: 60 },
  splitAt: 500,
  check: 'node run.mjs check',
  waivers: [],
}

/** A tree that passes every rule of L3. */
export const PASSING = {
  'CLAUDE.md': `# Repo

| Area | Doc | Load when |
|------|-----|-----------|
| app | docs/modules/app.md | changing the app |

## Non-negotiables

Each owned elsewhere.

- **One rule.** → docs/modules/app.md
`,
  'docs/punchlist.md': '# Punchlist\n',
  'docs/modules/app.md': doc('server/'),
  'docs/modules/README.md': '# Modules\n',
  'server/app.mjs': 'export default 1\n',
  '.claude/agents/builder.md': '---\nname: builder\ndescription: Builds one issue.\n---\n\nThe role.\n',
  '.claude/skills/ship/SKILL.md': '---\nname: ship\ndescription: >\n  Ships what\n  was built.\n---\n',
  '.github/ISSUE_TEMPLATE/job.md':
    'One job: x\n\n## Inputs\n\nDo NOT load: y\n\n## Steps\n\n## Outputs\n\n## Check\n',
}

export const FACTS = {
  allow: ['Bash(node run.mjs *)'],
  walk: { verdict: 'pass', at: '2026-02-01T00:00:00Z' },
  changedSinceWalk: { map: false, docs: false },
  requiredStatuses: ['outpost/standard'],
}

/** For each rule that can fail, what to change in the passing tree so that it alone does. */
export const BREAKS = {
  map: { tree: { 'CLAUDE.md': '# Repo\n\nProse, no table.\n' } },
  'claude-budget': { config: { budgets: { ...CONFIG.budgets, 'CLAUDE.md': 10 } } },
  'start-budget': { tree: { 'docs/punchlist.md': 'x'.repeat(900) } },
  'descriptions-budget': { config: { budgets: { ...CONFIG.budgets, descriptions: 10 } } },
  'owned-paths': { tree: { 'docs/modules/app.md': doc('server/gone/') } },
  'doc-sections': { tree: { 'docs/modules/app.md': doc('server/').replace('## Decisions', '## History') } },
  names: { tree: { 'docs/modules/app.md': doc('server/') + 'See `gone.md`.\n' } },
  'check-command': { facts: { allow: ['Bash(node other.mjs *)'] } },
  'issue-template': { tree: { '.github/ISSUE_TEMPLATE/job.md': '## Steps\n' } },
  // No verdict fails it: only a repo never walked is held.
  'walk-test': { facts: { walk: null } },
  ruleset: { facts: { requiredStatuses: ['build'] } },
}
