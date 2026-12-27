/**
 * Outside services Outpost can act on for a chat: GitHub and Jenkins. Each is a small set of
 * calls made with a secret from the store, on the server, so a session gets a tool and a
 * result and never the credential (docs/proposals/harness.md, *Integrations reach a chat as
 * tools*).
 *
 * Configuration is `integrations` in `settings.json`: `{ github: { secret }, jenkins: { url,
 * user, secret }, homeassistant: { url, secret }, monarch: { secret, clientId }, google: {
 * clientId, clientSecret, secret }, cloudflare: { secret }, media: { <app>: { url, secret } } }`
 * — names of secrets, never values, so the file stays exportable. Home Assistant's, Monarch's, Google's and Cloudflare's calls are
 * their own modules' (homeassistant/client.mjs, monarch/client.mjs, google/client.mjs,
 * cloudflare/client.mjs); saving them and whether their tools can work are here with the rest.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readSettings, saveIntegrations } from './config.mjs'
import { addPickedRef, addProviderLogin, addToken, gitEnvFor, listSecrets, providerLogin, refNames, removeSecret, secretKind, tokenGitEnv, tokenValue } from './secrets/index.mjs'
import { LOGIN as INFISICAL_LOGIN } from './secrets/infisical.mjs'
import { scrub } from './search/index.mjs'
import { notifyConfigured } from './notify/index.mjs'
import { disconnectMonarch, mayWrite } from './monarch/client.mjs'
import { disconnectGoogle, notGranted, saveGoogleClient } from './google/client.mjs'
import { forgetCloudflare } from './cloudflare/client.mjs'
import { MEDIA_APPS, mediaAddress, mediaHealthKey, mediaSecret } from './media/apps.ts'
import { clearHealth, httpFailure, netCode, watch } from './integration-health.mjs'
import { chatEditedSince, noted, notedEdit, tellApart } from './state/owner-posts.mjs'
import { asWritten, walkFixAt } from './state/walk-fix-record.mjs'
import { OWNER, UA, githubAppAccess, githubAppsView, githubIdentity, installationToken } from './github-apps.mjs'

/**
 * The secret each integration keeps its own token under, when the token is given to the
 * integration itself (`saveIntegration`). One per integration, named after it.
 */
const OWN_SECRET = Object.freeze({ github: 'github', jenkins: 'jenkins', homeassistant: 'homeassistant', monarch: 'monarch-oauth', google: 'google-oauth', cloudflare: 'cloudflare' })
/** The token Jenkins presents when it posts a result to `/api/jenkins/notify`. */
const NOTIFY_SECRET = 'jenkins-notify'
/** A Jenkins credential's id, as its page lets one be typed. */
const CREDENTIAL_ID = /^[A-Za-z0-9_.-]{1,128}$/

/**
 * The integrations as the page draws them: what `settings.json` names, and for each whether it
 * has a token and the last few characters of it. Never the token.
 */
export async function integrationsView() {
  const { integrations } = await readSettings()
  const tokens = (await listSecrets()).filter((s) => s.kind === 'token')
  const hints = new Map(tokens.map((s) => [s.name, s.hint]))
  // Where a token is read from, for one a provider keeps: the form's menus start there.
  const refs = new Map(tokens.filter((s) => s.ref).map((s) => [s.name, s.ref]))
  const view = (i) => ({ ...i, configured: Boolean(i.secret && hints.has(i.secret)), hint: hints.get(i.secret) || '', ...(refs.has(i.secret) ? { ref: refs.get(i.secret) } : {}) })
  const j = integrations.jenkins
  return {
    github: { ...view(integrations.github), apps: await githubAppsView() },
    jenkins: { ...view(j), notifyConfigured: Boolean(j.notifySecret && hints.has(j.notifySecret)), notifyHint: hints.get(j.notifySecret) || '' },
    homeassistant: view(integrations.homeassistant || { url: '', secret: '' }),
    monarch: monarchView(integrations.monarch, hints),
    google: googleView(integrations.google, hints, refs),
    cloudflare: view(integrations.cloudflare || { secret: '' }),
    // Every app of the table, saved or not, by its id (integrations-media.md).
    media: Object.fromEntries(MEDIA_APPS.map(({ id, label }) => [id, view({ label, url: '', secret: '', ...integrations.media[id] })])),
  }
}

/**
 * Google as the page draws it: the client's id (not a secret: Google shows it on the consent
 * page), whether its secret is held, whether Outpost is signed in and as whom, the servers the
 * sign-in does not reach (`missing`: one made before Tasks and Gmail, or a box unticked on
 * Google's page — Connect again adds them), and which setup steps to show. Never the secret or a
 * token, nor a hint of them (google/client.mjs); of a client secret a provider keeps, only where.
 */
function googleView(g = {}, hints, refs) {
  const configured = Boolean(g.secret && hints.has(g.secret))
  return {
    clientId: g.clientId || '',
    client: Boolean(g.clientId && g.clientSecret && hints.has(g.clientSecret)),
    configured,
    account: configured ? g.account || '' : '',
    missing: configured ? notGranted(g.scope) : [],
    workspace: Boolean(g.workspace),
    ...(refs.has(g.clientSecret) ? { secretRef: refs.get(g.clientSecret), secretHint: hints.get(g.clientSecret) } : {}),
  }
}

/**
 * Google: Save keeps the client the owner made (its id, a pasted secret, the Workspace box);
 * `clear` is Disconnect, which signs out and keeps the client. Signing in is Connect
 * (google/client.mjs `startGoogleSignIn`).
 */
async function saveGoogle(body) {
  if (body.clear) await disconnectGoogle()
  else await saveGoogleClient({ clientId: body.clientId, clientSecret: body.clientSecret, ref: body.ref, workspace: body.workspace })
  return integrationsView()
}

/**
 * Monarch as the page draws it: whether Outpost holds a sign-in, and whether Monarch let it
 * change things (`writes`). Never a hint of the tokens — the page has nothing to compare them
 * with, since nobody pasted them (monarch/client.mjs).
 */
function monarchView(m = {}, hints) {
  const configured = Boolean(m.secret && hints.has(m.secret))
  return { configured, writes: configured && mayWrite(m) }
}

/**
 * Monarch is connected by its sign-in (monarch/client.mjs `startMonarchSignIn`), not saved here;
 * the one thing to save is `clear`, Disconnect.
 */
async function saveMonarch(body) {
  if (!body.clear) throw new Error('Monarch connects through Connect, not a token')
  await disconnectMonarch()
  return integrationsView()
}

/**
 * Infisical as the page draws it: the address, environment and client id, whether a client secret
 * is held for that address (never the secret, nor its end), and how many keys are read from it.
 */
export async function infisicalView() {
  const { url, environment, clientId } = (await readSettings()).integrations.infisical
  const secret = Boolean(await providerLogin(INFISICAL_LOGIN, url))
  return { url, environment, clientId, secret, configured: Boolean(url && clientId && secret), keys: (await refNames('infisical')).length }
}

/** Removing Infisical's login would leave every key read from it unreadable, so it is refused, by name. */
export async function keepProviderLogin(name) {
  if (name !== INFISICAL_LOGIN) return
  const used = await refNames('infisical')
  if (used.length) throw new Error(`Infisical cannot be removed while keys are read from it: ${used.join(', ')}. Paste each where it is used, or remove it under Keys and tokens, first`)
}

/** An http(s) address with no user, query or fragment: a password in it would land in `settings.json`. */
const PROVIDER_URL = /^https?:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/i

/**
 * Infisical's login (secrets/infisical.mjs): the address, the environment and the client id to
 * `settings.json`, the client secret to the store, bound to that address. A changed address asks
 * for the secret again, since the one saved goes only to the address it was saved for.
 */
async function saveInfisical(body) {
  const { integrations } = await readSettings()
  const was = integrations.infisical
  if (body.clear) {
    await keepProviderLogin(INFISICAL_LOGIN)
    await removeSecret(INFISICAL_LOGIN)
    await saveIntegrations({ ...integrations, infisical: {} })
    clearHealth('infisical')
    return integrationsView()
  }
  const next = {
    url: String(body.url ?? was.url).trim().replace(/\/+$/, ''),
    environment: String(body.environment ?? was.environment).trim() || 'prod',
    clientId: String(body.clientId ?? was.clientId).trim(),
  }
  if (!PROVIDER_URL.test(next.url)) throw new Error('Give Infisical’s address as http:// or https://, like https://app.infisical.com')
  if (!/^[\w-]{1,64}$/.test(next.environment)) throw new Error('An environment is its short name in Infisical, like prod')
  if (!next.clientId) throw new Error('Give the client ID of the machine identity')
  const secret = String(body.clientSecret || '').trim()
  if (secret) await addProviderLogin(INFISICAL_LOGIN, secret, next.url)
  else if (!(await providerLogin(INFISICAL_LOGIN, next.url))) throw new Error(was.url && was.url !== next.url ? 'The address changed, so paste the client secret again: a saved one goes only to the address it was saved for' : 'Paste the client secret')
  await saveIntegrations({ ...integrations, infisical: next })
  // A Save that changes nothing keeps what was last seen: during an outage, when it last answered.
  if (secret || next.url !== was.url || next.clientId !== was.clientId) clearHealth('infisical')
  return integrationsView()
}

/**
 * Make Jenkins's notify token: random, kept in the store, and handed back this once so the
 * owner can paste it into a Jenkins credential — the one value that ever leaves the store, and
 * only in the answer to making it (setup.md). Replaces any token there was, so the copy Jenkins
 * holds stops working until the new one is pasted.
 */
export async function generateNotifyToken() {
  const token = randomBytes(32).toString('base64url')
  await addToken(NOTIFY_SECRET, token)
  const { integrations } = await readSettings()
  await saveIntegrations({ ...integrations, jenkins: { ...integrations.jenkins, notifySecret: NOTIFY_SECRET } })
  return { token, integrations: await integrationsView() }
}

/**
 * Whether `offered` (the request's `Authorization`) is the token Jenkins was given for posting
 * results. False when none is saved: the endpoint is closed until the owner sets one.
 */
export async function jenkinsNotifyAllowed(offered) {
  const { integrations } = await readSettings()
  const name = integrations?.jenkins?.notifySecret
  const value = name ? await tokenValue(name) : ''
  if (!value) return false
  const a = Buffer.from(String(offered || ''))
  const b = Buffer.from(`Bearer ${value}`)
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * One media app, `{ app, url?, token? | ref? | clear? }`, the others left as they are
 * (integrations-media.md). Its key goes in the store as `media-<app>`; `clear` removes the key and
 * keeps the address, as Home Assistant's does.
 */
async function saveMedia(body) {
  const app = MEDIA_APPS.find((a) => a.id === body.app)
  if (!app) throw new Error(`A media app is one of ${MEDIA_APPS.map((a) => a.id).join(', ')}`)
  const change = {}
  if (body.url !== undefined) {
    const given = String(body.url || '').trim()
    change.url = mediaAddress(given)
    if (given && !change.url) throw new Error(`Give ${app.label}’s address as http:// or https://, with no user name, password or ?query, like http://media.local:8080`)
  }
  // The address is checked first, and a picked key read before it is saved: a refusal saves nothing.
  const name = mediaSecret(app.id)
  const ref = body.clear ? null : body.ref
  const token = String(body.token || '').trim()
  if (ref) {
    await addPickedRef(name, ref)
    change.secret = name
  } else if (body.clear) {
    await removeSecret(name)
    change.secret = ''
  } else if (token) {
    await addToken(name, token)
    change.secret = name
  }
  // Read after the key, which takes a while to pick: another app may have been saved meanwhile.
  const { integrations } = await readSettings()
  const next = { url: '', secret: '', ...integrations.media[app.id], ...change }
  await saveIntegrations({ ...integrations, media: { ...integrations.media, [app.id]: next } })
  clearHealth(mediaHealthKey(app.id))
  return integrationsView()
}

/**
 * Save one integration, and nothing about the other. Each section of the page is its own:
 * the token is pasted into the integration it is for, not made under Keys and tokens first
 * and then chosen from a list — two steps on two pages for one thing, which is how it was.
 *
 * `token` is stored in the secret store under the integration's own name and replaces
 * whatever was there; `clear` removes it. Neither ever comes back out (setup.md). `ref`, a key
 * picked from a provider (`addPickedRef`), replaces it the same way. A body that names an
 * existing `secret` instead — the old shape — still chooses it.
 */
export async function saveIntegration(which, body = {}) {
  // A provider of keys rather than a service with a token: its login is saved apart.
  if (which === 'infisical') return saveInfisical(body)
  // Many apps under one name, each with its own address and key.
  if (which === 'media') return saveMedia(body)
  if (!OWN_SECRET[which]) throw new Error('An integration is github, jenkins, homeassistant, monarch, google, cloudflare, media or infisical')
  const { integrations } = await readSettings()
  // A sign-in through Monarch's own page, not a token (integrations-monarch.md).
  if (which === 'monarch') return saveMonarch(body)
  // The client the owner made in Google Cloud, and a sign-in through Google's own page (integrations-google.md).
  if (which === 'google') return saveGoogle(body)
  const next = { ...integrations[which] }
  if (which === 'jenkins' || which === 'homeassistant') {
    if (body.url !== undefined) next.url = String(body.url || '')
  }
  if (which === 'jenkins') {
    if (body.user !== undefined) next.user = String(body.user || '')
    // The id of the Jenkins credential every job Outpost makes checks out with: the owner's,
    // never a chat's to choose (jenkins-jobs.mjs). An id, not a secret.
    if (body.checkoutCredential !== undefined) {
      const id = String(body.checkoutCredential || '').trim()
      if (id && !CREDENTIAL_ID.test(id)) throw new Error('A Jenkins credential id is letters, digits, dots, dashes and underscores — copy it from the credential’s page in Jenkins')
      next.checkoutCredential = id
    }
  }
  // The `ha_*` tools reach whatever this names with the owner's token, so only a web address.
  if (which === 'homeassistant' && next.url && !/^https?:\/\/[^\s/?#]+/i.test(next.url)) throw new Error('Give Home Assistant’s address as http:// or https://, like http://homeassistant.local:8123')
  // Before anything is written to the store: a key that cannot be read saves nothing.
  const ref = body.clear ? null : body.ref
  if (ref) await addPickedRef(OWN_SECRET[which], ref)
  // Jenkins's second token, the one it posts results with: pasted, kept, never shown again.
  if (which === 'jenkins') {
    const notify = String(body.notifyToken || '').trim()
    if (body.clearNotify) {
      if (next.notifySecret === NOTIFY_SECRET) await removeSecret(NOTIFY_SECRET)
      next.notifySecret = ''
    } else if (notify) {
      if (notify.length < 16) throw new Error('Make the notify token at least 16 characters — it is all that stands between the LAN and this endpoint')
      await addToken(NOTIFY_SECRET, notify)
      next.notifySecret = NOTIFY_SECRET
    }
  }
  const token = String(body.token || '').trim()
  if (body.clear) {
    if (next.secret === OWN_SECRET[which]) await removeSecret(OWN_SECRET[which])
    next.secret = ''
  } else if (ref) {
    next.secret = OWN_SECRET[which]
  } else if (token) {
    await addToken(OWN_SECRET[which], token)
    next.secret = OWN_SECRET[which]
  } else if (body.secret !== undefined) {
    next.secret = String(body.secret || '')
  }
  // Read again: reading a picked key takes a while, and another section may have saved meanwhile.
  await saveIntegrations({ ...(await readSettings()).integrations, [which]: next })
  // What it last did was with what was saved before. The notify token and the checkout
  // credential are not what Outpost calls the service with, so saving only those keeps it.
  if (body.clear || token || ref || ['url', 'user', 'secret'].some((k) => body[k] !== undefined)) clearHealth(which)
  // A new token starts a new session with Cloudflare's MCP server rather than reusing the old one's.
  if (which === 'cloudflare') forgetCloudflare()
  return integrationsView()
}

/**
 * A repo's access choice for "this machine's own access" — the user's ssh setup on this box.
 * Spelled out because the empty choice now means the GitHub integration: on a GitHub repo an
 * empty `auth` used to be this, and it does not travel to another machine.
 */
export const MACHINE_ACCESS = '@machine'

/**
 * How Outpost reaches a repo for its own git work — cloning and fetching the mirror, Push,
 * Finish, the catalogue's Test: `{ url, env, via }`, the address to use and the environment
 * that carries the credential.
 *
 * - A secret named on the repo: that secret. A token goes over https, so a GitHub ssh address
 *   is rewritten to its https form; a key goes over the address as written.
 * - No choice, on a GitHub repo, with the GitHub integration configured: the integration's
 *   token, over https. This is the default, and the first time Outpost reaches GitHub
 *   without the owner's own ssh key (docs/proposals/settings.md, phase 2).
 * - `MACHINE_ACCESS`, or no choice where no integration applies: the address as written and
 *   whatever this machine's user can already reach.
 *
 * The address is passed to each git call rather than written into the mirror's `origin`,
 * which stays as catalogued: a session that runs `git push` in its own checkout uses
 * `origin`, and until a chat has a push tool of its own that is how it lands its work.
 */
export async function remoteFor(repo) {
  const url = String(repo?.url || '')
  const auth = String(repo?.auth || '')
  if (auth === MACHINE_ACCESS) return { url, env: {}, via: 'machine' }
  // The address goes to `gitEnvFor` too: a token is handed to that address's host and no other.
  if (auth) {
    const token = (await secretKind(auth)) === 'token'
    const to = token ? httpsFor(url) : url
    return { url: to, env: await gitEnvFor(auth, to), via: 'secret' }
  }
  const gh = githubRepoOf(url)
  const { integrations } = await readSettings()
  const name = integrations?.github?.secret
  if (gh && name && (await tokenValue(name))) return { url: httpsFor(url), env: await gitEnvFor(name, httpsFor(url)), via: 'github' }
  return { url, env: {}, via: 'machine' }
}

/**
 * The same as one of Outpost's GitHub Apps, for that one repo: what a lane run's branch is pushed
 * with (lane.md). Throws in words when the app cannot act there, and never falls back to the
 * owner's credential, which would put an unwatched run's work under their name.
 */
export async function appRemoteFor(which, url) {
  const at = githubRepoOf(url)
  if (!at) throw new Error('That repo is not on GitHub')
  const to = httpsFor(url)
  return { url: to, env: await tokenGitEnv(await installationToken(which, at), to), via: which }
}

/** A GitHub address in its https form, which a token can authenticate; anything else as given. */
function httpsFor(url) {
  const gh = githubRepoOf(url)
  return gh ? `https://github.com/${gh.owner}/${gh.repo}.git` : url
}

/**
 * The tools of these that can work: a GitHub tool needs the GitHub integration configured,
 * a Jenkins tool needs Jenkins's address and token, an `ha_*` tool Home Assistant's,
 * `discord_send` ntfy or a saved webhook. A repo whose policy grants a tool that
 * cannot work used to offer it anyway, and the chat learned it was "not configured" by
 * calling it. Read from the settings and the store's index, never a key's value: it runs on
 * every MCP message, and a provider that does not answer would otherwise take the chat's tools.
 */
export async function usableTools(names) {
  const v = await integrationsView()
  const jenkins = v.jenkins.configured && Boolean(v.jenkins.url)
  // `jenkins_wait` is answered by Jenkins posting results as much as by asking it, so the
  // notify token alone is enough for it.
  const hearing = jenkins || v.jenkins.notifyConfigured
  // The host tools wait for some host to have something a chat may do (hosts.mjs).
  const hosts = (await readSettings()).environments.some((e) => e.actions?.length)
  const notifies = names.includes('discord_send') && (await notifyConfigured())
  // Home Assistant's tools wait for its address and token (integrations-homeassistant.md).
  const home = v.homeassistant.configured && Boolean(v.homeassistant.url)
  return names.filter(
    (n) =>
      !(n.startsWith('github_') && !v.github.configured) &&
      !(n === 'jenkins_wait' ? !hearing : n.startsWith('jenkins_') && !jenkins) &&
      // A job Outpost makes checks out with the owner's credential, named in Settings or nowhere.
      !(n === 'jenkins_job_change' && !v.jenkins.checkoutCredential) &&
      !(n.startsWith('host_') && !hosts) &&
      !(n === 'discord_send' && !notifies) &&
      !(n.startsWith('ha_') && !home) &&
      // Monarch's wait for a sign-in, and its change tool for one that may write
      // (integrations-monarch.md).
      !(n.startsWith('monarch_') && !v.monarch.configured) &&
      !(n === 'monarch_change' && !v.monarch.writes) &&
      // Google's wait for a sign-in (integrations-google.md).
      !(n.startsWith('google_') && !v.google.configured) &&
      // Cloudflare's for a token (integrations-cloudflare.md).
      !(n.startsWith('cloudflare_') && !v.cloudflare.configured)
  )
}

/**
 * `git@github.com:owner/repo.git` or `https://github.com/owner/repo` → `{ owner, repo }`. The host
 * is parsed and compared whole: matched as text, `mygithub.com` passed for GitHub, and a GitHub
 * token or a job's checkout credential goes wherever a repo said it was.
 */
export function githubRepoOf(url) {
  const s = String(url || '').trim()
  let host
  let rest
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    try {
      const u = new URL(s)
      host = u.hostname
      rest = u.pathname
    } catch {
      return null
    }
  } else {
    // scp-like: [user@]host:path
    const m = /^(?:[^@/:]+@)?([^/:@]+):(.+)$/.exec(s)
    if (!m) return null
    ;[, host, rest] = m
  }
  if (host.toLowerCase() !== 'github.com') return null
  const m = /^\/?([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(rest)
  return m ? { owner: m[1], repo: m[2] } : null
}

async function githubToken() {
  const { integrations } = await readSettings()
  const name = integrations?.github?.secret
  if (!name) throw new Error('GitHub is not configured — paste a token in Settings › Integrations › GitHub')
  const value = await tokenValue(name)
  if (!value) throw new Error(`The GitHub secret "${name}" is not a token in the store`)
  return value
}

/**
 * When the token stops working, as GitHub says on every answer to a fine-grained token
 * (`github-authentication-token-expiration`), or `''` for a token that does not expire or
 * has not been used yet. Kept from the last call so Test can say it: a year-long token is
 * one nobody remembers making, and the day it lapses every GitHub tool stops at once.
 */
let tokenExpiresAt = ''

/**
 * `etag`, even '', asks conditionally: `{ data, etag }`, or `{ unchanged: true, etag }` on a 304.
 * `as` is who the call goes out as: the owner's token unless the server's own code says one of
 * Outpost's GitHub Apps (`githubAs`, github-apps.mjs), which never falls back to the owner.
 */
async function github(pathname, { method = 'GET', body, raw = false, signal, etag, as = githubIdentity() } = {}) {
  // The integration is the owner's token: what an app's call meets says nothing of it.
  const note = as === OWNER ? watch('github') : null
  const app = as === OWNER ? null : await githubAppAccess(as, pathname)
  const token = app ? app.token : await githubToken()
  let res
  try {
    res = await fetch(`https://api.github.com${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': UA,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(etag ? { 'If-None-Match': etag } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: signal || AbortSignal.timeout(20000),
    })
  } catch (err) {
    // A caller's own signal is the call given up, unless it is a deadline: GitHub did not answer in it.
    if (!signal?.aborted || signal.reason?.name === 'TimeoutError') note?.failed('unreachable', netCode(err))
    throw err
  }
  if (res.ok || res.status === 304) note?.worked()
  else note?.failed(httpFailure(res.status), res.status)
  if (etag !== undefined && res.status === 304) return { unchanged: true, etag }
  if (!app) tokenExpiresAt = res.headers.get('github-authentication-token-expiration') || ''
  // A job's log is a redirect to a signed address, followed by fetch without the token.
  if (raw && res.ok) return res.text()
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    await app?.failed(res.status, data.message)
    // GitHub puts the reason in `errors`, and "Validation Failed" alone says nothing: a pull
    // request with nothing in it came back as exactly that from the first real one tried.
    // A review's refusal is a bare string there, not an object.
    const why = (Array.isArray(data.errors) ? data.errors : []).map((e) => (typeof e === 'string' ? e : e?.message || [e?.resource, e?.field, e?.code].filter(Boolean).join(' '))).filter(Boolean)
    throw Object.assign(new Error(`GitHub ${res.status}: ${data.message || res.statusText}${why.length ? ` — ${why.join('; ')}` : ''}`), { status: res.status })
  }
  return etag === undefined ? data : { data, etag: res.headers.get('etag') || '' }
}

/**
 * The GitHub Test: who the token signs in as and when it lapses, then whether it may write commit
 * statuses (`testStatuses`), under `statuses`, and read which checks a branch requires
 * (`testRequired`), under `required`; neither is ever the Test's own failure. `repos` answers
 * the catalogue.
 */
export async function testGithub({ repos }) {
  const note = watch('github')
  let me
  try {
    me = await githubSignIn()
  } catch (err) {
    return { ok: false, error: err.message }
  }
  const at = await testRepo(repos)
  const answer = { ...me, statuses: await testStatuses(at), required: await testRequired(at) }
  // A pass with a warning is a pass, whatever one of the probes met on the way.
  note.worked()
  return answer
}

async function githubSignIn() {
  const me = await github('/user', { as: OWNER })
  // "2030-01-15 10:00:00 +0000" as GitHub writes it; handed on as written, and as epoch
  // ms where it parses, so the page can say "expires 15 Jan 2030".
  const at = Date.parse(tokenExpiresAt.replace(' ', 'T').replace(/ ([+-]\d{2})(\d{2})$/, '$1:$2').replace(/ UTC$/, 'Z'))
  return { ok: true, login: me.login, expires: tokenExpiresAt, expiresAt: Number.isFinite(at) ? at : 0 }
}

/** The Test's status context: a name no ruleset would require, so it is never read as a gate's verdict. */
const TEST_CONTEXT = 'outpost/test'

/** A 403 about the token's permissions; GitHub answers a rate limit with 403 too. */
const notPermitted = (err) => err?.status === 403 && !/rate limit|abuse/i.test(err.message)

/**
 * The repo both of the Test's probes are tried on, `{ url, repo, tree, branch }` (`scratchTree`),
 * or `{ why }` there is none.
 */
async function testRepo(repos) {
  try {
    const onGithub = (await repos()).filter((r) => githubRepoOf(r.url))
    if (!onGithub.length) return { why: 'no repo on GitHub is registered in Outpost yet. Add one, then Test again.' }
    return (await scratchTree(onGithub)) || { why: 'this token can push to none of the GitHub repos registered in Outpost. On GitHub, check the token’s Repository access, then Test again.' }
  } catch (err) {
    return { why: err.message }
  }
}

/**
 * Whether the token may write commit statuses, found by writing one: a fine-grained token's
 * permissions are nowhere in GitHub's answers. It goes on a commit made for it, from the default
 * branch's tree with no parent, that no branch or tag is ever pointed at, so it can sit beside no
 * real check. `{ ok, repo, text }`, `ok` null when it could not be tried.
 */
async function testStatuses(at) {
  const { repo = '' } = at
  const unknown = (text) => ({ ok: null, repo, text: `Commit statuses: not checked — ${text}` })
  if (at.why) return unknown(at.why)
  try {
    let sha
    try {
      sha = await scratchCommit(at)
    } catch (err) {
      if (!notPermitted(err)) throw err
      return unknown(`GitHub refused the scratch commit it is tried on, in ${repo}. On GitHub, check that the token covers that repo and set its Contents permission to Read and write, then Test again.`)
    }
    try {
      await githubPostStatus(at.url, sha, { context: TEST_CONTEXT, state: 'success', description: 'Outpost’s GitHub Test: this token can write commit statuses' })
    } catch (err) {
      if (!notPermitted(err)) throw err
      return { ok: false, repo, text: `Commit statuses: cannot be written — GitHub refused one in ${repo}. On GitHub, set the token’s Commit statuses permission to Read and write, then Test again.` }
    }
    return { ok: true, repo, text: `Commit statuses: can be written — posted ${TEST_CONTEXT} in ${repo}, on scratch commit ${sha.slice(0, 7)}, which is on no branch` }
  } catch (err) {
    return unknown(`${err.message} (in ${repo})`)
  }
}

/** Check names as the line lists them, the first few: a repo with forty would fill the page. */
const listed = (checks) => (checks.length ? `${checks.slice(0, 8).join(', ')}${checks.length > 8 ? ` and ${checks.length - 8} more` : ''}` : 'none')

/**
 * Whether the token can read what the repo's base branch requires (`githubRequiredChecks`):
 * `{ ok, repo, branch, text }`. `ok` true when the rulesets were read, whatever classic protection
 * said; false when GitHub refused for want of a permission; null when it could not be tried.
 */
async function testRequired(at) {
  const { repo = '', branch = '' } = at
  const line = (ok, text) => ({ ok, repo, branch, text: `Required checks: ${text}` })
  if (at.why) return line(null, `not checked — ${at.why}`)
  const { checks, rulesets, classic } = await githubRequiredChecks(at.url, branch)
  const where = `${repo}’s ${branch}`
  if (rulesets.read) {
    if (classic.read) return line(true, `can be read — ${where} requires ${listed(checks)}`)
    const why = classic.refused ? `GitHub refused; it needs the token’s ${classic.permission} permission, at least Read-only` : classic.reason
    return line(true, `rulesets can be read — on ${where} they require ${listed(rulesets.checks)}. Classic branch protection could not be read (${why}), so a check required only there is not shown.`)
  }
  const refused = [rulesets, classic].filter((source) => source.refused).map((source) => source.permission)
  if (refused.length) return line(false, `cannot be read — GitHub refused to say what ${where} requires. On GitHub, set the token’s ${refused.join(' and ')} permission to at least Read-only, then Test again.`)
  const besides = classic.read ? ` Classic branch protection can be read; it requires ${listed(classic.checks)}.` : ''
  return line(null, `not checked — the rulesets of ${where} could not be read (${rulesets.reason}).${besides}`)
}

/**
 * The first repo the token's user can push to, with the tree at its default branch's head and
 * its base branch (the catalogue's `baseBranch`, else the default): `{ url, repo, tree, branch }`,
 * or null. One that is archived, empty or out of the token's reach is passed over: it says
 * nothing about the permission.
 */
async function scratchTree(repos) {
  for (const { url, baseBranch } of repos) {
    const api = repoApi(url)
    try {
      const r = await github(api)
      if (r.archived || !r.permissions?.push) continue
      const [head] = await github(`${api}/commits?per_page=1`)
      if (head?.commit?.tree?.sha) return { url, repo: r.full_name || api.slice('/repos/'.length), tree: head.commit.tree.sha, branch: baseBranch || r.default_branch }
    } catch (err) {
      if (err.status !== 404 && err.status !== 409 && !notPermitted(err)) throw err
    }
  }
  return null
}

/**
 * A commit object and no ref to it. Its author and date are fixed, so a second Test on the same
 * tree makes the same commit again rather than one more.
 */
async function scratchCommit({ url, tree }) {
  const who = { name: 'Outpost', email: 'outpost@localhost', date: '2026-01-01T00:00:00Z' }
  const c = await github(`${repoApi(url)}/git/commits`, { method: 'POST', body: { message: 'Outpost: scratch commit for the GitHub Test, on no branch', tree, parents: [], author: who, committer: who } })
  return c.sha
}

/**
 * Post one status on a commit GitHub already has. `state` is success, failure, error or pending;
 * the description is cut to the 140 characters GitHub takes. Throws GitHub's refusal, with `status`.
 */
export async function githubPostStatus(repoUrl, sha, { context, state, description = '' }) {
  if (!/^[0-9a-f]{40}$/.test(String(sha))) throw new Error('sha is a full commit hash')
  await github(`${repoApi(repoUrl)}/statuses/${sha}`, { method: 'POST', body: { context, state, description: description.slice(0, 140) } })
}

/** Pages of a commit's statuses, a hundred contexts each, read before the answer is called unread. */
const STATUS_PAGES = 5

/**
 * The latest status of `context` on exactly this commit, `{ state, description }`, or null when
 * it has none: GitHub's combined status holds the latest of each context, which it compares
 * without case. Throws when it cannot be read whole, never answering null for that.
 */
export async function githubCommitStatus(repoUrl, sha, context) {
  const api = repoApi(repoUrl)
  for (let page = 1; page <= STATUS_PAGES; page++) {
    const { statuses } = await github(`${api}/commits/${sha}/status?per_page=100&page=${page}`)
    if (!Array.isArray(statuses)) throw new Error('GitHub’s answer held no list of statuses')
    const found = statuses.find((s) => String(s.context).toLowerCase() === context.toLowerCase())
    if (found) return { state: found.state, description: found.description || '' }
    if (statuses.length < 100) return null
  }
  throw new Error(`more than ${STATUS_PAGES * 100} statuses on the commit, too many to read`)
}

/** The commit a branch is at now: a pull request's own `base.sha` can be behind it. */
export async function githubBranchHead(repoUrl, branch) {
  const { commit } = await github(`${repoApi(repoUrl)}/branches/${encodeURIComponent(branch)}`)
  if (!commit?.sha) throw new Error('GitHub’s answer named no commit for the branch')
  return commit.sha
}

/** The last commit two have in common: what a pull request's own changes are counted from. */
export async function githubMergeBase(repoUrl, base, head) {
  const { merge_base_commit: from } = await github(`${repoApi(repoUrl)}/compare/${base}...${head}?per_page=1`)
  if (!from?.sha) throw new Error('GitHub’s answer named no commit the two have in common')
  return from.sha
}

/**
 * Whether a commit's tree holds `file`, read folder by folder from its root: only a listing that
 * was read and lacks the name says no, where a 404 for the path could be a token that cannot see it.
 */
export async function githubHasFile(repoUrl, sha, file) {
  const api = repoApi(repoUrl)
  let tree = (await github(`${api}/git/commits/${sha}`)).tree?.sha
  if (!tree) throw new Error('GitHub’s answer named no tree for the commit')
  const names = file.split('/')
  for (const [i, name] of names.entries()) {
    const listing = await github(`${api}/git/trees/${tree}`)
    if (!Array.isArray(listing.tree)) throw new Error('GitHub’s answer was not a folder’s listing')
    const entry = listing.tree.find((e) => e.path === name)
    if (!entry && listing.truncated) throw new Error('GitHub cut a folder’s listing short')
    if (!entry || (i < names.length - 1 && entry.type !== 'tree')) return false
    tree = entry.sha
  }
  return true
}

/**
 * The status checks a branch requires, from both places GitHub keeps them:
 * `{ checks, rulesets, classic }`. Each source is `{ read: true, checks }` or
 * `{ read: false, refused, reason, permission }`: `permission` is the repository permission its
 * call needs, `refused` true only when GitHub said the token lacks it, and `unavailable`, there
 * only when true, that GitHub said the repo's plan has no such thing. `checks` is the two
 * together, and null unless both were read: a source not read is never "none required". Reads only.
 * `signal` bounds all of the calls together.
 */
export async function githubRequiredChecks(repoUrl, branch, { signal } = {}) {
  const api = repoApi(repoUrl)
  const at = encodeURIComponent(branch)
  const [rulesets, classic] = await Promise.all([requiredSource('Metadata', () => rulesetChecks(api, at, signal)), requiredSource('Contents', () => classicChecks(api, at, signal))])
  const checks = rulesets.read && classic.read ? [...new Set([...rulesets.checks, ...classic.checks])] : null
  return { checks, rulesets, classic }
}

async function requiredSource(permission, read) {
  try {
    return { read: true, checks: [...new Set(await read())] }
  } catch (err) {
    // GitHub's words for a permission the token lacks. A plan without the feature, single
    // sign-on and a rate limit are 403 too, and no permission would mend them.
    const refused = err.status === 403 && /resource not accessible/i.test(err.message)
    // "Upgrade to GitHub Pro (or Team) or make this repository public to enable this feature."
    const unavailable = err.status === 403 && /make this repository public to enable this feature/i.test(err.message)
    return { read: false, refused, reason: err.message, permission, ...(unavailable && { unavailable }) }
  }
}

/** Pages of a branch's rules, a hundred each, read before the list is called unread. */
const RULE_PAGES = 10

/** What the active rulesets on a branch require; GitHub leaves evaluate-only and disabled ones out. */
async function rulesetChecks(api, branch, signal) {
  const out = []
  for (let page = 1; page <= RULE_PAGES; page++) {
    const rules = await github(`${api}/rules/branches/${branch}?per_page=100&page=${page}`, { signal })
    if (!Array.isArray(rules)) throw new Error('GitHub’s answer was not a list of rules')
    for (const rule of rules) {
      if (rule.type !== 'required_status_checks') continue
      const required = rule.parameters?.required_status_checks
      if (!Array.isArray(required)) throw new Error('GitHub’s answer left out the checks a rule requires')
      out.push(...required.map((c) => c.context))
    }
    if (rules.length < 100) return out
  }
  throw new Error(`more than ${RULE_PAGES * 100} rules apply, too many to read`)
}

/**
 * What classic branch protection requires, read off the branch itself: that needs only Contents,
 * where `…/branches/<branch>/protection` needs Administration. An answer that does not say is not
 * "none".
 */
async function classicChecks(api, branch, signal) {
  const { protected: guarded, protection } = await github(`${api}/branches/${branch}`, { signal })
  const required = protection?.required_status_checks
  if (Array.isArray(required?.contexts)) return required.enforcement_level === 'off' ? [] : required.contexts
  if (guarded === false || protection?.enabled === false) return []
  throw new Error('GitHub’s answer left out what the branch’s protection requires')
}

/** An issue or pull request number as a path segment; anything else is refused before it reaches a URL. */
function issueNumber(n) {
  const v = Number(n)
  if (!Number.isInteger(v) || v < 1) throw new Error('number is a pull request or issue number, like 42')
  return v
}

/** A login matches an author asked for with or without GitHub's `[bot]`: "renovate" is renovate[bot]. */
export function sameAuthor(login, wanted) {
  const bare = (s) => String(s || '').trim().toLowerCase().replace(/\[bot\]$/, '')
  return !String(wanted || '').trim() || bare(login) === bare(wanted)
}

/** GitHub's many words for how a check went, as the few the rest of this reads. */
const CHECK_WORD = { neutral: 'skipped', skipped: 'skipped', timed_out: 'failure', action_required: 'failure', startup_failure: 'failure', error: 'failure', stale: 'pending' }
const checkResult = (c) => (c.status === 'completed' ? CHECK_WORD[c.conclusion] || c.conclusion : 'pending')

/**
 * Every check on a commit, by name: GitHub's check runs (Actions and apps) and its commit
 * statuses (Jenkins and other CI posting by context) together. The combined `/status` alone,
 * which this tool read before, is blind to Actions: a failed workflow showed as no checks.
 * `[{ name, result }]`, result one of success, failure, pending, skipped (or GitHub's own word).
 *
 * What GitHub refuses is an entry of its own, `unread`, never left out: a pull request whose
 * gitleaks had failed read "1 passed", because the refusal was dropped. With the check runs
 * refused, the Actions runs, which are another permission, still give each workflow's result.
 */
async function commitChecks(api, sha) {
  const checkRuns = async () => {
    const d = await github(`${api}/commits/${sha}/check-runs?per_page=100&filter=latest`).catch(() => null)
    if (d) return (d.check_runs || []).map((c) => ({ name: c.name, result: checkResult(c) }))
    const actions = await github(`${api}/actions/runs?head_sha=${sha}&per_page=100`).catch(() => null)
    if (!actions) return [{ name: 'check runs', result: 'unread' }]
    // Newest first, so the first of a workflow for an event is the one that stands. The event is
    // named: the same commit can pass as a push and fail as a pull request.
    const latest = new Map()
    for (const r of actions.workflow_runs || []) {
      const name = `${r.name} (${r.event})`
      if (!latest.has(name)) latest.set(name, { name, result: checkResult(r) })
    }
    return [...latest.values(), { name: 'checks by apps other than Actions', result: 'unread' }]
  }
  const statuses = async () => {
    const d = await github(`${api}/commits/${sha}/status`).catch(() => null)
    return d ? (d.statuses || []).map((s) => ({ name: s.context, result: CHECK_WORD[s.state] || s.state })) : [{ name: 'commit statuses', result: 'unread' }]
  }
  return (await Promise.all([checkRuns(), statuses()])).flat()
}

/**
 * The same checks for a decision made on them (lane-checks.mjs): `[{ name, result, detail }]`, read to
 * their end or thrown, where `commitChecks` says what it could and drops what is past a page. A
 * green that is only the part that was read would send a failed build on.
 */
export async function githubHeadChecks(repoUrl, sha) {
  const at = `${repoApi(repoUrl)}/commits/${sha}`
  const whole = async (pathname, field) => {
    const items = []
    for (let page = 1; page <= STATUS_PAGES; page++) {
      const got = (await github(`${pathname}${pathname.includes('?') ? '&' : '?'}per_page=100&page=${page}`))[field]
      if (!Array.isArray(got)) throw new Error(`GitHub’s answer held no list of ${field.replace('_', ' ')}`)
      items.push(...got)
      if (got.length < 100) return items
    }
    throw new Error(`more than ${STATUS_PAGES * 100} ${field.replace('_', ' ')} on the commit, too many to read`)
  }
  const [runs, statuses] = await Promise.all([whole(`${at}/check-runs?filter=latest`, 'check_runs'), whole(`${at}/status`, 'statuses')])
  return [
    ...runs.map((c) => ({ name: String(c.name), result: checkResult(c), detail: said(c.output?.title, 200) })),
    ...statuses.map((s) => ({ name: String(s.context), result: CHECK_WORD[s.state] || s.state, detail: said(s.description, 200) })),
  ]
}

/** A head's checks in a few words: what failed and what is still running by name, the rest counted. */
export function checksSummary(checks) {
  if (!checks?.length) return 'no checks'
  const named = (r) => checks.filter((c) => c.result === r).map((c) => c.name)
  const passed = checks.filter((c) => c.result === 'success' || c.result === 'skipped').length
  const failed = checks.filter((c) => !['success', 'skipped', 'pending'].includes(c.result)).map((c) => `${c.name} ${c.result}`)
  return [passed ? `${passed} passed` : '', ...failed, ...named('pending').map((n) => `${n} pending`)].filter(Boolean).join(', ')
}

/**
 * Renovate's own word on whether it will merge a pull request, from the line it writes in the
 * body ("🚦 **Automerge**: Disabled by config. Please merge this manually…"): the first
 * sentence, or `''` on a body Renovate did not write. Hand-merge-only is said nowhere else.
 */
export function renovateAutomerge(body) {
  const m = /\*\*Automerge\*\*:\s*([^\n]*)/.exec(String(body || ''))
  return m ? m[1].split(/\.(\s|$)/)[0].trim() : ''
}

/**
 * Pull requests, newest first: open by default, `branch`'s in any state, filtered by `author`
 * and `label` here (GitHub's list takes neither) and by `base` there. The first hundred are
 * read, and the first `limit` that match are each read again for what the list lacks —
 * mergeable state, the head's checks — a few at a time. `{ total, capped, pulls }`.
 */
export async function githubPulls(repoUrl, { branch = '', author = '', label = '', base = '', state = 'open', limit = 20 } = {}) {
  const api = repoApi(repoUrl)
  const q = new URLSearchParams({ state: branch ? 'all' : ['open', 'closed', 'all'].includes(state) ? state : 'open', per_page: '100' })
  if (branch) q.set('head', `${githubRepoOf(repoUrl).owner}:${branch}`)
  if (base) q.set('base', base)
  const list = await github(`${api}/pulls?${q}`)
  const want = String(label || '').trim().toLowerCase()
  const match = list.filter((p) => sameAuthor(p.user?.login, author) && (!want || (p.labels || []).some((l) => l.name.toLowerCase() === want)))
  const shown = match.slice(0, limit)
  const pulls = []
  for (let i = 0; i < shown.length; i += 5) {
    pulls.push(
      ...(await Promise.all(
        shown.slice(i, i + 5).map(async (p) => {
          const [full, checks] = await Promise.all([github(`${api}/pulls/${p.number}`).catch(() => p), p.head?.sha ? commitChecks(api, p.head.sha) : []])
          return {
            number: p.number,
            title: p.title,
            state: p.merged_at ? 'merged' : p.state,
            draft: Boolean(p.draft),
            author: p.user?.login || '',
            head: p.head?.ref,
            base: p.base?.ref,
            labels: (p.labels || []).map((l) => l.name),
            mergeable: full.mergeable_state || '',
            autoMerge: Boolean(p.auto_merge),
            renovate: renovateAutomerge(p.body),
            created: p.created_at,
            updated: p.updated_at,
            checks,
          }
        })
      ))
    )
  }
  return { total: match.length, capped: list.length >= 100, pulls }
}

/**
 * One pull request whole, for reading before a merge: its text (scrubbed and cut at
 * `bodyChars`), its files with their counts, its head's checks, how much was said on it. The
 * diff is `githubPullDiff`'s, asked for apart, since it can be any size.
 */
export async function githubPullDetail(repoUrl, number, { bodyChars = 8000 } = {}) {
  const api = repoApi(repoUrl)
  const n = issueNumber(number)
  const p = await github(`${api}/pulls/${n}`)
  const [files, checks] = await Promise.all([github(`${api}/pulls/${n}/files?per_page=100`), p.head?.sha ? commitChecks(api, p.head.sha) : []])
  return {
    number: p.number,
    title: p.title,
    state: p.merged_at ? 'merged' : p.state,
    draft: Boolean(p.draft),
    author: p.user?.login || '',
    head: p.head?.ref,
    base: p.base?.ref,
    labels: (p.labels || []).map((l) => l.name),
    mergeable: p.mergeable_state || '',
    autoMerge: Boolean(p.auto_merge),
    url: p.html_url,
    additions: p.additions || 0,
    deletions: p.deletions || 0,
    changedFiles: p.changed_files || files.length,
    comments: (p.comments || 0) + (p.review_comments || 0),
    files: files.map((f) => ({ name: f.filename, status: f.status, additions: f.additions, deletions: f.deletions })),
    checks,
    body: said(p.body, bodyChars),
    seen: seenOf(p, bodyChars),
  }
}

/**
 * A pull request's diff as text, file by file, from GitHub's per-file patches (up to three
 * hundred files); `path` keeps the files under it. GitHub leaves out a binary file's patch and a
 * very large one's, which the header says. The repo's own content, so not scrubbed — as
 * `catalogue_read` is not.
 */
export async function githubPullDiff(repoUrl, number, { path: under = '' } = {}) {
  const api = repoApi(repoUrl)
  const n = issueNumber(number)
  const files = []
  for (let page = 1; page <= 3; page++) {
    const got = await github(`${api}/pulls/${n}/files?per_page=100&page=${page}`)
    files.push(...got)
    if (got.length < 100) break
  }
  const prefix = String(under || '').replace(/^\/+/, '')
  return files
    .filter((f) => !prefix || f.filename === prefix || f.filename.startsWith(prefix.replace(/\/?$/, '/')))
    .map((f) => `diff ${f.filename} (${f.status}${f.previous_filename ? ` from ${f.previous_filename}` : ''}, +${f.additions} −${f.deletions})\n${f.patch ?? '(no text diff: binary, or too large for GitHub to show)'}`)
    .join('\n')
}

/**
 * Issues, not pull requests, the most urgent first and of a priority the oldest: open by default,
 * filtered by `label` there (several with commas, all of which it must carry) and by `author` and
 * words in the title here — how a run finds Renovate's dashboard without its number. The newest
 * `QUEUE_PAGES` hundred are read, pull requests among them. `{ total, capped, issues }`.
 */
export async function githubIssues(repoUrl, { search = '', label = '', author = '', state = 'open', limit = 20 } = {}) {
  const api = repoApi(repoUrl)
  const q = new URLSearchParams({ state: ['open', 'closed', 'all'].includes(state) ? state : 'open' })
  const labels = String(label || '').split(',').map((l) => l.trim()).filter(Boolean)
  if (labels.length) q.set('labels', labels.join(','))
  const { items, more } = await paged(`${api}/issues?${q}`, QUEUE_PAGES)
  const words = String(search || '').toLowerCase().split(/\s+/).filter(Boolean)
  const match = items
    .filter((i) => !i.pull_request && sameAuthor(i.user?.login, author) && words.every((w) => String(i.title).toLowerCase().includes(w)))
    .map((i) => ({ i, priority: queued(i).priority }))
    .sort((a, b) => a.priority.localeCompare(b.priority) || a.i.number - b.i.number)
  return {
    total: match.length,
    capped: more,
    issues: match.slice(0, limit).map(({ i }) => ({ number: i.number, title: i.title, state: i.state, author: i.user?.login || '', labels: labelsOf(i.labels), comments: i.comments || 0, updated: i.updated_at })),
  }
}

/** What closed each issue is only here: the REST list says who closed one, never with what. */
const CLOSED_ISSUES = `query($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
    issues(states: CLOSED, first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number title closedAt
        labels(first: 50) { nodes { name } }
        timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) { nodes { ... on ClosedEvent { closer {
          ... on PullRequest { merged baseRefName }
          ... on Commit { associatedPullRequests(first: 5) { nodes { merged baseRefName } } }
        } } } }
      }
    }
  }
}`

/**
 * The issues last closed by a pull request merged into `base`, newest first, `{ number, title }`:
 * what the repo has now, for the walk test (routines.md). One closed by hand says nothing about the
 * code and is left out, as is any labelled one of `without`. Of the fifty last touched.
 */
export async function githubClosedIssues(repoUrl, { base, without = [], limit = 10 }) {
  repoApi(repoUrl)
  const { owner, repo } = githubRepoOf(repoUrl)
  const asked = await github('/graphql', { method: 'POST', as: OWNER, signal: AbortSignal.timeout(8000), body: { query: CLOSED_ISSUES, variables: { owner, repo } } })
  const nodes = asked.data?.repository?.issues?.nodes
  if (asked.errors?.length || !Array.isArray(nodes)) throw new Error(`GitHub did not give the closed issues: ${(asked.errors || []).map((e) => e?.message).filter(Boolean).join('; ') || 'no reason given'}`)
  const merged = (i) => {
    const closer = i.timelineItems?.nodes?.[0]?.closer
    return [closer, ...(closer?.associatedPullRequests?.nodes || [])].some((p) => p?.merged === true && p.baseRefName === base)
  }
  return nodes
    .filter((i) => merged(i) && !(i.labels?.nodes || []).some((l) => without.includes(l.name.toLowerCase())))
    .sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt))
    .slice(0, limit)
    .map((i) => ({ number: i.number, title: said(i.title, 256) }))
}

/** Open a pull request from a chat's branch to the base: `{ number, url, draft, existing }`, one open for the branch already answered as it is. */
export async function githubCreatePull(repoUrl, { head, base, title, body = '', draft = false }) {
  const r = githubRepoOf(repoUrl)
  if (!r) throw new Error('That repo is not on GitHub')
  const existing = await github(`/repos/${r.owner}/${r.repo}/pulls?state=open&head=${encodeURIComponent(`${r.owner}:${head}`)}&per_page=1`)
  if (existing.length) return { number: existing[0].number, url: existing[0].html_url, draft: Boolean(existing[0].draft), existing: true }
  const pr = await github(`/repos/${r.owner}/${r.repo}/pulls`, { method: 'POST', body: { head, base, title, body, ...(draft ? { draft: true } : {}) } })
  return { number: pr.number, url: pr.html_url, draft: Boolean(pr.draft), existing: false }
}

/** `/repos/<owner>/<repo>` for a GitHub address; anything else is refused in words. */
function repoApi(repoUrl) {
  const r = githubRepoOf(repoUrl)
  if (!r) throw new Error('That repo is not on GitHub')
  return `/repos/${r.owner}/${r.repo}`
}

const plain = (text) => String(text || '').replace(/\r\n/g, '\n').trim()

/** A comment's or an issue's text as a tool answers it: scrubbed, and cut at `max` characters. */
const said = (text, max) => {
  const t = scrub(plain(text))
  return t.length > max ? `${t.slice(0, max)}…(${t.length - max} more characters)` : t
}

/** What tells that an issue's title or body changed. Not `updated_at`: a comment moves that too. */
const textMark = (i) => createHash('sha256').update(JSON.stringify([i.title, i.body || ''])).digest('hex')

/** For `githubIssueEdit`: the words as they stood, and whether a read cut at `bodyChars` gave all of the body. */
const seenOf = (i, bodyChars) => ({ mark: textMark(i), whole: said(i.body, bodyChars) === plain(i.body) })

/**
 * One pull request: by number, else the newest for `branch`, an open one first. Throws a
 * sentence when there is none.
 */
export async function githubPull(repoUrl, { number = 0, branch = '' } = {}) {
  const api = repoApi(repoUrl)
  let n = Number(number) || 0
  if (!n) {
    if (!branch) throw new Error('Name the pull request by number: this chat has opened none')
    const { owner } = githubRepoOf(repoUrl)
    const list = await github(`${api}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=5`)
    const pick = list.find((p) => p.state === 'open') || list[0]
    // `none` tells this answer from a lookup that failed.
    if (!pick) throw Object.assign(new Error(`No pull request for ${branch}`), { none: true })
    n = pick.number
  }
  const p = await github(`${api}/pulls/${n}`)
  return {
    number: p.number,
    title: p.title,
    state: p.merged_at ? 'merged' : p.state,
    mergedAt: p.merged_at || '',
    draft: Boolean(p.draft),
    mergeable: p.mergeable,
    head: p.head?.ref,
    headSha: p.head?.sha,
    // Of an open one it is a trial merge of GitHub's, on no branch.
    mergeSha: (p.merged_at && p.merge_commit_sha) || '',
    // A branch of another repo, or of one since deleted: a chat can fetch neither.
    fork: p.head?.repo?.full_name !== p.base?.repo?.full_name,
    base: p.base?.ref,
    author: p.user?.login || '',
    url: p.html_url,
    body: said(p.body, 8000),
  }
}

/**
 * What was said on a pull request, oldest first, the last `limit`: each review's verdict and
 * text, each line comment with its file and line, and the conversation. A review that only
 * holds line comments has no text of its own and is not listed apart from them. The first
 * hundred of each kind are read (GitHub's page), which `capped` says.
 */
export async function githubPullComments(repoUrl, number, { limit = 20, chars = 2000 } = {}) {
  const api = repoApi(repoUrl)
  number = issueNumber(number)
  const [reviews, inline, talk] = await Promise.all([
    github(`${api}/pulls/${number}/reviews?per_page=100`),
    github(`${api}/pulls/${number}/comments?per_page=100`),
    github(`${api}/issues/${number}/comments?per_page=100`),
  ])
  const verdict = { APPROVED: 'approved', CHANGES_REQUESTED: 'requested changes', COMMENTED: 'commented', DISMISSED: 'review dismissed' }
  const all = [
    ...reviews
      .filter((r) => r.state !== 'PENDING' && (r.body?.trim() || r.state !== 'COMMENTED'))
      .map((r) => ({ at: r.submitted_at, who: r.user?.login || '?', what: verdict[r.state] || r.state.toLowerCase(), body: said(r.body, chars) })),
    ...inline.map((c) => ({
      at: c.created_at,
      who: c.user?.login || '?',
      what: `on ${c.path}${c.line ?? c.original_line ? `:${c.line ?? c.original_line}` : ''}${c.line == null ? ' (outdated)' : ''}${c.in_reply_to_id ? ', replying' : ''}`,
      body: said(c.body, chars),
    })),
    ...talk.map((c) => ({ at: c.created_at, who: c.user?.login || '?', what: 'said', body: said(c.body, chars) })),
  ].sort((a, b) => String(a.at).localeCompare(String(b.at)))
  return { total: all.length, comments: all.slice(-limit), capped: [reviews, inline, talk].some((x) => x.length >= 100) }
}

/** An issue (or a pull request read as one): its text, labels, and its last `comments` comments. */
export async function githubIssue(repoUrl, number, { comments = 10, chars = 2000, bodyChars = 16000 } = {}) {
  const api = repoApi(repoUrl)
  const n = issueNumber(number)
  const i = await github(`${api}/issues/${n}`)
  const replies = i.comments && comments ? await github(`${api}/issues/${n}/comments?per_page=100`) : []
  return {
    number: i.number,
    title: i.title,
    state: i.state_reason && i.state === 'closed' ? `closed (${i.state_reason.replace(/_/g, ' ')})` : i.state,
    pull: Boolean(i.pull_request),
    author: i.user?.login || '',
    labels: (i.labels || []).map((l) => (typeof l === 'string' ? l : l.name)),
    assignees: (i.assignees || []).map((a) => a.login),
    url: i.html_url,
    body: said(i.body, bodyChars),
    seen: seenOf(i, bodyChars),
    total: i.comments || 0,
    comments: replies.slice(-comments).map((c) => ({ at: c.created_at, who: c.user?.login || '?', body: said(c.body, chars) })),
  }
}

// ── writes: issues and reviews ────────────────────────────────────────────────────────

/** The owner's go-ahead on an issue. A tool applies or removes it on their Yes alone (`githubLabelOnYes`). The server's one exception is `githubWalkFixReady`. */
const OWNER_LABEL = 'agent:ready'
/** The owner's word that a stuck pull request is to be reviewed as it is (lane-review.md). */
const AGAIN_LABEL = 'agent:review'
/** The most blockers GitHub takes on one issue. */
const BLOCKERS_MAX = 50

/**
 * A write's list of label names. `agent:ready` is refused here, under every write that sends
 * labels, in any case since GitHub ignores it: a chat that could apply it would approve its own
 * issue. `agent:review` may be taken off and not put on: the event is under the owner's account, and the
 * lane would read it as theirs, so it too goes on by `githubLabelOnYes` alone. Strings only, since GitHub also reads `{ name }` objects, which would slip a name past;
 * no `.` or `..`, which in a URL path would aim a removal at something else.
 */
function labelNames(given, what) {
  if (given === undefined || given === null) return []
  if (!Array.isArray(given) || given.some((l) => typeof l !== 'string')) throw new Error(`${what} is a list of label names`)
  const names = [...new Set(given.map((l) => l.trim()).filter(Boolean))]
  if (names.some((l) => l.toLowerCase() === OWNER_LABEL)) throw new Error(`${OWNER_LABEL} is the owner's label: github_issue_label's \`ready\` asks them to apply it, and it comes off only by their hand or their Yes. Nothing was changed.`)
  if (what !== 'remove' && names.some((l) => l.toLowerCase() === AGAIN_LABEL)) throw new Error(`${AGAIN_LABEL} is how the owner has a pull request reviewed again: only they put it on, on GitHub or by their Yes to github_issue_label's \`review\`. Nothing was changed.`)
  if (names.some((l) => l === '.' || l === '..')) throw new Error('"." and ".." are not label names')
  return names
}

function textOf(value, what) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${what} is empty`)
  return value
}

/**
 * Runs a write; a refusal for want of a permission comes back naming it, since GitHub's own
 * words, "Resource not accessible by personal access token", do not say which one.
 */
async function writing(permission, call) {
  try {
    return await call()
  } catch (err) {
    if (err?.status !== 403 || !/not accessible/i.test(err.message)) throw err
    throw Object.assign(new Error(`${err.message}. The token in Settings › Integrations › GitHub needs the ${permission} permission set to Read and write on this repo: change it on GitHub (and check the token's Repository access), then try again.`), { status: 403 })
  }
}

const labelsOf = (list) => (list || []).map((l) => (typeof l === 'string' ? l : l.name))

/**
 * File an issue, `blockedBy` recorded as GitHub's own issue dependencies. `{ number, url,
 * labels, author, blockedBy, unlinked }`. Every blocker is read before the issue is made, and one that
 * then cannot be linked is answered in `unlinked` rather than thrown: an error after the issue
 * exists reads as "nothing happened", and the retry files it twice.
 */
export async function githubIssueCreate(repoUrl, { title, body, labels, blockedBy } = {}) {
  const api = repoApi(repoUrl)
  const names = labelNames(labels, 'labels')
  const fields = { title: textOf(title, 'title'), body: textOf(body, 'body'), ...(names.length ? { labels: names } : {}) }
  if (blockedBy && (!Array.isArray(blockedBy) || blockedBy.length > BLOCKERS_MAX)) throw new Error(`blockedBy is a list of up to ${BLOCKERS_MAX} issue numbers`)
  const numbers = [...new Set((blockedBy || []).map(issueNumber))]
  return writing('Issues', async () => {
    const blockers = []
    for (const n of numbers) {
      const found = await github(`${api}/issues/${n}`).catch((err) => {
        throw err.status === 404 ? new Error(`blockedBy: there is no issue #${n}. No issue was filed.`) : err
      })
      if (found.pull_request) throw new Error(`blockedBy: #${n} is a pull request, and only an issue can block one. No issue was filed.`)
      blockers.push({ number: n, id: found.id })
    }
    const made = await github(`${api}/issues`, { method: 'POST', body: fields })
    const linked = []
    const unlinked = []
    for (const b of blockers) {
      await github(`${api}/issues/${made.number}/dependencies/blocked_by`, { method: 'POST', body: { issue_id: b.id } }).then(
        () => linked.push(b.number),
        (err) => unlinked.push({ number: b.number, why: err.message })
      )
    }
    return { number: made.number, url: made.html_url, labels: labelsOf(made.labels), author: made.user?.login || '', blockedBy: linked, unlinked }
  })
}

/** A comment or a review sent with whoever's name is on: the owner's token, and it is written down as not theirs (owner-posts.mjs). */
const posted = (api, number, kind, text, send) => (githubIdentity() === OWNER ? noted({ repo: repoAt(api), number, kind, text }, send) : send())

/** Comment on an issue, or on a pull request's conversation. `{ number, url, at }`, `at` by GitHub's clock. */
export async function githubIssueComment(repoUrl, number, body) {
  const api = repoApi(repoUrl)
  const n = issueNumber(number)
  const text = textOf(body, 'body')
  const c = await writing('Issues (for a pull request, Pull requests)', () => posted(api, n, 'comment', text, () => github(`${api}/issues/${n}/comments`, { method: 'POST', body: { body: text } })))
  return { number: n, url: c.html_url, at: c.created_at || '' }
}

/**
 * Add and remove labels, one at a time on the way out so the ones not named are left alone.
 * `{ number, labels, absent }`: what it carries now, and what was not there to remove.
 */
export async function githubIssueLabel(repoUrl, number, { add, remove } = {}) {
  const api = repoApi(repoUrl)
  const n = issueNumber(number)
  const adding = labelNames(add, 'add')
  const removing = labelNames(remove, 'remove')
  if (!adding.length && !removing.length) throw new Error('Name a label to add or to remove')
  const at = `${api}/issues/${n}/labels`
  return writing('Issues (for a pull request, Pull requests)', async () => {
    let labels = adding.length ? await github(at, { method: 'POST', body: { labels: adding } }) : null
    const absent = []
    for (const name of removing) {
      try {
        labels = await github(`${at}/${encodeURIComponent(name)}`, { method: 'DELETE' })
      } catch (err) {
        if (err.status !== 404) throw err
        absent.push(name)
      }
    }
    // Also what tells a missing issue from a missing label: this read is a 404 for the first.
    labels ||= await github(`${at}?per_page=100`)
    return { number: n, labels: labelsOf(labels), absent }
  })
}

/**
 * Rewrite the title, body or both of an issue or a pull request: `{ number, url, changed, seen }`, `changed` the fields that
 * differed. `seen` is from the chat's last read (`githubIssue`, `githubPullDetail`), so nobody's words
 * are written over unread. Refused on an issue with any `agent:` label: the owner said yes to the words as they stood,
 * and a build may be reading them; a pull request's words are nobody's yes. It goes out on the owner's token, so it is written down as a
 * chat's (owner-posts.mjs) and the lane does not take it for theirs.
 */
export async function githubIssueEdit(repoUrl, number, { title, body, seen } = {}) {
  const api = repoApi(repoUrl)
  const n = issueNumber(number)
  const given = { ...(title === undefined ? {} : { title: textOf(title, 'title') }), ...(body === undefined ? {} : { body: textOf(body, 'body') }) }
  if (!Object.keys(given).length) throw new Error('Give a new title, body or both')
  if (!seen) throw new Error(`Read #${n} with github_issue first, so nobody's words are lost. Nothing was changed.`)
  const look = async () => {
    const i = await reading(() => github(`${api}/issues/${n}`))
    const held = i.pull_request ? [] : labelsOf(i.labels).filter((l) => l.toLowerCase().startsWith('agent:'))
    if (held.length) throw new Error(`#${n} is labelled ${held.join(' and ')}, so its words stand: take the label off first (${OWNER_LABEL} is the owner's to take off, on GitHub). Nothing was changed.`)
    if (textMark(i) !== seen.mark) throw new Error(`#${n} changed since you read it: read it again with github_issue. Nothing was changed.`)
    if ('body' in given && !seen.whole) throw new Error(`github_issue did not give you all of #${n}'s body (too long, or partly redacted), so a rewrite would lose words: edit it on GitHub. Nothing was changed.`)
    return i
  }
  const was = await look()
  const fields = Object.fromEntries(Object.entries(given).filter(([k, v]) => plain(v) !== plain(was[k])))
  if (!Object.keys(fields).length) return { number: n, url: was.html_url, changed: [], seen }
  // The labels and the words again, just before writing: either may have moved since.
  const send = async () => {
    await look().catch((err) => {
      throw Object.assign(err, { unsent: true })
    })
    return github(`${api}/issues/${n}`, { method: 'PATCH', body: fields })
  }
  const changed = Object.keys(fields).map((k) => (k === 'body' ? 'text' : k))
  const made = await writing(was.pull_request ? 'Pull requests' : 'Issues', () => (githubIdentity() === OWNER ? notedEdit({ repo: repoAt(api), number: n, fields: changed }, send) : send()))
  // What was read plus what was sent, not GitHub's answer: that holds words somebody changed since
  // the second look, which the chat has never seen and its next edit would then write over.
  return { number: n, url: made.html_url, changed, seen: { mark: textMark({ ...was, ...fields }), whole: 'body' in fields || seen.whole } }
}

/** What GitHub calls why an issue closed, as a person says it. */
const CLOSE_REASONS = { completed: 'completed', not_planned: 'not planned' }

/**
 * Close an issue, or a pull request unmerged, once the owner says yes, asked every time:
 * `{ number, pull }`, or `{ refused }`, the sentence to answer with. The card's number, title and
 * branch are read from GitHub, never the session's words for them; `comment`, which goes first, is
 * on it too. A pull request's branch is left as it is, and `reason` says nothing of one.
 */
export async function githubCloseOnYes(repoUrl, number, { reason, comment = '', name, ask }) {
  const api = repoApi(repoUrl)
  const n = issueNumber(number)
  if (!Object.hasOwn(CLOSE_REASONS, reason)) throw new Error(`close is one of ${Object.keys(CLOSE_REASONS).join(', ')}`)
  const look = async () => {
    const i = await reading(() => github(`${api}/issues/${n}`))
    if (i.state !== 'open') throw new Error(`#${n} is already closed. Nothing was changed.`)
    if (!i.pull_request) return { title: i.title, pull: false }
    const p = await github(`${api}/pulls/${n}`)
    return { title: i.title, pull: true, branch: p.head?.ref }
  }
  const { title, pull, branch } = await look()
  const how = pull ? 'closed, not merged' : `closed as ${CLOSE_REASONS[reason]}`
  const answer = await ask(`Close ${pull ? 'pull request ' : ''}#${n} “${said(title, 256)}” on ${name} ${pull ? 'without merging it' : `as ${CLOSE_REASONS[reason]}`}?`, `close #${n}`, {
    kind: 'files',
    title: `To be ${how}`,
    files: [`#${n} ${said(title, 256)}`, ...(pull ? [`Branch ${branch}, which is kept`] : []), ...(comment ? [`With this comment: ${said(comment, 2000)}`] : [])],
  })
  if (answer !== true) return { refused: answer }
  if ((await look()).title !== title) throw new Error(`#${n} was renamed while the owner was asked. Nothing was changed.`)
  if (comment) await githubIssueComment(repoUrl, n, comment)
  try {
    if (pull) await writing('Pull requests', () => github(`${api}/pulls/${n}`, { method: 'PATCH', body: { state: 'closed' } }))
    else await writing('Issues', () => githubIssueClose(repoUrl, n, reason))
  } catch (err) {
    throw new Error(`${comment ? 'The comment is posted, do not post it again, but ' : ''}#${n} was not closed: ${err.message}`)
  }
  return { number: n, pull }
}

const VERDICTS = { approve: 'APPROVE', request_changes: 'REQUEST_CHANGES', comment: 'COMMENT' }

/**
 * Whether a refused verdict was refused because the token's account opened the pull request:
 * GitHub's words for it, else its own answers to who opened it and who the token is.
 */
async function ownPull(err, api, n) {
  if (/your own pull request/i.test(err.message)) return true
  try {
    const [me, pr] = await Promise.all([github('/user'), github(`${api}/pulls/${n}`)])
    return Boolean(me.login) && me.login === pr.user?.login
  } catch {
    return false
  }
}

/**
 * One review: a verdict, its text and its line comments, posted together or not at all.
 * GitHub refuses an approval or a request for changes from the pull request's author, so that
 * one is posted as a comment whose first line is `Outpost verdict: <verdict>`
 * (integrations-ci.md), and `asComment` says so. `commit` is the one it was read at, else GitHub takes
 * the head. `{ number, url, comments, asComment }`.
 */
export async function githubPullReview(repoUrl, number, { verdict, body, comments, commit = '' } = {}) {
  const api = repoApi(repoUrl)
  const n = issueNumber(number)
  if (!Object.hasOwn(VERDICTS, verdict)) throw new Error(`verdict is one of ${Object.keys(VERDICTS).join(', ')}`)
  const text = textOf(body, 'body')
  if (comments && !Array.isArray(comments)) throw new Error('comments is a list of { path, line, body }')
  const lines = (comments || []).map((c, i) => {
    const line = Number(c?.line)
    if (typeof c?.path !== 'string' || !c.path.trim() || !Number.isInteger(line) || line < 1 || typeof c.body !== 'string' || !c.body.trim()) throw new Error(`comments[${i}] needs a path, a line number and a body`)
    return { path: c.path, line, side: 'RIGHT', body: c.body }
  })
  const post = (event, said) => posted(api, n, 'review', said, () => github(`${api}/pulls/${n}/reviews`, { method: 'POST', body: { event, body: said, ...(commit ? { commit_id: commit } : {}), ...(lines.length ? { comments: lines } : {}) } }))
  return writing('Pull requests', async () => {
    let asComment = false
    let review
    try {
      try {
        review = await post(VERDICTS[verdict], text)
      } catch (err) {
        if (err.status !== 422 || verdict === 'comment' || !(await ownPull(err, api, n))) throw err
        review = await post('COMMENT', `Outpost verdict: ${verdict}\n\n${text}`)
        asComment = true
      }
    } catch (err) {
      if (err.status !== 422 || !lines.length) throw err
      throw Object.assign(new Error(`${err.message}. Nothing was posted; each line comment must be on a line the diff shows (github_pull with diff).`), { status: 422 })
    }
    return { number: n, url: review.html_url, comments: lines.length, asComment }
  })
}

// ── the queue: which issue is built next ──────────────────────────────────────────────

/** The labels that take an issue out of the queue, the ones waiting on a person first. */
const HELD_LABELS = ['agent:stuck', 'agent:needs-you', 'agent:review', 'agent:working']
/** Pages of a hundred open issues read: the ready ones, and for the queue's counts all of them. */
const QUEUE_PAGES = 3
/** Ready issues whose label and blockers are read, in order. GitHub's blocked ones are not counted. */
const QUEUE_CHECKED = 20
/** Pages of an issue's events read for who applied the label; a longer history counts as unreadable. */
const EVENT_PAGES = 10

/**
 * Who the owner is: the saved token's own user. The one place that says so, for when another
 * identity acts beside the token.
 */
async function issueOwner() {
  // As the owner whoever is asking: an app's token has no user.
  const login = String((await github('/user', { as: OWNER })).login || '').toLowerCase()
  if (!login) throw new Error('GitHub did not say whose the saved token is, so no issue can be taken')
  return (who) => String(who || '').toLowerCase() === login
}

/** A refusal to read for want of a permission comes back naming it, as `writing`'s does. */
async function reading(call) {
  try {
    return await call()
  } catch (err) {
    if (err?.status !== 403 || !/not accessible/i.test(err.message)) throw err
    throw Object.assign(new Error(`${err.message}. The token in Settings › Integrations › GitHub needs the Issues permission, at least Read-only, on this repo`), { status: 403 })
  }
}

/** A list read a hundred at a time, `pages` at most: `{ items, more }`, `more` when its end was not reached. */
async function paged(pathname, pages) {
  const items = []
  for (let page = 1; page <= pages; page++) {
    const got = await reading(() => github(`${pathname}${pathname.includes('?') ? '&' : '?'}per_page=100&page=${page}`))
    if (!Array.isArray(got)) throw new Error('GitHub answered something that is not a list')
    items.push(...got)
    if (got.length < 100) return { items, more: false }
  }
  return { items, more: true }
}

/** An open issue as the queue reads it: its labels in lower case, as GitHub compares them. */
function queued(i) {
  const labels = labelsOf(i.labels).map((l) => l.toLowerCase())
  // `p0`–`p3`, none reading as p2, and of several the most urgent.
  const weights = labels.map((l) => /^p([0-3])$/.exec(l)?.[1]).filter(Boolean)
  return {
    number: i.number,
    title: i.title,
    priority: `p${weights.length ? Math.min(...weights) : 2}`,
    ready: labels.includes(OWNER_LABEL),
    held: HELD_LABELS.filter((l) => labels.includes(l)),
    blockers: i.issue_dependencies_summary?.blocked_by || 0,
    body: i.body,
  }
}

/** The open issues that carry `query`, lowest number first, pull requests left out. */
async function openIssues(api, query = '') {
  const { items, more } = await paged(`${api}/issues?state=open&sort=created&direction=asc${query}`, QUEUE_PAGES)
  return { issues: items.filter((i) => !i.pull_request).map(queued), more }
}

/** The open `agent:ready` issues in the order they are built: lowest p first, then lowest number. */
async function readyIssues(api) {
  const { issues, more } = await openIssues(api, `&labels=${encodeURIComponent(OWNER_LABEL)}`)
  return { ready: issues.filter((i) => i.ready).sort((a, b) => a.priority.localeCompare(b.priority) || a.number - b.number), more }
}

/** An issue's events in the order they happened. */
const inOrder = (events) => [...events].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || a.id - b.id)

/** The last time `agent:ready` went on or came off. */
const readyEvent = (events) => inOrder(events.filter((e) => (e.event === 'labeled' || e.event === 'unlabeled') && String(e.label?.name).toLowerCase() === OWNER_LABEL)).at(-1)

/** `owner/name` of an API path, as the server's record of its walk-fix issues has it. */
const repoAt = (api) => api.slice('/repos/'.length)

/** The record of an issue when `who`, who labelled it, is the server itself, else null. */
async function serversOwn(api, number, who) {
  const fix = await walkFixAt(repoAt(api), number)
  return fix?.by && String(who || '').toLowerCase() === fix.by.toLowerCase() ? fix : null
}

/**
 * Why `agent:ready`, as it stands on an issue, is not the owner's, or `''`. It is the latest
 * application since the label was last removed that counts, so the events are read to their end:
 * an owner's old one must not stand in for somebody else's current one. The server's own counts on
 * an issue in its record of walk fixes alone, open there and reading exactly as it was written
 * (lane.md, *The walk-fix issue*); no label is looked at for that.
 */
async function labelRefusal(api, issue, isOwner) {
  const { number } = issue
  const { items, more } = await paged(`${api}/issues/${number}/events`, EVENT_PAGES)
  if (more) return `who applied ${OWNER_LABEL} cannot be read: its history is over ${EVENT_PAGES * 100} events`
  const last = readyEvent(items)
  if (last?.event !== 'labeled') return `GitHub has no record of who applied ${OWNER_LABEL}`
  if (isOwner(last.actor?.login)) return ''
  const fix = await serversOwn(api, number, last.actor?.login)
  if (asWritten(fix, issue)) return ''
  if (fix) return `Outpost wrote this issue, and it was edited or closed since, so it needs your own ${OWNER_LABEL}: take the label off and put it on again`
  return `${OWNER_LABEL} was applied by ${last.actor?.login || 'an account GitHub does not name'}, not by the owner`
}

/**
 * What blocks an issue and is still open: `{ why, on }`, `why` '' for nothing. `on` is the number of
 * its one open blocker, where that is an issue of this repo and all of it was read: the only kind
 * the agent lane may build on top of (lane-review.md, *A stack*). A blocker may be another repo's issue.
 */
async function blockerRefusal(api, issue) {
  const { items, more } = await paged(`${api}/issues/${issue.number}/dependencies/blocked_by`, 2)
  if (more) return { why: 'it has more blockers than can be read', on: 0 }
  const open = items.filter((b) => b.state !== 'closed')
  // GitHub's own count, on the issue: a blocker the token cannot see is counted and not listed.
  if (issue.blockers > open.length) return { why: `GitHub counts more open blockers (${issue.blockers}) than it lists (${open.length}): the token may not be able to read the rest`, on: 0 }
  const here = api.slice('/repos/'.length).toLowerCase()
  const name = (b) => {
    const repo = String(b.repository_url || '').split('/repos/')[1] || ''
    return `${repo && repo.toLowerCase() !== here ? repo : ''}#${b.number}`
  }
  if (!open.length) return { why: '', on: 0 }
  return { why: `blocked by ${open.map(name).join(', ')}`, on: open.length === 1 && !open[0].pull_request && name(open[0]) === `#${open[0].number}` ? open[0].number : 0 }
}

/**
 * Every reason a ready issue waits, `{ waits, on }`: `on` is its blocker's number when that is the
 * only reason. A read that fails is a reason: unreadable is never free to take.
 */
async function waitsFor(api, issue, isOwner) {
  const [label, blocked] = await Promise.all([
    labelRefusal(api, issue, isOwner).catch((err) => `who applied ${OWNER_LABEL} could not be read (${err.message})`),
    blockerRefusal(api, issue).catch((err) => ({ why: `its blockers could not be read (${err.message})`, on: 0 })),
  ])
  return { waits: [label, blocked.why].filter(Boolean), on: label ? 0 : blocked.on }
}

/**
 * The ready issues no label holds, in order, each with why it `waits` (nothing for one that can
 * be taken), and how many were left `unchecked`. `first` stops at the first that can be taken.
 * One GitHub counts as blocked cannot be it, so it takes none of the `QUEUE_CHECKED`: twenty
 * blocked issues at the head of the queue must not hide the one that unblocks them. `after` is the
 * issues that hold nothing up as a sole blocker, since their work can be built on (`nextIssue`).
 */
async function walkQueue(api, ready, { first = false, after = [] } = {}) {
  const entries = []
  let isOwner
  let checks = QUEUE_CHECKED
  let named = QUEUE_CHECKED
  let unchecked = 0
  for (const issue of ready.filter((i) => !i.held.length)) {
    if (issue.blockers) {
      if (first && !(after.length && issue.blockers === 1)) continue
      if (!named) {
        entries.push({ ...issue, waits: [`blocked by ${issue.blockers} open issue${issue.blockers === 1 ? '' : 's'}`] })
        continue
      }
      named--
    } else {
      if (!checks) {
        unchecked++
        continue
      }
      checks--
    }
    isOwner ||= await issueOwner()
    const { waits, on } = await waitsFor(api, issue, isOwner)
    entries.push({ ...issue, waits, on })
    if (first && (!waits.length || after.includes(on))) break
  }
  return { entries, unchecked }
}

/**
 * The next issue to build: open, `agent:ready` applied by the owner, held by no other label,
 * blocked by no open issue, lowest p then lowest number. `{ number, title, priority, body }`, the
 * body scrubbed and cut as `githubIssue`'s is, or null when none can be taken. `skip` is numbers
 * the caller cannot take now, passed over rather than holding up the ones after them. `after` is
 * issues whose approved pull request can be built on (lane-review.md, *A stack*): one of them does not
 * block, and an issue only it blocks is answered with its number as `on`.
 */
export async function nextIssue(repoUrl, { bodyChars = 16000, skip = [], after = [] } = {}) {
  const api = repoApi(repoUrl)
  const { ready } = await readyIssues(api)
  const { entries } = await walkQueue(api, ready.filter((i) => !skip.includes(i.number)), { first: true, after })
  const found = entries.find((e) => !e.waits.length || after.includes(e.on))
  return found ? { number: found.number, title: found.title, priority: found.priority, body: said(found.body, bodyChars), ...(found.waits.length ? { on: found.on } : {}) } : null
}

/**
 * What is outstanding on a repo: `ready` (`walkQueue`'s, with `next` the first that can be
 * taken), `held` (every open issue another `agent:` label holds, the ones waiting on a person
 * first) and `others` (the rest of the open ones). `unchecked`, `moreReady` and `moreOpen` say
 * what was left unread.
 */
export async function issueQueue(repoUrl) {
  const api = repoApi(repoUrl)
  const [{ ready, more: moreReady }, all] = await Promise.all([readyIssues(api), openIssues(api)])
  const { entries, unchecked } = await walkQueue(api, ready)
  // Both lists, since either may have been cut where the other was not.
  const open = [...new Map([...all.issues, ...ready].map((i) => [i.number, i])).values()]
  const rank = (i) => HELD_LABELS.indexOf(i.held[0])
  return {
    next: entries.find((e) => !e.waits.length) || null,
    ready: entries,
    held: open.filter((i) => i.held.length).sort((a, b) => rank(a) - rank(b) || a.number - b.number),
    others: open.filter((i) => !i.held.length && !i.ready).sort((a, b) => a.number - b.number),
    unchecked,
    moreReady,
    moreOpen: all.more,
  }
}

/**
 * Whether a repo's issues or pull requests moved since `etag`, for the look (lane.md, *The
 * look*): `{ unchanged, etag }`, one request, a 304 costing nothing of the rate limit. Closed ones
 * are asked for too: a list of the open ones only would lose an issue closed beyond its first page
 * without that page changing.
 */
export async function githubChanges(repoUrl, etag = '') {
  const got = await github(`${repoApi(repoUrl)}/issues?state=all&sort=updated&direction=desc&per_page=100`, { etag })
  return { unchanged: !!got.unchanged, etag: got.etag }
}

// ── the agent lane's own calls ────────────────────────────────────────────────────────

/** What Outpost puts on an issue as its build goes. `agent:ready` is not among them: here it only ever comes off. */
const LANE_LABELS = HELD_LABELS

/**
 * Move an issue between the lane's labels (lane.md). For the server's own code: no tool reaches
 * it, since it takes `agent:ready` off, which `githubIssueLabel` refuses to anybody. The new one
 * goes on before the old ones come off, so an Outpost that dies between the two leaves an issue
 * that is held, never one that no label says anything about.
 */
export async function githubLaneLabels(repoUrl, number, { add = '', remove = [] } = {}) {
  if (add && !LANE_LABELS.includes(add)) throw new Error(`The lane does not apply ${add}`)
  const at = `${repoApi(repoUrl)}/issues/${issueNumber(number)}/labels`
  if (add) await github(at, { method: 'POST', body: { labels: [add] } })
  for (const name of remove) {
    await github(`${at}/${encodeURIComponent(name)}`, { method: 'DELETE' }).catch((err) => {
      if (err.status !== 404) throw err
    })
  }
}

/** Title edits are in the events; body edits are only here. The two texts come in the same answer as the edits, so what is judged is what is built. */
const ISSUE_TEXT = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      title body state lastEditedAt
      userContentEdits(first: 100) { nodes { editedAt editor { login } } pageInfo { hasNextPage } }
    }
  }
}`

/**
 * An issue's text as the owner approved it: `{ title, body, approvedAt, edited }`, `edited` null or
 * `{ who, at, what }`, the last edit since by anybody else. Approved is when they labelled it
 * `agent:ready`, or `since`, that time as kept from a build before this one, or with `was` the last
 * time they did, though the label is off since. Throws whenever GitHub
 * leaves any of it unsaid: an edit nobody could rule out is somebody else's words run as the owner's.
 * A walk-fix that reads exactly as the server wrote it has `own`, and the server's label approves it.
 */
export async function githubApprovedIssue(repoUrl, number, { since = '', was = false } = {}) {
  const api = repoApi(repoUrl)
  const n = issueNumber(number)
  const { owner, repo } = githubRepoOf(repoUrl)
  // GraphQL answers a refusal with 200 and `errors`.
  const asked = await github('/graphql', { method: 'POST', as: OWNER, body: { query: ISSUE_TEXT, variables: { owner, repo, number: n } } })
  if (asked.errors?.length) throw new Error(`GitHub did not give the edits of #${n}: ${asked.errors.map((e) => e?.message).filter(Boolean).join('; ') || 'no reason given'}`)
  const issue = asked.data?.repository?.issue
  if (!issue || typeof issue.title !== 'string' || typeof issue.body !== 'string') throw new Error(`GitHub did not give the text of #${n}`)
  if (issue.state !== 'OPEN') throw new Error(`#${n} is not open`)
  const edits = issue.userContentEdits
  if (issue.lastEditedAt === undefined || !Array.isArray(edits?.nodes) || edits.pageInfo?.hasNextPage !== false) throw new Error(`GitHub did not give every edit of #${n}`)
  // The events after the text: a rename between the two is then one that was seen.
  const isOwner = await issueOwner()
  const { items, more } = await paged(`${api}/issues/${n}/events`, EVENT_PAGES)
  if (more) throw new Error(`the history of #${n} is over ${EVENT_PAGES * 100} events`)
  const text = { title: said(issue.title, 256), body: said(issue.body, Infinity) }
  const own = asWritten(await walkFixAt(repoAt(api), n), issue) ? { own: true } : {}
  let approvedAt = since
  let server = false
  if (!since) {
    const last = readyEvent(was ? items.filter((e) => e.event === 'labeled') : items)
    server = Boolean(own.own && last?.event === 'labeled' && (await serversOwn(api, n, last.actor?.login)))
    if (!server && (last?.event !== 'labeled' || !isOwner(last.actor?.login))) throw new Error(`GitHub does not say the owner labelled #${n} ${OWNER_LABEL}`)
    approvedAt = last.created_at
  }
  // Word for word what the server wrote, so an edit since was put back, and there is nothing to judge.
  if (server) return { ...text, approvedAt, edited: null, ...own }
  const from = Date.parse(approvedAt)
  const all = [
    ...edits.nodes.map((e) => ({ who: e?.editor?.login || '', at: e?.editedAt, what: 'text' })),
    ...items.filter((e) => e.event === 'renamed').map((e) => ({ who: e.actor?.login || '', at: e.created_at, what: 'title' })),
  ]
  if (!Number.isFinite(from) || all.some((e) => !Number.isFinite(Date.parse(e.at)))) throw new Error(`GitHub gave an edit of #${n} with no time`)
  // GitHub's clock shows whole seconds, so the same second counts as after.
  const after = all.filter((e) => Date.parse(e.at) >= from)
  if (issue.lastEditedAt && Date.parse(issue.lastEditedAt) >= from && !after.some((e) => e.what === 'text')) throw new Error(`GitHub says #${n} was edited and not by whom`)
  // A chat's edit goes out on the owner's token, so GitHub names the owner: the record says whose it was.
  const chats = await chatEditedSince(repoAt(api), n, from)
  const others = after.map((e) => (isOwner(e.who) && chats.has(e.what) ? { ...e, chat: true } : e)).filter((e) => e.chat || !isOwner(e.who))
  const edited = others.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1) || null
  return { ...text, approvedAt, edited, ...own }
}

/**
 * What the owner said on a pull request after `since`, oldest first: comments, line comments and
 * reviews with a text: `{ said: [{ at, what, body }], unsure }`. Everybody else's words are left out here,
 * a chat's posted with the owner's token among them (owner-posts.mjs), so no caller can act on them;
 * `unsure` is when something was said that is too old to tell. Throws while that cannot be told. A line comment is as old as the review it came in: written before `since` and
 * sent after it, its own time would hide it.
 */
export async function githubOwnerSaid(repoUrl, number, since) {
  const api = repoApi(repoUrl)
  const n = issueNumber(number)
  const from = Date.parse(since)
  if (!Number.isFinite(from)) throw new Error('since is a time')
  const isOwner = await issueOwner()
  const asked = Date.now()
  const query = `?since=${encodeURIComponent(new Date(from).toISOString())}`
  const [talk, lines, reviews] = await Promise.all([paged(`${api}/issues/${n}/comments${query}`, 3), paged(`${api}/pulls/${n}/comments`, EVENT_PAGES), paged(`${api}/pulls/${n}/reviews`, 3)])
  if (talk.more || lines.more || reviews.more) throw new Error(`more was said on #${n} than can be read`)
  const sentAt = new Map(reviews.items.map((r) => [r.id, r.submitted_at]))
  const items = [
    ...talk.items.map((c) => ({ kind: 'comment', id: c.id, at: c.created_at, owner: isOwner(c.user?.login), what: 'comment', body: c.body })),
    ...lines.items.map((c) => ({ kind: 'review', line: true, id: c.pull_request_review_id, at: sentAt.get(c.pull_request_review_id) || c.created_at, owner: isOwner(c.user?.login), what: `on ${c.path}${c.line ? `:${c.line}` : ''}`, body: c.body })),
    ...reviews.items.filter((r) => r.state !== 'PENDING').map((r) => ({ kind: 'review', id: r.id, at: r.submitted_at, owner: isOwner(r.user?.login), what: 'review', body: r.body })),
  ]
  const { theirs, unsure } = await tellApart({ repo: repoAt(api), number: n, items, from, asked })
  const after = (list) => list.filter((c) => Date.parse(c.at) > from && String(c.body || '').trim()).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  return { said: after(theirs).map(({ at, what, body }) => ({ at, what, body: said(body, 8000) })), unsure: after(unsure).map((c) => c.at) }
}

/** Who last marked a pull request ready for review: `{ who, owner }`. Throws when GitHub does not say. */
export async function githubReadyBy(repoUrl, number) {
  const n = issueNumber(number)
  const { items, more } = await paged(`${repoApi(repoUrl)}/issues/${n}/events`, EVENT_PAGES)
  const last = inOrder(items.filter((e) => e.event === 'ready_for_review')).at(-1)
  if (more || !last) throw new Error(`GitHub does not say who marked #${n} ready`)
  const isOwner = await issueOwner()
  return { who: last.actor?.login || '', owner: isOwner(last.actor?.login) }
}

/** Who last put a label on an issue, and when: `{ who, owner, at }`, `who` '' when nobody is known to have. Throws when its history cannot be read whole. */
export async function githubLabelledBy(repoUrl, number, label) {
  const n = issueNumber(number)
  const { items, more } = await paged(`${repoApi(repoUrl)}/issues/${n}/events`, EVENT_PAGES)
  if (more) throw new Error(`the history of #${n} is over ${EVENT_PAGES * 100} events`)
  const last = inOrder(items.filter((e) => e.event === 'labeled' && String(e.label?.name).toLowerCase() === label)).at(-1)
  const who = last?.actor?.login || ''
  return { who, owner: Boolean(who) && (await issueOwner())(who), at: last?.created_at || '' }
}

/**
 * The open pull requests `who` opened from a branch of the repo itself, each with the issue its text
 * closes: `[{ number, url, draft, branch, base, sha, issue }]`. How the lane finds one its books do not have.
 */
export async function githubOpenPullsBy(repoUrl, who) {
  const { items, more } = await paged(`${repoApi(repoUrl)}/pulls?state=open`, QUEUE_PAGES)
  if (more) throw new Error('more pull requests are open than can be read')
  return items
    .filter((p) => p.user?.login?.toLowerCase() === who.toLowerCase() && p.head?.repo?.full_name === p.base?.repo?.full_name)
    .map((p) => ({ number: p.number, url: p.html_url, draft: Boolean(p.draft), branch: p.head?.ref, base: p.base?.ref, sha: p.head?.sha, issue: Number(/\bcloses\s+#(\d+)\b/i.exec(p.body || '')?.[1]) || 0 }))
}

/** The head of every open pull request from a branch of the repo itself, `[{ number, sha }]`: a fork's is code nobody with a say here pushed. */
export async function githubOpenHeads(repoUrl) {
  const { items, more } = await paged(`${repoApi(repoUrl)}/pulls?state=open`, QUEUE_PAGES)
  if (more) throw new Error('more pull requests are open than can be read')
  return items.filter((p) => p.head?.repo?.full_name && p.head.repo.full_name === p.base?.repo?.full_name).map((p) => ({ number: p.number, sha: p.head.sha }))
}

/** Whether an open pull request of the repo comes from `branch` or goes into it. */
export async function githubBranchInUse(repoUrl, branch) {
  const api = repoApi(repoUrl)
  const { owner } = githubRepoOf(repoUrl)
  const open = async (q) => {
    const list = await github(`${api}/pulls?state=open&${q}&per_page=1`)
    if (!Array.isArray(list)) throw new Error(`GitHub did not say which pull requests use ${branch}`)
    return list.length > 0
  }
  return (await open(`head=${encodeURIComponent(`${owner}:${branch}`)}`)) || (await open(`base=${encodeURIComponent(branch)}`))
}

// ── a stack of pull requests (lane-review.md, *A stack*) ──

/** The pull request whose head is `branch`, an open one first, else the newest: `{ number, state, base, sha, mergedAt, mergeSha, author, issue }`, or null when there is none. */
export async function githubPullFrom(repoUrl, branch) {
  const api = repoApi(repoUrl)
  const { owner } = githubRepoOf(repoUrl)
  const list = await github(`${api}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=20`)
  if (!Array.isArray(list)) throw new Error(`GitHub did not say which pull request ${branch} has`)
  const mine = list.filter((x) => x.head?.ref === branch)
  const p = mine.find((x) => x.state === 'open') || mine[0]
  return p ? { number: p.number, state: p.merged_at ? 'merged' : p.state, base: p.base?.ref, sha: p.head?.sha, mergedAt: p.merged_at || '', mergeSha: (p.merged_at && p.merge_commit_sha) || '', author: p.user?.login || '', issue: Number(/\bcloses\s+#(\d+)\b/i.exec(p.body || '')?.[1]) || 0 } : null
}

/** Whether a repo lets a pull request land by a merge commit: true, false, or null when GitHub does not say, as it does not to a token that may not write there. */
export async function githubMergeCommits(repoUrl) {
  const { allow_merge_commit: allowed } = await github(repoApi(repoUrl))
  return typeof allowed === 'boolean' ? allowed : null
}

/** Point an open pull request at another branch. */
export const githubPullBase = (repoUrl, number, base) => github(`${repoApi(repoUrl)}/pulls/${issueNumber(number)}`, { method: 'PATCH', body: { base } })

/** How near the two events are when GitHub closed a pull request because the branch it goes into was deleted, by GitHub's clock. */
const WITH_BRANCH_MS = 10 * 1000

/**
 * Whether GitHub, and nobody, closed pull request `number`: at the moment the branch of `lower`, which it
 * goes into, was deleted. GitHub writes no reason, so the times of the two are what tells.
 */
export async function githubClosedWithBranch(repoUrl, number, lower) {
  const at = async (n, event) => {
    const { items, more } = await paged(`${repoApi(repoUrl)}/issues/${issueNumber(n)}/events`, EVENT_PAGES)
    if (more) throw new Error(`the history of #${n} is over ${EVENT_PAGES * 100} events`)
    return Date.parse(inOrder(items.filter((e) => e.event === event)).at(-1)?.created_at)
  }
  return Math.abs((await at(number, 'closed')) - (await at(lower, 'head_ref_deleted'))) <= WITH_BRANCH_MS
}

/** Open a pull request again whose base branch is gone: the branch is put back at `sha` first, without which GitHub refuses. */
export async function githubReopen(repoUrl, number, { branch, sha }) {
  const api = repoApi(repoUrl)
  await github(`${api}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${branch}`, sha } }).catch((err) => {
    // There already: put back by the owner, or by the try before this one.
    if (err.status !== 422 || !/already exists/i.test(err.message)) throw err
  })
  await github(`${api}/pulls/${issueNumber(number)}`, { method: 'PATCH', body: { state: 'open' } })
}

/**
 * When the lane last had its say on a pull request: the later of the last comment by `who` and the
 * head commit's own time. What the owner said before it was answered; what they said after was not.
 */
export async function githubLastSay(repoUrl, number, { who, sha }) {
  const api = repoApi(repoUrl)
  const [talk, head] = await Promise.all([paged(`${api}/issues/${issueNumber(number)}/comments`, EVENT_PAGES), github(`${api}/commits/${sha}`)])
  const times = [...talk.items.filter((c) => c.user?.login?.toLowerCase() === who.toLowerCase()).map((c) => c.created_at), head.commit?.committer?.date].map((t) => Date.parse(t)).filter(Number.isFinite)
  if (talk.more || !times.length) throw new Error(`when the lane last spoke on #${number} could not be read`)
  return new Date(Math.max(...times)).toISOString()
}

/** The last review `who` posted on exactly this commit: `{ verdict, body }`, or null. For one whose answer was lost. */
export async function githubReviewOf(repoUrl, number, { who, commit }) {
  const { items, more } = await paged(`${repoApi(repoUrl)}/pulls/${issueNumber(number)}/reviews`, EVENT_PAGES)
  if (more) throw new Error(`#${number} has more reviews than can be read`)
  const found = items.filter((r) => r.commit_id === commit && r.user?.login?.toLowerCase() === who.toLowerCase() && ['APPROVED', 'CHANGES_REQUESTED'].includes(r.state)).at(-1)
  return found ? { verdict: found.state === 'APPROVED' ? 'approve' : 'request_changes', body: said(found.body, 8000) } : null
}

// ── the walk-fix issue (lane.md) ─────────────────────────────────────────────────────

/**
 * Put `agent:ready` on an issue the server wrote: the one way the label goes on with no word of the
 * owner's. For the server's own code, and safe in any hands: which issue may have it is read here,
 * off the server's record, and it is open and reads exactly as written. One that was labelled ready
 * before is left as it stands, since the owner may have taken it off. False when it did not label.
 */
export async function githubWalkFixReady(repoUrl, number) {
  const api = repoApi(repoUrl)
  const n = issueNumber(number)
  const fix = await walkFixAt(repoAt(api), n)
  if (!fix || fix.ended) throw new Error(`#${n} is not an issue Outpost wrote, and only the owner labels it ${OWNER_LABEL}`)
  const issue = await github(`${api}/issues/${n}`)
  if (issue.state !== 'open' || !asWritten(fix, issue)) return false
  const { items, more } = await paged(`${api}/issues/${n}/events`, EVENT_PAGES)
  if (more || readyEvent(items)) return false
  await github(`${api}/issues/${n}/labels`, { method: 'POST', body: { labels: [OWNER_LABEL] } })
  return true
}

/**
 * The issue whose text holds `marker`, made since `since`: `{ number, url, author }` or null, for a
 * filing whose answer was lost. The oldest, since a copy can only come after it. Throws when the list
 * was not read to its end: not found is not "not filed".
 */
export async function githubIssueWith(repoUrl, marker, since) {
  const { items, more } = await paged(`${repoApi(repoUrl)}/issues?state=all&since=${encodeURIComponent(new Date(since).toISOString())}`, EVENT_PAGES)
  const found = items.filter((i) => !i.pull_request && String(i.body || '').includes(marker)).sort((a, b) => a.number - b.number)[0]
  if (!found && more) throw new Error(`more issues moved than can be read, so whether one was filed is not known`)
  return found ? { number: found.number, url: found.html_url, author: found.user?.login || '' } : null
}

/** Which of `numbers` are open issues. Throws when the open ones were not read to their end and one is not among them. */
export async function githubOpenOf(repoUrl, numbers) {
  if (!numbers.length) return []
  const { items, more } = await paged(`${repoApi(repoUrl)}/issues?state=open`, EVENT_PAGES)
  const open = numbers.filter((n) => items.some((i) => i.number === n))
  if (!open.length && more) throw new Error('more issues are open than can be read')
  return open
}

/** Close an issue, `reason` being GitHub's `completed` or `not_planned`. For the server's own code; a chat's goes through `githubCloseOnYes`. */
export async function githubIssueClose(repoUrl, number, reason) {
  await github(`${repoApi(repoUrl)}/issues/${issueNumber(number)}`, { method: 'PATCH', body: { state: 'closed', state_reason: reason } })
}

const LANDED = '__typename ... on PullRequest { number url merged mergedAt }'
const ISSUE_FATE = `query($owner: String!, $repo: String!, $number: Int!, $pr: Int!, $asked: Boolean!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      state closedAt
      timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) { nodes { ... on ClosedEvent { closer {
        ${LANDED} ... on Commit { associatedPullRequests(first: 5) { nodes { ${LANDED} } } }
      } } } }
    }
    pullRequest(number: $pr) @include(if: $asked) { ${LANDED} }
  }
}`

/**
 * What became of an issue: `{ state, landed }`, `state` `open`, `closed` or `gone` (deleted, by
 * GitHub's own word), `landed` what was merged for it, `{ at, pr }`, or null: the pull request or
 * commit that closed it, else `pr` itself, which closes nothing where the base is not GitHub's default
 * branch. Throws when GitHub does not say, which is never read as closed.
 */
export async function githubIssueFate(repoUrl, number, { pr = 0 } = {}) {
  repoApi(repoUrl)
  const n = issueNumber(number)
  const { owner, repo } = githubRepoOf(repoUrl)
  const asked = await github('/graphql', { method: 'POST', as: OWNER, body: { query: ISSUE_FATE, variables: { owner, repo, number: n, pr: pr || 0, asked: Boolean(pr) } } })
  const seen = asked.data?.repository
  const errors = asked.errors || []
  if (seen && seen.issue === null && errors.length && errors.every((e) => e?.type === 'NOT_FOUND' && e.path?.includes('issue'))) return { state: 'gone', landed: null }
  const issue = seen?.issue
  if (errors.length || !['OPEN', 'CLOSED'].includes(issue?.state)) throw new Error(`GitHub did not say how #${n} stands: ${errors.map((e) => e?.message).filter(Boolean).join('; ') || 'no reason given'}`)
  const state = issue.state.toLowerCase()
  const closer = state === 'closed' ? issue.timelineItems?.nodes?.[0]?.closer : null
  const merged = [closer, ...(closer?.associatedPullRequests?.nodes || []), seen.pullRequest].find((p) => p?.merged)
  if (merged) return { state, landed: { at: merged.mergedAt, pr: { number: merged.number, url: merged.url } } }
  return { state, landed: closer?.__typename === 'Commit' ? { at: issue.closedAt, pr: null } : null }
}

// ── agent:ready and agent:review, on the owner's Yes ──────────────────────────────────

/** The most issues one card asks about. */
const READY_MAX = 20
/**
 * Per label a Yes applies: the labels that Yes takes off (`off`) and the held ones that do not leave
 * an issue out (`past`). `agent:review` already on is taken off to be put on again: the lane takes the
 * owner's word from a new event alone, and a pull request can keep the label from last time.
 * `off` is the order they come off in, and one refused stops the rest: `agent:ready` goes first, since
 * an issue left with it and no held label has its pull request let go and is built anew.
 */
const ON_YES = {
  [OWNER_LABEL]: { off: ['agent:stuck', 'agent:needs-you'], past: ['agent:stuck', 'agent:needs-you'] },
  [AGAIN_LABEL]: { off: [OWNER_LABEL, 'agent:stuck', AGAIN_LABEL], past: ['agent:stuck', 'agent:needs-you', AGAIN_LABEL] },
}

/**
 * One issue or pull request as it stands, for putting `label` on: what its card line says, the labels a
 * Yes would take off (`remove`), the `text` an edit is told by, and `why` it cannot be labelled, or `''`.
 * For `agent:review`, `starts(number, pull)` is the lane's word on what it would start (`reviewStart`).
 */
async function readiness(api, number, label, starts) {
  let i
  let lane = {}
  try {
    i = await reading(() => github(`${api}/issues/${number}`))
    if (label === AGAIN_LABEL && i.state === 'open') lane = await starts(number, Boolean(i.pull_request))
  } catch (err) {
    return { number, remove: [], why: err.status === 404 ? 'there is no such issue' : `could not be read (${err.message})` }
  }
  const { priority, ready, held } = queued(i)
  let why = lane.why || ''
  const on = labelsOf(i.labels)
  const remove = ON_YES[label].off.flatMap((off) => on.filter((l) => l.toLowerCase() === off))
  const busy = held.filter((l) => !ON_YES[label].past.includes(l))
  if (label === OWNER_LABEL && i.pull_request) why = 'a pull request'
  else if (i.state !== 'open') why = 'closed'
  else if (busy.length) why = `held by ${busy.join(' and ')}`
  else if (label === OWNER_LABEL && ready && !remove.length) why = `already labelled ${OWNER_LABEL}`
  return { number, title: said(i.title, 256), priority, remove, text: textMark(i), why, release: Boolean(lane.release) }
}

/**
 * Label issues `agent:ready`, or issues and pull requests `agent:review`, once the owner says yes, the
 * one way a chat's call applies either. The card is read from GitHub, never the session's words for an
 * issue. `ask(question, yes, card)` answers true on a yes, else the sentence to answer with
 * (`refused`). Each is read again after the yes and left out if it was edited or can no longer be
 * labelled; a label comes off only if the card said so. One GitHub refuses does not stop the rest:
 * `{ asked, labelled, not }`, every number named in one of the two lists with what was done or why not.
 * `reviewStart` is the lane's (lane-review.mjs), needed for `agent:review`: a label that would start
 * nothing is not asked about, and one that only lifts a hold (`release`) is not called a review.
 */
export async function githubLabelOnYes(repoUrl, numbers, { name, ask, label = OWNER_LABEL, reviewStart }) {
  const api = repoApi(repoUrl)
  const review = label === AGAIN_LABEL
  if (!Array.isArray(numbers) || !numbers.length || numbers.length > READY_MAX) throw new Error(`${review ? 'review' : 'ready'} is a list of 1 to ${READY_MAX} issue numbers`)
  const starts = (number, pull) => reviewStart(repoUrl, number, { pull })
  const seen = await Promise.all([...new Set(numbers.map(issueNumber))].map((n) => readiness(api, n, label, starts)))
  const take = seen.filter((s) => !s.why)
  const not = seen.filter((s) => s.why).map(({ number, title, why }) => ({ number, title, why }))
  const labelled = []
  if (!take.length) return { asked: false, labelled, not }
  const one = take.length === 1
  /** What a Yes takes off for good: not the label it puts back. */
  const gone = (labels) => labels.filter((l) => l.toLowerCase() !== label)
  const line = (s) => {
    const off = gone(s.remove)
    return `#${s.number}${review ? '' : ` ${s.priority}`} ${s.title}${off.length ? ` — also removes ${off.join(' and ')}` : ''}${off.length < s.remove.length ? ` — ${label} is on it, and is put on again` : ''}${s.release ? ' — starts no review: it lifts the hold your comment put on it, so Outpost may merge it' : ''}`
  }
  const what = one ? (review ? `#${take[0].number}` : 'this issue') : `these ${take.length}${review ? '' : ' issues'}`
  const released = take.some((s) => s.release)
  const so = review ? (released ? '' : one ? ', so it is reviewed' : ', so they are reviewed') : one ? ', so it gets built' : ', so they get built'
  const answer = await ask(`Label ${what} on ${name} ${label}${so}?`, `label ${one ? `#${take[0].number}` : take.length} ${review ? (released ? label : 'for review') : 'ready'}`, {
    kind: 'files',
    title: `To be labelled ${label}`,
    files: [...take.map(line), ...not.map((s) => `Left out: #${s.number}${s.title ? ` ${s.title}` : ''} — ${s.why}`)],
  })
  if (answer !== true) return { asked: true, refused: answer, labelled, not }
  for (const card of take) {
    const { number } = card
    const now = await readiness(api, number, label, starts)
    const unsaid = now.remove.filter((l) => !card.remove.includes(l))
    const changed = now.text !== card.text ? 'edited' : unsaid.length ? `given ${unsaid.join(' and ')}` : now.release && !card.release ? 'held by your comment' : ''
    const why = now.why || (changed && `${changed} since the card was made`)
    if (why) {
      not.push({ number, why })
      continue
    }
    const at = `${api}/issues/${number}/labels`
    const removed = []
    try {
      await writing(review ? 'Issues (for a pull request, Pull requests)' : 'Issues', async () => {
        // Held labels first: the label added last is what a trigger on it then finds unheld.
        for (const l of now.remove) {
          await github(`${at}/${encodeURIComponent(l)}`, { method: 'DELETE' }).catch((err) => {
            if (err.status !== 404) throw err
          })
          removed.push(l)
        }
        await github(at, { method: 'POST', body: { labels: [label] } })
      })
      labelled.push({ number, removed: gone(removed), release: now.release })
    } catch (err) {
      // With no status, GitHub may have done it and the answer been lost.
      const told = err.status ? err.message : `GitHub did not confirm it, so check the issue (${err.message})`
      not.push({ number, why: `${told}${removed.length ? `; ${removed.join(' and ')} was already removed` : ''}` })
    }
  }
  return { asked: true, labelled, not }
}

/**
 * GitHub Actions runs, newest first, for a branch or a commit. GitHub filters by a whole commit
 * hash only, so a short one is matched here against the latest fifty.
 */
export async function githubRuns(repoUrl, { branch = '', commit = '', limit = 10 } = {}) {
  const api = repoApi(repoUrl)
  const sha = String(commit || '').trim().toLowerCase()
  const q = new URLSearchParams({ per_page: String(sha && sha.length < 40 ? 50 : limit) })
  if (branch) q.set('branch', branch)
  if (sha.length === 40) q.set('head_sha', sha)
  const d = await github(`${api}/actions/runs?${q}`)
  const runs = (d.workflow_runs || []).filter((r) => !sha || r.head_sha.startsWith(sha)).slice(0, limit)
  return {
    total: sha && sha.length < 40 ? runs.length : d.total_count || 0,
    runs: runs.map((r) => ({
      id: r.id,
      workflow: r.name,
      title: r.display_title || '',
      branch: r.head_branch,
      commit: String(r.head_sha).slice(0, 7),
      event: r.event,
      result: r.status === 'completed' ? r.conclusion : r.status,
      attempt: r.run_attempt || 1,
      at: r.run_started_at || r.created_at,
      url: r.html_url,
    })),
  }
}

/**
 * The end of an Actions job's log, up to its last error — the lines after it are the clean-up
 * steps, which say nothing: `keep` lines and at most `bytes` of them. Each line loses its
 * timestamp and colours, GitHub's `##[group]` marks become `▸`, and one over a thousand
 * characters keeps its start, as a Jenkins log's does. Scrubbed. `{ text, lines, of }`.
 */
export function actionsLogEnd(text, { lines: keep = 80, bytes = Infinity } = {}) {
  const all = String(text)
    .split('\n')
    .map((l) =>
      l
        .replace(/^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, '')
        .replace(/\x1b\[[0-9;]*m/g, '')
        .replace(/^##\[group\]/, '▸ ')
        .replace(/\r$/, '')
    )
    .filter((l) => l && l !== '##[endgroup]')
    .map((l) => (l.length > 1000 ? `${l.slice(0, 300)}…(${l.length - 300} more characters)` : l))
  let end = all.length
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i].startsWith('##[error]')) {
      end = i + 1
      break
    }
  }
  const shown = []
  let size = 0
  for (let i = end - 1; i >= 0 && shown.length < keep; i--) {
    const n = Buffer.byteLength(all[i]) + 1
    if (size + n > bytes) break
    size += n
    shown.unshift(all[i])
  }
  return { text: scrub(shown.join('\n')), lines: shown.length, of: end }
}

/** A job or step that did not get through: a cancelled one is how a run that "failed" can have no failed job. */
const BAD = new Set(['failure', 'timed_out', 'cancelled', 'startup_failure'])

/**
 * One Actions run: its jobs, and for each of the first five that did not get through, the steps
 * that did not and the end of its log (`actionsLogEnd`).
 */
export async function githubRun(repoUrl, runId, { lines = 80, bytes = Infinity } = {}) {
  const api = repoApi(repoUrl)
  runId = issueNumber(runId)
  const run = await github(`${api}/actions/runs/${runId}`)
  const { jobs = [] } = await github(`${api}/actions/runs/${runId}/jobs?per_page=100&filter=latest`)
  const failed = []
  for (const j of jobs.filter((x) => BAD.has(x.conclusion)).slice(0, 5)) {
    const steps = (j.steps || []).filter((s) => BAD.has(s.conclusion)).map((s) => s.name)
    try {
      const log = actionsLogEnd(await github(`${api}/actions/jobs/${j.id}/logs`, { raw: true }), { lines, bytes })
      failed.push({ name: j.name, result: j.conclusion, steps, ...log, url: j.html_url })
    } catch (err) {
      failed.push({ name: j.name, result: j.conclusion, steps, text: `(no log: ${err.message})`, lines: 0, of: 0, url: j.html_url })
    }
  }
  return {
    id: run.id,
    workflow: run.name,
    branch: run.head_branch,
    commit: String(run.head_sha || '').slice(0, 7),
    result: run.status === 'completed' ? run.conclusion : run.status,
    url: run.html_url,
    jobs: jobs.map((j) => ({ name: j.name, result: j.status === 'completed' ? j.conclusion : j.status })),
    failed,
  }
}

/**
 * Merge a pull request. With no `method`, the first the repo allows of merge, squash and
 * rebase: a repo that allows only squash answers a plain merge with a 405. `sha` makes GitHub
 * refuse if the branch moved since it was read.
 */
export async function githubMergePull(repoUrl, number, { method = '', sha = '' } = {}) {
  const api = repoApi(repoUrl)
  let how = String(method || '').trim()
  if (!how) {
    const repo = await github(api)
    how = repo.allow_merge_commit !== false ? 'merge' : repo.allow_squash_merge !== false ? 'squash' : 'rebase'
  }
  if (!['merge', 'squash', 'rebase'].includes(how)) throw new Error('method is merge, squash or rebase')
  const r = await github(`${api}/pulls/${number}/merge`, { method: 'PUT', body: { merge_method: how, ...(sha ? { sha } : {}) } })
  return { sha: r.sha, method: how }
}

/**
 * What the token may do with a repo, asked of GitHub: `{ push }`. The custom push Test's
 * check that a branch "may be made" — a real call, where reading the repo proves nothing
 * about writing to it.
 */
export async function githubRepoAccess(repoUrl) {
  const r = githubRepoOf(repoUrl)
  if (!r) throw new Error('That repo is not on GitHub')
  const data = await github(`/repos/${r.owner}/${r.repo}`)
  return { push: Boolean(data.permissions?.push) }
}

async function jenkinsConfig() {
  const { integrations } = await readSettings()
  const j = integrations?.jenkins
  if (!j?.url || !j?.secret) throw new Error('Jenkins is not configured — set its URL, user and token in Settings › Integrations › Jenkins')
  const token = await tokenValue(j.secret)
  if (!token) throw new Error(`The Jenkins secret "${j.secret}" is not a token in the store`)
  return { url: j.url.replace(/\/+$/, ''), user: j.user || '', token }
}

/**
 * One call to Jenkins with the saved login. `form` is a form body; `xml` a job's or folder's
 * config (`createItem`, jenkins-jobs.mjs), sent as `application/xml`, which is how Jenkins tells
 * a config posted whole from a form. With `redirect: 'manual'` a 3xx is answered to the caller,
 * not followed: the caller judges it, and a page it points at is not something to fetch with the
 * login. A refused `xml` (or `explain`) call's error carries what Jenkins said (`jenkinsSays`),
 * its `status` and, on a 403, the right Jenkins named as missing (`err.permission`), so a change
 * says why it stopped.
 */
async function jenkins(pathname, { method = 'GET', form, xml, raw = false, redirect = 'follow', explain = xml !== undefined } = {}) {
  const note = watch('jenkins')
  const c = await jenkinsConfig()
  let res
  try {
    // A queue item's address comes back whole from Jenkins; anything else is a path under it.
    res = await fetch(/^https?:\/\//.test(pathname) ? pathname : `${c.url}${pathname}`, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${c.user}:${c.token}`).toString('base64')}`,
        'User-Agent': UA,
        ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...(xml !== undefined ? { 'Content-Type': 'application/xml' } : {}),
      },
      body: form ? new URLSearchParams(form).toString() : xml,
      redirect,
      signal: AbortSignal.timeout(20000),
    })
  } catch (err) {
    note.failed('unreachable', netCode(err))
    throw err
  }
  // A redirect the caller reads says nothing yet: a page a login cannot open sends one.
  if (!res.ok) note.failed(httpFailure(res.status), res.status)
  // With redirects off the caller reads a 3xx itself (`testJenkins`, `jenkinsCreateItem`).
  const redirected = redirect === 'manual' && res.status >= 300 && res.status < 400
  if (!res.ok && !redirected) {
    if (!explain) throw new Error(`Jenkins ${res.status}: ${res.statusText}`)
    const says = jenkinsSays(await readCapped(res, SAYS_CAP))
    const err = new Error(`Jenkins ${res.status}: ${res.statusText}${says ? ` — Jenkins says: ${says}` : ''}`)
    Object.assign(err, { status: res.status, permission: res.headers.get('x-required-permission') || '' })
    throw err
  }
  if (raw) {
    if (res.ok) note.worked()
    return res
  }
  const text = await res.text()
  try {
    const data = text ? JSON.parse(text) : {}
    if (res.ok) note.worked()
    return data
  } catch {
    // Not noted: a proxy's sign-in page is a 200 too.
    return { raw: text.slice(0, 500) }
  }
}

/** How much of a refusal's page is read for what Jenkins said, and how much of that is answered. */
const SAYS_CAP = 64 * 1024
const SAYS_CHARS = 300

/** A body read no further than `cap` bytes: leaving the loop cancels the rest. */
async function readCapped(res, cap) {
  const parts = []
  let size = 0
  for await (const chunk of res.body || []) {
    parts.push(chunk)
    size += chunk.length
    if (size >= cap) break
  }
  return Buffer.concat(parts).subarray(0, cap).toString('utf8')
}

/**
 * What Jenkins said on a refused change, in one line: its error page puts a heading and the
 * sentence ("Access Denied" and "outpost is missing the Job/Move permission") in its main panel,
 * read as `heading: sentence`; a body that is not that page is read as text. Only the panel's
 * headings and paragraphs (its text when it has no paragraph), and never into the page's
 * `<footer>`: read from the panel to the page's end, a live 403 came back with `id="main-panel">`,
 * "REST API" and Jenkins's version. Found with `indexOf` and read by one pass over at most
 * `SAYS_SLICE`, never by a pattern that backtracks: on broken HTML those took seconds on a 64 KB
 * page, and the server serves every chat on one thread. Scrubbed and cut: the page is Jenkins's,
 * and a chat reads the answer.
 */
export function jenkinsSays(body) {
  const s = String(body || '')
  const lower = s.toLowerCase()
  const at = [lower.indexOf('id="main-panel"'), lower.indexOf("id='main-panel'")].filter((k) => k >= 0).sort((a, b) => a - b)[0] ?? -1
  let html = s
  if (at >= 0) {
    const gt = s.indexOf('>', at)
    const footer = lower.indexOf('<footer', at)
    html = gt < 0 ? '' : s.slice(gt + 1, footer > gt ? footer : s.length)
  }
  const { heads, paras, other, all } = htmlParts(html.slice(0, SAYS_SLICE))
  const text = at < 0 ? all.join(' ') : [heads.join(' '), (paras.length ? paras : other).join(' ')].filter(Boolean).join(': ')
  return scrub(text.length > SAYS_CHARS ? `${text.slice(0, SAYS_CHARS)}…` : text)
}

/** How much of the panel (or a body that is not that page) is read: an error's sentence is short. */
const SAYS_SLICE = 8 * 1024
/** Elements whose contents are never text: an SVG icon's `<title>` read a heading as "Error Error". */
const SAYS_SKIPPED = new Set(['script', 'style', 'svg'])

/**
 * The text of `html` by where it sits — in an `<h1>`–`<h3>`, in a `<p>`, elsewhere — and all of it
 * in order; one pass with `indexOf`, tags dropped, comments and `SAYS_SKIPPED` skipped whole. A
 * tag left open ends the text.
 */
function htmlParts(html) {
  const lower = html.toLowerCase()
  const parts = { heads: [], paras: [], other: [], all: [] }
  let kind = 'other'
  let buf = ''
  const flush = () => {
    const t = unxml(buf).replace(/\s+/g, ' ').trim()
    if (t) {
      parts[kind].push(t)
      parts.all.push(t)
    }
    buf = ''
  }
  let i = 0
  while (i < html.length) {
    const lt = html.indexOf('<', i)
    if (lt < 0) {
      buf += html.slice(i)
      break
    }
    buf += html.slice(i, lt)
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4)
      i = end < 0 ? html.length : end + 3
      continue
    }
    const gt = html.indexOf('>', lt + 1)
    if (gt < 0) break
    i = gt + 1
    const closing = html[lt + 1] === '/'
    const name = /^[a-z][a-z0-9]*/.exec(lower.slice(lt + (closing ? 2 : 1), Math.min(gt, lt + 12)))?.[0] || ''
    if (!closing && SAYS_SKIPPED.has(name) && html[gt - 1] !== '/') {
      const end = lower.indexOf(`</${name}`, i)
      const close = end < 0 ? -1 : lower.indexOf('>', end)
      i = close < 0 ? html.length : close + 1
      buf += ' '
    } else if (name === 'p' || /^h[1-3]$/.test(name)) {
      flush()
      kind = closing ? 'other' : name === 'p' ? 'paras' : 'heads'
    } else buf += ' '
  }
  flush()
  return parts
}

/** Where Jenkins sends a login it did not take: its sign-in page, never a page a change lands on. */
const LOGIN_PAGE = /\/(login|securityRealm\/[^/]*)\/?$/

/**
 * Make an item from its config (jenkins-jobs.mjs): `POST <folder path>/createItem?name=<name>`,
 * the config as `application/xml` — Jenkins's documented way to post a whole `config.xml`, which
 * it answers 200 and never redirects. So a redirect came from something else — a proxy, an
 * http→https hop, a sign-in page — and reading it as made once put a job that did not exist on a
 * repo's list; it is never followed with the login. Any answer but a 200 throws with its
 * `status`, a refusal's with Jenkins's words; the caller settles all but a 4xx by the job list. The job index is
 * dropped either way, so the next read sees what is there now.
 */
export async function jenkinsCreateItem(folder, name, xml) {
  try {
    const res = await jenkins(`${folder ? jobPath(folder) : ''}/createItem?name=${encodeURIComponent(name)}`, { method: 'POST', xml, raw: true, redirect: 'manual' })
    await res.body?.cancel()
    if (res.status === 200) return
    const err = new Error(createAnswer(res))
    Object.assign(err, { status: res.status, permission: '' })
    throw err
  } finally {
    forgetJenkinsJobIndex()
  }
}

/** What answered a create with something other than 200, and where a redirect pointed, for the refusal. */
function createAnswer(res) {
  const server = scrub(String(res.headers.get('server') || '').slice(0, 80))
  const by = server ? ` (answered by "${server}")` : ''
  if (res.status < 300 || res.status >= 400) return `Jenkins ${res.status}${by}: a create is answered 200`
  let to
  try {
    const at = new URL(res.headers.get('location') || '', 'http://jenkins/')
    at.username = ''
    at.password = ''
    to = at.host === 'jenkins' ? at.pathname + at.search : at.href
  } catch {
    to = '(an address that does not parse)'
  }
  if (LOGIN_PAGE.test(to.split('?')[0])) return `Jenkins ${res.status}${by}: sent to its sign-in page (${scrub(to.slice(0, 200))}) — the login was not taken`
  return `${res.status} redirect${by} to ${scrub(to.slice(0, 200))} — Jenkins answers a create 200 and never redirects, so something in front of it (a proxy, an http→https hop) answered`
}

/** The longest job name taken: a folder, a job and a branch, with room. */
const JOB_NAME_CAP = 1000

/** `s` with every `%XX` of an ASCII character decoded, again until none is left. */
function fullyDecoded(s) {
  let out = s
  for (;;) {
    const next = out.replace(/%([0-7][0-9a-f])/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    if (next === out) return out
    out = next
  }
}

/**
 * A job's name as its parts, refused when a part is empty, `.` or `..`, encoded or not. The one
 * reading of a name for the level check (jenkins-levels.ts) and the call (`jobPath`): `free/../off`
 * was one job to the check and, once the address was resolved, another to Jenkins.
 */
export function jobSegments(job) {
  const name = jobName(job)
  if (!name) throw new Error('Name the job')
  if (name.length > JOB_NAME_CAP) throw new Error('That job name is too long')
  const parts = name.split('/')
  if (parts.some((p) => fullyDecoded(p).split('/').some((s) => ['', '.', '..'].includes(s.trim())))) throw new Error(`"${name.slice(0, 200)}" is not a job's name: a part of it is empty, . or ..`)
  return parts
}

/** `folder/job` → `/job/folder/job/job`, which is how Jenkins addresses a job in a folder. */
const jobPath = (job) =>
  jobSegments(job)
    .map((p) => `/job/${encodeURIComponent(p)}`)
    .join('')

/** `owner/repo` of any address GitHub or another host would give: what two remote URLs are compared on. */
const repoKey = (url) =>
  String(url || '')
    .trim()
    .toLowerCase()
    .replace(/\.git\/?$/, '')
    .replace(/\/+$/, '')
    .split(/[/:]/)
    .slice(-2)
    .join('/')

/** How long the job index is reused: a repo's page, every start or stop and the hourly discovery pass all ask it. */
const JOB_INDEX_TTL_MS = 60 * 1000
let jobIndex = { at: 0, jobs: null }

/**
 * What a Jenkins `_class` is to Outpost: a folder holds jobs, a multibranch job holds branches,
 * and both list them under `jobs` — which is how a folder was once read as a multibranch job.
 */
const kindOfClass = (cls) => (/MultiBranchProject$/.test(cls) ? 'multibranch' : /Folder$/.test(cls) ? 'folder' : 'job')

/**
 * Every job this login can see, and which repos its recent builds checked out: `[{ name,
 * kind, branches, repos }]`, `kind` `job`, `multibranch` or `folder`, `repos` as `owner/repo`
 * keys read off the git plugin's `remoteUrls` — for a multibranch job, any branch's. One call
 * to Jenkins, reused for a minute. A folder is an entry of its own, builds nothing, and its
 * jobs follow it as `folder/job`; a multibranch job is one entry, since a repo's list naming it
 * covers its branches.
 */
export async function jenkinsJobIndex() {
  if (jobIndex.jobs && Date.now() - jobIndex.at < JOB_INDEX_TTL_MS) return jobIndex.jobs
  const data = await jenkins('/api/json?tree=jobs[name,_class,lastBuild[actions[remoteUrls]],jobs[name,_class,lastBuild[actions[remoteUrls]]]]')
  // A 200 that is not Jenkins's list — a proxy's sign-in page, read as `{ raw }` — is a list not
  // read, never an empty one: read as "no jobs", a delete counted as done and a job as gone. Jenkins
  // answers `jobs: []` when it has none.
  if (!Array.isArray(data?.jobs)) throw new Error('Jenkins answered with something that is not its job list')
  const urls = (j) => (j?.lastBuild?.actions || []).flatMap((a) => (a?.remoteUrls || []).map(repoKey))
  const out = []
  for (const j of data.jobs) {
    const kind = kindOfClass(String(j._class || ''))
    if (kind === 'folder') {
      out.push({ name: j.name, kind, branches: [], repos: [] })
      // Each inner one's own kind: a list entry covers branches only of what this says is a
      // multibranch job (`jobAllowed`). Its branches are a level further than this call reads.
      for (const c of j.jobs || []) {
        const inner = kindOfClass(String(c._class || ''))
        out.push({ name: `${j.name}/${c.name}`, kind: inner, branches: [], repos: inner === 'job' ? [...new Set(urls(c))] : [] })
      }
    } else if (kind === 'multibranch') {
      const branches = j.jobs || []
      out.push({ name: j.name, kind, branches: branches.map((b) => b.name), repos: [...new Set(branches.flatMap(urls))] })
    } else {
      out.push({ name: j.name, kind, branches: [], repos: [...new Set(urls(j))] })
    }
  }
  jobIndex = { at: Date.now(), jobs: out }
  return out
}

/**
 * The index as last read successfully, however old, or null before any read has. Only for
 * telling a job's kind when Jenkins has just posted a result and the fresh read failed: a
 * failure chat missed is worse than one keyed on a stale kind (jenkins-results.mjs).
 */
export const lastJenkinsJobIndex = () => jobIndex.jobs

/**
 * The next read of the index asks Jenkins again: a job was just made, and a minute's cache would
 * answer that it is not there. The last good read is kept for `lastJenkinsJobIndex`.
 */
export function forgetJenkinsJobIndex() {
  jobIndex = { ...jobIndex, at: 0 }
}

/**
 * The job list for a repo's page: every job, `builds` true where its builds checked out
 * `repoUrl`. That is the suggestion. A folder is not offered: a repo's list names jobs.
 */
export async function listJenkinsJobs(repoUrl = '') {
  const want = repoUrl ? repoKey(repoUrl) : ''
  return (await jenkinsJobIndex()).filter((j) => j.kind !== 'folder').map(({ repos, ...j }) => ({ ...j, builds: Boolean(want && repos.includes(want)) }))
}

/** A job name as a list or a call gives it, without the slashes around it. */
const jobName = (n) =>
  String(n || '')
    .trim()
    .replace(/^\/+|\/+$/g, '')

/**
 * Which of `names` Jenkins lists as a folder, compared without regard to case as Jenkins
 * resolves item names. A folder on a repo's list covers nothing under it (`jobAllowed`), so
 * this is the save's early, readable refusal. Throws when Jenkins cannot be asked: a name
 * nobody could check is not saved.
 */
export async function jenkinsFolders(names) {
  const want = [...new Set((names || []).map(jobName).filter(Boolean))]
  if (!want.length) return []
  let index
  try {
    index = await jenkinsJobIndex()
  } catch (err) {
    throw new Error(`Jenkins could not be asked whether ${want.join(', ')} ${want.length === 1 ? 'is a job or a folder' : 'are jobs or folders'} (${err.message}) — save again once it answers`)
  }
  const folders = new Set(index.filter((e) => e.kind === 'folder').map((e) => e.name.toLowerCase()))
  return want.filter((n) => folders.has(n.toLowerCase()))
}

/**
 * Every route that saves a repo's Jenkins lists asks this of the names it adds to `lists`
 * (`had` the lists as saved): the refusal to answer, or '' to save. A name already saved is
 * not asked again, so a save that adds none never waits on Jenkins.
 */
export async function jenkinsListRefusal(lists, had = []) {
  const { refused, unasked } = await jenkinsListCheck(lists, had)
  return refused || unasked
}

/**
 * `jenkinsListRefusal`'s two answers apart: `refused`, the folders it adds; `unasked`, why
 * Jenkins could not be asked. A setup import refuses the first and saves through the second
 * (setup.md): on a new box the Jenkins login arrives with the import itself.
 */
export async function jenkinsListCheck(lists, had = []) {
  const names = (ls) => ls.flatMap((l) => (Array.isArray(l) ? l : [])).map(jobName)
  const saved = new Set(names(had))
  const added = names(lists).filter((n) => n && !saved.has(n))
  try {
    const folders = await jenkinsFolders(added)
    return { refused: folders.length ? `${folders.join(', ')} ${folders.length === 1 ? 'is a Jenkins folder' : 'are Jenkins folders'}, not a job — name the jobs in it instead, as folder/job` : '', unasked: '' }
  } catch (err) {
    return { refused: '', unasked: err.message }
  }
}

export { repoKey }

/**
 * Whether `job` is one a repo's list allows, compared without regard to case as Jenkins
 * resolves item names: a name on the list, or a branch of one `index` (`jenkinsJobIndex`) says
 * is a multibranch job — `docs-site` allows `docs-site/main`. Nothing else is covered: a folder
 * on the list allows no job in it, `docs` does not allow `docs-site`, and with no index (Jenkins
 * not answering) a name covers only itself — it is never the save's check alone that keeps a
 * folder from standing for its jobs (integrations-ci.md *A repo's Jenkins jobs*).
 */
export function jobAllowed(job, list, index) {
  const j = jobName(job).toLowerCase()
  const multibranch = new Set((index || []).filter((e) => e.kind === 'multibranch').map((e) => e.name.toLowerCase()))
  return (list || []).some((n) => {
    const name = jobName(n).toLowerCase()
    return Boolean(name) && (j === name || (multibranch.has(name) && j.startsWith(`${name}/`)))
  })
}

/**
 * The pages a login with more than Outpost's rights opens: Manage Jenkins opens with
 * Administer, Overall/Manage or Overall/SystemRead; `/credentials/` with a credential right
 * held on Jenkins itself, which Administer implies. Neither sees a credential right granted on
 * a folder only: that login passes this Test.
 */
const OVERREACH_PAGES = Object.freeze(['/manage/', '/credentials/'])

/**
 * Whether the login opens `page`, read with redirects off so a sign-in page answered after
 * one is not read as the page. A redirect to Jenkins's sign-in cannot open; any other is
 * followed once, to the same host and never from https down to http — a proxy sending http to
 * https hid an admin login — since the request carries the login.
 */
async function opensPage(page) {
  const { url } = await jenkinsConfig()
  const base = new URL(url)
  let at = new URL(`${url}${page}`)
  for (let hop = 0; hop < 2; hop++) {
    const res = await jenkins(at.href, { raw: true, redirect: 'manual' }).catch(() => null)
    if (!res) return false
    await res.body?.cancel()
    if (res.ok) return true
    const to = new URL(res.headers.get('location') || '', at)
    if (LOGIN_PAGE.test(to.pathname) || to.hostname !== base.hostname || (at.protocol === 'https:' && to.protocol !== 'https:')) return false
    at = to
  }
  return false
}

/**
 * Settings' Test: the jobs the login sees, and `opens`, the `OVERREACH_PAGES` it can open —
 * Outpost's user then can do more than reading and building jobs (integrations-ci.md).
 */
export async function testJenkins() {
  const note = watch('jenkins')
  try {
    const data = await jenkins('/api/json?tree=jobs[name]')
    const opens = []
    for (const page of OVERREACH_PAGES) if (await opensPage(page)) opens.push(page.replace(/\/$/, ''))
    note.worked()
    return { ok: true, jobs: (data.jobs || []).map((j) => j.name).slice(0, 50), opens }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

/**
 * A job's last build, or the one asked for: by `number`, or by `commit` — the build that
 * checked that commit out (`buildOfCommit`). `lastBuild` keeps its name whichever it is, so
 * the tool reads one shape.
 */
export async function jenkinsJobStatus(job, { number = 0, commit = '' } = {}) {
  const data = await jenkins(`${jobPath(job)}/api/json?tree=name,color,inQueue,lastBuild[number,result,timestamp,building,url,duration]`)
  let b = data.lastBuild || null
  const wanted = commit ? await buildOfCommit(job, commit) : Number(number) || 0
  if (commit && !wanted) return { job: data.name, color: data.color, inQueue: Boolean(data.inQueue), lastBuild: null, missing: `no build of ${String(commit).slice(0, 7)} among its last thirty` }
  if (wanted && wanted !== b?.number) b = await jenkins(`${jobPath(job)}/${wanted}/api/json?tree=number,result,timestamp,building,url,duration`)
  return {
    job: data.name,
    color: data.color,
    inQueue: Boolean(data.inQueue),
    lastBuild: b ? { number: b.number, result: b.building ? 'BUILDING' : b.result, at: b.timestamp, url: b.url, durationMs: b.duration } : null,
  }
}

/**
 * Whether a job is there for this login, and the parameters it takes: `{ job, buildable,
 * params }`, or null for a job Jenkins answers 404 to — which is also what it says of one the
 * login may not see. For the custom push Test, which starts nothing.
 */
export async function jenkinsJobParameters(job) {
  let data
  try {
    data = await jenkins(`${jobPath(job)}/api/json?tree=name,buildable,property[parameterDefinitions[name]]`)
  } catch (err) {
    if (/^Jenkins 404/.test(err.message)) return null
    throw err
  }
  const params = (data.property || []).flatMap((p) => (p.parameterDefinitions || []).map((d) => d.name)).filter(Boolean)
  return { job: data.name, buildable: data.buildable !== false, params }
}

/**
 * Said of a job that has never built, by `jenkins_build` refusing `params` and by
 * `jenkins_job_change` after a create (jenkins-jobs.mjs).
 */
export const NEVER_BUILT =
  'It has never built, so it has no parameters, schedule or webhook yet: Jenkins learns them from the Jenkinsfile on its first build, which runs the Jenkinsfile with its defaults. Start that build with jenkins_build without params.'

/**
 * Start a build. An API token is exempt from Jenkins's CSRF crumb, so none is fetched.
 * `queueUrl` is the queue item Jenkins answers with, which becomes the build's number once
 * an executor takes it (`jenkinsQueueItem`) — how Outpost follows a build it started.
 */
export async function jenkinsBuild(job, params = {}) {
  const given = Object.keys(params || {}).length > 0
  // A job learns its parameters from its Jenkinsfile on its first build, so before then
  // `/buildWithParameters` fails; the first build runs the Jenkinsfile's defaults anyway. From
  // then on `/build` answers 400 for a job that has any, and `/buildWithParameters` fills in the
  // default of each one not given.
  const data = await jenkins(`${jobPath(job)}/api/json?tree=_class,lastBuild[number],property[parameterDefinitions[name]]`)
  if (given && kindOfClass(String(data._class || '')) === 'job' && !data.lastBuild) throw new Error(`${jobName(job)}: ${NEVER_BUILT}`)
  const takes = given || (data.property || []).some((p) => p.parameterDefinitions?.length)
  const pathname = `${jobPath(job)}/${takes ? 'buildWithParameters' : 'build'}`
  const res = await jenkins(pathname, { method: 'POST', form: given ? params : { delay: '0sec' }, raw: true })
  const location = res.headers.get('location') || ''
  return { ok: true, job, queued: true, queueUrl: /\/queue\/item\/\d+/.test(location) ? location.replace(/\/?$/, '/') : '' }
}

/**
 * What a job has of one value of a parameter: `{ queued, builds: [{ number, result }] }`, the newest
 * first among its last fifty, `result` null while one runs. How a build is known again with nothing
 * kept of its start (pr-builds.mjs). The queue is asked first: a build that leaves it between the two
 * reads is then in the second.
 */
export async function jenkinsBuildsWith(job, name, value) {
  const has = (x) => (x.actions || []).some((a) => (a?.parameters || []).some((p) => p.name === name && String(p.value) === value))
  const at = `${jobPath(job)}/`.toLowerCase()
  const queue = await jenkins('/queue/api/json?tree=items[task[url],actions[parameters[name,value]]]')
  const queued = (queue.items || []).some((i) => String(i.task?.url || '').toLowerCase().endsWith(at) && has(i))
  const data = await jenkins(`${jobPath(job)}/api/json?tree=builds[number,result,building,actions[parameters[name,value]]]{0,50}`)
  return { queued, builds: (data.builds || []).filter(has).map((b) => ({ number: b.number, result: b.building ? null : b.result || null })) }
}

/** A queue item: `{ number, cancelled, why }` — `number` once the build has started. */
export async function jenkinsQueueItem(queueUrl) {
  const data = await jenkins(`${queueUrl}api/json?tree=cancelled,why,executable[number]`)
  return { number: data.executable?.number || 0, cancelled: Boolean(data.cancelled), why: data.why || '' }
}

/**
 * A build named by number, or by one of Jenkins's own names for one — `lastBuild`,
 * `lastFailedBuild`, `lastCompletedBuild` — which is what a tool gets when it names none.
 */
const buildRef = (number) => (/^\d+$/.test(String(number || '')) ? String(number) : /^last(Failed|Completed|Successful|Unsuccessful)?Build$/.test(String(number || '')) ? String(number) : 'lastBuild')

/** Jenkins's 404 is also what a login is told of a job or build it may not see. */
const notFound = (err) => /^Jenkins 404/.test(String(err?.message || ''))

/**
 * One build: `{ job, number, result, building, url, failed }` — `result` null while it runs,
 * `failed` the stages its log shows failing (`stagesOfLog`), read only for a build that did
 * not succeed — a NOT_BUILT one stopped itself on purpose and failed nowhere.
 */
export async function jenkinsBuildResult(job, number) {
  const data = await jenkins(`${jobPath(job)}/${buildRef(number)}/api/json?tree=number,result,building,url`)
  let failed = []
  if (!data.building && data.result && data.result !== 'SUCCESS' && data.result !== 'NOT_BUILT') {
    try {
      failed = stagesOfLog((await consoleOf(job, data.number)).text).failed
    } catch {
      /* no log to read: the result stands alone */
    }
  }
  return { job, number: data.number, result: data.building ? null : data.result || null, building: Boolean(data.building), url: data.url || '', failed }
}

/** How much of a console log is read: a build that printed more keeps its last this-many bytes. */
const LOG_CAP = 8 * 1024 * 1024

/** A build's console as plain text, `{ text, cut }` — `cut` when only its end was kept. */
async function consoleOf(job, number) {
  const res = await jenkins(`${jobPath(job)}/${number}/consoleText`, { raw: true })
  const buf = Buffer.from(await res.arrayBuffer())
  const cut = buf.length > LOG_CAP
  return { text: (cut ? buf.subarray(buf.length - LOG_CAP) : buf).toString('utf8'), cut }
}

/**
 * Which stage each line of a pipeline's console belongs to, and which stages failed, from the
 * log alone. No plugin is needed — the Pipeline Stage View (`wfapi`) and Blue Ocean are not
 * on every Jenkins, and were on neither of this one's ends when this was written — because a
 * pipeline marks its stages in the log: `[Pipeline] { (Build)` opens one, `[Pipeline] }`
 * closes a block, and inside `parallel` each branch's own lines are prefixed `[Branch] `.
 * A stage failed when a line in it says so: `script returned exit code` with a non-zero code,
 * or a line starting `ERROR:`. `{ lines, stageOf, failed }`, the stages in the order they
 * first failed.
 *
 * A script that catches its error and throws it again fails no stage here: `ERROR:` comes after
 * every stage has closed. None is guessed — a thrown error closes a stage as a success does, and
 * the last one to run can be the clean-up that followed the failure.
 */
export function stagesOfLog(text) {
  const lines = String(text || '').split('\n')
  const stack = []
  const branches = new Set()
  const stageOf = []
  const failed = []
  for (const line of lines) {
    const open = /^\[Pipeline\] \{ \((Branch: )?(.+)\)\s*$/.exec(line)
    if (open) {
      if (open[1]) branches.add(open[2])
      stack.push(open[2])
      stageOf.push(open[2])
      continue
    }
    if (/^\[Pipeline\] \{\s*$/.test(line)) stack.push(null)
    else if (/^\[Pipeline\] \}\s*$/.test(line)) stack.pop()
    const prefix = /^\[([^\]]+)\] /.exec(line)?.[1]
    const stage = prefix && branches.has(prefix) ? prefix : [...stack].reverse().find(Boolean) || ''
    stageOf.push(stage)
    if (stage && /script returned exit code [1-9]|^(?:\[[^\]]+\] )?ERROR: /.test(line) && !failed.includes(stage)) failed.push(stage)
  }
  return { lines, stageOf, failed }
}

/**
 * The `jenkins_build_log` tool's answer: `{ job, number, result, building, url, failed,
 * sections: [{ stage, text, lines, of }], tail, tailLines, cut }`. For each failed stage the
 * last `lines` of what it printed, within `bytes`, and how many it printed (`of`); when the log
 * names no failed stage, its last `lines` instead, and `failed` is what `posted(job, number)`
 * says the job itself reported, with no section of its own. `raw` keeps Jenkins's `[Pipeline]`
 * lines, within the same `lines` and `bytes`. Scrubbed the way the
 * search index scrubs prompts (integrations.md, question 4): a build prints its environment
 * more often than anybody means it to. Never indexed, never stored — read, scrubbed, answered.
 */
export async function jenkinsBuildLog(job, number, { lines: keep = 80, bytes = Infinity, posted, raw = false } = {}) {
  const b = await jenkins(`${jobPath(job)}/${buildRef(number)}/api/json?tree=number,result,building,url`)
  const { text, cut } = await consoleOf(job, b.number)
  const parsed = stagesOfLog(text)
  // Jenkins's own `[Pipeline] …` bookkeeping says nothing most readers want, so it goes unless
  // `raw` asks for it: which step ran where is read off it. The end is kept, `keep` lines and at most `bytes` of them. A line over a thousand
  // characters — a minified bundle, a blob — keeps its start and says how much went: whole, one
  // filled the answer and pushed out the error printed after it.
  const clip = (l) => (l.length > 1000 ? `${l.slice(0, 300)}…(${l.length - 300} more characters)` : l)
  const pick = (want) => {
    const all = parsed.lines.filter((l, i) => want(parsed.stageOf[i]) && (raw || !/^\[Pipeline\] /.test(l))).map(clip)
    const shown = []
    let size = 0
    for (let i = all.length - 1; i >= 0 && shown.length < keep; i--) {
      const n = Buffer.byteLength(all[i]) + 1
      if (size + n > bytes) {
        if (!shown.length) shown.unshift(`…${Buffer.from(all[i]).subarray(-Math.max(0, bytes - 1)).toString('utf8')}`)
        break
      }
      size += n
      shown.unshift(all[i])
    }
    return { text: scrub(shown.join('\n')), lines: shown.length, of: all.length }
  }
  const sections = parsed.failed.map((stage) => ({ stage, ...pick((s) => s === stage) }))
  const tail = sections.length ? null : pick(() => true)
  const reported = !sections.length && b.result !== 'SUCCESS' ? await posted?.(job, b.number) : null
  return {
    job,
    number: b.number,
    result: b.building ? 'BUILDING' : b.result,
    building: Boolean(b.building),
    url: b.url || '',
    failed: reported?.length ? reported : parsed.failed,
    sections,
    tail: tail ? tail.text : '',
    tailLines: tail ? { lines: tail.lines, of: tail.of } : null,
    cut,
  }
}

/**
 * The `jenkins_test_report` tool's answer, or null for a build that published no test report
 * (Jenkins answers 404): `{ failCount, passCount, skipCount, failing: [{ name, status,
 * error, stack }] }`, the first `limit` failing cases, each message and stack cut short and
 * scrubbed.
 */
export async function jenkinsTestReport(job, number, { limit = 30 } = {}) {
  let data
  try {
    data = await jenkins(`${jobPath(job)}/${buildRef(number)}/testReport/api/json?tree=failCount,passCount,skipCount,suites[cases[className,name,status,errorDetails,errorStackTrace]]`)
  } catch (err) {
    if (notFound(err)) return null
    throw err
  }
  const failing = (data.suites || [])
    .flatMap((s) => s.cases || [])
    .filter((c) => c.status === 'FAILED' || c.status === 'REGRESSION')
    .slice(0, limit)
    .map((c) => ({
      name: [c.className, c.name].filter(Boolean).join(' › '),
      status: c.status,
      error: scrub(String(c.errorDetails || '').slice(0, 800)),
      stack: scrub(String(c.errorStackTrace || '').split('\n').slice(0, 12).join('\n')),
    }))
  return { failCount: data.failCount || 0, passCount: data.passCount || 0, skipCount: data.skipCount || 0, failing }
}

/** The last line of the description of every job Outpost makes: how it knows its own. */
export const MADE_BY_OUTPOST = 'Made by Outpost.'

/** XML's five entities and its character references, in a config's text. */
export const unxml = (s) =>
  String(s).replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|amp|quot|apos));/gi, (m, hex, dec, name) => {
    if (name) return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[name.toLowerCase()]
    const n = hex ? parseInt(hex, 16) : Number(dec)
    return n <= 0x10ffff ? String.fromCodePoint(n) : m
  })

/**
 * The most of a config read, and the deepest it nests: Jenkins's own are a few kilobytes and a
 * dozen levels. Past either it is not a config — a proxy's page answered instead — and reading
 * it would hold the server, which serves every chat on one thread.
 */
export const CONFIG_CAP = 1024 * 1024
export const CONFIG_DEPTH = 64
/** What `readJobConfig` answers for a body it will not read. */
const UNREADABLE_CONFIG = 'not read (the answer is not a job config Outpost can read)'

/**
 * One token of a config, matched where the last one ended (`y`), so a body that stops parsing
 * ends the read instead of being searched again from every later character. No two parts can
 * match the same text — a tag name never starts with `!` or `?`, attributes start with a space,
 * and nothing inside a tag is `<` or `>` — so no input makes the match backtrack over itself.
 */
export const XML_TOKEN = /<!--[^]*?-->|<!\[CDATA\[([^]*?)\]\]>|<\?[^<>]*>|<![^-[<>][^<>]*>|<(\/?)([^\s/<>!?][^\s/<>]*)(\s[^<>]*?)?(\/?)>|([^<]+)/gy

/**
 * A config's root element, and the text and `class` of each element by its path under the
 * root (`definition/scriptPath`), the first of each, text for leaves only. By path, because a
 * parameter's `<description>` inside `<properties>` is not the job's. Null for a body past
 * `CONFIG_CAP` or `CONFIG_DEPTH`, or one that is not XML.
 */
function xmlPaths(xml) {
  const body = String(xml)
  if (body.length > CONFIG_CAP) return null
  const text = new Map()
  const cls = new Map()
  const stack = []
  let root = ''
  let leaf = ''
  let open = false
  let end = 0
  for (const m of body.matchAll(XML_TOKEN)) {
    end = m.index + m[0].length
    if (m[1] !== undefined) leaf += m[1]
    else if (m[6] !== undefined) leaf += unxml(m[6])
    else if (!m[3]) continue
    else if (m[2]) {
      const at = stack.slice(1).join('/')
      if (open && !text.has(at)) text.set(at, leaf)
      stack.pop()
      open = false
    } else {
      root ||= m[3]
      if (stack.push(m[3]) > CONFIG_DEPTH) return null
      const at = stack.slice(1).join('/')
      const c = /\bclass\s*=\s*(["'])(.*?)\1/.exec(m[4])
      if (c && !cls.has(at)) cls.set(at, unxml(c[2]))
      leaf = ''
      open = true
      if (m[5]) {
        if (!text.has(at)) text.set(at, '')
        stack.pop()
        open = false
      }
    }
  }
  return root && end === body.length ? { root, text, cls } : null
}

/**
 * The repo a remote names — its last path segment, less `.git` — and nothing that can carry a
 * secret: never the user and password before the host, a query or a fragment, which the
 * parse leaves out, and for an address that does not parse, or whose last segment is not a
 * plain name, `UNREADABLE_REMOTE` rather than any of its text.
 */
const UNREADABLE_REMOTE = '(an address Outpost cannot read)'
export function remoteRepo(remote) {
  const s = String(remote || '').trim()
  if (!s) return ''
  // scp-like `git@github.com:owner/repo.git`: a user, never a password, and no query.
  const scp = /^[\w.-]+@[\w.-]+:(?!\/\/)([^?#@\s]*)$/.exec(s)
  let path = scp?.[1]
  if (path === undefined) {
    try {
      const u = new URL(s)
      if (['http:', 'https:', 'ssh:', 'git:', 'file:'].includes(u.protocol)) path = u.pathname
    } catch {
      /* not an address: the fixed word below */
    }
  }
  const name = String(path || '')
    .replace(/\/+$/, '')
    .split('/')
    .pop()
    .replace(/\.git$/, '')
  return /^[\w.-]+$/.test(name) ? name : UNREADABLE_REMOTE
}

const GIT_REMOTE = 'definition/scm/userRemoteConfigs/hudson.plugins.git.UserRemoteConfig/url'
const GIT_BRANCH = 'definition/scm/branches/hudson.plugins.git.BranchSpec/name'

/**
 * A job's `config.xml` read into the fields Outpost knows: `{ kind, repo, branch, script,
 * description, madeBy, disabled }`. `kind` is `pipeline-scm` (Pipeline from SCM, the one kind
 * with `repo`, `branch` and `script`), `pipeline-script`, `branch` (of a multibranch job),
 * `freestyle`, `multibranch`, `folder` or `other`. `repo` is the remote's repo name alone
 * (`remoteRepo`): an address can carry a user and a token. `madeBy` is `outpost` when the
 * description's last line is `MADE_BY_OUTPOST`, else `hand`. Nothing else of the config leaves
 * here: a hand-made job's can hold a script with a secret in it. A body that is not a config
 * Outpost reads (`xmlPaths`) is `{ unreadable }`.
 */
export function readJobConfig(xml) {
  const read = xmlPaths(xml)
  if (!read) return { unreadable: UNREADABLE_CONFIG }
  const { root, text, cls } = read
  const def = cls.get('definition') || ''
  const kind =
    root === 'flow-definition'
      ? /CpsScmFlowDefinition$/.test(def)
        ? 'pipeline-scm'
        : /CpsFlowDefinition$/.test(def)
          ? 'pipeline-script'
          : /SCMBinder$/.test(def)
            ? 'branch'
            : 'other'
      : root === 'project'
        ? 'freestyle'
        : kindOfClass(root) !== 'job'
          ? kindOfClass(root)
          : 'other'
  const description = (text.get('description') || '').replace(/\r\n?/g, '\n')
  const scm = kind === 'pipeline-scm'
  return {
    kind,
    repo: scm ? remoteRepo(text.get(GIT_REMOTE)) : '',
    branch: scm ? (text.get(GIT_BRANCH) || '').trim().replace(/^(\*\/|refs\/heads\/)/, '') : '',
    script: scm ? (text.get('definition/scriptPath') || '').trim() : '',
    description,
    madeBy: description.trimEnd().split('\n').pop().trim() === MADE_BY_OUTPOST ? 'outpost' : 'hand',
    disabled: (text.get('disabled') || '').trim() === 'true',
  }
}

/**
 * A job's config, read (`readJobConfig`), or `{ unreadable }` when the login may not read it:
 * `config.xml` needs Job/ExtendedRead or Configure, which a read-and-build login lacks. Jenkins
 * says 403 then; any other failure is thrown.
 */
export async function jenkinsJobSource(job) {
  const got = await jenkinsJobConfig(job)
  return got.unreadable ? { unreadable: got.unreadable } : readJobConfig(got.xml)
}

/**
 * A job's `config.xml` as Jenkins answered it: `{ bytes, xml }` — the bytes unchanged, for a
 * saved copy (jenkins-configs.ts), and as text — or `{ unreadable }` for a 403 or a body past
 * `CONFIG_CAP`; any other failure is thrown. Never answered to a chat: jenkins-jobs.mjs reads it
 * into names and kinds only.
 */
export async function jenkinsJobConfig(job) {
  let res
  try {
    res = await jenkins(`${jobPath(job)}/config.xml`, { raw: true })
  } catch (err) {
    if (/^Jenkins 403/.test(err.message)) return { unreadable: 'not readable with this login' }
    throw err
  }
  // Read no further than `CONFIG_CAP`: what is past it is not a config either way. Leaving the
  // loop cancels the rest of the body.
  const parts = []
  let size = 0
  for await (const chunk of res.body || []) {
    size += chunk.length
    if (size > CONFIG_CAP) return { unreadable: UNREADABLE_CONFIG }
    parts.push(chunk)
  }
  const bytes = Buffer.concat(parts)
  return { bytes, xml: bytes.toString('utf8') }
}

/**
 * What a change to a job needs to know of its builds (jenkins-jobs.mjs): `{ builds, more,
 * last, building, inQueue }` — how many it has (Jenkins's `builds` lists a hundred at most, so
 * `more` says there may be others), when the newest started, and whether one runs or waits now.
 */
export async function jenkinsJobActivity(job) {
  const data = await jenkins(`${jobPath(job)}/api/json?tree=inQueue,builds[number,building,timestamp]{0,100}`)
  const builds = Array.isArray(data.builds) ? data.builds : []
  return { builds: builds.length, more: builds.length >= 100, last: Number(builds[0]?.timestamp) || 0, building: builds.some((b) => b?.building), inQueue: Boolean(data.inQueue) }
}

/**
 * One change to an existing job (jenkins-jobs.mjs): `POST <job path>/<action>`, with `xml` as
 * `application/xml` (`config.xml`), redirects off — Jenkins answers a move, rename, delete,
 * disable and enable with one, and the caller settles it by reading Jenkins again, never by
 * following it with the login. Answers `{ status, location }` (the location scrubbed, without a
 * user or password) for anything under 400; throws with `status` for a 4xx or 5xx, a refusal's
 * error carrying Jenkins's words and the right it named, and without `status` when Jenkins did
 * not answer. The job index is dropped either way.
 */
export async function jenkinsJobPost(job, action, { xml } = {}) {
  try {
    const res = await jenkins(`${jobPath(job)}/${action}`, { method: 'POST', xml, explain: true, raw: true, redirect: 'manual' })
    await res.body?.cancel()
    let location = ''
    try {
      const at = new URL(res.headers.get('location') || '', 'http://jenkins/')
      at.username = ''
      at.password = ''
      location = res.headers.get('location') ? scrub((at.host === 'jenkins' ? at.pathname + at.search : at.href).slice(0, 200)) : ''
    } catch {
      location = '(an address that does not parse)'
    }
    return { status: res.status, location }
  } finally {
    forgetJenkinsJobIndex()
  }
}

/**
 * The `jenkins_job_info` tool's answer: what a job takes and what it has done lately —
 * `{ job, kind, buildable, inQueue, params: [{ name, type, description, default, choices }],
 * builds: [{ number, result, at, durationMs }], branches, source }`. `branches` for a
 * multibranch job, whose builds live under `job/<branch>`, and a folder's jobs. `source` is
 * what it runs and who made it, without the description (`jenkinsJobSource`), or
 * `{ unreadable }` — never a reason for the whole answer to fail.
 */
export async function jenkinsJobInfo(job) {
  const [data, source] = await Promise.all([
    jenkins(`${jobPath(job)}/api/json?tree=_class,name,buildable,inQueue,property[parameterDefinitions[name,type,description,defaultParameterValue[value],choices]],builds[number,result,timestamp,duration,building]{0,10},jobs[name]`),
    jenkinsJobSource(job).then(
      ({ description, ...s }) => s,
      (err) => ({ unreadable: `not read (${err.message})` })
    ),
  ])
  const params = (data.property || []).flatMap((p) => p.parameterDefinitions || []).map((d) => ({
    name: d.name,
    type: String(d.type || '').replace(/ParameterDefinition$/, ''),
    description: String(d.description || '').slice(0, 300),
    default: d.defaultParameterValue?.value ?? '',
    choices: Array.isArray(d.choices) ? d.choices : [],
  }))
  const builds = (data.builds || []).map((b) => ({ number: b.number, result: b.building ? 'BUILDING' : b.result, at: b.timestamp, durationMs: b.duration }))
  return {
    job: data.name,
    kind: kindOfClass(String(data._class || '')),
    buildable: data.buildable !== false,
    inQueue: Boolean(data.inQueue),
    params,
    builds,
    branches: (data.jobs || []).map((j) => j.name),
    source,
  }
}

/**
 * A build of `commit`, newest first, among a job's last thirty: the git plugin records what
 * each build checked out (`lastBuiltRevision`). A prefix of seven or more matches.
 */
async function buildOfCommit(job, commit) {
  const sha = String(commit || '').trim().toLowerCase()
  if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new Error('A commit is seven to forty hex characters')
  const data = await jenkins(`${jobPath(job)}/api/json?tree=builds[number,actions[lastBuiltRevision[SHA1]]]{0,30}`)
  const hit = (data.builds || []).find((b) => (b.actions || []).some((a) => String(a?.lastBuiltRevision?.SHA1 || '').startsWith(sha)))
  return hit ? hit.number : 0
}

/**
 * The poller's lookup for a pushed commit: the number of a build of it among the job's last
 * thirty, or 0 — also for a job or branch Jenkins does not have (yet), which is what a
 * multibranch job says of a branch it has not indexed.
 */
export async function jenkinsBuildOfCommit(job, commit) {
  try {
    return await buildOfCommit(job, commit)
  } catch (err) {
    if (notFound(err)) return 0
    throw err
  }
}

/** Stop a running build. A build already finished is left as it is; Jenkins says nothing either way. */
export async function jenkinsAbort(job, number) {
  if (!/^\d+$/.test(String(number || ''))) throw new Error('Name the build to stop by its number')
  await jenkins(`${jobPath(job)}/${number}/stop`, { method: 'POST', raw: true })
  return jenkinsBuildResult(job, number)
}
