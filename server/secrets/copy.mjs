/**
 * The copy on disk of what references last read, so a restart while a provider does not answer
 * costs nothing: `.provider-cache.json` in the store's folder (0600; no secret's name starts
 * with a dot). AES-256-GCM, a new nonce for every value sealed, the key by HKDF from the login's
 * client secret and a salt in the file: the file alone is useless, and under another login it
 * does not open. Each value is bound to its `ref` and the login's address, so none can be moved
 * to another's place. Nothing here throws at a caller: a copy that cannot be used is no copy
 * (setup.md).
 */
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'

const CIPHER = 'aes-256-gcm'
/** Said at both ends, or a tag cut short by hand is accepted. */
const TAG = { authTagLength: 16 }

/** What a value is filed under: every part of its `ref`. */
export const refId = (r) => JSON.stringify([r.provider, r.project, r.environment, r.path, r.key])

const keyFor = ({ clientSecret }, salt) => Buffer.from(crypto.hkdfSync('sha256', clientSecret, salt, 'outpost provider copy', 32))
const boundTo = ({ url, clientId }, id) => Buffer.from(JSON.stringify([url, clientId, id]))

/** `refId → value`. Empty for no file, one that does not parse, or one any value of which does not open. */
export async function readCopy(file, login) {
  try {
    const { salt, values } = JSON.parse(await fsp.readFile(file, 'utf8'))
    const key = keyFor(login, Buffer.from(salt, 'base64'))
    return new Map(
      Object.entries(values).map(([id, { nonce, tag, data }]) => {
        const open = crypto.createDecipheriv(CIPHER, key, Buffer.from(nonce, 'base64'), TAG)
        open.setAAD(boundTo(login, id))
        open.setAuthTag(Buffer.from(tag, 'base64'))
        return [id, Buffer.concat([open.update(Buffer.from(data, 'base64')), open.final()]).toString('utf8')]
      })
    )
  } catch {
    return new Map()
  }
}

function seal(login, values) {
  const salt = crypto.randomBytes(32)
  const key = keyFor(login, salt)
  const sealed = [...values].map(([id, value]) => {
    const nonce = crypto.randomBytes(12)
    const close = crypto.createCipheriv(CIPHER, key, nonce, TAG)
    close.setAAD(boundTo(login, id))
    const data = Buffer.concat([close.update(value, 'utf8'), close.final()])
    return [id, { nonce: nonce.toString('base64'), tag: close.getAuthTag().toString('base64'), data: data.toString('base64') }]
  })
  return { salt: salt.toString('base64'), values: Object.fromEntries(sealed) }
}

/** Written aside, then renamed, as the index is. */
async function write(file, body) {
  const tmp = `${file}.tmp`
  await fsp.writeFile(tmp, JSON.stringify(body) + '\n', { mode: 0o600 })
  await fsp.rename(tmp, file)
  await fsp.chmod(file, 0o600).catch(() => {})
}

async function remove(file) {
  await fsp.rm(`${file}.tmp`, { force: true })
  await fsp.rm(file, { force: true })
}

let turn = Promise.resolve()

/**
 * One change at a time, or two reads at once each write the other's value away. A failure is
 * logged by its code and goes no further: the value asked for is still answered.
 */
function inTurn(work) {
  turn = turn.then(work).catch((err) => console.warn(`[outpost] the copy of provider values was not changed (${err.code || err.name})`))
  return turn
}

/** `change(values)` alters the copy as it stands, and it is written only if a value changed. */
export const updateCopy = (file, login, change) =>
  inTurn(async () => {
    const values = await readCopy(file, login)
    const before = JSON.stringify([...values])
    await change(values)
    if (JSON.stringify([...values]) === before) return
    if (!values.size) return remove(file)
    await write(file, seal(login, values))
  })

/** Drop what `named` (a set of `refId`) lacks. Needs no login: what stays is left as it was sealed. */
export const pruneCopy = (file, named) =>
  inTurn(async () => {
    let body, ids
    try {
      body = JSON.parse(await fsp.readFile(file, 'utf8'))
      ids = Object.keys(body.values)
    } catch (err) {
      // No file is nothing to do; one that cannot be made out is no copy, and goes.
      return err.code === 'ENOENT' ? undefined : remove(file)
    }
    const dropped = ids.filter((id) => !named.has(id))
    if (!dropped.length) return
    for (const id of dropped) delete body.values[id]
    if (dropped.length === ids.length) return remove(file)
    await write(file, body)
  })

export const deleteCopy = (file) => inTurn(() => remove(file))
