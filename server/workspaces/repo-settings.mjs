/**
 * What the `repo_settings` tool answers: a repo's entry in Settings › Repos, as a chat may read it.
 *
 * A row per catalogue field, so that "not set" reads differently from "no such setting", and a
 * field added to `normalise` with no row is named rather than lost. An answer is read back on
 * every later request of its chat and may be copied into anything the chat writes, so no
 * Environment value is in it, and no command or sentence that could hold one: `scrub` knows token
 * shapes, not `https://user:pass@host` or `NPM_TOKEN=x yarn` (integrations.md, *Repo settings*).
 *
 * Pure: what a blank field falls back to is resolved by the caller (workspaces/index.mjs
 * `repoSettings`), with the code that acts on it, and handed in as `use`.
 */
import { MACHINE_ACCESS } from '../integrations.mjs'
import { scrub } from '../search/index.mjs'
import { RECIPE_DEFAULTS, envSecretName, unmovedWhy } from './catalogue.mjs'

const AT_RESTART = 'reaches an open chat at its session’s restart'
const NEW_CHAT = 'reaches a new chat'

const text = (v) => scrub(String(v))
const some = (items, none = 'none') => (items?.length ? items.map(text).join(', ') : none)
const onOff = (v) => (v ? 'on' : 'off')
const counted = (items) => (items?.length ? `${items.length} ${items.length === 1 ? 'entry' : 'entries'} (text not shown)` : 'none')
const asSaved = (v) => `${onOff(v)} (as saved; other settings also decide whether a merge happens)`
/** One line each under the field's name. */
const lines = (items) => (items.length ? items.map((i) => `\n  - ${i}`).join('') : 'none')
/** A field's saved value, or the one in use marked as the default. */
const orDefault = (saved, used) => (saved ? text(saved) : `${text(used)} (default)`)

/**
 * A clone address without its userinfo, query and fragment. Cut at the last `@`, so a password
 * holding `@` or `/` goes whole; an `@` after a `?` or `#` could be either, so nothing is shown.
 */
function cleanUrl(url) {
  const [, scheme = '', rest] = /^([a-z][a-z0-9+.-]*:\/\/)?([\s\S]*)$/i.exec(url)
  // A folder on this machine has no userinfo, and may hold an `@` of its own.
  if (/^file:\/\//i.test(scheme) || (!scheme && rest.startsWith('/'))) return text(url)
  const at = rest.lastIndexOf('@')
  const after = rest.search(/[?#]/)
  if (at > -1 && after > -1 && after < at) return '(not shown: it could not be told apart from a password)'
  return text(scheme + rest.slice(at + 1).replace(/[?#][\s\S]*$/, ''))
}

/** An image's name without anything before an `@`, its `@sha256:` digest kept. */
function cleanImage(image) {
  const [, name, digest = ''] = /^([\s\S]*?)(@sha256:[0-9a-f]{64})?$/i.exec(image)
  return text(name.slice(name.lastIndexOf('@') + 1)) + digest
}

/** Each variable's name and what is true of it. Never a value, a hint or a provider's `ref`. */
function environment(repo, use) {
  return lines(
    (repo.env || []).map((e) => {
      const slot = e.secret ? envSecretName(repo.id, e.name) : ''
      const unknown = e.secret ? unmovedWhy(repo.id, e.name) || (use.savedSecrets ? '' : 'the secret store could not be read') : ''
      const value = unknown ? `cannot tell whether it has a value: ${unknown}` : (e.secret ? use.savedSecrets.has(slot) : e.value !== '') ? 'has a value' : 'no value'
      return [e.name, e.secret ? 'secret' : 'plain', e.locked ? 'locked' : 'not locked', value].join(', ')
    })
  )
}

/** That the sentence is set and what kinds of step it was read as: never its words. */
const stepKinds = (custom) => custom.steps.map((s) => s.kind).join(', ')
function customPush(repo, use) {
  // As `pushWork` picks them: the repo's own steps only where its own `push` is `custom`. The
  // default's mode does not count, though the entry may still hold steps.
  const own = repo.push === 'custom'
  const others = !own && use.push === 'custom' && use.pushCustom ? `the default’s steps are used: ${stepKinds(use.pushCustom)}` : ''
  if (!repo.pushCustom) return others ? `not set here; ${others}` : 'not set'
  return `set, steps: ${stepKinds(repo.pushCustom)}${own ? '' : ` (not in use: ${others || 'push is not custom'})`}`
}

/** “This machine’s own access” is a choice, not a secret; a blank one is `remoteFor`’s to make. */
function access(repo) {
  if (repo.auth === MACHINE_ACCESS) return 'this machine’s own access'
  if (repo.auth) return `the secret named ${text(repo.auth)}`
  return 'not set (default: the GitHub integration’s token for a GitHub address when a token is saved, otherwise this machine’s own access)'
}

/**
 * One row per field `normalise` (catalogue.mjs) returns: `show(repo, use)`, or `withheld` with
 * why; `applies` when a saved change does not reach an open chat at once.
 */
export const FIELDS = Object.freeze({
  id: { show: (r) => text(r.id) },
  name: { show: (r) => text(r.name) },
  url: { show: (r) => cleanUrl(r.url) },
  auth: { show: access },
  baseBranch: { applies: NEW_CHAT, show: (r, use) => (r.baseBranch ? text(r.baseBranch) : use.baseBranch ? `${text(use.baseBranch)} (default: the remote’s HEAD)` : 'the remote’s HEAD (default; it could not be read)') },
  branchTemplate: { show: (r) => `${text(r.branchTemplate)}${r.branchTemplate === RECIPE_DEFAULTS.branchTemplate ? ' (default)' : ''}` },
  setup: { applies: NEW_CHAT, show: (r) => counted(r.setup) },
  allow: { applies: AT_RESTART, show: (r) => lines((r.allow || []).map(text)) },
  deny: { applies: AT_RESTART, show: (r) => lines((r.deny || []).map(text)) },
  permissionMode: {
    applies: NEW_CHAT,
    // A saved mode no chat may take falls back too.
    show: (r, use) => (r.permissionMode === use.permissionMode ? text(use.permissionMode) : `${text(use.permissionMode)} (default${r.permissionMode ? `; the saved “${text(r.permissionMode)}” is not a mode a chat takes` : ''})`),
  },
  tools: { applies: NEW_CHAT, show: (r, use) => `${r.tools?.length ? some(r.tools) : `${some(use.tools)} (default)`}; only routine runs and Jenkins failures’ chats take these` },
  finish: { applies: NEW_CHAT, show: (r) => text(r.finish) },
  push: { show: (r, use) => orDefault(r.push, use.push) },
  pushCustom: { show: customPush },
  jenkinsWake: { show: (r, use) => orDefault(r.jenkinsWake, use.jenkinsWake) },
  jenkinsJobs: { show: (r) => (r.jenkinsJobs ? some(r.jenkinsJobs) : 'not chosen') },
  jenkinsHand: { show: (r) => (r.jenkinsHand ? some(r.jenkinsHand) : 'not set') },
  jenkinsFailureChats: { show: (r) => some(r.jenkinsFailureChats) },
  prJob: { show: (r) => (r.prJob ? text(r.prJob) : 'none') },
  hosts: { show: (r) => some(r.hosts) },
  env: { applies: 'written to .env.local on save, but a running app keeps the old values', show: environment },
  data: { applies: NEW_CHAT, show: (r) => counted(r.data) },
  dataSources: { show: (r) => lines((r.dataSources || []).map((s) => text(`dataset ${s.dataset}${s.source ? `, source ${s.source}` : ''}, host ${s.host}, path ${s.path}`))) },
  containerImage: { applies: `${NEW_CHAT}; a chat’s image is its first repo’s`, show: (r, use) => (r.containerImage ? cleanImage(r.containerImage) : `${use.containerImage} (default: Outpost’s base image with this repo’s packages)`) },
  packages: { applies: NEW_CHAT, show: (r) => `${some(r.packages)}${r.containerImage && r.packages?.length ? ' (ignored: an image is named)' : ''}` },
  ports: { applies: NEW_CHAT, show: (r) => (r.ports?.length ? r.ports.map((p) => `${text(p.label)} on ${p.port}`).join(', ') : 'none') },
  autoImplement: { show: (r) => onOff(r.autoImplement) },
  reviewChatPulls: { show: (r) => onOff(r.reviewChatPulls) },
  autoMerge: { show: (r) => asSaved(r.autoMerge) },
  autoMergeChats: { show: (r) => asSaved(r.autoMergeChats) },
  autoMergeHold: { show: (r) => some(r.autoMergeHold) },
  standard: { withheld: 'Outpost’s own measurement, not a setting; standard_check measures this checkout' },
})

/** The whole answer for one catalogue entry. */
export function describeRepo(repo, use) {
  const names = [...new Set([...Object.keys(FIELDS), ...Object.keys(repo)])]
  return [
    `${text(repo.name)} in Settings › Repos, as saved. “(default)” marks the value in use for a blank field.`,
    ...names.map((name) => {
      const field = Object.hasOwn(FIELDS, name) ? FIELDS[name] : null
      if (!field) return `${name}: not described`
      if (field.withheld) return `${name}: withheld (${field.withheld})`
      // The note goes on the field's own line, above a list's items.
      const [first, ...items] = field.show(repo, use).split('\n')
      return [[`${name}:`, first, field.applies && `[${field.applies}]`].filter(Boolean).join(' '), ...items].join('\n')
    }),
  ].join('\n')
}
