/**
 * The *Provider* choice above a box that takes a pasted secret, once a provider is set up: *Enter*
 * is that box, a provider is its menus of projects and key names (docs/modules/ui-settings.md, *The
 * Provider choice*). One function for every form that takes a secret. Names only: no value reaches
 * the page.
 */
import { fetchProviderKeys } from '../../api.js'
import { escape } from './escape.js'

/** One request however many forms ask at once: opening Settings draws several. */
const asking = new Map()
function ask(provider, project = '') {
  const id = JSON.stringify([provider.id, provider.environment, project])
  if (!asking.has(id)) asking.set(id, fetchProviderKeys(provider.id, project).finally(() => asking.delete(id)))
  return asking.get(id)
}

const option = (value, text, chosen) => `<option value="${escape(value)}"${value === chosen ? ' selected' : ''}>${escape(text)}</option>`

/** A key as its menu names it: the root folder's by name alone. */
const named = ({ path, key }) => (path === '/' ? key : `${path}/${key}`)

const usedSoon = (name) => `Outpost reads it from ${name} when it needs it. Change it there and it is used here within a minute.`

/**
 * `box` is an empty element for the choice and its menus, `row` the typed box's own row, which is
 * hidden while a provider is chosen. `note(name)` says when a key from that provider is read, for
 * a form whose key is not used within a minute (a repo's variable). Answers:
 *
 * - `draw({ providers, saved })`: the providers set up, `[{ id, name, environment }]`, and what is
 *   saved, `{ ref, hint }`. What has been pressed and picked stays.
 * - `reset()`: back to what is saved, the lists to be read again.
 * - `body(field, typed, { renamed })`: what a Save sends: `{ [field]: typed }`, `{ ref }`, or
 *   nothing for the key already saved. `renamed`: it is saved under a new name, which has nothing
 *   to keep, so that key is sent too. Throws when a provider is chosen and no key is, and for a
 *   renamed one whose key would move to another environment.
 */
export function providerChoice(box, row, { note = usedSoon } = {}) {
  let providers = []
  let saved = {}
  // The segment pressed and the menus' key; `null` follows what is saved.
  let pressed = null
  let picked = null
  /** `{ at, projects, keys: project → list, errors: project → why, `''` the project list }`. */
  let lists = null
  let drawn = ''

  const shown = () => {
    const id = pressed ?? saved.ref?.provider ?? ''
    return providers.find((p) => p.id === id)
  }

  const chosen = () => {
    if (picked && picked.provider === shown()?.id) return picked
    const ref = saved.ref
    if (ref && ref.provider === shown()?.id) return { project: ref.project, path: ref.path, key: ref.key }
    return { project: lists?.projects?.[0]?.id || '', path: '', key: '' }
  }

  /** Ask for what the menus lack; each answer paints again, unless the lists were dropped since. */
  function load(provider) {
    const at = `${provider.id} ${provider.environment}`
    if (lists?.at !== at) lists = { at, projects: null, asked: new Set(), keys: new Map(), errors: new Map() }
    const mine = lists
    const get = (project, keep) => {
      if (mine.asked.has(project)) return
      mine.asked.add(project)
      ask(provider, project)
        .then(keep, (err) => mine.errors.set(project, err.message || 'Could not read the list'))
        .then(() => lists === mine && paint())
    }
    get('', (r) => (mine.projects = r.projects || []))
    const { project } = chosen()
    if (project) get(project, (r) => mine.keys.set(project, r.keys || []))
  }

  function menus(provider) {
    const at = chosen()
    const projects = lists.projects || []
    // The saved project and key stay in the menus even when the lists do not have them, so what
    // is shown is what a Save would send.
    const known = projects.some((p) => p.id === at.project)
    const savedName = saved.ref?.project === at.project ? String(saved.hint || '').split(' › ')[0] : ''
    const projectOptions = [...projects, ...(at.project && !known ? [{ id: at.project, name: savedName || at.project }] : [])].map((p) => option(p.id, p.name, at.project))
    if (!projectOptions.length) projectOptions.push(option('', lists.projects ? 'No project this login can read' : lists.errors.has('') ? '—' : 'Loading…', ''))
    const keys = lists.keys.get(at.project)
    const value = at.key ? JSON.stringify([at.path, at.key]) : ''
    const all = (keys || []).map((k) => [JSON.stringify([k.path, k.key]), named(k)])
    if (value && !all.some(([v]) => v === value)) all.unshift([value, named(at)])
    const waiting = at.project && !keys && !lists.errors.has(at.project)
    const first = waiting ? 'Loading…' : keys && !keys.length ? 'No keys in this project' : 'Choose a key'
    // A saved key stays in the environment it was picked from; the lists are the provider's now.
    const ref = saved.ref
    const elsewhere =
      ref?.provider === provider.id && ref.environment !== provider.environment
        ? `<p class="why">The key saved is read from ${escape(ref.environment)}, and a Save keeps it there. Another key picked here is read from ${escape(provider.environment)}.</p>`
        : ''
    // The list's and this project's only: another project's failure says nothing of these keys.
    const errors = new Set([lists.errors.get(''), lists.errors.get(at.project)].filter(Boolean))
    return (
      `<div class="row"><label class="sub"><span>Project</span><select class="select" data-pick="project">${projectOptions.join('')}</select></label>` +
      `<label class="sub grow"><span>Key</span><select class="select" data-pick="key">${option('', first, value)}${all.map(([v, text]) => option(v, text, value)).join('')}</select></label></div>` +
      [...errors].map((why) => `<div class="state" data-state="err">${escape(why)}</div>`).join('') +
      elsewhere +
      `<p class="why">${escape(note(provider.name))}</p>`
    )
  }

  function html() {
    const provider = shown()
    const ref = saved.ref
    const from = ref && (providers.find((p) => p.id === ref.provider)?.name || ref.provider)
    const over = !provider && ref ? `<p class="why">Saving one typed here replaces the key read from ${escape(from[0].toUpperCase() + from.slice(1))} (${escape(saved.hint || ref.key)}).</p>` : ''
    if (!providers.length) return over
    const segment = ({ id, name }) => `<button type="button" role="radio" aria-checked="${id === (provider?.id || '')}" data-provider="${escape(id)}">${escape(name)}</button>`
    return (
      `<div class="sub provider-seg"><span>Provider</span><div class="seg" role="radiogroup" aria-label="Provider">${[{ id: '', name: 'Enter' }, ...providers].map(segment).join('')}</div></div>` +
      (provider ? menus(provider) : over)
    )
  }

  function paint() {
    const provider = shown()
    row.hidden = Boolean(provider)
    if (provider) load(provider)
    const next = html()
    // Left alone when unchanged, so a redraw does not shut a menu that is open.
    if (next === drawn) return
    // The control the keyboard is on is drawn anew: it keeps the focus.
    const held = box.contains?.(globalThis.document?.activeElement) ? globalThis.document.activeElement.dataset : null
    drawn = box.innerHTML = next
    if (held) box.querySelector(held.pick ? `[data-pick="${held.pick}"]` : `[data-provider="${held.provider}"]`)?.focus()
  }

  box.addEventListener('click', (e) => {
    const button = e.target.closest('button[data-provider]')
    if (!button) return
    pressed = button.dataset.provider
    // Read again: a key may have been added there since, or it may answer now.
    lists = null
    paint()
  })
  box.addEventListener('change', (e) => {
    const { pick } = e.target.dataset
    const provider = shown()?.id
    if (pick === 'project') picked = { provider, project: e.target.value, path: '', key: '' }
    else if (pick === 'key') {
      const [path, key] = e.target.value ? JSON.parse(e.target.value) : ['', '']
      picked = { provider, project: chosen().project, path, key }
    } else return
    // A pick holds its segment, should what is saved change under it.
    pressed = provider
    paint()
  })

  return {
    draw(next) {
      providers = next.providers
      saved = next.saved || {}
      paint()
    },
    reset() {
      pressed = picked = lists = null
      paint()
    },
    body(field, typed, { renamed = false } = {}) {
      const provider = shown()
      if (!provider) return { [field]: typed }
      const at = chosen()
      if (!at.key) throw new Error('Choose a project and a key')
      const ref = saved.ref
      // The key already saved is kept, as an empty box keeps a typed one. Its environment is not
      // compared: sending it again would move it to the provider's present one, unasked.
      const same = ref && ref.provider === provider.id && ref.project === at.project && ref.path === at.path && ref.key === at.key
      if (same && !renamed) return {}
      // Sent again it is read from the provider's present environment, which nobody chose.
      if (same && ref.environment !== provider.environment) {
        throw new Error(`The key saved is read from ${ref.environment}, and renaming would read it from ${provider.environment}. Remove this variable and add it again under the new name to pick it`)
      }
      return { ref: { provider: provider.id, project: at.project, path: at.path, key: at.key } }
    },
  }
}
