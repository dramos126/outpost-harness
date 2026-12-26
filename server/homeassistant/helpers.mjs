/**
 * Home Assistant's helpers as a chat reads and changes them (integrations-homeassistant.md,
 * *Helpers*): the calls only. Asking, keeping what a write replaced and undo are `ha_config_write`'s
 * (tools.mjs), as for an automation.
 *
 * A helper is one of two things to Home Assistant, and each is changed the way its own UI does:
 *
 * - a collection item — a toggle, number, text, select, date, button, counter, timer or schedule
 *   (`COLLECTIONS`) — listed, made, replaced and deleted over the WebSocket (`<domain>/list`,
 *   `/create`, `/update`, `/delete`); its settings are the item;
 * - a config entry — a group, template, utility meter and the rest whose integration says
 *   `helper` — made by its config flow and changed by its options flow, over REST
 *   (`/api/config/config_entries/flow` and `/options/flow`). Its settings are the values of the
 *   options form, which Home Assistant fills with what is saved; there is no other way to read
 *   them. A form only read is aborted, so nothing is left open.
 */
import { rest, ws, ws1 } from './client.mjs'

const trim = (v) => String(v ?? '').trim()
const list = (xs, n = 8) => (xs.length <= n ? xs.join(', ') : `${xs.slice(0, n).join(', ')} and ${xs.length - n} more`)

/**
 * The collection helpers and their fields, `*` for required: the storage schema of each in
 * Home Assistant (`STORAGE_FIELDS`). Checked before anyone is asked, so a field it would refuse
 * is named then, not after a yes.
 */
const COLLECTION_FIELDS = {
  input_boolean: 'name* icon initial',
  input_button: 'name* icon',
  input_datetime: 'name* icon has_date has_time initial',
  input_number: 'name* min* max* step mode unit_of_measurement device_class icon initial',
  input_select: 'name* options* icon initial',
  input_text: 'name* min max mode pattern unit_of_measurement icon initial',
  counter: 'name* initial step minimum maximum restore icon',
  timer: 'name* duration restore icon',
  schedule: 'name* icon monday tuesday wednesday thursday friday saturday sunday',
}
export const COLLECTIONS = Object.keys(COLLECTION_FIELDS)
const collectionFields = (type) => COLLECTION_FIELDS[type].split(' ').map((f) => ({ name: f.replace('*', ''), required: f.endsWith('*') }))

/** A flow step's fields, from Home Assistant's serialized form: each one's current value is its suggested one. */
const fieldList = (schema) =>
  (Array.isArray(schema) ? schema : []).map((f) => ({
    name: String(f.name),
    required: Boolean(f.required),
    selector: f.selector || null,
    type: f.type || '',
    options: f.options,
    default: f.default,
    value: f.description?.suggested_value,
    readOnly: Boolean(f.selector && Object.values(f.selector)[0]?.read_only),
    section: f.type === 'expandable' ? fieldList(f.schema) : null,
  }))

/** What a form holds now: each field's saved value, else its default. */
function valuesOf(fields) {
  const out = {}
  for (const f of fields) {
    const v = f.section ? valuesOf(f.section) : f.value !== undefined ? f.value : f.default
    if (v !== undefined && !(f.section && !Object.keys(v).length)) out[f.name] = v
  }
  return out
}

/**
 * A form's answer from `values`. A field not in them keeps what the form holds when `keep` (a
 * step after the first, which the chat never saw), else is left out for Home Assistant's default.
 * A read-only field always keeps its value: the UI shows it and does not let it change.
 */
function inputFor(fields, values, keep) {
  const out = {}
  for (const f of fields) {
    const own = values && Object.hasOwn(values, f.name) ? values[f.name] : undefined
    let v
    if (f.section) {
      v = inputFor(f.section, own && typeof own === 'object' ? own : {}, keep || own === undefined)
      if (!Object.keys(v).length) continue
    } else v = f.readOnly || (own === undefined && keep) ? (f.value !== undefined ? f.value : f.default) : own
    if (v !== undefined && v !== null) out[f.name] = v
  }
  return out
}

/** A field as one short phrase: `entities* entity switch, several`. */
function fieldWords(f) {
  if (f.section) return `${f.name} { ${f.section.map(fieldWords).join(' · ')} }`
  const [kind, c] = f.selector ? Object.entries(f.selector)[0] || [] : []
  const bits = [`${f.name}${f.required ? '*' : ''}`]
  if (kind) {
    const conf = c && typeof c === 'object' ? c : {}
    bits.push(kind)
    if (kind === 'entity') bits.push([].concat(conf.domain || conf.filter?.flatMap?.((x) => [].concat(x?.domain || [])) || []).join('|'))
    if (kind === 'select') bits.push((conf.options || []).map((o) => (o && typeof o === 'object' ? o.value : o)).slice(0, 12).join('|'))
    if (kind === 'number') bits.push(conf.min != null && conf.max != null ? `${conf.min}–${conf.max}` : '', conf.step ? `step ${conf.step}` : '', conf.unit_of_measurement || '')
    if (conf.multiple) bits.push('several')
    if (f.readOnly) bits.push('fixed')
  } else if (f.type) bits.push(f.type === 'select' && Array.isArray(f.options) ? f.options.map((o) => (Array.isArray(o) ? o[0] : o)).join('|') : f.type)
  if (f.default !== undefined && JSON.stringify(f.default).length <= 30) bits.push(`default ${JSON.stringify(f.default)}`)
  return bits.filter(Boolean).join(' ')
}
export const fieldsLine = (fields) => `fields: ${fields.map(fieldWords).join(' · ') || 'none'}`

// ── flows ─────────────────────────────────────────────────────────────────────────────

const FLOW = { config: '/config/config_entries/flow', options: '/config/config_entries/options/flow' }
const flowStart = (which, handler) => rest(FLOW[which], { method: 'POST', body: { handler } })
const flowSend = (which, flowId, body) => rest(`${FLOW[which]}/${encodeURIComponent(flowId)}`, { method: 'POST', body })
async function flowAbort(which, flowId) {
  try {
    await rest(`${FLOW[which]}/${encodeURIComponent(flowId)}`, { method: 'DELETE', notFound: null })
  } catch {
    /* gone already: nothing is left open */
  }
}
const menuOf = (r) => (Array.isArray(r.menu_options) ? r.menu_options : Object.keys(r.menu_options || {}))
const refused = (r) => `Home Assistant refused it: ${Object.entries(r.errors).map(([k, v]) => (k === 'base' ? v : `${k}: ${v}`)).join('; ')}`
const open = (r) => r && r.flow_id && (r.type === 'form' || r.type === 'menu' || r.type === 'progress' || r.type === 'external')

/** An entry's options form as it stands, aborted once read: `{ step, fields, last }`, or none when it has none. */
async function optionsForm(entryId) {
  const r = await flowStart('options', entryId)
  try {
    if (r.type === 'form') return { step: String(r.step_id || ''), fields: fieldList(r.data_schema), last: r.last_step }
    if (r.type === 'menu') throw new Error(`its settings start with a choice (${list(menuOf(r))}) this cannot make — change it in Home Assistant`)
    // An options flow with no form ends at once, having saved what was there: nothing to set.
    if (r.type === 'create_entry') return { step: '', fields: [], last: true }
    throw new Error(`Home Assistant answered ${r.type}${r.reason ? `: ${r.reason}` : ''}`)
  } finally {
    if (open(r)) await flowAbort('options', r.flow_id)
  }
}

/** Run an entry's options flow with `values`, each step answered from them; a step it errs on stops it. */
async function optionsWrite(entryId, values) {
  let r = await flowStart('options', entryId)
  try {
    for (let step = 0; step < 8; step++) {
      if (r.type === 'create_entry') return
      if (r.type !== 'form') throw new Error(`Home Assistant answered ${r.type}${r.reason ? `: ${r.reason}` : ''}, so nothing was saved`)
      r = await flowSend('options', r.flow_id, inputFor(fieldList(r.data_schema), values, step > 0))
      if (r.type === 'form' && r.errors && Object.keys(r.errors).length) throw new Error(refused(r))
    }
    throw new Error('Home Assistant kept asking, so nothing was saved')
  } finally {
    if (open(r)) await flowAbort('options', r.flow_id)
  }
}

/**
 * Walk a helper's config flow: each menu by the next of `path`, each form answered from
 * `values`. `dry` stops at the first form and answers it, aborting the flow: what a question and
 * a quote check are built from, before anything is made.
 */
async function walkConfigFlow(type, path, values, { dry = false } = {}) {
  let r = await flowStart('config', type)
  const choices = [...path]
  let forms = 0
  try {
    for (let step = 0; step < 10; step++) {
      if (r.type === 'menu') {
        const options = menuOf(r)
        const pick = choices.shift()
        if (!pick) throw new Error(`A ${type} helper starts with a choice: ${list(options, 20)} — name it as ${type}/<choice>, like ${type}/${options[0]}`)
        if (!options.includes(pick)) throw new Error(`"${pick}" is not one of a ${type} helper's choices: ${list(options, 20)}`)
        r = await flowSend('config', r.flow_id, { next_step_id: pick })
        continue
      }
      if (r.type === 'form') {
        const fields = fieldList(r.data_schema)
        if (dry) return { step: String(r.step_id || ''), fields, last: r.last_step }
        r = await flowSend('config', r.flow_id, inputFor(fields, values, forms++ > 0))
        if (r.type === 'form' && r.errors && Object.keys(r.errors).length) throw new Error(refused(r))
        continue
      }
      if (r.type === 'create_entry') {
        const entry = r.result || {}
        // A flow with no form made one before anything was asked: a look must not leave it behind.
        if (dry) {
          if (entry.entry_id) await rest(`/config/config_entries/entry/${encodeURIComponent(entry.entry_id)}`, { method: 'DELETE', notFound: null })
          throw new Error(`A ${type} helper is made without any settings — make it in Home Assistant`)
        }
        return { entryId: String(entry.entry_id || ''), supportsOptions: entry.supports_options !== false }
      }
      if (r.type === 'abort') throw new Error(`Home Assistant stopped: ${r.reason || 'no reason given'}`)
      throw new Error(`Home Assistant asked for something this cannot answer (${r.type})`)
    }
    throw new Error('Home Assistant kept asking, so nothing was made')
  } finally {
    if (open(r)) await flowAbort('config', r.flow_id)
  }
}

// ── helpers ───────────────────────────────────────────────────────────────────────────

/** The types a helper can be made as: the collections and every helper integration with a config flow. */
export async function helperTypes() {
  const flows = (await rest('/config/config_entries/flow_handlers?type=helper', { notFound: [] })) || []
  return [...COLLECTIONS, ...(Array.isArray(flows) ? flows : []).map(String).filter((d) => !COLLECTIONS.includes(d)).sort()]
}

/**
 * What makes an entity a helper, the one place it is said — `ha_find` lists by it and the writes
 * find by it: its platform is a collection, or its config entry is a helper integration's.
 * `typeOf` answers a registry row's helper type, '' for none.
 */
export function helperTyper(entries) {
  const entryOf = new Map((entries || []).map((e) => [e.entry_id, e]))
  return { entryOf, typeOf: (e) => (COLLECTIONS.includes(e?.platform) ? e.platform : entryOf.get(e?.config_entry_id)?.domain || '') }
}
export const HELPER_ENTRIES = { type: 'config_entries/get', type_filter: ['helper'] }

/** Every helper's entity, from the registry. */
async function helperEntities() {
  const [entities, entries] = await ws([{ type: 'config/entity_registry/list' }, HELPER_ENTRIES])
  const { typeOf, entryOf } = helperTyper(entries)
  return { typeOf, entities: (entities || []).filter(typeOf), entryOf }
}

/**
 * A helper by its entity_id: `{ entityId, name, kind, type, itemId? | entryId?, supportsOptions? }`;
 * null when there is no such entity and `orNull`. Throws for an entity that is not a helper made
 * in the UI, saying so.
 */
export async function findHelper(entityId, { orNull = false } = {}) {
  const { typeOf, entities, entryOf } = await helperEntities()
  const e = entities.find((x) => x.entity_id === entityId)
  if (!e) {
    if (orNull) return null
    throw new Error(`${entityId} is not a helper made in Home Assistant's UI — ha_find kind helper lists them`)
  }
  const type = typeOf(e)
  const entry = entryOf.get(e.config_entry_id)
  // A collection's entity can carry no name in the registry; its state's is the item's.
  const name = trim(e.name) || trim(e.original_name) || trim(entry?.title) || trim((await rest(`/states/${encodeURIComponent(entityId)}`, { notFound: null }))?.attributes?.friendly_name) || entityId
  if (COLLECTIONS.includes(type)) return { entityId, name, kind: 'collection', type, itemId: String(e.unique_id) }
  return { entityId, name, kind: 'entry', type, entryId: entry.entry_id, title: trim(entry.title), supportsOptions: entry.supports_options !== false }
}

const withoutId = (item) => {
  const { id: _id, ...rest_ } = item || {}
  return rest_
}

/**
 * A helper's settings as they stand: `{ settings, fields, step, last }`. A collection item kept
 * in YAML is not in its list, and is refused: its file is not the UI's to change.
 */
export async function helperSettings(h) {
  if (h.kind === 'collection') {
    const item = ((await ws1(`${h.type}/list`)) || []).find((i) => String(i.id) === h.itemId)
    if (!item) throw new Error(`${h.entityId} is written in YAML, so it is not the UI's to change — say what to change in the file instead`)
    return { settings: withoutId(item), fields: collectionFields(h.type), step: '', last: true }
  }
  if (h.kind === 'entry' && !h.supportsOptions) return { settings: {}, fields: [], step: '', last: true }
  const form = await optionsForm(h.entryId)
  return { settings: valuesOf(form.fields), ...form }
}

/**
 * `cur.settings` with `changes` over them — a helper's write names only what changes, `null`
 * clears a field. A field the helper does not have, one it fixes once made, and a required one
 * cleared are refused here, before anyone is asked.
 */
export function mergeSettings(h, cur, changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error("config is the helper's settings that change, as an object")
  if (h.kind === 'entry' && !cur.fields.length) throw new Error(`${h.entityId} has no settings to change; its name, room and icon are ha_organize's`)
  const names = new Set([...cur.fields.map((f) => f.name), ...(h.kind === 'collection' ? Object.keys(cur.settings) : [])])
  for (const k of Object.keys(changes)) {
    // Only the first form's: what a later step holds is never read, so nothing could undo it.
    if (!names.has(k)) throw new Error(`"${k}" is not a setting of ${h.entityId}${cur.last === false ? ' that can be changed here (only its first step is)' : ''}: ${list([...names], 20)}${h.kind === 'entry' && k === 'name' ? ' — rename it with ha_organize' : ''}`)
    const f = cur.fields.find((x) => x.name === k)
    if (f?.readOnly && JSON.stringify(changes[k]) !== JSON.stringify(cur.settings[k])) throw new Error(`${k} cannot be changed once a ${h.type} helper is made; make a new one instead`)
    if (f?.required && changes[k] === null) throw new Error(`${k} cannot be cleared: a ${h.type} helper needs it`)
  }
  const next = { ...cur.settings }
  for (const [k, v] of Object.entries(changes)) {
    if (v === null) delete next[k]
    else next[k] = v
  }
  return next
}

/** Save a helper's settings, whole; answers them as Home Assistant now holds them. */
export async function writeHelper(h, settings) {
  if (h.kind === 'collection') return withoutId(await ws1(`${h.type}/update`, { [`${h.type}_id`]: h.itemId, ...settings }))
  await optionsWrite(h.entryId, settings)
  // Saved by now: a read-back that fails answers null, rather than throwing as if nothing was.
  return helperSettings(h).then(
    (s) => s.settings,
    () => null
  )
}

export async function removeHelper(h) {
  if (h.kind === 'collection') return ws1(`${h.type}/delete`, { [`${h.type}_id`]: h.itemId })
  return rest(`/config/config_entries/entry/${encodeURIComponent(h.entryId)}`, { method: 'DELETE' })
}

/** `group/switch` as `{ type, path }`, checked against what can be made. */
export async function parseType(raw) {
  const [type, ...path] = trim(raw).split('/').map(trim)
  if (!/^[a-z0-9_]+$/.test(type || '')) throw new Error(`"${raw}" is not a helper type — ha_find kind helper lists them`)
  if (COLLECTIONS.includes(type)) {
    if (path.length) throw new Error(`A ${type} helper has no choices: name it ${type}`)
    return { type, path }
  }
  const types = await helperTypes()
  if (!types.includes(type)) throw new Error(`"${type}" is not a helper Home Assistant can make: ${list(types, 40)}`)
  return { type, path }
}

/**
 * What making a helper of `spec` would take, checked without making it: `{ fields, step, last }`.
 * With `values`, each one must be a field of the form and every required field without a default
 * given — thrown here, so the person is never asked about a helper that cannot be made.
 */
export async function newHelperForm(spec, values) {
  const form = COLLECTIONS.includes(spec.type) ? { fields: collectionFields(spec.type), step: '', last: true } : await walkConfigFlow(spec.type, spec.path, {}, { dry: true })
  if (values === undefined) return form
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error("config is the new helper's settings, as an object")
  const names = form.fields.map((f) => f.name)
  const unknown = Object.keys(values).filter((k) => !names.includes(k))
  if (unknown.length && form.last !== false) throw new Error(`Not a field of a new ${[spec.type, ...spec.path].join('/')} helper: ${unknown.join(', ')} — its fields are ${list(names, 20)}`)
  const missing = form.fields.filter((f) => f.required && f.default === undefined && !f.section && (values[f.name] === undefined || values[f.name] === null)).map((f) => f.name)
  if (missing.length) throw new Error(`A new ${[spec.type, ...spec.path].join('/')} helper needs ${missing.join(', ')}`)
  return form
}

/**
 * Whether a deleted helper can be made again from what was kept: its settings, and in `meta` its
 * type, name, form step and the fields its form had. Throws when it cannot. A config entry's
 * options form shows only some of what its config flow took — a utility meter's cycle is not in
 * it — and a new one missing a field would be another helper with a default in its place, not
 * this one back; so every field of the new form must be one the old form held, or its name.
 */
export async function checkRemake(meta, settings) {
  if (COLLECTIONS.includes(meta?.type)) return
  const cannot = `${meta?.name || 'It'} cannot be made again from here`
  if (!meta?.type || !Array.isArray(meta.fields)) throw new Error(`${cannot}: what it was made from was not kept — make it in Home Assistant`)
  const form = await walkConfigFlow(meta.type, meta.step ? [meta.step] : [], {}, { dry: true }).catch((err) => {
    throw new Error(`${cannot}: ${err.message}`)
  })
  const unknown = form.fields.filter((f) => f.name !== 'name' && !meta.fields.includes(f.name)).map((f) => f.name)
  if (unknown.length || form.last === false) throw new Error(`${cannot}: a new ${meta.type} asks for ${unknown.length ? list(unknown) : 'more steps'}, which its settings never held — make it in Home Assistant${Object.keys(settings || {}).length ? ` with these settings: ${JSON.stringify(settings)}` : ''}`)
}

/** The entities a config entry made; a moment's wait, since an entry sets itself up as it is made. */
async function entitiesOf(entryId) {
  for (let i = 0; i < 6; i++) {
    const ids = ((await ws1('config/entity_registry/list')) || []).filter((e) => e.config_entry_id === entryId).map((e) => e.entity_id)
    if (ids.length || i === 5) return ids
    await new Promise((r) => setTimeout(r, 300))
  }
  return []
}

/**
 * Make a helper: `{ entityIds, helper, settings }`, `helper` the first entity's, as `findHelper`
 * answers. A config entry with no entity yet answers none, and its `helper` is the entry alone.
 */
export async function makeHelper(spec, values) {
  if (COLLECTIONS.includes(spec.type)) {
    const item = await ws1(`${spec.type}/create`, values)
    const reg = (await ws1('config/entity_registry/list')) || []
    const entityId = reg.find((e) => e.platform === spec.type && String(e.unique_id) === String(item.id))?.entity_id || `${spec.type}.${item.id}`
    return { entityIds: [entityId], helper: { entityId, name: trim(item.name) || entityId, kind: 'collection', type: spec.type, itemId: String(item.id) }, settings: withoutId(item) }
  }
  const made = await walkConfigFlow(spec.type, spec.path, values)
  const entityIds = await entitiesOf(made.entryId)
  const helper = { entityId: entityIds[0] || '', name: trim(values.name) || entityIds[0] || made.entryId, kind: 'entry', type: spec.type, entryId: made.entryId, supportsOptions: made.supportsOptions }
  const settings = made.supportsOptions ? valuesOf((await optionsForm(made.entryId)).fields) : {}
  return { entityIds, helper, settings }
}
