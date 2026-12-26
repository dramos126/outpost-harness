/**
 * The `ha_*` tools: Home Assistant read and changed for a chat through Outpost's MCP server
 * (integrations-homeassistant.md). Six read; three change the house, and those carry
 * `need(args)`, what the chat's `asked` quote must name and say for the person's words to stand
 * for a yes (asked.mjs), and `change(args)`, the sentence the person is asked otherwise — the
 * asking itself is `dispatch`'s (mcp/index.mjs), as a Jenkins job's check is, so a write tool
 * added later cannot forget it.
 */
import { createHash } from 'node:crypto'
import { scrub } from '../search/index.mjs'
import { HA_LOG_LINES, HA_LOG_LINES_MAX, HA_LOG_LINE_CHARS, HA_ROWS, HA_ROWS_MAX, HA_TRACES, RUN_CAP, lineWindow, windowNote } from '../mcp/caps.mjs'
import { rest, ws, ws1 } from './client.mjs'
import { dropVersion, keepVersion, peekVersion, reviseVersion, takeVersion } from './versions.mjs'
import { wordsOf } from './asked.mjs'
import { HELPER_ENTRIES, checkRemake, fieldsLine, findHelper, helperSettings, helperTyper, helperTypes, makeHelper, mergeSettings, newHelperForm, parseType, removeHelper, writeHelper } from './helpers.mjs'

const trim = (v) => String(v ?? '').trim()
const cut = (s, n) => (String(s).length > n ? `${String(s).slice(0, n)}…` : String(s))
const list = (xs, n = 5) => (xs.length <= n ? xs.join(', ') : `${xs.slice(0, n).join(', ')} and ${xs.length - n} more`)
const clamp = (v, lo, hi, d) => Math.min(hi, Math.max(lo, Math.trunc(Number(v)) || d))
/** A time to the minute, UTC: what a chat reads a history by. */
const short = (iso) => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : `${d.toISOString().slice(0, 16)}Z`
}
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase()
/** One space a level: the config reads back on every later request, and two spaces are a third more bytes. */
const json = (v) => JSON.stringify(v, null, 1)

const ASKED = { type: 'string', description: "The person's own words from their latest message asking for this, naming what changes; without them the person is asked first" }

// What a quote must say for each kind of change (asked.mjs `askedIn`): one of these sets of words.
const CHANGE_VERBS = ['make', 'create', 'add', 'change', 'update', 'fix', 'edit', 'set', 'write', 'rename', 'move', 'replace', 'build', 'lay', 'adjust', 'modify', 'turn', 'switch', 'put', 'tweak', 'rewrite', 'redo'].map((w) => [w])
const DELETE_VERBS = [['delete'], ['remove'], ['drop'], ['get', 'rid']]
const UNDO_VERBS = [['undo'], ['revert'], ['put', 'back'], ['go', 'back'], ['restore'], ['roll', 'back']]
const ORGANIZE_VERBS = ['rename', 'call', 'name', 'move', 'put', 'assign', 'label', 'tag', 'sort', 'organize', 'organise', 'group', 'make', 'create', 'add', 'set', 'change', 'fix', 'tidy', 'clean'].map((w) => [w])
/** Words in an action's name that say what it acts on, not what it does: `open_cover` is "open". */
const ACTION_NOUNS = new Set(['cover', 'tilt', 'position', 'media', 'value', 'option', 'temperature', 'mode', 'config', 'entry'])
/** Words too common in a name to name it alone: "light" is in half the house. */
const GENERIC = new Set(['light', 'lights', 'switch', 'sensor', 'automation', 'script', 'scene', 'dashboard', 'room', 'house', 'home', 'door', 'turn', 'when', 'with', 'then', 'from', 'into', 'that', 'this', 'after', 'before', 'every', 'mode', 'state', 'main'])

/** A name as a person says it: whole, and each uncommon word of four letters or more. */
const nameTerms = (...names) => {
  const out = []
  for (const n of names.filter((x) => trim(x))) {
    out.push(String(n))
    for (const w of wordsOf(n)) if (w.length >= 4 && !GENERIC.has(w)) out.push(w)
  }
  return out
}
/** An entity as a person says it, whole only: its id, its object id as words, its name. */
const entityTerms = (id, name) => [id, id.split('.').slice(1).join('.'), name].filter((x) => trim(x))
const OFFSET = { type: 'integer', description: 'First line; negative for the last lines' }
const KINDS = ['automation', 'script', 'scene', 'dashboard', 'helper']

// ── the house ─────────────────────────────────────────────────────────────────────────

async function registries() {
  const [areas, floors, labels, devices, entities] = await ws([
    { type: 'config/area_registry/list' },
    { type: 'config/floor_registry/list' },
    { type: 'config/label_registry/list' },
    { type: 'config/device_registry/list' },
    { type: 'config/entity_registry/list' },
  ])
  return { areas: areas || [], floors: floors || [], labels: labels || [], devices: devices || [], entities: entities || [] }
}

/** A registry entry by its id or, failing that, its name. */
const byIdOrName = (items, key, v) => items.find((x) => same(x[key], trim(v))) || items.find((x) => same(x.name, trim(v))) || null

/** Every row `ha_find` can match for `kind`: `{ text, hay, area?, domain?, state? }`. */
async function rowsOf(kind) {
  if (kind === 'action') {
    const services = (await ws1('get_services')) || {}
    return Object.entries(services).flatMap(([domain, svcs]) =>
      Object.entries(svcs || {}).map(([svc, d]) => {
        const fields = Object.keys(d?.fields || {})
        return { text: `${domain}.${svc}${d?.description ? ` — ${cut(d.description, 120)}` : ''}${fields.length ? `; fields: ${fields.join(', ')}` : ''}`, hay: `${domain}.${svc} ${d?.name || ''} ${d?.description || ''}`, domain }
      })
    )
  }
  if (kind === 'dashboard') {
    const boards = (await ws1('lovelace/dashboards/list')) || []
    return [{ text: 'lovelace · the default dashboard', hay: 'lovelace default overview' }, ...boards.map((b) => ({ text: `${b.url_path} · ${b.title || ''} · ${b.mode || 'storage'}`, hay: `${b.url_path} ${b.title || ''}` }))]
  }
  const reg = await registries()
  const areaName = new Map(reg.areas.map((a) => [a.area_id, a.name]))
  const floorName = new Map(reg.floors.map((f) => [f.floor_id, f.name]))
  const labelName = new Map(reg.labels.map((l) => [l.label_id, l.name]))
  const labelsOf = (ids) => (ids || []).map((id) => labelName.get(id) || id)
  const labelled = (ids) => (ids?.length ? ` · labels ${labelsOf(ids).join(', ')}` : '')
  if (kind === 'floor') return reg.floors.map((f) => ({ text: `${f.floor_id} · ${f.name}${f.level != null ? ` · level ${f.level}` : ''}`, hay: `${f.floor_id} ${f.name}` }))
  if (kind === 'label') return reg.labels.map((l) => ({ text: `${l.label_id} · ${l.name}`, hay: `${l.label_id} ${l.name}` }))
  const deviceArea = new Map(reg.devices.map((d) => [d.id, d.area_id]))
  // An entity is in its own room if it has one, else its device's: what the UI shows.
  const entityArea = (e) => e.area_id || deviceArea.get(e.device_id) || ''
  if (kind === 'area') {
    const count = (xs, of) => xs.reduce((m, x) => m.set(of(x), (m.get(of(x)) || 0) + 1), new Map())
    const devices = count(reg.devices, (d) => d.area_id)
    const entities = count(reg.entities, entityArea)
    return reg.areas.map((a) => ({
      text: `${a.area_id} · ${a.name}${a.floor_id ? ` · floor ${floorName.get(a.floor_id) || a.floor_id}` : ''} · ${devices.get(a.area_id) || 0} devices, ${entities.get(a.area_id) || 0} entities${labelled(a.labels)}`,
      hay: `${a.area_id} ${a.name} ${floorName.get(a.floor_id) || ''}`,
      area: a.area_id,
    }))
  }
  if (kind === 'device') {
    const perDevice = reg.entities.reduce((m, e) => m.set(e.device_id, (m.get(e.device_id) || 0) + 1), new Map())
    return reg.devices
      .filter((d) => !d.disabled_by)
      .map((d) => {
        const name = d.name_by_user || d.name || d.id
        const room = areaName.get(d.area_id) || 'no room'
        const make = [d.manufacturer, d.model].filter(Boolean).join(' ')
        return { text: `${d.id} · ${name} · ${room}${make ? ` · ${make}` : ''} · ${perDevice.get(d.id) || 0} entities${labelled(d.labels)}`, hay: `${d.id} ${name} ${d.name || ''} ${make} ${room} ${labelsOf(d.labels).join(' ')}`, area: d.area_id || '' }
      })
  }
  const states = (await rest('/states')) || []
  const regOf = new Map(reg.entities.map((e) => [e.entity_id, e]))
  const helpers = kind === 'helper' ? helperTyper((await ws([HELPER_ENTRIES]))[0]) : null
  return states.flatMap((s) => {
    const e = regOf.get(s.entity_id) || {}
    const type = helpers ? helpers.typeOf(e) : ''
    if (helpers && !type) return []
    const name = e.name || s.attributes?.friendly_name || e.original_name || s.entity_id
    const area = entityArea(e)
    const domain = s.entity_id.split('.')[0]
    // An automation's or scene's id is what ha_config_read and ha_traces take.
    const id = s.attributes?.id && (domain === 'automation' || domain === 'scene') ? ` · id ${s.attributes.id}` : ''
    return [{ text: `${s.entity_id} · ${name}${type ? ` · ${type}` : ''} · ${areaName.get(area) || 'no room'} · ${s.state}${id}${labelled(e.labels)}`, hay: `${s.entity_id} ${name} ${type} ${areaName.get(area) || ''} ${labelsOf(e.labels).join(' ')}`, area, domain, state: s.state }]
  })
}

// ── automations, scripts, scenes, dashboards ──────────────────────────────────────────

/** The default dashboard is `lovelace` to a chat and no `url_path` at all to Home Assistant. */
const urlPath = (id) => (id === 'lovelace' ? null : id)

/** What a chat names an item by — an entity id, or the item's own id — as the config API's id. */
async function itemId(kind, raw) {
  const v = trim(raw)
  if (kind === 'dashboard') return !v || v === 'default' || v === 'lovelace' ? 'lovelace' : v
  if (kind === 'script') return v.replace(/^script\./, '')
  if (!v.startsWith(`${kind}.`)) return v
  const s = await rest(`/states/${encodeURIComponent(v)}`, { notFound: null })
  if (!s) throw new Error(`No entity ${v} — ha_find finds them`)
  // A YAML automation without an id is not the config API's to read or write.
  if (!s.attributes?.id) throw new Error(`${v} has no id, so it is written in YAML outside the UI's file and cannot be read or changed here — say what to change instead`)
  return String(s.attributes.id)
}

const dashboardEntry = async (id) => ((await ws1('lovelace/dashboards/list')) || []).find((d) => d.url_path === id) || null

/** An item's config, or null when there is none. */
async function readItem(kind, id) {
  if (kind !== 'dashboard') return rest(`/config/${kind}/config/${encodeURIComponent(id)}`, { notFound: null })
  try {
    return await ws1('lovelace/config', { url_path: urlPath(id) })
  } catch (err) {
    // A dashboard nobody has edited has no config — Home Assistant draws one itself.
    if (/config_not_found|no config found/i.test(err.message)) return null
    throw err
  }
}

const nameOf = (kind, cfg) => trim(kind === 'scene' ? cfg?.name : kind === 'dashboard' ? cfg?.title : cfg?.alias)

/**
 * Turned away before Home Assistant is touched: a trigger, condition or action it would refuse
 * at load. Saving one anyway leaves an automation that is "unavailable" with the reason only in
 * the log. A Home Assistant too old for `validate_config` is let through to the save, which
 * still checks the shape. The keys are plural (`triggers`), which 2026's Home Assistant alone
 * takes, every singular key refused as `invalid_format`; one older than 2024.10 knows only the
 * singular, so a refused shape is asked again in it.
 */
async function validate(kind, cfg) {
  if (kind !== 'automation' && kind !== 'script') return
  const body = kind === 'automation' ? { triggers: cfg.triggers ?? cfg.trigger, conditions: cfg.conditions ?? cfg.condition, actions: cfg.actions ?? cfg.action } : { actions: cfg.sequence }
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k]
  if (!Object.keys(body).length) return
  let r
  try {
    r = await ws1('validate_config', body)
  } catch (err) {
    if (/unknown_command|unknown command/i.test(err.message)) return
    if (!/invalid_format/i.test(err.message)) throw err
    r = await ws1('validate_config', Object.fromEntries(Object.entries(body).map(([k, v]) => [k.slice(0, -1), v])))
  }
  const bad = Object.entries(r || {}).filter(([, v]) => v && v.valid === false)
  if (bad.length) throw new Error(`Not saved: ${bad.map(([k, v]) => `the ${k.replace(/s$/, '')} is not valid — ${v.error}`).join('; ')}`)
}

/**
 * A config's fingerprint, its keys in order and its own `id` left out — what Home Assistant
 * hands back for what was written. Kept with each write (`after`), so an undo can tell whether
 * the item was changed in Home Assistant since, and refuse rather than throw that away.
 */
function hashOf(cfg) {
  const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v)
  const { id: _id, ...rest_ } = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : { value: cfg ?? null }
  return createHash('sha256').update(JSON.stringify(sorted(rest_))).digest('base64url').slice(0, 22)
}

/**
 * What a config acts on, for the question: the actions it calls and the entities it names. The
 * name a chat gave an automation says nothing of what it does; these do.
 */
function touches(cfg) {
  const s = JSON.stringify(cfg || {})
  const actions = [...new Set([...s.matchAll(/"(?:action|service)":\s*"([a-z0-9_]+\.[a-z0-9_]+)"/g)].map((m) => m[1]))]
  const entities = [...new Set([...s.matchAll(/"([a-z_]+\.[a-z0-9_]+)"/g)].map((m) => m[1]))].filter((e) => !actions.includes(e))
  return [actions.length ? `it calls ${list(actions, 6)}` : '', entities.length ? `it names ${list(entities, 8)}` : ''].filter(Boolean).join('; ')
}

/** A dashboard that is not there yet is made, with the title and sidebar place it had if it is coming back. */
async function ensureDashboard(id, config, meta) {
  if (id === 'lovelace' || (await dashboardEntry(id))) return
  await ws1('lovelace/dashboards/create', {
    url_path: id,
    title: trim(meta?.title) || trim(config?.title) || id,
    show_in_sidebar: meta?.show_in_sidebar ?? true,
    require_admin: meta?.require_admin ?? false,
    ...(meta?.icon ? { icon: meta.icon } : {}),
  })
}

async function writeItem(kind, id, config, meta = null) {
  if (kind === 'automation' || kind === 'scene') return rest(`/config/${kind}/config/${encodeURIComponent(id)}`, { method: 'POST', body: { ...config, id } })
  if (kind === 'script') {
    // A script is keyed by its object id, and its config has no `id` for the schema to refuse.
    const { id: _id, ...script } = config
    return rest(`/config/script/config/${encodeURIComponent(id)}`, { method: 'POST', body: script })
  }
  await ensureDashboard(id, config, meta)
  return ws1('lovelace/config/save', { url_path: urlPath(id), config })
}

async function removeItem(kind, id) {
  if (kind !== 'dashboard') return rest(`/config/${kind}/config/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (id === 'lovelace') throw new Error('The default dashboard cannot be deleted — write it a new config instead')
  const d = await dashboardEntry(id)
  if (d) await ws1('lovelace/dashboards/delete', { dashboard_id: d.id })
}

/**
 * What `ha_config_write` would do: `{ kind, id, before, exists, action, name, meta }`. Everything
 * that would stop it is thrown here, so the person is never asked about a write that cannot be.
 */
async function writePlan(args) {
  const kind = trim(args.kind)
  if (!KINDS.includes(kind)) throw new Error(`kind is one of ${KINDS.join(', ')}`)
  if ([args.delete === true, args.undo === true, args.config !== undefined].filter(Boolean).length !== 1) throw new Error('Give one of config, delete or undo')
  if (args.config !== undefined && (!args.config || typeof args.config !== 'object' || Array.isArray(args.config))) throw new Error('config is the whole config, as an object')
  let id = trim(args.id) ? await itemId(kind, args.id) : ''
  if (!id) {
    if (args.delete || args.undo) throw new Error('Name the id of what to delete or undo')
    if (kind === 'script') throw new Error('A script needs an id: lowercase letters, digits and _, like porch_lights')
    if (kind === 'dashboard') throw new Error('A dashboard needs an id: its url_path, with a hyphen, like home-energy — lovelace is the default one')
    // As the UI makes them.
    id = String(Date.now())
  }
  if (kind === 'script' && !/^[a-z0-9_]+$/.test(id)) throw new Error(`"${id}" is not a script id: lowercase letters, digits and _`)
  const before = await readItem(kind, id)
  const entry = kind === 'dashboard' && id !== 'lovelace' ? await dashboardEntry(id) : null
  const exists = Boolean(before) || id === 'lovelace' || Boolean(entry)
  const action = args.undo ? 'undo' : args.delete ? 'delete' : exists ? 'replace' : 'create'
  if (action === 'delete' && !exists) throw new Error(`There is no ${kind} ${id} to delete`)
  if (action === 'delete' && id === 'lovelace') throw new Error('The default dashboard cannot be deleted — write it a new config instead')
  if (args.config !== undefined) await validate(kind, args.config)
  let kept = null
  if (action === 'undo') {
    kept = await peekVersion(kind, id)
    if (!kept) throw new Error(`Nothing is kept to undo for ${kind} ${id}: only a change made through ha_config_write is`)
    // Changed in Home Assistant since: an undo would throw that away unseen.
    if (kept.after && hashOf(before) !== kept.after) throw new Error(`${kind} ${id} was changed in Home Assistant after this write, so undo would lose that — read it with ha_config_read and write what is wanted instead`)
  }
  // A dashboard's title and sidebar place, so undoing its delete makes the same one again; and
  // whether it existed, so undoing the first config of one that did resets it, not deletes it.
  const meta = kind === 'dashboard' ? { existed: exists, ...(entry ? { title: entry.title, icon: entry.icon, show_in_sidebar: entry.show_in_sidebar, require_admin: entry.require_admin } : {}) } : null
  return { kind, id, before, exists, action, name: nameOf(kind, args.config) || nameOf(kind, before) || nameOf(kind, kept?.config) || id, meta }
}

// ── organizing ────────────────────────────────────────────────────────────────────────

const CREATE_ORDER = { floor: 0, label: 1, area: 2 }

/**
 * Each change as a registry command, resolved against `reg`; a name in `pending` (made in the
 * same call, so not there yet) passes for the question and is resolved for real after the
 * creates. Throws on the first change that cannot be, before anything has been changed.
 */
function organizePlan(changes, reg, pending = { area: new Set(), floor: new Set(), label: new Set() }) {
  if (!Array.isArray(changes)) throw new Error('changes is a list of { target, name?, area?, floor?, labels?, icon?, new_entity_id? }')
  const resolve = (what, items, key, v) => {
    const hit = byIdOrName(items, key, v)
    if (hit) return hit[key]
    if (pending[what].has(trim(v).toLowerCase())) return `(new ${what} ${trim(v)})`
    throw new Error(`No ${what === 'area' ? 'room' : what} "${v}" — ha_find kind ${what} lists them, or make it with create`)
  }
  return changes.map((c) => {
    const target = trim(c?.target)
    if (!target) throw new Error('Each change needs a target: an entity_id, a device id or an area')
    const entity = target.includes('.') ? reg.entities.find((e) => e.entity_id === target) : null
    const device = !entity ? reg.devices.find((d) => d.id === target) : null
    const area = !entity && !device ? byIdOrName(reg.areas, 'area_id', target) : null
    if (!entity && !device && !area) {
      throw new Error(target.includes('.') ? `${target} is not in Home Assistant's entity registry (it has no unique id), so it cannot be renamed or moved — the integration that makes it decides` : `No entity, device or area "${target}" — ha_find finds them`)
    }
    if (c.floor !== undefined && !area) throw new Error(`${target}: only an area has a floor`)
    if (c.new_entity_id !== undefined && !entity) throw new Error(`${target}: only an entity has an entity_id to change`)
    if (area && c.area !== undefined) throw new Error(`${target} is an area; give it a floor, not an area`)
    const fields = {}
    const said = []
    if (c.name !== undefined) {
      // Empty puts back the name the integration gave it; a room has no such name to go back to.
      const name = trim(c.name) || null
      if (area && !name) throw new Error(`${target}: a room needs a name`)
      fields[device ? 'name_by_user' : 'name'] = name
      said.push(name ? `name "${name}"` : 'its original name')
    }
    if (c.area !== undefined) {
      fields.area_id = c.area === null || trim(c.area) === '' ? null : resolve('area', reg.areas, 'area_id', c.area)
      said.push(fields.area_id ? `room ${byIdOrName(reg.areas, 'area_id', c.area)?.name || trim(c.area)}` : 'no room')
    }
    if (c.floor !== undefined) {
      fields.floor_id = c.floor === null || trim(c.floor) === '' ? null : resolve('floor', reg.floors, 'floor_id', c.floor)
      said.push(fields.floor_id ? `floor ${byIdOrName(reg.floors, 'floor_id', c.floor)?.name || trim(c.floor)}` : 'no floor')
    }
    if (c.labels !== undefined) {
      if (!Array.isArray(c.labels)) throw new Error(`${target}: labels is a list`)
      fields.labels = c.labels.map((l) => resolve('label', reg.labels, 'label_id', l))
      said.push(fields.labels.length ? `labels ${c.labels.map(trim).join(', ')}` : 'no labels')
    }
    if (c.icon !== undefined) {
      if (device) throw new Error(`${target}: a device has no icon of its own — set it on its entities`)
      // Empty puts back the icon the integration gave an entity; a room then has none.
      const icon = c.icon === null ? null : trim(c.icon) || null
      if (icon && !/^[a-z0-9_-]+:[a-z0-9_-]+$/i.test(icon)) throw new Error(`${target}: "${icon}" is not an icon — a set and a name, like mdi:sprout`)
      fields.icon = icon
      said.push(icon ? `icon ${icon}` : area ? 'no icon' : 'its original icon')
    }
    if (c.new_entity_id !== undefined) {
      const next = trim(c.new_entity_id)
      if (!/^[a-z0-9_]+\.[a-z0-9_]+$/.test(next) || next.split('.')[0] !== target.split('.')[0]) throw new Error(`${next} is not an entity_id in ${target.split('.')[0]}`)
      fields.new_entity_id = next
      said.push(`entity_id ${next}`)
    }
    if (!said.length) throw new Error(`${target}: nothing to change`)
    const kind = entity ? 'entity' : device ? 'device' : 'area'
    const idKey = { entity: 'entity_id', device: 'device_id', area: 'area_id' }[kind]
    const type = `config/${kind}_registry/update`
    const id = entity ? target : device ? target : area.area_id
    const label = entity ? target : device ? device.name_by_user || device.name || target : area.name
    // What it had, so `undo` can put it back: the fields set, as they were.
    const current = entity || device || area
    const { new_entity_id: renamed, ...set } = fields
    const old = Object.fromEntries(Object.keys(set).map((k) => [k, current[k] ?? null]))
    const afterId = renamed || id
    return {
      command: { type, [idKey]: id, ...fields },
      line: `${label}: ${said.join(', ')}`,
      undo: { kind, id: afterId, set, command: { type, [idKey]: afterId, ...old, ...(renamed ? { new_entity_id: id } : {}) }, line: label },
      // What a quote may name it by (`organizeNeed`).
      terms: [
        ...(entity ? entityTerms(target, entity.name || entity.original_name) : nameTerms(label)),
        ...nameTerms(set.name, set.name_by_user),
        ...(c.area ? nameTerms(c.area) : []),
        ...(c.floor ? nameTerms(c.floor) : []),
        ...(Array.isArray(c.labels) ? c.labels.flatMap((l) => nameTerms(l)) : []),
      ],
    }
  })
}

/** Floors, then labels, then rooms, each checked — a new room's floor too — before any is made. */
function checkCreates(made, reg) {
  const floors = new Set([...reg.floors.map((f) => trim(f.name).toLowerCase()), ...reg.floors.map((f) => f.floor_id), ...made.filter((m) => m.kind === 'floor').map((m) => trim(m.name).toLowerCase())])
  for (const m of made) if (m.kind === 'area' && trim(m.floor) && !floors.has(trim(m.floor).toLowerCase())) throw new Error(`No floor "${m.floor}" for the new room ${m.name} — make it with create too`)
}

/** What a quote must say for `ha_organize`: any one of the things it touches, and an organizing word. */
const organizeNeed = (made, plans) => ({ targets: [[...made.flatMap((m) => nameTerms(m.name)), ...plans.flatMap((p) => p.terms)]], actions: ORGANIZE_VERBS })

const creates = (args) => {
  const made = Array.isArray(args.create) ? args.create : []
  for (const m of made) {
    if (!(trim(m?.kind) in CREATE_ORDER)) throw new Error('Each create is { kind: area, floor or label, name }')
    if (!trim(m?.name)) throw new Error(`A new ${m.kind} needs a name`)
  }
  return [...made].sort((a, b) => CREATE_ORDER[a.kind] - CREATE_ORDER[b.kind])
}

/** What a list of changes says in a question: each one when there are a few, else counts. */
function organizeSummary(made, plans) {
  const parts = []
  if (made.length) parts.push(`make ${made.map((m) => `${m.kind === 'area' ? 'room' : m.kind} "${trim(m.name)}"`).join(', ')}`)
  if (plans.length && plans.length <= 5) parts.push(...plans.map((p) => p.line))
  else if (plans.length) {
    const n = (k) => plans.filter((p) => k in p.command).length
    const counts = [['name', 'rename'], ['name_by_user', 'rename'], ['area_id', 'move to a room'], ['floor_id', 'set the floor of'], ['labels', 'relabel'], ['icon', 'set the icon of'], ['new_entity_id', 'change the entity_id of']]
    const by = new Map()
    for (const [k, verb] of counts) by.set(verb, (by.get(verb) || 0) + n(k))
    for (const [verb, count] of by) if (count) parts.push(`${verb} ${count}`)
  }
  return parts.join('; ')
}

// ── deleting ──────────────────────────────────────────────────────────────────────────

/** What a room keeps besides its name, so undo can make the same one again. */
const ROOM_FIELDS = ['aliases', 'floor_id', 'icon', 'labels', 'picture', 'humidity_entity_id', 'temperature_entity_id', 'occupancy_entity_id']
/** The room fields Home Assistant checks against live sensors when it makes a room: dropped when they no longer pass. */
const ROOM_SENSORS = ['humidity_entity_id', 'temperature_entity_id', 'occupancy_entity_id']
/** Home Assistant's own test of two room names being one: case and spaces ignored. */
const roomKey = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase()
const howMany = (k, one, many) => `${k} ${k === 1 ? one : many}`

/** Why `e` may only be late rather than gone, or '' when nothing says so: `restored` reads the same for both. */
function lateReason(e, cfg, entry, reg, live) {
  if (cfg.state !== 'RUNNING' || cfg.safe_mode || cfg.recovery_mode) return `Home Assistant is ${cfg.recovery_mode ? 'in recovery mode' : cfg.safe_mode ? 'in safe mode' : 'not fully started'}, so it may only be late`
  if (Array.isArray(cfg.components) && e.platform && !cfg.components.includes(e.platform)) return `${e.platform} is not loaded, so it may come back once it is`
  if (entry && entry.state !== 'loaded') return `its integration, ${entry.title || entry.domain}, is ${String(entry.state || 'not loaded').replace(/_/g, ' ')}, so it may come back once that loads`
  // A platform still retrying leaves its entry loaded and all its entities restored: one sibling running says it is up.
  const domain = e.entity_id.split('.')[0]
  const kin = reg.entities.filter((x) => x.entity_id !== e.entity_id && (e.config_entry_id ? x.config_entry_id === e.config_entry_id : x.platform === e.platform && x.entity_id.split('.')[0] === domain))
  if (!kin.some((x) => live(x.entity_id))) return `nothing else from ${entry?.title || e.platform} is running, so it may only be late`
  return ''
}

/**
 * Each delete resolved before anything goes and before anyone is asked. An entity only once Home
 * Assistant no longer provides it — restored, with Home Assistant running normally and the rest
 * of its integration up (`lateReason`): one still provided, or only late, is made again without
 * the name and room it had, so deleting it would only seem to work. A device only through
 * integrations that are loaded and let a device go, and only once none of its entities is
 * provided. A room keeps what was in it, so undo can put that back; nothing else can come back.
 */
async function deletePlan(targets, reg) {
  if (!Array.isArray(targets) || !targets.length || targets.some((t) => !trim(t))) throw new Error('delete is a list of entity_ids, device ids or rooms')
  const [[all, helperEntries], cfg, states] = await Promise.all([ws([{ type: 'config_entries/get' }, HELPER_ENTRIES]), rest('/config'), rest('/states')])
  const entryOf = new Map((all || []).map((e) => [e.entry_id, e]))
  const helpers = helperTyper(helperEntries)
  const stateOf = new Map((states || []).map((s) => [s.entity_id, s]))
  const live = (id) => Boolean(stateOf.get(id)) && stateOf.get(id).attributes?.restored !== true
  const wanted = [...new Set(targets.map(trim))]
  const devicesWanted = new Set(wanted.filter((t) => reg.devices.some((d) => d.id === t)))
  const plans = []
  for (const target of wanted) {
    if (target.includes('.')) {
      const e = reg.entities.find((x) => x.entity_id === target)
      if (!e) throw new Error(`${target} is not in Home Assistant's entity registry (it has no unique id), so there is nothing to delete — whatever defines it decides`)
      // Its device going in the same call takes it along.
      if (e.device_id && devicesWanted.has(e.device_id)) continue
      const s = stateOf.get(target)
      if (s?.attributes?.restored !== true) {
        if (helpers.typeOf(e)) throw new Error(`${target} is a helper: ha_config_write kind helper deletes it`)
        if (s && ['automation', 'script', 'scene'].includes(target.split('.')[0])) throw new Error(`${target} is still in use: ha_config_write deletes it`)
        if (!s) throw new Error(e.disabled_by ? `${target} is disabled, so nothing says whether ${e.platform} still provides it; it is left` : `${target} has no state yet, so Home Assistant may still be making it; it is left`)
        throw new Error(`${target} is still provided by ${e.platform}, so it would come back; only an entity Home Assistant no longer provides is deleted`)
      }
      const late = lateReason(e, cfg || {}, e.config_entry_id ? entryOf.get(e.config_entry_id) : null, reg, live)
      if (late) throw new Error(`${target}: ${late}; it is left`)
      plans.push({ kind: 'entity', line: target, commands: [{ type: 'config/entity_registry/remove', entity_id: target }] })
      continue
    }
    const d = reg.devices.find((x) => x.id === target)
    if (d) {
      const name = d.name_by_user || d.name || d.id
      const ids = d.config_entries || []
      if (!ids.length) throw new Error(`${name} belongs to no integration, so none can remove it`)
      // Checked for every integration first, so a device is never half removed by one and kept by another.
      for (const id of ids) {
        const en = entryOf.get(id)
        if (!en || en.state !== 'loaded') throw new Error(`${name}: its integration ${en?.title || en?.domain || id} is not loaded, so it cannot let it go; it is left`)
        if (en.supports_remove_device === false) throw new Error(`${name}: ${en.title || en.domain} does not let a device be removed; its entities can go once Home Assistant no longer provides them`)
      }
      const ents = reg.entities.filter((x) => x.device_id === d.id)
      const inUse = ents.filter((x) => live(x.entity_id)).map((x) => x.entity_id)
      if (inUse.length) throw new Error(`${name} is still in use (${list(inUse, 5)} ${inUse.length === 1 ? 'is' : 'are'} provided), so it would come back; only a device Home Assistant no longer uses is deleted`)
      const by = [...new Set(ids.map((id) => entryOf.get(id)?.domain || id))].join(', ')
      plans.push({ kind: 'device', line: `device ${name} (${by})${ents.length ? ` with its ${howMany(ents.length, 'entity', 'entities')}` : ''}`, commands: ids.map((id) => ({ type: 'config/device_registry/remove_config_entry', config_entry_id: id, device_id: d.id })) })
      continue
    }
    // A room by its name, then its id: a room renamed keeps its old id, which may be another's name.
    const byName = reg.areas.find((x) => same(x.name, target))
    const byId = reg.areas.find((x) => x.area_id === target)
    if (byName && byId && byName !== byId) throw new Error(`"${target}" names room ${byName.area_id} and is the id of room ${byId.name}; give the one meant by its id`)
    const a = byName || byId
    if (!a) throw new Error(`No entity, device or room "${target}" — ha_find finds them`)
    const devices = reg.devices.filter((x) => x.area_id === a.area_id).map((x) => x.id)
    const entities = reg.entities.filter((x) => x.area_id === a.area_id).map((x) => x.entity_id)
    const record = { name: a.name, id: a.area_id, fields: Object.fromEntries(ROOM_FIELDS.filter((k) => a[k] != null && !(Array.isArray(a[k]) && !a[k].length)).map((k) => [k, a[k]])), devices, entities }
    const held = devices.length + entities.length ? ` (${howMany(devices.length, 'device', 'devices')} and ${howMany(entities.length, 'entity', 'entities')} in it left with no room)` : ''
    plans.push({ kind: 'area', line: `room ${a.name}${held}`, record, commands: [{ type: 'config/area_registry/delete', area_id: a.area_id }] })
  }
  if (!plans.length) throw new Error('Nothing to delete')
  return plans
}

/** `ha_organize`'s deletes, checked: alone in their call, so an undo never mixes them with changes. */
async function deleteCheck(args) {
  if ((Array.isArray(args.changes) && args.changes.length) || (Array.isArray(args.create) && args.create.length)) throw new Error('delete goes in a call of its own')
  const reg = await registries()
  return { reg, dels: await deletePlan(args.delete, reg) }
}

/** A question's words for deletes: what is gone for good apart from the rooms undo can make again. */
function deleteSummary(dels) {
  const gone = dels.filter((d) => d.kind !== 'area').map((d) => d.line)
  const rooms = dels.filter((d) => d.kind === 'area').map((d) => d.line)
  return [gone.length ? `delete for good, which undo cannot put back: ${list(gone, 10)}` : '', rooms.length ? `delete ${list(rooms, 10)}; undo makes it again with them` : ''].filter(Boolean).join('; ')
}

/** What a delete keeps: the rooms, which undo makes again, and the lines of what went for good. */
const deletedRecord = (dels) => ({ undo: [], made: [], deleted: dels.filter((d) => d.kind === 'area').map((d) => d.record), gone: dels.filter((d) => d.kind !== 'area').map((d) => d.line) })

/**
 * Deletes one by one. The record is kept before the first goes, then cut to what went — a room
 * whose delete failed stays in it, since Home Assistant may have deleted it before answering,
 * and undo reuses a room still there. Kept for entities and devices too, so an undo after them
 * answers that nothing comes back instead of reaching an older change.
 */
async function deleteRun(args, grant) {
  const chat = grant?.workspaceId || ''
  const { dels } = await deleteCheck(args)
  const at = await keepVersion('organize', chat, deletedRecord(dels), { chat })
  const done = []
  let failed = ''
  for (const d of dels) {
    try {
      await ws(d.commands)
      done.push(d)
    } catch (err) {
      const part = d.commands.length > 1 && Number(err.done) > 0 ? ` (let go by ${err.done} of its ${d.commands.length} integrations first)` : ''
      if (part || d.kind === 'area') done.push({ ...d, line: part ? `${d.line}, in part` : d.line, failed: true })
      failed = `${d.line} was not deleted${part}: ${err.message}`
      break
    }
  }
  if (!done.length) await dropVersion('organize', chat, { at, chat })
  else if (done.length < dels.length || failed) await reviseVersion('organize', chat, { at, chat }, { config: deletedRecord(done) })
  const went = done.filter((d) => !d.failed)
  const rooms = done.some((d) => d.kind === 'area')
  if (failed) throw new Error(`${went.length ? `Deleted ${list(went.map((d) => d.line), 10)}; then ` : ''}${failed}${rooms ? '. Undo makes a deleted room again' : ''}`)
  const final = went.some((d) => d.kind !== 'area')
  const note = rooms ? `Undo makes the room again and puts back what was in it${final ? '; the rest cannot be undone' : ''}.` : 'This cannot be undone.'
  return `Deleted ${list(went.map((d) => d.line), 10)}. ${note}`
}

/**
 * Rooms an undo makes again — the same name and fields, reusing one of that name (as Home
 * Assistant compares them) made by hand since — and what was in them put back, where it still
 * has no room; anything moved since is left and named. A room's sensor that no longer passes
 * Home Assistant's check is left off rather than leaving the undo stuck.
 */
async function remakeRooms(records, reg, left) {
  const made = []
  for (const r of [...records].reverse()) {
    let area = reg.areas.find((a) => roomKey(a.name) === roomKey(r.name))
    if (!area) {
      try {
        area = await ws1('config/area_registry/create', { name: r.name, ...r.fields })
      } catch (err) {
        const sensors = ROOM_SENSORS.filter((k) => k in r.fields)
        if (!sensors.length) throw err
        area = await ws1('config/area_registry/create', { name: r.name, ...Object.fromEntries(Object.entries(r.fields).filter(([k]) => !sensors.includes(k))) })
        left.push(`${r.name} without its ${sensors.map((k) => k.replace('_entity_id', '')).join(' and ')} sensor, which Home Assistant would not take`)
      }
      if (area) reg.areas.push(area)
    }
    const id = area?.area_id || r.id
    const back = [
      ...r.devices.filter((d) => reg.devices.find((x) => x.id === d && !x.area_id)).map((d) => ({ type: 'config/device_registry/update', device_id: d, area_id: id })),
      ...r.entities.filter((e) => reg.entities.find((x) => x.entity_id === e && !x.area_id)).map((e) => ({ type: 'config/entity_registry/update', entity_id: e, area_id: id })),
    ]
    const moved = r.devices.length + r.entities.length - back.length
    if (back.length) await ws(back)
    if (moved) left.push(`${moved} thing${moved === 1 ? '' : 's'} once in ${r.name}, in a room again since or gone`)
    made.push(r.name)
  }
  return made
}

// ── helpers (helpers.mjs makes the calls) ─────────────────────────────────────────────

/** A setting's value as a person reads it in a question. */
const say = (v) => cut(typeof v === 'string' ? v : JSON.stringify(v), 60)

/** What changes from `a` to `b`, one phrase a setting: a list's additions and removals, else old → new. */
function settingsDiff(a, b) {
  const out = []
  const eq = (x, y) => JSON.stringify(x) === JSON.stringify(y)
  for (const k of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
    const x = a?.[k]
    const y = b?.[k]
    if (eq(x, y)) continue
    if (Array.isArray(x) && Array.isArray(y)) {
      const add = y.filter((v) => !x.some((w) => eq(v, w))).map(say)
      const drop = x.filter((v) => !y.some((w) => eq(v, w))).map(say)
      out.push(`${k} ${[add.length ? `adds ${list(add, 6)}` : '', drop.length ? `drops ${list(drop, 6)}` : ''].filter(Boolean).join(', ') || 'reordered'}`)
    } else if (y === undefined) out.push(`${k} cleared`)
    else out.push(`${k} ${x === undefined ? '' : `${say(x)} → `}${say(y)}`)
  }
  return out
}

/**
 * What `ha_config_write` would do to a helper: `{ action, id, name, helper?, spec?, form?, before,
 * next?, step?, kept? }`. As `writePlan`, everything that would stop it is thrown here. A helper
 * is named by its entity_id; a new one by its type, `group/switch` choosing from its first menu.
 */
async function helperPlan(args) {
  if ([args.delete === true, args.undo === true, args.config !== undefined].filter(Boolean).length !== 1) throw new Error('Give one of config, delete or undo')
  const id = trim(args.id)
  if (!id) throw new Error('Name the helper by its entity_id, or by its type to make one, like input_boolean or group/switch — ha_find kind helper lists both')
  if (!id.includes('.')) {
    if (args.config === undefined) throw new Error('Name the helper to delete or undo by its entity_id')
    const spec = await parseType(id)
    const form = await newHelperForm(spec, args.config)
    return { action: 'create', id, spec, form, name: trim(args.config.name) || [spec.type, ...spec.path].join('/'), before: null }
  }
  if (args.undo) {
    const kept = await peekVersion('helper', id)
    if (!kept) throw new Error(`Nothing is kept to undo for helper ${id}: only a change made through ha_config_write is`)
    const helper = await findHelper(id, { orNull: true })
    if (!helper && kept.config === null) {
      // Made here and deleted in Home Assistant since: the record undoes nothing, and would stand
      // in front of every older one for this entity_id.
      await takeVersion('helper', id)
      throw new Error(`${id} is gone already, so there is nothing to undo; that record is dropped, and the one before it, if any, is next`)
    }
    const before = helper ? (await helperSettings(helper)).settings : null
    // Changed in Home Assistant since — or deleted, or made again: an undo would throw that away unseen.
    if (kept.after && hashOf(before) !== kept.after) throw new Error(`Helper ${id} was changed in Home Assistant after this write, so undo would lose that — read it with ha_config_read and write what is wanted instead`)
    // Deleted here: made again only from settings that cover everything a new one asks for.
    if (!helper) await checkRemake(kept.meta, kept.config)
    return { action: 'undo', id, helper, kept, before, name: helper?.name || kept.meta?.name || id }
  }
  const helper = await findHelper(id)
  const cur = await helperSettings(helper)
  const fields = cur.fields.map((f) => f.name)
  if (args.delete) return { action: 'delete', id, helper, before: cur.settings, step: cur.step, fields, name: helper.name }
  const next = mergeSettings(helper, cur, args.config)
  if (hashOf(next) === hashOf(cur.settings)) throw new Error(`${id} already has those settings; nothing to change`)
  return { action: 'replace', id, helper, before: cur.settings, next, step: cur.step, fields, name: helper.name }
}

async function helperNeed(args) {
  const p = await helperPlan(args)
  const terms = p.action === 'create' ? nameTerms(p.name) : [...entityTerms(p.id, p.name), ...nameTerms(p.name, p.kept?.meta?.name)]
  return { targets: [terms], actions: p.action === 'delete' ? DELETE_VERBS : p.action === 'undo' ? UNDO_VERBS : CHANGE_VERBS }
}

async function helperChange(args) {
  const p = await helperPlan(args)
  const what = `the Home Assistant ${p.helper?.type || p.kept?.meta?.type || ''} helper "${p.name}" (${p.id})`
  if (p.action === 'create') {
    const settings = Object.entries(args.config).filter(([k]) => k !== 'name').map(([k, v]) => `${k} ${Array.isArray(v) ? list(v.map(say), 8) : say(v)}`)
    return { question: `Make a Home Assistant ${p.id} helper "${p.name}"${settings.length ? ` — ${settings.join('; ')}` : ''}?`, yes: 'make it' }
  }
  if (p.action === 'delete') {
    const again = await remakeable(p)
    return { question: `Delete ${what}? ${again ? 'undo makes it again, perhaps without its room, labels or icon' : 'undo cannot make it again: a new one asks for more than its settings say'}.`, yes: 'delete it' }
  }
  if (p.action === 'replace') return { question: `Change ${what} — ${settingsDiff(p.before, p.next).join('; ')}?`, yes: 'change it' }
  if (p.kept.config === null) return { question: `Undo making ${what}, deleting it?`, yes: 'undo it' }
  if (!p.helper) return { question: `Undo deleting ${what}, making it again?`, yes: 'undo it' }
  return { question: `Undo the last change to ${what} — ${settingsDiff(p.before, p.kept.config).join('; ') || 'no settings differ'}?`, yes: 'undo it' }
}

/** What an undo of a delete makes a helper again from: its name, type, form step (the menu choice it was) and form's fields. */
const metaOf = (h, step, fields) => ({ name: h.name, type: h.type, step: step || '', fields })

/** Whether a helper deleted now could be made again by its undo (`checkRemake`). */
const remakeable = (p) =>
  checkRemake(metaOf(p.helper, p.step, p.fields), p.before).then(
    () => true,
    () => false
  )

async function helperRun(args, grant) {
  const p = await helperPlan(args)
  const chat = grant?.workspaceId || ''
  if (p.action === 'create') {
    const made = await makeHelper(p.spec, args.config)
    const key = made.entityIds[0]
    if (!key) return `Made a ${p.id} helper (entry ${made.helper.entryId}), but Home Assistant shows no entity for it yet, so undo cannot find it — ha_find kind helper shows it once it is there.`
    // Kept once made, since its entity_id is Home Assistant's to choose; not kept, it is taken back.
    try {
      await keepVersion('helper', key, null, { chat, meta: metaOf(made.helper, p.form.step, p.form.fields.map((f) => f.name)), after: hashOf(made.settings) })
    } catch (err) {
      await removeHelper(made.helper).catch(() => {})
      throw err
    }
    return `Made ${p.id} helper "${made.helper.name}": ${made.entityIds.join(', ')}. undo deletes it.`
  }
  if (p.action === 'undo') {
    const v = await takeVersion('helper', p.id)
    if (!v) throw new Error(`Nothing is kept to undo for helper ${p.id}`)
    try {
      if (v.config === null) {
        await removeHelper(p.helper)
        return `Undone: helper "${p.name}" did not exist before, so it is deleted.`
      }
      if (!p.helper) {
        const m = v.meta || {}
        const made = await makeHelper({ type: m.type, path: m.step ? [m.step] : [] }, { name: m.name, ...v.config })
        const again = made.entityIds[0] || `entry ${made.helper.entryId}`
        return `Undone: helper "${m.name}" is made again as ${again}${made.entityIds[0] && made.entityIds[0] !== p.id ? ` (it was ${p.id})` : ''}; its room, labels and icon may need setting again with ha_organize.`
      }
      await writeHelper(p.helper, v.config)
      return `Undone: helper "${p.name}" is back as it was before ${short(new Date(v.at).toISOString())}.`
    } catch (err) {
      await keepVersion('helper', p.id, v.config, { chat: v.chat, meta: v.meta, after: v.after })
      throw err
    }
  }
  // Said before the delete, while its config flow can still be compared with what is kept.
  const again = p.action === 'delete' ? await remakeable(p) : true
  const at = await keepVersion('helper', p.id, p.before, { chat, meta: metaOf(p.helper, p.step, p.fields), after: hashOf(p.action === 'delete' ? null : p.next) })
  let now = null
  try {
    if (p.action === 'delete') await removeHelper(p.helper)
    else now = await writeHelper(p.helper, p.next)
  } catch (err) {
    // Nothing changed, so nothing to undo: the version kept for it goes.
    await takeVersion('helper', p.id)
    throw err
  }
  if (p.action === 'delete') return `Deleted helper "${p.name}" (${p.id}); ${again ? 'undo makes it again' : `undo cannot make it again — its settings were ${json(p.before)}`}.`
  // What Home Assistant saved, which a later undo compares against, can differ from what was sent.
  if (now && hashOf(now) !== hashOf(p.next)) await reviseVersion('helper', p.id, { at, chat }, { after: hashOf(now) })
  return `Changed helper "${p.name}" (${p.id}): ${settingsDiff(p.before, now || p.next).join('; ')}. undo puts back what was there.`
}

/** `ha_config_read` of a helper: its settings and fields, or the fields a new one of a type takes. */
async function helperRead(raw) {
  const id = trim(raw)
  if (id.includes('.')) {
    const h = await findHelper(id)
    const cur = await helperSettings(h)
    return `helper ${id} · ${h.name} · ${h.type}${cur.step && cur.step !== h.type ? ` ${cur.step}` : ''}:\n${json(cur.settings)}\n${fieldsLine(cur.fields)}${cur.last === false ? ' (more on a later step)' : ''}${h.kind === 'entry' ? "\nIts name, room and icon are ha_organize's." : ''}`
  }
  const spec = await parseType(id)
  const form = await newHelperForm(spec)
  const name = [spec.type, ...spec.path].join('/')
  return `A new ${name} helper's ${fieldsLine(form.fields)}${form.last === false ? ' (more on a later step)' : ''}\nha_config_write with kind helper, id ${name} and these as config makes one.`
}

// ── the tools ─────────────────────────────────────────────────────────────────────────

export const HA_READ = ['ha_find', 'ha_state', 'ha_config_read', 'ha_traces', 'ha_logs', 'ha_template']
export const HA_WRITE = ['ha_config_write', 'ha_organize', 'ha_call']

export const HA_TOOLS = {
  ha_find: {
    description: 'Find Home Assistant entities, devices, areas, floors, labels, actions, dashboards or helpers by words, room, domain or state.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['entity', 'device', 'area', 'floor', 'label', 'action', 'dashboard', 'helper'], description: 'Default entity' },
        search: { type: 'string', description: 'Words, all of which must match' },
        area: { type: 'string', description: 'A room, by id or name' },
        domain: { type: 'string', description: 'Like light or automation' },
        state: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: HA_ROWS_MAX },
      },
    },
    async run({ kind = 'entity', search = '', area = '', domain = '', state = '', offset = 0, limit = HA_ROWS }) {
      let rows = await rowsOf(trim(kind) || 'entity')
      if (trim(area)) {
        const a = byIdOrName((await ws1('config/area_registry/list')) || [], 'area_id', area)
        if (!a) throw new Error(`No room "${area}" — ha_find kind area lists them`)
        rows = rows.filter((r) => r.area === a.area_id)
      }
      if (trim(domain)) rows = rows.filter((r) => same(r.domain, trim(domain)))
      if (trim(state)) rows = rows.filter((r) => same(r.state, trim(state)))
      const words = trim(search).toLowerCase().split(/\s+/).filter(Boolean)
      if (words.length) rows = rows.filter((r) => words.every((w) => r.hay.toLowerCase().includes(w)))
      // Helpers end with what a new one can be, the id ha_config_write makes one by: the last page only.
      const types = async () => (trim(kind) === 'helper' ? `\nCan be made: ${(await helperTypes()).join(', ')}` : '')
      if (!rows.length) return `Nothing matched.${await types()}`
      const from = clamp(offset, 0, rows.length, 0)
      const shown = rows.slice(from, from + clamp(limit, 1, HA_ROWS_MAX, HA_ROWS))
      const left = rows.length - from - shown.length
      return shown.map((r) => r.text).join('\n') + (left > 0 ? `\n…(${left} more; offset ${from + shown.length} for the next)` : await types())
    },
  },
  ha_state: {
    description: "Entities' state and attributes; with hours, how each changed over that many hours, and with logbook, what changed it.",
    inputSchema: {
      type: 'object',
      properties: {
        entity_ids: { type: 'array', items: { type: 'string' } },
        hours: { type: 'number', minimum: 0, maximum: 720 },
        logbook: { type: 'boolean', description: 'Over hours, or the last 24' },
        offset: OFFSET,
      },
      required: ['entity_ids'],
    },
    async run({ entity_ids = [], hours = 0, logbook = false, offset = 1 }) {
      const ids = [...new Set((Array.isArray(entity_ids) ? entity_ids : [entity_ids]).map(trim).filter(Boolean))]
      if (!ids.length) throw new Error('Name at least one entity_id — ha_find finds them')
      const out = []
      for (const id of ids) {
        const s = await rest(`/states/${encodeURIComponent(id)}`, { notFound: null })
        if (!s) {
          out.push(`${id}: no such entity`)
          continue
        }
        out.push(`${id}: ${s.state} since ${short(s.last_changed)}`)
        if (Object.keys(s.attributes || {}).length) out.push(`  ${JSON.stringify(s.attributes)}`)
      }
      const h = Math.min(720, Math.max(0, Number(hours) || 0))
      if (h > 0) {
        const start = new Date(Date.now() - h * 3600e3).toISOString()
        // `end_time` always: without it both end a day after the start, not now.
        const hist = await rest(`/history/period/${encodeURIComponent(start)}?filter_entity_id=${encodeURIComponent(ids.join(','))}&end_time=${encodeURIComponent(new Date().toISOString())}&minimal_response&no_attributes`)
        for (const series of hist || []) {
          if (!series?.length) continue
          out.push('', `${series[0].entity_id}, the last ${h} h:`)
          for (const p of series) out.push(`  ${short(p.last_changed)} ${p.state}`)
        }
      }
      if (logbook) {
        const start = new Date(Date.now() - (h || 24) * 3600e3).toISOString()
        for (const id of ids) {
          const entries = (await rest(`/logbook/${encodeURIComponent(start)}?entity=${encodeURIComponent(id)}&end_time=${encodeURIComponent(new Date().toISOString())}`)) || []
          out.push('', `${id}, logbook:`)
          if (!entries.length) out.push('  nothing')
          for (const e of entries) {
            const by = [e.context_entity_id_name || e.context_entity_id || e.context_name || e.context_domain, e.context_service].filter(Boolean).join(' ')
            out.push(`  ${short(e.when)} ${e.state ?? e.message ?? ''}${by ? ` ← ${by}` : ''}`)
          }
        }
      }
      const w = lineWindow(scrub(out.join('\n')), offset)
      return w.text + windowNote(w)
    },
  },
  ha_config_read: {
    description: "An automation, script, scene, dashboard or helper's config, as JSON.",
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: KINDS },
        id: { type: 'string', description: 'Its id or entity_id; a dashboard by url_path, lovelace the default; a helper type, like group/switch, for its fields' },
        offset: OFFSET,
      },
      required: ['kind', 'id'],
    },
    async run({ kind, id, offset = 1 }) {
      const k = trim(kind)
      if (!KINDS.includes(k)) throw new Error(`kind is one of ${KINDS.join(', ')}`)
      if (k === 'helper') {
        const w = lineWindow(await helperRead(id), offset)
        return w.text + windowNote(w)
      }
      const item = await itemId(k, id)
      const cfg = await readItem(k, item)
      if (!cfg) return k === 'dashboard' ? `Dashboard ${item} has no config of its own: Home Assistant draws it from the entities.` : `No ${k} with id ${item} — ha_find finds them.`
      const w = lineWindow(`${k} ${item}:\n${json(cfg)}`, offset)
      return w.text + windowNote(w)
    },
  },
  ha_traces: {
    description: "An automation's or script's recent runs; with run_id, that run step by step.",
    inputSchema: {
      type: 'object',
      properties: { kind: { type: 'string', enum: ['automation', 'script'] }, id: { type: 'string', description: 'Its id or entity_id' }, run_id: { type: 'string' }, offset: OFFSET },
      required: ['kind', 'id'],
    },
    async run({ kind, id, run_id = '', offset = 1 }) {
      const k = trim(kind)
      if (k !== 'automation' && k !== 'script') throw new Error('kind is automation or script')
      const item = await itemId(k, id)
      if (!trim(run_id)) {
        const traces = ((await ws1('trace/list', { domain: k, item_id: item })) || []).sort((a, b) => String(b.timestamp?.start || '').localeCompare(String(a.timestamp?.start || '')))
        if (!traces.length) return `No runs of ${k} ${item} are kept.`
        return traces
          .slice(0, HA_TRACES)
          .map((t) => `${t.run_id} · ${short(t.timestamp?.start)} · ${t.script_execution || t.state}${t.trigger ? ` · ${t.trigger}` : ''}${t.last_step ? ` · last step ${t.last_step}` : ''}${t.error ? ` · ${t.error}` : ''}`)
          .join('\n')
      }
      const t = await ws1('trace/get', { domain: k, item_id: item, run_id: trim(run_id) })
      const lines = [`${trim(run_id)} · ${short(t?.timestamp?.start)} · ${t?.script_execution || t?.state || ''}${t?.error ? ` · error ${t.error}` : ''}`]
      for (const [p, steps] of Object.entries(t?.trace || {})) {
        for (const s of steps || []) {
          const parts = [s.result !== undefined ? cut(JSON.stringify(s.result), 300) : '', s.error ? `error ${s.error}` : '', s.changed_variables ? `variables ${cut(JSON.stringify(s.changed_variables), 200)}` : ''].filter(Boolean)
          lines.push(`${p}: ${parts.join(' · ') || 'ran'}`)
        }
      }
      const w = lineWindow(scrub(lines.join('\n')), offset)
      return w.text + windowNote(w)
    },
  },
  ha_logs: {
    description: "Home Assistant's error log, the last lines.",
    inputSchema: { type: 'object', properties: { lines: { type: 'integer', minimum: 1, maximum: HA_LOG_LINES_MAX }, search: { type: 'string', description: 'Only lines with this' } } },
    async run({ lines = HA_LOG_LINES, search = '' }) {
      const n = clamp(lines, 1, HA_LOG_LINES_MAX, HA_LOG_LINES)
      const q = trim(search).toLowerCase()
      let all
      try {
        all = (await rest('/error_log', { text: true })).split('\n').filter((l) => l.trim())
      } catch {
        // No log file to serve (one that logs to the journal only): the Logs page's own summary.
        const entries = (await ws1('system_log/list')) || []
        all = entries.map((e) => `${short(new Date(Number(e.timestamp) * 1000).toISOString())} ${e.level} ${e.name}: ${[].concat(e.message || '').join(' / ')}${e.count > 1 ? ` (×${e.count})` : ''}`)
      }
      if (q) all = all.filter((l) => l.toLowerCase().includes(q))
      if (!all.length) return q ? 'No line matches.' : 'The log is empty.'
      const tail = all.slice(-n).map((l) => cut(l, HA_LOG_LINE_CHARS))
      return scrub(tail.join('\n')) + (all.length > n ? `\n…(the last ${n} of ${all.length} lines; lines asks for up to ${HA_LOG_LINES_MAX})` : '')
    },
  },
  ha_template: {
    description: 'Render a Home Assistant template.',
    inputSchema: { type: 'object', properties: { template: { type: 'string' } }, required: ['template'] },
    async run({ template }) {
      if (!trim(template)) throw new Error('The template is empty')
      const out = scrub(await rest('/template', { method: 'POST', body: { template: String(template) }, text: true }))
      return Buffer.byteLength(out) > RUN_CAP ? `${Buffer.from(out).subarray(0, RUN_CAP).toString('utf8')}…\n…(cut at ${RUN_CAP / 1000} KB: narrow the template)` : out
    },
  },

  ha_config_write: {
    description: 'Create, replace or delete an automation, script, scene, dashboard or helper, or undo the last change made here to one.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: KINDS },
        id: { type: 'string', description: 'Omit to create an automation or scene; a script or dashboard needs one; a helper is its entity_id, or its type (group/switch) to make one' },
        config: { type: 'object', description: "The whole config, as ha_config_read gives it; a helper's only what changes, null clearing" },
        delete: { type: 'boolean' },
        undo: { type: 'boolean' },
        asked: ASKED,
      },
      required: ['kind'],
    },
    async need(args) {
      if (trim(args.kind) === 'helper') return helperNeed(args)
      const p = await writePlan(args)
      return { targets: [nameTerms(p.name, nameOf(p.kind, p.before), p.id === 'lovelace' ? '' : p.id)], actions: p.action === 'delete' ? DELETE_VERBS : p.action === 'undo' ? UNDO_VERBS : CHANGE_VERBS }
    },
    async change(args) {
      if (trim(args.kind) === 'helper') return helperChange(args)
      const p = await writePlan(args)
      const verb = { create: 'Create', replace: 'Replace', delete: 'Delete', undo: 'Undo the last change to' }[p.action]
      // What the config does, not only what the chat called it.
      const what = touches(p.action === 'delete' ? p.before : p.action === 'undo' ? (await peekVersion(p.kind, p.id))?.config : args.config)
      return { question: `${verb} the Home Assistant ${p.kind} "${p.name}"${what ? ` — ${what}` : ''}?`, yes: { create: 'create it', replace: 'replace it', delete: 'delete it', undo: 'undo it' }[p.action] }
    },
    async run(args, grant) {
      if (trim(args.kind) === 'helper') return helperRun(args, grant)
      const p = await writePlan(args)
      const chat = grant?.workspaceId || ''
      if (p.action === 'undo') {
        const v = await takeVersion(p.kind, p.id)
        if (!v) throw new Error(`Nothing is kept to undo for ${p.kind} ${p.id}`)
        try {
          if (v.config !== null) await writeItem(p.kind, p.id, v.config, v.meta)
          else if (p.kind === 'dashboard' && v.meta?.existed) {
            // It had no config of its own: back to that — made again first if it was deleted.
            if (p.id !== 'lovelace' && !(await dashboardEntry(p.id))) await ensureDashboard(p.id, null, v.meta)
            else await ws1('lovelace/config/delete', { url_path: urlPath(p.id) })
          } else if (p.exists) await removeItem(p.kind, p.id)
        } catch (err) {
          await keepVersion(p.kind, p.id, v.config, { chat: v.chat, meta: v.meta, after: v.after })
          throw err
        }
        if (v.config !== null) return `Undone: ${p.kind} "${nameOf(p.kind, v.config) || p.name}" is back as it was before ${short(new Date(v.at).toISOString())}.`
        return v.meta?.existed ? `Undone: dashboard ${p.id} is back to the one Home Assistant draws itself.` : `Undone: ${p.kind} "${p.name}" did not exist before, so it is deleted.`
      }
      await keepVersion(p.kind, p.id, p.before, { chat, meta: p.meta, after: hashOf(p.action === 'delete' ? null : args.config) })
      try {
        if (p.action === 'delete') await removeItem(p.kind, p.id)
        else await writeItem(p.kind, p.id, args.config, p.meta)
      } catch (err) {
        // Nothing changed, so nothing to undo: the version kept for it goes.
        await takeVersion(p.kind, p.id)
        throw err
      }
      if (p.action === 'delete') return `Deleted ${p.kind} "${p.name}"; undo puts it back.`
      return `${p.action === 'create' ? 'Created' : 'Replaced'} ${p.kind} "${p.name}" (id ${p.id})${p.kind === 'automation' || p.kind === 'script' ? '; Home Assistant has reloaded it' : ''}. undo puts back what was there.`
    },
  },
  ha_organize: {
    description: 'Rename entities, devices and areas, set their room, floor, labels and icon, make rooms, floors and labels, or delete: a list in one call.',
    inputSchema: {
      type: 'object',
      properties: {
        changes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              target: { type: 'string', description: 'An entity_id, a device id, or an area by id or name' },
              name: { type: 'string', description: 'Empty puts back the original' },
              area: { type: ['string', 'null'], description: 'A room by id or name; null for none' },
              floor: { type: ['string', 'null'], description: "An area's" },
              labels: { type: 'array', items: { type: 'string' }, description: 'Replaces them' },
              icon: { type: 'string', description: "An entity's or area's, like mdi:sprout; empty puts back the original" },
              new_entity_id: { type: 'string' },
            },
            required: ['target'],
          },
        },
        create: {
          type: 'array',
          items: { type: 'object', properties: { kind: { type: 'string', enum: ['area', 'floor', 'label'] }, name: { type: 'string' }, floor: { type: 'string', description: "A new area's" } }, required: ['kind', 'name'] },
          description: 'Made first, so changes can name them',
        },
        delete: { type: 'array', items: { type: 'string' }, description: 'Entity_ids Home Assistant no longer provides, device ids or rooms, in a call of its own; always asked, and only a room comes back with undo' },
        undo: { type: 'boolean', description: "Put back what this chat's last ha_organize changed" },
        asked: ASKED,
      },
    },
    // A delete asks even when the person's own words name it, and is never a run's unasked (mcp/index.mjs).
    asksAlways: (args) => args.delete !== undefined,
    async need(args, grant) {
      if (args.undo) {
        const v = await organizeKept(grant)
        return { targets: [[...v.config.undo.flatMap((u) => nameTerms(u.line)), ...(v.config.made || []).flatMap((m) => nameTerms(m.name)), ...(v.config.deleted || []).flatMap((r) => nameTerms(r.name)), ...(v.config.gone || []).flatMap((g) => nameTerms(g))]], actions: UNDO_VERBS }
      }
      if (args.delete !== undefined) return null
      const { made, plans } = await organizeCheck(args)
      return organizeNeed(made, plans)
    },
    async change(args, grant) {
      if (args.undo) {
        const v = await organizeKept(grant)
        if (!v.config.undo.length && !v.config.made?.length && !v.config.deleted?.length) {
          return { question: `The last ha_organize here deleted ${list(v.config.gone || [], 8)} for good, which nothing can put back. Clear that, so the next undo reaches the change before it?`, yes: 'clear it' }
        }
        const what = [...v.config.undo.map((u) => u.line), ...(v.config.made || []).map((m) => `the new ${m.kind === 'area' ? 'room' : m.kind} ${m.name}`), ...(v.config.deleted || []).map((r) => `the deleted room ${r.name}, made again with what was in it`)]
        const gone = v.config.gone?.length ? ` (not ${list(v.config.gone, 5)}, deleted for good)` : ''
        return { question: `Undo this chat's last change to Home Assistant's names and rooms — ${list(what, 8)}${gone}?`, yes: 'undo it' }
      }
      if (args.delete !== undefined) {
        const { dels } = await deleteCheck(args)
        return { question: `In Home Assistant: ${deleteSummary(dels)}. Go ahead?`, yes: 'delete' }
      }
      const { made, plans } = await organizeCheck(args)
      return { question: `In Home Assistant: ${organizeSummary(made, plans)}. Go ahead?`, yes: 'go ahead' }
    },
    async run(args, grant) {
      if (args.undo) return organizeUndo(grant)
      if (args.delete !== undefined) return deleteRun(args, grant)
      const chat = grant?.workspaceId || ''
      // Every change is checked before anything is made, so a typo in the tenth leaves the house as it was.
      const { made, reg } = await organizeCheck(args)
      const said = []
      const madeIds = []
      let plans = []
      let done = 0
      try {
        for (const m of made) {
          const kind = trim(m.kind)
          const key = `${kind}_id`
          const items = reg[`${kind === 'area' ? 'areas' : kind === 'floor' ? 'floors' : 'labels'}`]
          if (items.some((x) => same(x.name, trim(m.name)))) {
            said.push(`${trim(m.name)} was already there`)
            continue
          }
          const floor = kind === 'area' && trim(m.floor) ? byIdOrName(reg.floors, 'floor_id', m.floor) : null
          const r = await ws1(`config/${kind}_registry/create`, { name: trim(m.name), ...(floor ? { floor_id: floor.floor_id } : {}) })
          const entry = r || { [key]: trim(m.name).toLowerCase(), name: trim(m.name) }
          items.push(entry)
          madeIds.push({ kind, id: entry[key], name: trim(m.name) })
          said.push(`made ${kind === 'area' ? 'room' : kind} ${trim(m.name)}`)
        }
        plans = organizePlan(args.changes || [], reg)
        if (plans.length) {
          try {
            await ws(plans.map((p) => p.command))
            done = plans.length
          } catch (err) {
            done = Number(err.done) || 0
            throw new Error(`${said.length ? `${said.join('; ')}; then ` : ''}${done} of ${plans.length} changes were made before: ${err.message}. undo puts back what was made`)
          }
          said.push(...(plans.length <= 5 ? plans.map((p) => p.line) : [`${plans.length} changes`]))
        }
      } finally {
        // Kept whatever happened, so a call that stopped halfway can still be undone.
        if (madeIds.length || done) await keepVersion('organize', chat, { undo: plans.slice(0, done).map((p) => p.undo), made: madeIds }, { chat })
      }
      return `Done: ${said.join('; ')}. undo puts it back.`
    },
  },
  ha_call: {
    description: 'Run a Home Assistant action, like light.turn_on.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'domain.service' },
        entity_ids: { type: 'array', items: { type: 'string' } },
        data: { type: 'object' },
        asked: ASKED,
      },
      required: ['action'],
    },
    async need({ action, entity_ids = [], data }) {
      const c = callOf(action, entity_ids, data)
      // A device, a room, a label or "all" names nothing a quote can be checked against: asked.
      if (c.other || !c.targets.length) return null
      const states = await Promise.all(c.targets.map((id) => rest(`/states/${encodeURIComponent(id)}`, { notFound: null }).catch(() => null)))
      // Every entity named, not one: a quote about the porch light cannot carry the garage door with it.
      return { every: true, targets: c.targets.map((id, i) => entityTerms(id, states[i]?.attributes?.friendly_name)), actions: verbsOf(c.service) }
    },
    async change({ action, entity_ids = [], data }) {
      const c = callOf(action, entity_ids, data)
      const rest_ = { ...(data || {}) }
      delete rest_.entity_id
      return { question: `Run ${c.name}${c.targets.length ? ` on ${list(c.targets, 8)}` : ''}${Object.keys(rest_).length ? ` with ${cut(JSON.stringify(rest_), 300)}` : ''} in Home Assistant?`, yes: 'run it' }
    },
    async run({ action, entity_ids = [], data }) {
      const { domain, service, ids, body } = callOf(action, entity_ids, data)
      let changed
      try {
        changed = await rest(`/services/${domain}/${service}`, { method: 'POST', body })
      } catch (err) {
        // An action that answers, like weather.get_forecasts, refuses a call that does not ask for the answer.
        if (!/return_response|requires responses/i.test(err.message)) throw err
        const r = await rest(`/services/${domain}/${service}?return_response`, { method: 'POST', body })
        const out = scrub(JSON.stringify(r?.service_response ?? r))
        return out.length > RUN_CAP ? `${out.slice(0, RUN_CAP)}…` : out
      }
      const states = Array.isArray(changed) ? changed : changed?.changed_states || []
      const now = states.slice(0, 20).map((s) => `${s.entity_id} ${s.state}`)
      return `Done.${now.length ? ` Now: ${now.join(', ')}${states.length > now.length ? ` and ${states.length - now.length} more` : ''}.` : ''}`
    },
  },
}

/** An action call's parts, checked: a name that is not `domain.service` never reaches a URL. */
function callOf(action, entityIds, data) {
  const name = trim(action)
  const [domain, service, extra] = name.split('.')
  if (extra !== undefined || !/^[a-z0-9_]+$/.test(domain || '') || !/^[a-z0-9_]+$/.test(service || '')) throw new Error(`"${name}" is not an action — domain.service, like light.turn_on; ha_find kind action lists them`)
  if (data !== undefined && (data === null || typeof data !== 'object' || Array.isArray(data))) throw new Error('data is an object')
  const ids = [...new Set((Array.isArray(entityIds) ? entityIds : [entityIds]).map(trim).filter(Boolean))]
  // What it acts on wherever the chat put it: `data` can name entities, and other targets, too.
  const inData = [data?.entity_id, data?.target?.entity_id].flatMap((v) => (v === undefined ? [] : [].concat(v))).map(trim).filter(Boolean)
  const targets = [...new Set([...ids, ...inData])]
  const other = targets.includes('all') || ['device_id', 'area_id', 'floor_id', 'label_id'].some((k) => data?.[k] !== undefined || data?.target?.[k] !== undefined)
  return { name, domain, service, ids, targets, other, body: { ...(data || {}), ...(ids.length ? { entity_id: ids } : {}) } }
}

/** The words that say an action: its name less the nouns, and "switch" for "turn". */
function verbsOf(service) {
  const words = service.split('_').filter(Boolean)
  const verbs = words.filter((w) => !ACTION_NOUNS.has(w))
  const alts = [verbs.length ? verbs : words]
  if (service === 'turn_on') alts.push(['switch', 'on'])
  if (service === 'turn_off') alts.push(['switch', 'off'])
  return alts
}

/** `ha_organize`'s checks, shared by its question, its quote test and its run. */
async function organizeCheck(args) {
  const made = creates(args)
  const reg = await registries()
  checkCreates(made, reg)
  const pending = { area: new Set(), floor: new Set(), label: new Set() }
  for (const m of made) pending[m.kind].add(trim(m.name).toLowerCase())
  const plans = organizePlan(args.changes || [], reg, pending)
  if (!made.length && !plans.length) throw new Error('Give changes, create, or both')
  return { made, plans, reg }
}

/** This chat's last `ha_organize`, as kept; throws when there is none. */
async function organizeKept(grant) {
  const v = await peekVersion('organize', grant?.workspaceId || '')
  if (!v?.config) throw new Error("Nothing is kept to undo: only this chat's own ha_organize changes are")
  return v
}

const sameField = (a, b) => {
  const norm = (v) => (Array.isArray(v) ? [...v].sort() : v ?? null)
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b))
}

/**
 * Put back what this chat's last `ha_organize` changed: each target's fields as they were, then
 * the rooms, floors and labels it made removed. A target changed since — in Home Assistant, or
 * by another chat — is left as it is and named, rather than overwritten unseen.
 */
async function organizeUndo(grant) {
  await organizeKept(grant)
  const v = await takeVersion('organize', grant?.workspaceId || '')
  const reg = await registries()
  const find = { entity: (id) => reg.entities.find((e) => e.entity_id === id), device: (id) => reg.devices.find((d) => d.id === id), area: (id) => reg.areas.find((a) => a.area_id === id) }
  const apply = []
  const left = []
  if (v.config.deleted || v.config.gone) {
    const gone = v.config.gone || []
    let rooms = []
    if (v.config.deleted?.length) {
      try {
        rooms = await remakeRooms(v.config.deleted, reg, left)
      } catch (err) {
        // Kept again, so it can be tried once more; a room made meanwhile is reused by its name.
        await keepVersion('organize', grant?.workspaceId || '', v.config, { chat: v.chat })
        throw err
      }
    }
    if (!rooms.length) return `Nothing to put back: ${list(gone, 8)} went for good. The next undo reaches the change before it.`
    return `Undone: made ${list(rooms, 8)} again and put back what was in ${rooms.length === 1 ? 'it' : 'them'}${left.length ? `; ${left.join('; ')}` : ''}${gone.length ? `; ${list(gone, 8)} went for good and cannot be put back` : ''}.`
  }
  for (const u of v.config.undo || []) {
    const now = find[u.kind]?.(u.id)
    if (!now || Object.entries(u.set).some(([k, val]) => !sameField(now[k], val))) left.push(u.line)
    else apply.push(u.command)
  }
  if (apply.length) {
    try {
      await ws(apply)
    } catch (err) {
      // Kept again: what went through now reads as changed since and is left, the rest can be tried again.
      await keepVersion('organize', grant?.workspaceId || '', v.config, { chat: v.chat })
      throw err
    }
  }
  const removed = []
  for (const m of [...(v.config.made || [])].reverse()) {
    try {
      await ws1(`config/${m.kind}_registry/delete`, { [`${m.kind}_id`]: m.id })
      removed.push(m.name)
    } catch {
      left.push(`${m.name} (could not be removed)`)
    }
  }
  return `Undone: ${apply.length} change${apply.length === 1 ? '' : 's'} put back${removed.length ? `; removed ${removed.join(', ')}` : ''}${left.length ? `; left as they are, changed since: ${list(left, 8)}` : ''}.`
}
