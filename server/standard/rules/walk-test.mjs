/**
 * L3: the walk test's last verdict (routines.md, *The walk test*). Neither fact is a file:
 * `facts.walk` is `{ verdict, at }`, or null when none has given one, and `facts.changedSinceWalk` is
 * `{ map, docs }`, whether CLAUDE.md and the docs folder have changed since the version walked.
 * No verdict fails the repo: a walk picks different tasks each time, so its verdict moves with the
 * docs unchanged, and a fail that blocked would call for the owner more often than the lane saves.
 * A fail warns, as does a verdict about an older map; only a repo with no verdict is held down.
 */
export default {
  id: 'walk-test',
  level: 3,
  async check({ facts }) {
    const at = (text) => [{ path: 'CLAUDE.md', line: null, text }]
    if (facts.walk === undefined) return { unknown: "the walk test's last verdict was not given" }
    if (!facts.walk) return { unknown: 'the walk test has given no verdict' }
    const changed = facts.changedSinceWalk
    if (!changed) return { unknown: 'what changed since the walk test was not given' }
    if (facts.walk.verdict === 'pass') return changed.map ? { warn: at('stale: CLAUDE.md changed since the walk test passed') } : []
    if (changed.map || changed.docs) return { warn: at(`stale: the walk test failed, and ${changed.map ? 'CLAUDE.md' : 'the docs'} changed since`) }
    return { warn: at(`the walk test's last verdict is ${facts.walk.verdict}`) }
  },
}
