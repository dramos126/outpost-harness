/**
 * Outpost's own GitHub Apps: what it acts as on GitHub when it is not to act as the owner
 * (integrations-ci.md, *GitHub Apps*).
 *
 * An app is made by GitHub's manifest flow: the page sends the owner's browser to GitHub with
 * the manifest, GitHub sends it back with a one-time code, and the code is traded here for the
 * app's id and private key. The key is kept in the secret store under a kind no setting can
 * name as a token; the signed JWT and the installation tokens made with it are held in memory
 * only. The client and webhook secrets GitHub sends with the key are never read: nothing here
 * signs a person in or receives a webhook.
 *
 * Who a `github` call goes out as is the server's to say, with `githubAs`: no tool's argument
 * and nothing a session sends reaches it. With nothing said it is the owner's token.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createPrivateKey, randomBytes, sign } from 'node:crypto'
import { readSettings, saveIntegrations } from './config.mjs'
// As a namespace: integrations.mjs imports this file, and tests stand a part of the store in for it.
import * as store from './secrets/index.mjs'

export const UA = 'outpost (+https://github.com/dramos126/outpost-harness)'
/** Outpost's own repo: the apps' homepage, and where a build run reports a tooling gap (lane.md). */
export const HOMEPAGE = 'https://github.com/dramos126/outpost-harness'

/** The owner's saved token: what every call uses unless the server's code says otherwise. */
export const OWNER = 'owner'

/**
 * The apps, as data: one more is one more entry. `may` is all an app asks GitHub for, each with
 * what needs it, which the page shows; GitHub adds Metadata (read) itself. None asks for
 * workflows, administration or secrets.
 */
export const APPS = Object.freeze({
  dev: Object.freeze({
    name: 'outpost-dev',
    does: 'Builds issues: pushes a branch and opens its pull request',
    may: Object.freeze([
      ['contents', 'write', 'push its branch'],
      ['pull_requests', 'write', 'open the pull request and answer on it'],
      ['issues', 'write', 'comment on the issue and move its labels'],
      ['checks', 'read', 'see how the pull request’s checks went'],
      ['actions', 'read', 'read a failed run’s log'],
      ['statuses', 'read', 'see commit statuses, the other half of the checks'],
    ]),
  }),
  reviewer: Object.freeze({
    name: 'outpost-reviewer',
    does: 'Reviews a pull request the builder opened',
    may: Object.freeze([
      ['contents', 'read', 'read the code and the diff'],
      ['pull_requests', 'write', 'post its review'],
      ['issues', 'write', 'comment on the issue and move its labels'],
      ['checks', 'read', 'see how the pull request’s checks went'],
      ['actions', 'read', 'read a failed run’s log'],
      ['statuses', 'read', 'see commit statuses, the other half of the checks'],
    ]),
  }),
})

const PERMISSION_NAMES = { contents: 'Contents', pull_requests: 'Pull requests', issues: 'Issues', checks: 'Checks', actions: 'Actions', statuses: 'Commit statuses' }
const RANK = { read: 1, write: 2, admin: 3 }

/** The store's name for an app's private key. Derived, never read out of the settings file. */
export const appKeyName = (which) => `github-app-${which}`

/** `status` is GitHub's own, where it is what failed: a 502 is not an app that cannot act. */
const refusal = (text, status = 0) => Object.assign(new Error(text), { githubApp: true, ...(status ? { status } : {}) })

function appDef(which) {
  if (!Object.hasOwn(APPS, which)) throw refusal(`Outpost has no GitHub App "${which}": ${Object.keys(APPS).join(' or ')}`)
  return APPS[which]
}

// ── who a call goes out as ────────────────────────────────────────────────────────────

const identity = new AsyncLocalStorage()

/**
 * Run `run` with every GitHub API call it makes going out as `who`: `'owner'`, `'dev'` or
 * `'reviewer'`. For the server's own code only, and `who` is never taken from a session. It
 * covers REST calls; git has its own credential (`installationToken`).
 */
export function githubAs(who, run) {
  if (who !== OWNER) appDef(who)
  return identity.run(who, run)
}

export const githubIdentity = () => identity.getStore() || OWNER

/** The login an app writes under on GitHub: how its own comments and reviews are told from anybody's. */
export async function appLogin(which) {
  const record = (await readSettings()).integrations.githubApps?.[which]
  return record?.botLogin || `${record?.slug || appDef(which).name}[bot]`
}

// ── the app's own calls ───────────────────────────────────────────────────────────────

/** One call to GitHub with a JWT, an installation token, or nothing. Never throws on a status. */
async function call(pathname, { method = 'GET', auth, body } = {}) {
  const res = await fetch(`https://api.github.com${pathname}`, {
    method,
    headers: {
      ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': UA,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  })
  const data = await res.json().catch(() => ({}))
  return { ok: res.ok, status: res.status, data }
}

/** GitHub's words for a refusal, and only those: a body may hold more than belongs in an error. */
const said = (r) => `GitHub ${r.status}${typeof r.data?.message === 'string' ? `: ${r.data.message}` : ''}`

/** An app that is made and whose key is here: `{ which, key, ...record }`, or a refusal. */
async function madeApp(which) {
  const def = appDef(which)
  const { integrations } = await readSettings()
  const record = integrations.githubApps?.[which]
  if (!record) throw refusal(`${def.name} has not been made. Settings › Integrations › GitHub › Apps › Create on GitHub.`)
  const key = await store.appKeyValue(appKeyName(which))
  if (!key) throw refusal(`The private key of ${record.name} is not on this machine. Paste a new one under Settings › Integrations › GitHub › Apps.`)
  return { ...record, which, key }
}

/** A JWT that says "this is the app": ten minutes at most, its start a minute back for a slow clock. */
function appJwt(app) {
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: now - 60, exp: now + 540, iss: app.clientId || String(app.id) })}`
  try {
    return `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), app.key).toString('base64url')}`
  } catch {
    throw refusal(`The stored key of ${app.name} cannot sign. Paste a new one under Settings › Integrations › GitHub › Apps.`)
  }
}

const asApp = (app, pathname, options) => call(pathname, { ...options, auth: appJwt(app) })

const keyRefused = (app, r) => refusal(`${said(r)}. GitHub does not take the key of ${app.name}. Paste a new one under Settings › Integrations › GitHub › Apps; if the app was deleted on GitHub, Remove it there and create it again.`)

/** What `have` falls short of what the app asks for, as `['contents', 'write']` pairs. */
const lacking = (which, have = {}) => APPS[which].may.filter(([name, level]) => (RANK[have[name]] || 0) < RANK[level])
const named = (pairs) => pairs.map(([name, level]) => `${PERMISSION_NAMES[name] || name} (${level === 'write' ? 'read and write' : 'read'})`).join(', ')

/** The app's installation on one repo, fit to act with: a refusal in words when it is not. */
async function installationOn(app, { owner, repo }) {
  const at = `${owner}/${repo}`
  const r = await asApp(app, `/repos/${owner}/${repo}/installation`)
  if (r.status === 404) throw refusal(`${app.name} is not installed on ${at}. Settings › Integrations › GitHub › Apps › Install or change repos, and add it.`)
  if (r.status === 401) throw keyRefused(app, r)
  if (!r.ok) throw refusal(`${said(r)}, asking whether ${app.name} is installed on ${at}`, r.status)
  if (r.data.suspended_at) throw refusal(`${app.name} is suspended on ${at}. On GitHub: Settings › Applications › ${app.name} › Configure › Unsuspend.`)
  const missing = lacking(app.which, r.data.permissions)
  if (missing.length) throw refusal(`${app.name} lacks ${named(missing)} on ${at}. On GitHub, set it under the app's Permissions & events, then accept the request under Settings › Applications › ${app.name} › Configure.`)
  return r.data
}

/** Installation tokens, per app and repo. Memory only; a restart makes new ones. */
const tokens = new Map()
/** A token this close to its end is replaced before it is used. */
const RENEW_MS = 5 * 60 * 1000

const tokenKey = (which, { owner, repo }) => `${which} ${owner}/${repo}`.toLowerCase()
const forget = (which) => {
  for (const key of tokens.keys()) if (key.startsWith(`${which} `)) tokens.delete(key)
}

/**
 * A token for one app on one repo and no other, made now or kept from within the hour. Throws
 * a sentence when the app cannot act there; there is no other identity to fall back on. For the
 * server's own use: it goes to GitHub and nowhere else.
 */
export async function installationToken(which, at) {
  const app = await madeApp(which)
  const key = tokenKey(which, at)
  const kept = tokens.get(key)
  if (kept && kept.appId === app.id && kept.expires - Date.now() > RENEW_MS) return kept.token
  const installation = await installationOn(app, at)
  const r = await asApp(app, `/app/installations/${installation.id}/access_tokens`, { method: 'POST', body: { repositories: [at.repo] } })
  if (!r.ok || !r.data.token) throw refusal(`${said(r)}, making a token for ${app.name} on ${at.owner}/${at.repo}`, r.status)
  tokens.set(key, { appId: app.id, token: r.data.token, expires: Date.parse(r.data.expires_at) || 0 })
  return r.data.token
}

/**
 * What the `github` caller needs to make a call as an app: `{ token, failed }`. `failed` is
 * told of a refused call and throws the app's reason, if the app is the reason: a kept token
 * outlives an uninstall, a suspension and a dropped permission, and GitHub then says only 404
 * or 403.
 */
export async function githubAppAccess(which, pathname) {
  const m = /^\/repos\/([^/?#]+)\/([^/?#]+)(?=[/?]|$)/.exec(pathname)
  if (!m) throw refusal(`${appDef(which).name} acts on one repo at a time, and ${pathname.split('?')[0]} names none`)
  const at = { owner: m[1], repo: m[2] }
  const token = await installationToken(which, at)
  const failed = async (status, message = '') => {
    if (![401, 403, 404].includes(status) || /rate limit|abuse/i.test(message)) return
    if (status === 401) tokens.delete(tokenKey(which, at))
    const app = await madeApp(which)
    try {
      await installationOn(app, at)
    } catch (err) {
      if (!err.githubApp) return
      tokens.delete(tokenKey(which, at))
      throw err
    }
    // Not "not accessible", GitHub's own words: those read as the owner's token lacking it.
    if (status === 403 && /not accessible/i.test(message)) throw refusal(`GitHub 403: ${app.name} (a GitHub App) may not do this on ${at.owner}/${at.repo}: no permission it holds covers the call.`)
  }
  return { token, failed }
}

// ── making one ────────────────────────────────────────────────────────────────────────

/** How long GitHub gives the whole flow. */
const FLOW_MS = 60 * 60 * 1000
/** What a returning `state` starts with, so the page knows the address is this flow's. */
const STATE_PREFIX = 'outpost-app-'
/** The `state` values sent to GitHub and not yet returned: state → `{ which, until }`. */
const pending = new Map()

/**
 * The form the page posts to GitHub to make one app: `{ action, manifest }`. `origin` is the
 * page's own, where GitHub sends the browser back. No `hook_attributes` and no events: an app
 * with no webhook, since GitHub refuses a hook address it cannot reach from the internet.
 */
export async function beginGithubApp(which, { origin } = {}) {
  const def = appDef(which)
  let from
  try {
    from = new URL(String(origin))
  } catch {
    from = null
  }
  if (!from || !/^https?:$/.test(from.protocol) || from.origin !== origin) throw refusal('origin is the address of the page, like http://host:5274')
  const { integrations } = await readSettings()
  const record = integrations.githubApps?.[which]
  if (record && (await store.appKeyValue(appKeyName(which)))) throw refusal(`${record.name} is already made. Remove it first.`)
  for (const [state, p] of pending) if (p.until < Date.now()) pending.delete(state)
  const state = `${STATE_PREFIX}${randomBytes(32).toString('base64url')}`
  pending.set(state, { which, until: Date.now() + FLOW_MS })
  const manifest = {
    name: def.name,
    url: HOMEPAGE,
    description: `${def.does}. Made by Outpost.`,
    public: false,
    redirect_url: `${origin}/`,
    default_permissions: Object.fromEntries(def.may.map(([name, level]) => [name, level])),
  }
  return { action: `https://github.com/settings/apps/new?state=${state}`, manifest: JSON.stringify(manifest) }
}

/** The app's bot account as GitHub names it, or the name GitHub gives every app's bot when it cannot be asked. */
async function botOf(slug) {
  try {
    const r = await call(`/users/${encodeURIComponent(`${slug}[bot]`)}`)
    if (r.ok && r.data.login) return { botLogin: r.data.login, botId: r.data.id }
  } catch {
    // Unasked, not absent: the login is what GitHub makes it from the slug.
  }
  return { botLogin: `${slug}[bot]`, botId: 0 }
}

async function keep(which, record) {
  const { integrations } = await readSettings()
  const githubApps = { ...integrations.githubApps }
  if (record) githubApps[which] = record
  else delete githubApps[which]
  await saveIntegrations({ ...integrations, githubApps })
}

/**
 * Trade the code GitHub sent the browser back with for the app: `{ app, name }`. Its `state`
 * is one this server made, within the hour, and is spent here whatever GitHub then says.
 */
export async function finishGithubApp({ code, state } = {}) {
  const flow = pending.get(state)
  pending.delete(state)
  if (!flow || flow.until < Date.now())
    throw refusal('Outpost is not waiting for that return from GitHub: it was used already, is over an hour old, or Outpost restarted since. If GitHub made the app, delete it there (Settings › Developer settings › GitHub Apps) and press Create again.')
  const { which } = flow
  if (!/^[\w-]{1,200}$/.test(String(code || ''))) throw refusal('GitHub sent no code back')
  const r = await call(`/app-manifests/${code}/conversions`, { method: 'POST' })
  const { id, client_id: clientId, slug, name, pem, owner } = r.data
  if (!r.ok || !id || !slug || !pem) throw refusal(`${said(r)}, trading the code for the app. If GitHub made it, delete it there (Settings › Developer settings › GitHub Apps) and press Create again.`)
  await store.addAppKey(appKeyName(which), pem)
  forget(which)
  await keep(which, { id, clientId, slug, name, owner: owner?.login || '', ...(await botOf(slug)) })
  return { app: which, name }
}

// ── a key for one already made ────────────────────────────────────────────────────────

const isRsaKey = (pem) => {
  try {
    return createPrivateKey(pem).asymmetricKeyType === 'rsa'
  } catch {
    return false
  }
}

/**
 * Save a private key the owner made on the app's own page, for a machine that has the record
 * and no key (an import carries none) or in place of one. GitHub is asked first: a JWT names
 * its app and GitHub checks the signature against that app's keys alone, so a 200 is this
 * app's key. No refusal holds any of what was pasted.
 */
export async function setGithubAppKey(which, pasted) {
  const def = appDef(which)
  const records = (await readSettings()).integrations.githubApps || {}
  const record = records[which]
  if (!record) throw refusal(`${def.name} has not been made: there is no app to give a key to.`)
  const key = String(pasted || '').replace(/\r\n?/g, '\n').trim()
  if (!isRsaKey(key)) throw refusal('That is not a private key: paste the whole .pem file GitHub downloaded. Nothing was saved.')
  const me = await asApp({ ...record, key }, '/app')
  if (me.status === 401) {
    for (const [other, theirs] of Object.entries(records)) {
      if (other !== which && (await asApp({ ...theirs, key }, '/app')).ok) throw refusal(`That is the key of ${theirs.name}, not of ${record.name}. Nothing was saved.`)
    }
    throw refusal(`${said(me)}. GitHub does not take that key for ${record.name}: it is another app’s, or was deleted on GitHub. Nothing was saved.`)
  }
  if (!me.ok) throw refusal(`${said(me)}, asking whose key that is. Nothing was saved.`, me.status)
  await store.addAppKey(appKeyName(which), key)
  forget(which)
  return { app: which, name: record.name }
}

/** Forget an app here: its key, its record and its tokens. GitHub keeps the app until the owner deletes it. */
export async function removeGithubApp(which) {
  const def = appDef(which)
  const { integrations } = await readSettings()
  const record = integrations.githubApps?.[which]
  await store.removeSecret(appKeyName(which))
  await keep(which, null)
  forget(which)
  return { name: record?.name || def.name, deleteUrl: record?.slug ? `https://github.com/settings/apps/${record.slug}/advanced` : '' }
}

// ── what the page is told ─────────────────────────────────────────────────────────────

/** Each app as the page draws it. Ids, names and links; never the key. */
export async function githubAppsView() {
  const { integrations } = await readSettings()
  const keys = new Set((await store.listSecrets()).filter((s) => s.kind === 'app-key').map((s) => s.name))
  return Object.entries(APPS).map(([which, def]) => {
    const record = integrations.githubApps?.[which]
    return {
      id: which,
      name: record?.name || def.name,
      does: def.does,
      may: def.may.map(([name, level, why]) => ({ name: PERMISSION_NAMES[name], level, why })),
      made: Boolean(record),
      keyHere: Boolean(record) && keys.has(appKeyName(which)),
      botLogin: record?.botLogin || '',
      owner: record?.owner || '',
      installUrl: record ? `https://github.com/apps/${record.slug}/installations/new` : '',
      settingsUrl: record ? `https://github.com/settings/apps/${record.slug}` : '',
    }
  })
}

/** Every repo an installation reaches, lower case, read with a token that can only list them. */
async function reposOf(app, installation) {
  const t = await asApp(app, `/app/installations/${installation.id}/access_tokens`, { method: 'POST', body: { permissions: { metadata: 'read' } } })
  if (!t.ok) throw refusal(`${said(t)}, listing where ${app.name} is installed`)
  const found = []
  for (let page = 1; page <= 10; page++) {
    const r = await call(`/installation/repositories?per_page=100&page=${page}`, { auth: t.data.token })
    if (!r.ok) throw refusal(`${said(r)}, listing where ${app.name} is installed`)
    found.push(...(r.data.repositories || []).map((x) => x.full_name.toLowerCase()))
    if ((r.data.repositories || []).length < 100) break
  }
  return found
}

/**
 * The Test: which of the catalogue's GitHub repos (`repos`, `{ owner, repo }`) the app is
 * installed on, and what it lacks. `{ ok, lines: [{ ok, text }] }`, a line's `ok` null when it
 * is neither a pass nor a fault.
 */
export async function testGithubApp(which, { repos = [] } = {}) {
  const lines = []
  const say = (ok, text) => lines.push({ ok, text })
  const answer = () => ({ ok: lines.every((l) => l.ok !== false), lines })
  try {
    let app = await madeApp(which)
    const me = await asApp(app, '/app')
    if (me.status === 401) throw keyRefused(app, me)
    if (!me.ok) throw refusal(`${said(me)}, asking about ${app.name}`)
    // Renamed on GitHub: the install link and the bot's login follow the slug.
    if (me.data.slug && (me.data.slug !== app.slug || me.data.name !== app.name)) {
      const { which: _, key, ...record } = app
      const next = { ...record, slug: me.data.slug, name: me.data.name, ...(await botOf(me.data.slug)) }
      await keep(which, next)
      app = { ...next, which, key }
    }
    say(true, `GitHub takes its key: ${app.name}, acting as ${app.botLogin}`)
    const unasked = lacking(which, me.data.permissions)
    if (unasked.length) say(false, `The app does not ask for ${named(unasked)}. On GitHub, add it under the app's Permissions & events.`)
    const list = await asApp(app, '/app/installations?per_page=100')
    if (!list.ok) throw refusal(`${said(list)}, listing where ${app.name} is installed`)
    if (!list.data.length) {
      say(false, 'Installed nowhere yet: press Install or change repos.')
      return answer()
    }
    const installed = new Set()
    for (const i of list.data) {
      const who = i.account?.login || 'an account'
      if (i.suspended_at) {
        say(false, `Suspended on ${who}. On GitHub: Settings › Applications › ${app.name} › Configure › Unsuspend.`)
        continue
      }
      const missing = lacking(which, i.permissions)
      if (missing.length) say(false, `Missing on ${who}: ${named(missing)}. On GitHub: Settings › Applications › ${app.name} › Configure, and accept the permission request.`)
      else say(true, `Holds every permission it needs on ${who}`)
      for (const full of await reposOf(app, i)) installed.add(full)
    }
    const full = (r) => `${r.owner}/${r.repo}`
    const on = repos.filter((r) => installed.has(full(r).toLowerCase())).map(full)
    const off = repos.filter((r) => !installed.has(full(r).toLowerCase())).map(full)
    if (!repos.length) say(null, 'No repo on GitHub is in Outpost’s catalogue yet.')
    else say(on.length > 0, on.length ? `Installed on: ${on.join(', ')}` : 'Installed on none of the catalogue’s repos: press Install or change repos.')
    if (on.length && off.length) say(null, `Not installed on: ${off.join(', ')}`)
  } catch (err) {
    say(false, err.message)
  }
  return answer()
}
