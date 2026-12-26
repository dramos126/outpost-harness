#!/usr/bin/env node
/**
 * The live check of Outpost's GitHub Apps (integrations-ci.md, *GitHub Apps*): outpost-dev opens
 * a pull request and outpost-reviewer approves it. Nothing in Outpost asks for either identity
 * yet, so a person runs this, on the machine Outpost runs on and as its user: it reads the apps'
 * keys from that store. Give it a branch already pushed, and close the pull request afterwards.
 *
 *   node tools/github-apps-try.mjs <owner/repo> <branch> [base, default main]
 */
import { fileURLToPath } from 'node:url'
import { githubAs } from '../server/github-apps.mjs'
import { githubCreatePull, githubPull, githubPullReview } from '../server/integrations.mjs'

export async function tryApps(repo, head, base = 'main') {
  const url = `https://github.com/${repo}`
  const pr = await githubAs('dev', () => githubCreatePull(url, { head, base, title: 'Outpost: GitHub Apps check', body: 'A check that the two apps can act. Close without merging.' }))
  const { author } = await githubAs('dev', () => githubPull(url, { number: pr.number }))
  const review = await githubAs('reviewer', () => githubPullReview(url, pr.number, { verdict: 'approve', body: 'Outpost: GitHub Apps check.' }))
  return { pullRequest: pr.url, openedBy: author, alreadyOpen: pr.existing, review: review.url, approved: !review.asComment }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [repo, head, base] = process.argv.slice(2)
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '') || !head) {
    console.error('usage: node tools/github-apps-try.mjs <owner/repo> <branch> [base]')
    process.exit(2)
  }
  try {
    console.log(await tryApps(repo, head, base))
    process.exit(0)
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
}
