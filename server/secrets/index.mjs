/**
 * The secret store: what this instance holds that must never be served back.
 *
 * `~/.outpost/secrets/` — mode 0700, outside any checkout and outside the exportable config —
 * with `index.json` (0600) naming every entry, a private key file per generated or pasted ssh
 * key, and the `known_hosts` Outpost keeps for itself. Entered from the page, owned by the
 * instance, lost with it: there is deliberately no backup and no export of this directory
 * (docs/proposals/harness.md, *Secrets are entered from the UI*).
 *
 * What crosses to the page is a name, a kind, a hint and — for a key — the public half. The
 * private half of a generated key never crosses the wire in either direction, which is why
 * generating is preferred to pasting. A token's value is read by the server at the moment it
 * is used and nowhere else. A token may hold a `ref` in place of its value: where a provider
 * keeps it (infisical.mjs), read at that same moment. What was last read so is also kept on
 * disk, encrypted, for a restart while the provider does not answer (copy.mjs).
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readJsonFile } from '../lib/fsutil.mjs'
import { deleteCopy, pruneCopy, refId } from './copy.mjs'

const execFileAsync = promisify(execFile)

export const SECRETS_DIR = process.env.OUTPOST_SECRETS || path.join(os.homedir(), '.outpost', 'secrets')
const INDEX = path.join(SECRETS_DIR, 'index.json')
export const KNOWN_HOSTS = path.join(SECRETS_DIR, 'known_hosts')
export const COPY = path.join(SECRETS_DIR, '.provider-cache.json')

const NAME = /^[a-z0-9][a-z0-9._-]{0,40}$/

/**
 * A `ref` that could not be read. `reason` is `down` (no answer), `refused` (the login) or
 * `gone` (the key). The message is fit for the page, and never holds a value or an answer's body.
 * Thrown, never answered as `''`, which callers act on as "nothing saved".
 */
export class ProviderError extends Error {
  constructor(reason, message) {
    super(message)
    this.name = 'ProviderError'
    this.reason = reason
  }
}

/** The file that reads each provider's refs. Imported when one is followed: it imports this module. */
const PROVIDERS = { infisical: () => import('./infisical.mjs') }

/** A provider's file, for a name a request gives. */
export async function providerOf(id) {
  if (!Object.hasOwn(PROVIDERS, id)) throw new Error('That is not a provider Outpost knows')
  return PROVIDERS[id]()
}

/** A token entry's value: the one saved, or the one its `ref` points to. */
async function valueOf({ value, ref }) {
  if (!ref) return value || ''
  if (!Object.hasOwn(PROVIDERS, ref.provider)) throw new ProviderError('gone', 'This key is kept by a provider this Outpost does not know')
  return (await PROVIDERS[ref.provider]()).read(ref)
}

/** A secret's name is also its file name, so it is kept to a safe alphabet. */
export function validName(name) {
  return NAME.test(String(name || ''))
}

async function ensureDir() {
  await fsp.mkdir(SECRETS_DIR, { recursive: true, mode: 0o700 })
  await fsp.chmod(SECRETS_DIR, 0o700).catch(() => {})
}

/**
 * No index is a store with nothing in it. An index that will not parse is thrown, not read as
 * empty: every writer here is load, change, save, so an empty read was one "Add a token" away
 * from an index that had forgotten every key still sitting in the folder beside it.
 */
async function load() {
  const raw = await readJsonFile(INDEX)
  return raw && typeof raw.entries === 'object' && raw.entries ? raw : { entries: {} }
}

async function save(index) {
  await ensureDir()
  const tmp = `${INDEX}.tmp`
  await fsp.writeFile(tmp, JSON.stringify(index, null, 2) + '\n', { mode: 0o600 })
  await fsp.rename(tmp, INDEX)
  await fsp.chmod(INDEX, 0o600).catch(() => {})
  // An entry removed, typed over or pointed elsewhere takes its value out of the copy.
  await pruneCopy(COPY, new Set(refsIn(index).map(refId)))
}

const refsIn = ({ entries }) => Object.values(entries).flatMap((e) => (e.kind === 'token' && e.ref ? [e.ref] : []))

/** The `ref`s the entries name: all the copy on disk may hold. */
export async function namedRefs() {
  return refsIn(await load())
}

/**
 * Every entry a provider holds, as `addRef` takes it, by name: what an export carries. No value
 * is in one, and a provider's login is not a token, so it is in none.
 */
export async function listRefs() {
  const { entries } = await load()
  return Object.entries(entries)
    .filter(([, e]) => e.kind === 'token' && e.ref && !e.retired)
    .map(([name, { ref, hint = '', server }]) => {
      // The hint is `addRef`'s, `<project's name> › <key>`.
      const tail = ` › ${ref.key}`
      return { name, ref: { ...ref }, projectName: hint.endsWith(tail) ? hint.slice(0, -tail.length) : '', ...(server ? { server } : {}) }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** The entries whose value `provider` holds, by name. */
export async function refNames(provider) {
  const { entries } = await load()
  return Object.keys(entries)
    .filter((n) => entries[n].kind === 'token' && entries[n].ref?.provider === provider && !entries[n].retired)
    .sort()
}

const keyFile = (name) => path.join(SECRETS_DIR, name)

/** What the page may know: everything but a value. */
function publicView(name, e) {
  return {
    name,
    kind: e.kind,
    createdAt: e.createdAt || 0,
    hint: e.hint || '',
    publicKey: e.publicKey || '',
    fingerprint: e.fingerprint || '',
    generated: Boolean(e.generated),
    // Where a provider keeps it: names only, as the entry holds no value.
    ...(e.ref ? { ref: { ...e.ref } } : {}),
  }
}

export async function listSecrets() {
  const { entries } = await load()
  return Object.entries(entries)
    .map(([name, e]) => publicView(name, e))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * One look at a token's entry, for a caller that shows where it is read from beside reading it:
 * `saved`, there is a token of this name; `ref` and `hint`, the entry's when a provider keeps it,
 * else `null` and `''`; `read`, its value as `tokenValue` answers it, or with `server` as
 * `tokenFor` does. All of the same entry: looked up again, one typed over while a provider was
 * slow had the old value's end shown as the new one's.
 */
export async function tokenEntry(name, server) {
  const e = (await load()).entries[name]
  const saved = e?.kind === 'token'
  const mine = saved && (server === undefined || Boolean(server && e.server === server))
  const ref = mine && e.ref ? { ...e.ref } : null
  return { saved, ref, hint: ref ? e.hint || '' : '', read: async () => (mine ? valueOf(e) : '') }
}

/** The kind of a named secret, or `''`. For callers deciding how to use it, not what it is. */
export async function secretKind(name) {
  return (await load()).entries[name]?.kind || ''
}

async function fingerprintOf(pubFile) {
  try {
    const { stdout } = await execFileAsync('ssh-keygen', ['-l', '-f', pubFile], { timeout: 5000 })
    return stdout.trim().split(/\s+/)[1] || ''
  } catch {
    return ''
  }
}

/**
 * A new ed25519 keypair, made here. The private half is written by `ssh-keygen` straight into
 * the store and never leaves it; the public half is what the page shows, to be added to a
 * host's `authorized_keys` or to GitHub as a deploy key.
 */
export async function generateKey(name) {
  if (!validName(name)) throw new Error('A secret name is lowercase letters, digits, dots, dashes and underscores')
  const index = await load()
  if (index.entries[name]) throw new Error(`A secret named ${name} already exists`)
  await ensureDir()
  const file = keyFile(name)
  await fsp.rm(file, { force: true })
  await fsp.rm(`${file}.pub`, { force: true })
  const comment = `outpost-${name}@${os.hostname()}`
  await execFileAsync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', file], { timeout: 20000 })
  await fsp.chmod(file, 0o600)
  const publicKey = (await fsp.readFile(`${file}.pub`, 'utf8')).trim()
  index.entries[name] = {
    kind: 'ssh-key',
    createdAt: Date.now(),
    generated: true,
    publicKey,
    fingerprint: await fingerprintOf(`${file}.pub`),
    hint: publicKey.slice(-8),
  }
  await save(index)
  return publicView(name, index.entries[name])
}

/**
 * A pasted private key — the fallback for a key that has to be shared, and one of two paths
 * where a private key crosses the LAN; the other is a GitHub App's new key (`addAppKey`). The
 * public half is derived from it, so the page shows the same thing it would for a generated key.
 */
export async function addKey(name, privateKey) {
  if (!validName(name)) throw new Error('A secret name is lowercase letters, digits, dots, dashes and underscores')
  const text = String(privateKey || '').replace(/\r\n?/g, '\n').trim()
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) throw new Error('That is not a private key')
  const index = await load()
  if (index.entries[name]) throw new Error(`A secret named ${name} already exists`)
  await ensureDir()
  const file = keyFile(name)
  await fsp.writeFile(file, text + '\n', { mode: 0o600 })
  await fsp.chmod(file, 0o600)
  let publicKey = ''
  try {
    const { stdout } = await execFileAsync('ssh-keygen', ['-y', '-f', file], { timeout: 5000 })
    publicKey = stdout.trim()
    await fsp.writeFile(`${file}.pub`, publicKey + '\n', { mode: 0o644 })
  } catch (err) {
    await fsp.rm(file, { force: true })
    throw new Error(`ssh could not read that key: ${String(err?.stderr || err?.message || err).trim().split('\n').pop()}`)
  }
  index.entries[name] = {
    kind: 'ssh-key',
    createdAt: Date.now(),
    generated: false,
    publicKey,
    fingerprint: await fingerprintOf(`${file}.pub`),
    hint: publicKey.slice(-8),
  }
  await save(index)
  return publicView(name, index.entries[name])
}

/**
 * A token — GitHub, Jenkins, anything that is a string. The value goes in and never comes out.
 * `hint` replaces the last four characters the page is shown, for a value even four of which
 * should not cross the wire: a password, a two-factor secret. `server` is the one place the token
 * may be sent, for one whose address is a setting that can change under it (`tokenFor`).
 */
export async function addToken(name, value, { hint, server } = {}) {
  if (!validName(name)) throw new Error('A secret name is lowercase letters, digits, dots, dashes and underscores')
  const v = String(value || '').trim()
  if (!v) throw new Error('The token is empty')
  const index = await load()
  index.entries[name] = {
    kind: 'token',
    createdAt: Date.now(),
    value: v,
    hint: hint ?? `…${v.slice(-4)}`,
    ...(server ? { server } : {}),
  }
  await save(index)
  return publicView(name, index.entries[name])
}

/**
 * A token a provider holds: `ref` is `{ provider, project, environment, path, key }`, and nothing
 * of the value is kept here. `project` is the provider's id; `projectName` is for the hint.
 * `server` is `addToken`'s. Replaces a token of this name whole, and nothing of another kind.
 */
export async function addRef(name, ref, { projectName, server } = {}) {
  if (!validName(name)) throw new Error('A secret name is lowercase letters, digits, dots, dashes and underscores')
  const [provider, project, environment, path, key] = ['provider', 'project', 'environment', 'path', 'key'].map((f) => String(ref?.[f] || '').trim())
  if (!Object.hasOwn(PROVIDERS, provider)) throw new Error('That is not a provider Outpost knows')
  if (!project || !environment || !key) throw new Error('A reference needs a project, an environment and a key')
  if (path && !path.startsWith('/')) throw new Error('A folder starts with /')
  const index = await load()
  const old = index.entries[name]
  if (old && old.kind !== 'token') throw new Error(`A secret named ${name} already exists`)
  index.entries[name] = {
    kind: 'token',
    createdAt: Date.now(),
    ref: { provider, project, environment, path: path || '/', key },
    hint: `${projectName || project} › ${key}`,
    ...(server ? { server } : {}),
  }
  await save(index)
  return publicView(name, index.entries[name])
}

/**
 * A key picked in a form (`{ provider, project, path, key }`), read but not yet saved: one that
 * cannot be read, or whose value `check` throws over, throws here. Answers `save(name, { server })`,
 * which saves it as a `ref`. Apart, so a form with more than one reads all before it writes any.
 */
export async function readPicked(choice, check) {
  const { ref, projectName, value } = await (await providerOf(choice?.provider)).picked(choice)
  check?.(value)
  return async (name, { server } = {}) => {
    const saved = await addRef(name, ref, { projectName, server })
    // Read again now that an entry names it, so the copy on disk has it before any outage.
    await tokenValue(name).catch(() => {})
    return saved
  }
}

/** `readPicked`, saved at once under `name`. */
export async function addPickedRef(name, choice) {
  return (await readPicked(choice))(name)
}

/**
 * The secret Outpost signs in to a provider with. A kind of its own, as `app-key` is, so no
 * setting can have it sent to another server, and it is never a `ref`. Bound to `server`, the
 * provider's address.
 */
export async function addProviderLogin(name, value, server) {
  if (!validName(name)) throw new Error('A secret name is lowercase letters, digits, dots, dashes and underscores')
  const v = String(value || '').trim()
  if (!v) throw new Error('The client secret is empty')
  if (!server) throw new Error('Give the provider’s address first')
  const index = await load()
  index.entries[name] = { kind: 'provider-login', createdAt: Date.now(), value: v, hint: 'a client secret', server }
  await save(index)
  return publicView(name, index.entries[name])
}

/** A provider's login if it was saved for `server`, else `''`. Never on an endpoint. */
export async function providerLogin(name, server) {
  const e = (await load()).entries[name]
  return e?.kind === 'provider-login' && server && e.server === server ? e.value || '' : ''
}

/**
 * A GitHub App's private key (github-apps.mjs). A kind of its own: every reader of a token —
 * `tokenValue`, `gitEnvFor`, a repo's or an integration's choice of secret — answers nothing
 * for it, so no setting can have it sent to a server.
 */
export async function addAppKey(name, pem) {
  if (!validName(name)) throw new Error('A secret name is lowercase letters, digits, dots, dashes and underscores')
  const v = String(pem || '').trim()
  if (!v) throw new Error('The key is empty')
  const index = await load()
  index.entries[name] = { kind: 'app-key', createdAt: Date.now(), value: v, hint: '' }
  await save(index)
}

/** An app key's value, for signing at the moment of use. Never on an endpoint. */
export async function appKeyValue(name) {
  const e = (await load()).entries[name]
  return e?.kind === 'app-key' ? e.value || '' : ''
}

/**
 * Move tokens to new names: `plan` is each old name with the new names of what used it. With one
 * user and nothing under its new name, the entry moves. Otherwise nobody can tell whose value it
 * is: it stays where it is, marked `retired`, and is never moved or exported after. All in one
 * write: one that fails throws with `names`, the old names still to be seen to.
 */
export async function moveSecrets(plan) {
  const index = await load()
  const names = []
  for (const [from, to] of plan) {
    const e = index.entries[from]
    if (e?.kind !== 'token' || e.retired) continue
    if (to.length === 1 && !index.entries[to[0]]) {
      index.entries[to[0]] = e
      delete index.entries[from]
    } else index.entries[from] = { ...e, retired: true }
    names.push(from)
  }
  if (names.length) await save(index).catch((err) => { throw Object.assign(err, { names }) })
}

export async function removeSecret(name) {
  const index = await load()
  const e = index.entries[name]
  if (!e) return false
  delete index.entries[name]
  await save(index)
  if (e.kind === 'provider-login') await deleteCopy(COPY)
  if (e.kind === 'ssh-key') {
    await fsp.rm(keyFile(name), { force: true })
    await fsp.rm(`${keyFile(name)}.pub`, { force: true })
  }
  return true
}

/**
 * A token's value, for the server's own use at the moment of use. Never on an endpoint.
 * `''` is nothing saved; a `ref` that cannot be read throws `ProviderError`.
 */
export async function tokenValue(name) {
  const e = (await load()).entries[name]
  if (!e || e.kind !== 'token') return ''
  return valueOf(e)
}

/** The server a token was saved for, or `''` for one saved for none. */
export async function boundServer(name) {
  const e = (await load()).entries[name]
  return e?.kind === 'token' ? e.server || '' : ''
}

/**
 * A token's value if it was saved for `server`, else `''`. The server is kept here, where no
 * edited settings file reaches. An import's reference brings its own, but only where no entry
 * here is saved for another (references.mjs).
 */
export async function tokenFor(name, server) {
  const e = (await load()).entries[name]
  return e?.kind === 'token' && server && e.server === server ? valueOf(e) : ''
}

/** The private key's path, or `''`. */
export async function keyPath(name) {
  const e = (await load()).entries[name]
  if (!e || e.kind !== 'ssh-key') return ''
  return keyFile(name)
}

/**
 * The ssh options that make a key reach a host without touching the user's own ssh setup:
 * only this key, no password fallback, no prompt, and Outpost's own known_hosts — trusting a
 * host on first use and refusing one whose key changed, which the environment test reports.
 * The keep-alive ends a link that died mid-transfer in about a minute: without it a copy from a
 * NAS that went away sat until the 30-minute timeout, with every publish of that dataset queued
 * behind it (workspaces-data.md).
 */
export async function sshArgsFor(keyName) {
  const file = await keyPath(keyName)
  if (!file) throw new Error(`No ssh key named ${keyName} in the secret store`)
  await ensureDir()
  return [
    '-i',
    file,
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    `UserKnownHostsFile=${KNOWN_HOSTS}`,
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=4',
  ]
}

/** The host key fingerprint Outpost has on file for a host, from its own known_hosts. */
export async function knownFingerprint(host) {
  try {
    const { stdout } = await execFileAsync('ssh-keygen', ['-F', host, '-f', KNOWN_HOSTS], { timeout: 5000 })
    const line = stdout.split('\n').find((l) => l && !l.startsWith('#'))
    if (!line) return ''
    const tmp = path.join(SECRETS_DIR, `.fp-${process.pid}`)
    await fsp.writeFile(tmp, line.replace(/^\S+\s+/, '') + '\n')
    try {
      const { stdout: fp } = await execFileAsync('ssh-keygen', ['-l', '-f', tmp], { timeout: 5000 })
      return fp.trim().split(/\s+/)[1] || ''
    } finally {
      await fsp.rm(tmp, { force: true })
    }
  } catch {
    return ''
  }
}

/** Forget a host's key, so the next connection trusts whatever it presents. A person's call. */
export async function forgetHost(host) {
  await execFileAsync('ssh-keygen', ['-R', host, '-f', KNOWN_HOSTS], { timeout: 5000 }).catch(() => {})
}

/**
 * The askpass helper. Git asks `Username for 'https://<host>[/<path>]': `, then
 * `Password for 'https://<user>@<host>[/<path>]': `; the helper answers only a prompt that is
 * exactly that for `OUTPOST_GIT_HOST`, with no `@` after the host — a user name in an address a
 * session wrote cannot then pass for the host. Anything else gets nothing, and git fails to
 * authenticate there.
 */
const ASKPASS = `#!/bin/sh
h=$OUTPOST_GIT_HOST
[ -n "$h" ] || exit 1
p=$(printf '%s' "$1" | tr 'A-Z' 'a-z')
ans() { case "$2" in *@*) exit 1 ;; esac; printf '%s\\n' "$1"; exit 0; }
case "$p" in
  "username for 'https://$h': ") ans x-access-token "" ;;
  "username for 'https://$h/"*) ans x-access-token "\${p#"username for 'https://$h/"}" ;;
esac
for u in x-access-token "$OUTPOST_GIT_URL_USER"; do
  [ -n "$u" ] || continue
  case "$p" in
    "password for 'https://$u@$h': ") ans "$OUTPOST_GIT_TOKEN" "" ;;
    "password for 'https://$u@$h/"*) ans "$OUTPOST_GIT_TOKEN" "\${p#"password for 'https://$u@$h/"}" ;;
  esac
done
exit 1
`

/** The host (and port) of an https address as git names it in a prompt, lowercased, and its user; `''` for anything else. */
export function httpsHost(url) {
  try {
    const u = new URL(String(url || ''))
    if (u.protocol !== 'https:') return { host: '', user: '' }
    // The user as written in the address: git's prompt shows it so, percent signs and all.
    return { host: u.host.toLowerCase(), user: u.username.toLowerCase() }
  } catch {
    return { host: '', user: '' }
  }
}

/**
 * The environment that makes `git` use a named secret for a remote: a key through
 * `GIT_SSH_COMMAND`, a token through an askpass helper that reads it from the environment —
 * never from the command line, which `ps` shows to every user on the box.
 *
 * `url` is the address the token is for (integrations.mjs `remoteFor`), and the token goes to
 * that https host only: the same git also fetches submodules and LFS files from addresses a
 * session wrote (`.gitmodules`, `.lfsconfig`), and a helper that answered every prompt handed
 * the token to whichever host they named.
 */
export async function gitEnvFor(authName, url = '') {
  if (!authName) return {}
  const kind = await secretKind(authName)
  if (kind === 'ssh-key') {
    const args = await sshArgsFor(authName)
    return { GIT_SSH_COMMAND: ['ssh', ...args].map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(' ') }
  }
  if (kind === 'token') return tokenGitEnv(await tokenValue(authName), url)
  throw new Error(`No secret named ${authName} in the secret store`)
}

/**
 * The same for a token that is not in the store: a GitHub App's, made for the hour
 * (github-apps.mjs). For that one git process, never a session's.
 */
export async function tokenGitEnv(token, url) {
  const helper = path.join(SECRETS_DIR, 'askpass.sh')
  await ensureDir()
  await fsp.writeFile(helper, ASKPASS, { mode: 0o700 })
  await fsp.chmod(helper, 0o700).catch(() => {})
  const { host, user } = httpsHost(url)
  return { GIT_ASKPASS: helper, OUTPOST_GIT_TOKEN: token, OUTPOST_GIT_HOST: host, OUTPOST_GIT_URL_USER: user, GIT_TERMINAL_PROMPT: '0' }
}
