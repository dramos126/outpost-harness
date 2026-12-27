// Settings › Integrations: the list's order, the section titles (each wears one logo, hidden from
// a screen reader, and still reads as its service's name), the levels a phone steps through, and the
// dot each integration's status draws.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { html as hosts, methods as hostMethods } from '../src/ui/settings/environments.js'
import { methods as appMethods } from '../src/ui/settings/github-apps.js'
import { CLOUDFLARE_TOKEN_URL, GITHUB_TOKEN_URL, html as integrations, HEALTH, HEALTH_DOT, INTEGRATIONS, methods, ownLink, providersHtml } from '../src/ui/settings/integrations.js'
import { methods as secretMethods } from '../src/ui/settings/secrets.js'
import { backLevel, headTitle, openedLevel } from '../src/ui/settings.js'

const TITLES = {
  claude: 'Claude',
  github: 'GitHub',
  jenkins: 'Jenkins',
  homeassistant: 'Home Assistant',
  monarch: 'Monarch',
  google: 'Google',
  cloudflare: 'Cloudflare',
  env: 'Hosts',
  infisical: 'Infisical',
}

const sections = new Map(
  [...(integrations + hosts + providersHtml).matchAll(/<section class="group[^"]*" id="g-([a-z]+)">\s*<div class="int-head"><h3[^>]*>(.*?)<\/h3>/gs)].map((m) => [m[1], m[2]])
)

test('the page has its nine sections', () => {
  assert.deepEqual([...sections.keys()], Object.keys(TITLES))
})

test('each title has one aria-hidden logo, and its text is unchanged', () => {
  for (const [id, title] of Object.entries(TITLES)) {
    const h3 = sections.get(id)
    const svgs = h3.match(/<svg\b[^>]*>.*?<\/svg>/gs) || []
    assert.equal(svgs.length, 1, id)
    assert.match(svgs[0], /^<svg\b[^>]*\baria-hidden="true"/, id)
    assert.equal(h3.replace(svgs[0], ''), title, id)
  }
})

test('the list is in order, and names a section for each', () => {
  assert.deepEqual(INTEGRATIONS.map((i) => i.name), ['Claude', 'GitHub', 'Jenkins', 'Home Assistant', 'Monarch', 'Google', 'Cloudflare', 'Hosts', 'Infisical'])
  // Providers come last, under their heading in the list.
  assert.deepEqual(INTEGRATIONS.filter((i) => i.provider).map((i) => i.id), ['infisical'])
  assert.ok(INTEGRATIONS.at(-1).provider)
  assert.deepEqual(INTEGRATIONS.map((i) => i.section), [...sections.keys()].map((id) => `g-${id}`))
})

test('on a phone Back goes from an integration to the list, then the menu, then the chats', () => {
  let level = 'page'
  const seen = []
  while (level !== 'chats') seen.push((level = backLevel(level, 'integrations', true)))
  assert.deepEqual(seen, ['list', 'menu', 'chats'])
  assert.equal(backLevel('page', 'general', true), 'menu')
  assert.equal(backLevel('page', 'integrations', false), 'chats')
})

test('Integrations opens on its list on a phone only, and the header names the screen', () => {
  assert.equal(openedLevel('integrations', true), 'list')
  assert.equal(openedLevel('integrations', false), 'page')
  assert.equal(openedLevel('general', true), 'page')
  assert.equal(headTitle('menu', 'integrations', 'github', true), 'Settings')
  assert.equal(headTitle('list', 'integrations', 'github', true), 'Integrations')
  assert.equal(headTitle('page', 'integrations', 'homeassistant', true), 'Home Assistant')
  assert.equal(headTitle('page', 'repos', 'claude', true), 'Repos')
  assert.equal(headTitle('page', 'integrations', 'github', false), 'Settings')
})

// The page without a DOM: one plain object for whatever each selector finds, kept.
function view(extra = {}) {
  const found = new Map()
  const el = () => ({ dataset: {}, attrs: {}, hidden: true, textContent: '', title: '', setAttribute(k, v) { this.attrs[k] = v } })
  const $ = (sel) => found.get(sel) || found.set(sel, el()).get(sel)
  const dot = (id) => $(`.set-int .set-link[data-integration="${id}"] .int-dot`)
  const line = (id) => $(`#${INTEGRATIONS.find((i) => i.id === id).section} .int-health`)
  return { ...methods, $, dot, line, ...extra }
}
const health = (status, reason = '', at = 0) => ({ health: { status, reason, at } })

test('each of the four statuses draws its own dot and words', () => {
  const v = view()
  v.paintHealth({ claude: health('connected'), github: health('failing', 'Could not be reached', 1), jenkins: health('unchecked'), monarch: health('unconfigured') })
  const drawn = ['claude', 'github', 'jenkins', 'monarch'].map((id) => {
    const d = v.dot(id)
    return [d.hidden, d.dataset.health, d.title, d.attrs['aria-label']]
  })
  assert.deepEqual(drawn, [
    [false, 'connected', 'Connected', 'Connected'],
    [false, 'failing', 'Not connected', 'Not connected'],
    [false, 'unchecked', 'Not checked yet', 'Not checked yet'],
    [false, 'unconfigured', 'Not configured', 'Not configured'],
  ])
  // One the server said nothing of has no dot, rather than a guess.
  assert.equal(v.dot('cloudflare').hidden, true)
  assert.match(HEALTH_DOT, /^<span class="int-dot" role="img" hidden><\/span>$/)
})

test('each status has its own look, from the colour tokens', () => {
  const css = fs.readFileSync(new URL('../src/ui/styles.css', import.meta.url), 'utf8')
  const rule = (status) => css.match(new RegExp(`\\.int-dot\\[data-health='${status}'\\] \\{\\s*([^}]*?)\\s*\\}`))?.[1]
  assert.deepEqual(Object.keys(HEALTH).map(rule), [
    'background: var(--green);',
    'background: var(--red);',
    'background: var(--grey);',
    'box-shadow: inset 0 0 0 1.5px var(--grey);',
  ])
})

test('a failing integration says why and when on its page, as text', () => {
  const v = view()
  const at = Date.UTC(2026, 11, 24, 12, 30)
  v.paintHealth({ cloudflare: health('failing', '<b>refused</b>', at), github: health('connected') })
  assert.equal(v.line('cloudflare').hidden, false)
  assert.match(v.line('cloudflare').textContent, /^Not connected — <b>refused<\/b> \(.*24.*\)$/)
  assert.equal(v.line('github').hidden, true)
  v.paintHealth({ cloudflare: health('connected') })
  assert.equal(v.line('cloudflare').hidden, true)
  assert.equal(v.line('cloudflare').textContent, '')
})

const hostsFailing = (...failing) => ({ health: { status: 'failing', reason: `${failing[0].name}: ${failing[0].reason}`, at: failing[0].at, failing } })

test('Hosts names every failing host, with why and when, with no Test run on the page', () => {
  const v = view({ environments: [{ name: 'a' }, { name: 'b' }], results: new Map() })
  v.paintHealth({
    hosts: hostsFailing(
      { name: 'b', reason: 'Could not be reached', at: Date.UTC(2026, 11, 24, 12, 30) },
      { name: 'a', reason: 'The sign-in or key was refused', at: Date.UTC(2026, 11, 22, 12, 30) }
    ),
  })
  assert.match(v.line('hosts').textContent, /^Not connected — b: Could not be reached \([^)]*24[^)]*\); a: The sign-in or key was refused \([^)]*22[^)]*\)$/)
})

test('Hosts adds a host whose Test failed here unrecorded, and names none twice', () => {
  const v = view({
    environments: [{ name: 'a' }, { name: 'b' }, { name: 'c' }],
    results: new Map([['a', { ok: false }], ['b', { ok: false }], ['c', { ok: true }], ['gone', { ok: false }]]),
  })
  v.paintHealth({ hosts: hostsFailing({ name: 'b', reason: 'Could not be reached', at: 0 }) })
  assert.equal(v.line('hosts').textContent, 'Not connected — b: Could not be reached. Also failed a Test on this page: a')
})

test('trusting a new identity drops the old Test of every host at that address', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  let click
  const nothing = { addEventListener() {} }
  const group = {
    querySelector: (sel) => (sel === '.env-form' ? { ...nothing, elements: { key: nothing } } : { dataset: {} }),
    addEventListener: (type, fn) => (click = fn),
  }
  const rows = {}
  const changed = { ok: false, error: 'identity changed', hostKeyChanged: true }
  let drawnAtRefresh
  const v = view({
    ...hostMethods,
    environments: [{ name: 'a', host: 'nas' }, { name: 'b', host: 'nas' }, { name: 'c', host: 'other' }],
    results: new Map([['a', changed], ['b', changed], ['c', { ok: false, error: 'still refused' }]]),
    paintHostKeyChoices() {},
    refreshHealth: () => (drawnAtRefresh = rows.innerHTML),
    onToast() {},
  })
  const $ = v.$
  v.$ = (sel) => (sel === '#g-env' ? group : sel === '.envs' ? rows : $(sel))
  v._wireEnvironments()

  const button = { dataset: { env: 'forget', host: 'nas' } }
  await click({ target: { closest: () => button } })
  assert.deepEqual([...v.results.keys()], ['c'])
  // The rows are repainted before the statuses are read again.
  assert.doesNotMatch(drawnAtRefresh, /identity changed|data-env="forget"/)
  assert.match(drawnAtRefresh, /still refused/)
})

// A DOM node, as far as the forms' wiring needs one: whatever is asked for is there, and kept.
function node() {
  const kids = new Map()
  const fields = {}
  const listeners = {}
  return {
    dataset: {},
    value: '',
    textContent: '',
    innerHTML: '',
    elements: new Proxy(fields, { get: (all, name) => (all[name] ||= node()) }),
    querySelector: (sel) => kids.get(sel) || kids.set(sel, node()).get(sel),
    querySelectorAll: () => [],
    addEventListener: (type, fn) => (listeners[type] = fn),
    fire: (type, event) => listeners[type](event),
    setAttribute() {},
    append() {},
    scrollIntoView() {},
  }
}

const SERVER = {
  claude: { configured: true, hint: 'aaaa' },
  github: { configured: true, hint: 'bbbb', apps: [] },
  jenkins: { configured: true, hint: 'cccc', url: 'https://jenkins.lan', user: 'outpost' },
  homeassistant: { configured: true, hint: 'dddd', url: 'http://ha.lan' },
  google: { configured: true, client: true, clientId: 'saved-id' },
  cloudflare: { configured: true, hint: 'eeee' },
  infisical: { configured: true, secret: true, url: 'http://infisical.lan', environment: 'prod', clientId: 'machine', keys: 3 },
}
const FORMS = ['claude', 'github', 'jenkins', 'homeassistant', 'monarch', 'google', 'cloudflare', 'infisical']

/** Settings as it opens, its forms wired, and every call to the server answered with `SERVER`. */
function opened(t) {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, integrations: SERVER, secrets: [], token: 'made', name: 'App' }))
  const nodes = new Map()
  const $ = (sel) => nodes.get(sel) || nodes.set(sel, node()).get(sel)
  const forms = FORMS.map((which) => {
    const group = $(`#g-${which}`)
    const form = group.querySelector('.int-form')
    form.dataset.which = which
    form.closest = () => group
    return form
  })
  let reread
  const v = {
    ...methods,
    ...appMethods,
    ...secretMethods,
    $,
    el: { querySelectorAll: () => forms },
    paintSecrets() {},
    paintHostKeyChoices() {},
    onToast() {},
    setSecrets(secrets) {
      secretMethods.setSecrets.call(this, secrets)
      reread?.()
    },
  }
  v._wireIntegrations()
  v._wireGithubApps()
  // A copy: a re-read of the statuses writes into what the page holds.
  v.setIntegrations(structuredClone(SERVER))
  const field = (which, name) => $(`#g-${which}`).querySelector('.int-form').elements[name]
  // Something typed and not saved, in every form but Monarch's, which keeps nothing.
  const TYPED = [
    ['claude', 'token'],
    ['github', 'token'],
    ['jenkins', 'token'],
    ['jenkins', 'url'],
    ['homeassistant', 'url'],
    ['google', 'clientId'],
    ['google', 'clientSecret'],
    ['cloudflare', 'token'],
    ['infisical', 'url'],
    ['infisical', 'clientSecret'],
  ]
  const type = () => TYPED.forEach(([which, name]) => (field(which, name).value = `typed ${which} ${name}`))
  const kept = () => TYPED.filter(([which, name]) => field(which, name).value === `typed ${which} ${name}`).map((f) => f.join('.'))
  const all = TYPED.map((f) => f.join('.'))
  /** Runs an action that saves to the store, and waits for the secrets to be read again. */
  const stored = async (act) => {
    const done = new Promise((resolve) => (reread = resolve))
    await act()
    await done
  }
  const form = (which) => $(`#g-${which}`).querySelector('.int-form')
  const press = (el, attr, data) => {
    const button = { dataset: data, closest: () => ({ dataset: { app: 'build' } }) }
    return el.fire('click', { target: { closest: (sel) => (sel.includes(attr) ? button : null) } })
  }
  return { v, $, field, form, press, type, kept, all, stored }
}

test('opening Settings fills every form and blanks every secret field', (t) => {
  const { v, field, type } = opened(t)
  type()
  v.setIntegrations(SERVER)
  assert.deepEqual(
    [field('jenkins', 'url').value, field('jenkins', 'user').value, field('homeassistant', 'url').value, field('google', 'clientId').value],
    ['https://jenkins.lan', 'outpost', 'http://ha.lan', 'saved-id']
  )
  for (const which of ['claude', 'github', 'jenkins', 'cloudflare']) assert.equal(field(which, 'token').value, '', which)
  assert.equal(field('google', 'clientSecret').value, '')
  assert.deepEqual(['url', 'environment', 'clientId', 'clientSecret'].map((f) => field('infisical', f).value), ['http://infisical.lan', 'prod', 'machine', ''])
  assert.equal(field('infisical', 'clientSecret').placeholder, 'Saved — paste a new one to replace it')
})

test('an environment saved that is not one of the three stays in the menu', (t) => {
  const { v, field } = opened(t)
  v.integrations = { infisical: { ...SERVER.infisical, environment: 'qa' } }
  v.fillIntegration('infisical')
  assert.equal(field('infisical', 'environment').value, 'qa')
  assert.match(field('infisical', 'environment').innerHTML, />Production<.*<option value="qa">qa</)
})

test('Infisical says what comes from it, and while it is down since when', () => {
  const v = view()
  const status = v.$('#g-infisical .int-status')
  const said = (it) => {
    v.paintHealth({ infisical: it })
    return [status.dataset.state, status.textContent]
  }
  const saved = { configured: true, secret: true, url: 'http://infisical.lan', keys: 3 }
  assert.deepEqual(said({ ...saved, ...health('connected') }), ['on', 'Connected — 3 keys come from here'])
  assert.deepEqual(said({ ...saved, keys: 0, ...health('unchecked') }), ['off', 'Saved, not checked yet — no key comes from here yet'])
  assert.deepEqual(said({ ...saved, keys: 1, ...health('failing') }), ['err', 'Infisical refuses this login — 1 key comes from here'])
  const down = (answeredAt) => ({ health: { status: 'failing', reason: 'Could not be reached', at: 1, down: true, answeredAt } })
  const [state, text] = said({ ...saved, ...down(Date.UTC(2026, 11, 22, 12, 30)) })
  assert.equal(state, 'err')
  assert.match(text, /^Infisical does not answer — it last answered .*22.*\. 3 keys come from here; the values last read go on being used$/)
  assert.equal(said({ ...saved, keys: 0, ...down(0) })[1], 'Infisical does not answer — it has not answered yet')
  assert.deepEqual(said({ configured: false, secret: false, url: 'http://infisical.lan' }), ['off', 'No client secret for this address — paste it and Save'])
  assert.deepEqual(said({ configured: false, secret: false, url: '' }), ['off', 'Not set up'])
})

test('Infisical’s Save sends its four fields, and Test names the projects', async (t) => {
  const { form, field, press, stored } = opened(t)
  const sent = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    sent.push([url, init?.method || 'GET', init?.body && JSON.parse(init.body)])
    return Response.json({ ok: true, integrations: SERVER, secrets: [], projects: ['outpost', 'shared'] })
  })
  field('infisical', 'clientSecret').value = 'typed'
  await stored(() => form('infisical').fire('submit', { preventDefault() {} }))
  assert.deepEqual(sent[0], ['/api/integrations', 'PUT', { which: 'infisical', url: 'http://infisical.lan', environment: 'prod', clientId: 'machine', clientSecret: 'typed' }])
  assert.equal(field('infisical', 'clientSecret').value, '')
  const say = form('infisical').querySelector('.int-say')
  assert.equal(say.textContent, 'Infisical saved')
  await press(form('infisical'), 'data-int', { int: 'test' })
  assert.equal(say.textContent, 'Infisical answers. This login can read: outpost, shared')
  assert.equal(say.dataset.state, 'on')
})

test('a re-read draws Infisical’s keys and login as they are now, writing no field', async (t) => {
  const { v, $, form, type, kept, all } = opened(t)
  type()
  let infisical
  t.mock.method(globalThis, 'fetch', async () => Response.json({ integrations: { ...SERVER, infisical } }))
  const status = $('#g-infisical .int-status')
  const placeholder = () => form('infisical').elements.clientSecret.placeholder
  const remove = () => form('infisical').querySelector('[data-int=clear]')

  // A key removed under Keys and tokens.
  infisical = { ...SERVER.infisical, keys: 1, ...health('connected') }
  await v.refreshHealth()
  assert.equal(status.textContent, 'Connected — 1 key comes from here')
  assert.equal(remove().hidden, false)

  // The login removed there: the address is still in the settings.
  infisical = { ...SERVER.infisical, keys: 0, secret: false, configured: false, ...health('unconfigured') }
  await v.refreshHealth()
  assert.equal(status.textContent, 'No client secret for this address — paste it and Save')
  assert.equal(placeholder(), 'Paste the client secret')
  assert.equal(remove().hidden, false)
  assert.deepEqual(kept(), all)

  // Removed whole elsewhere: nothing left to Remove.
  infisical = { ...infisical, url: '' }
  await v.refreshHealth()
  assert.equal(status.textContent, 'Not set up')
  assert.equal(remove().hidden, true)
  assert.deepEqual(kept(), all)
})

test('reading the statuses again redraws them without refilling a form, and drops an overtaken read', async (t) => {
  const { v, $, type, kept, all } = opened(t)
  let answer
  t.mock.method(globalThis, 'fetch', () => new Promise((resolve) => (answer = (i) => resolve(Response.json({ integrations: i })))))
  const github = (status) => ({ ...SERVER, github: { ...SERVER.github, ...health(status) } })
  const dot = $('.set-int .set-link[data-integration="github"] .int-dot')
  v.setIntegrations = () => assert.fail('that refills every form')
  type()
  let read = v.refreshHealth()
  answer(github('failing'))
  await read
  assert.equal(dot.dataset.health, 'failing')
  // Kept, so a later repaint from what the page holds does not put the old dot back.
  assert.equal(v.integrations.github.health.status, 'failing')

  read = v.refreshHealth()
  const late = answer
  const second = v.refreshHealth()
  answer(github('connected'))
  await second
  late(github('unchecked'))
  await read
  assert.equal(dot.dataset.health, 'connected')
  assert.deepEqual(kept(), all)
})

test('a Save fills its own form and keeps what is typed in the others', async (t) => {
  const { field, form, type, kept, all, stored } = opened(t)
  type()
  await stored(() => form('jenkins').fire('submit', { preventDefault() {} }))
  assert.equal(field('cloudflare', 'token').value, 'typed cloudflare token')
  assert.equal(field('jenkins', 'token').value, '')
  assert.equal(field('jenkins', 'url').value, 'https://jenkins.lan')
  assert.deepEqual(kept(), all.filter((f) => !f.startsWith('jenkins.')))
})

test('a Remove fills its own form and keeps what is typed in the others', async (t) => {
  const { field, form, press, type, kept, all, stored } = opened(t)
  type()
  await stored(() => press(form('cloudflare'), 'data-int', { int: 'clear' }))
  assert.equal(field('cloudflare', 'token').value, '')
  assert.deepEqual(kept(), all.filter((f) => f !== 'cloudflare.token'))
})

test('a secret saved elsewhere on the page refills no integration form', (t) => {
  const { v, type, kept, all } = opened(t)
  type()
  v.setSecrets([])
  assert.deepEqual(kept(), all)
})

test('the Workspace box, the notify token and the GitHub apps clear nothing typed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { v, $, field, form, press, type, kept, all } = opened(t)
  type()

  field('google', 'workspace').checked = true
  await field('google', 'workspace').fire('change')
  assert.deepEqual(kept(), all, 'Workspace box')
  assert.equal(field('google', 'workspace').checked, true)

  const notify = $('#g-jenkins .notify')
  for (const act of ['generate', 'clear']) {
    await press(notify, 'data-notify', { notify: act })
    assert.deepEqual(kept(), all, `notify ${act}`)
  }

  // Remove takes a second press.
  const apps = $('#g-github .app-rows')
  v.githubApps = []
  await press(apps, 'data-app-act', { appAct: 'remove' })
  await press(apps, 'data-app-act', { appAct: 'remove' })
  assert.match($('#g-github .apps-say').textContent, /^App removed/)
  await v.finishGithubApp({})
  assert.match($('#g-github .apps-say').textContent, /^App is made/)
  assert.deepEqual(kept(), all, 'GitHub apps')

  // Nor does a sign-in, which saves a token but is no Save of the form's fields.
  await press(form('google'), 'data-signin', { signin: 'finish' })
  assert.deepEqual(kept(), all, 'Connect')
})

// ── the Provider choice ───────────────────────────────────────────────────────────────

const NONE = { ...SERVER, infisical: { configured: false, secret: false, url: '', environment: 'prod', clientId: '', keys: 0 } }
const REF = { provider: 'infisical', project: 'p1', environment: 'prod', path: '/', key: 'GITHUB_TOKEN' }
const REFFED = { ...SERVER, github: { ...SERVER.github, hint: 'outpost › GITHUB_TOKEN', ref: REF } }
const PICKS = ['github', 'jenkins', 'homeassistant', 'google', 'cloudflare']

/** `opened`, its server answering the provider's lists, and every PUT kept. */
function choosing(t, view) {
  const page = opened(t)
  const sent = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init?.method === 'PUT') sent.push(JSON.parse(init.body))
    if (url.includes('project=')) return Response.json({ ok: true, keys: [{ path: '/', key: 'GITHUB_TOKEN' }, { path: '/ci', key: 'OTHER' }] })
    if (url.startsWith('/api/providers/')) return Response.json({ ok: true, projects: [{ id: 'p1', name: 'outpost' }] })
    return Response.json({ ok: true, integrations: view, secrets: [] })
  })
  const box = (which) => page.form(which).querySelector('.provider-choice')
  const row = (which) => page.form(which).querySelector('.secret-row')
  page.v.setIntegrations(structuredClone(view))
  const status = (which) => page.$(`#g-${which}`).querySelector('.int-status').textContent
  const press = (which, provider) => box(which).fire('click', { target: { closest: () => ({ dataset: { provider } }) } })
  const menu = (which, pick, value) => box(which).fire('change', { target: { dataset: { pick }, value } })
  const submit = (which) => page.form(which).fire('submit', { preventDefault() {} })
  const settled = () => new Promise((r) => setTimeout(r, 10))
  return { ...page, sent, box, row, status, press, menu, submit, settled }
}

test('each pasted secret’s box has a place for the choice over it, and Claude’s has none', () => {
  const all = integrations + providersHtml
  const inside = (id) => all.split(`id="g-${id}"`)[1].split('</section>')[0]
  for (const id of PICKS) assert.match(inside(id), /<div class="provider-choice"><\/div>\s*<div class="row secret-row">/, id)
  for (const id of ['claude', 'monarch', 'infisical']) assert.doesNotMatch(inside(id), /provider-choice/, id)
})

test('with no provider set up no choice is drawn, and the page reads as it did', (t) => {
  const { v, box, row, status } = choosing(t, NONE)
  assert.deepEqual(Object.keys(v.choices).sort(), [...PICKS].sort())
  for (const which of PICKS) assert.deepEqual([box(which).innerHTML, row(which).hidden], ['', false], which)
  assert.equal(status('github'), 'Token saved — ending bbbb')
})

test('a provider set up is offered beside Enter, which is today’s box', (t) => {
  const { box, row, status } = choosing(t, SERVER)
  assert.match(box('github').innerHTML, />Provider<.*aria-checked="true" data-provider="">Enter<.*aria-checked="false" data-provider="infisical">Infisical</)
  assert.doesNotMatch(box('github').innerHTML, /<select|replaces/)
  assert.equal(row('github').hidden, false)
  assert.equal(status('github'), 'Token entered — ending bbbb')
})

test('a key read from a provider shows its menus, and Enter says it will replace it', async (t) => {
  const { box, row, status, press, settled } = choosing(t, REFFED)
  await settled()
  assert.equal(status('github'), 'Infisical — outpost › GITHUB_TOKEN')
  assert.equal(row('github').hidden, true)
  const html = box('github').innerHTML
  assert.match(html, /<option value="p1" selected>outpost</)
  assert.match(html, /selected>GITHUB_TOKEN</)
  assert.match(html, />\/ci\/OTHER</)
  assert.match(html, /used here within a minute/)
  press('github', '')
  assert.equal(row('github').hidden, false)
  assert.match(box('github').innerHTML, /replaces the key read from Infisical \(outpost › GITHUB_TOKEN\)/)
})

test('a Save sends the key picked, nothing for the one saved already, or what is typed', async (t) => {
  const { field, sent, press, menu, submit, settled, stored } = choosing(t, REFFED)
  await settled()
  await stored(() => submit('github'))
  assert.deepEqual(sent.at(-1), { which: 'github' })
  await settled()
  menu('github', 'key', JSON.stringify(['/ci', 'OTHER']))
  await stored(() => submit('github'))
  assert.deepEqual(sent.at(-1), { which: 'github', ref: { provider: 'infisical', project: 'p1', path: '/ci', key: 'OTHER' } })
  press('github', '')
  field('github', 'token').value = 'typed'
  await stored(() => submit('github'))
  assert.deepEqual(sent.at(-1), { which: 'github', token: 'typed' })
})

test('a provider chosen with no key picked sends nothing', async (t) => {
  const { form, sent, press, submit, settled } = choosing(t, SERVER)
  press('cloudflare', 'infisical')
  await settled()
  await submit('cloudflare')
  assert.equal(sent.length, 0)
  assert.equal(form('cloudflare').querySelector('.int-say').textContent, 'Choose a project and a key')
})

test('a key removed under Keys and tokens is not taken as saved still', async (t) => {
  const google = { ...SERVER.google, secretRef: REF, secretHint: 'outpost › GITHUB_TOKEN' }
  const view = { ...REFFED, google }
  const { v, sent, status, box, row, press, menu, submit, settled, stored } = choosing(t, view)
  await settled()
  // As the server answers once `github` and Google's secret are gone.
  const { ref, ...github } = view.github
  const { secretRef, secretHint, ...bare } = view.google
  const fresh = { ...view, github: { ...github, configured: false, hint: '' }, google: { ...bare, client: false } }
  const answering = t.mock.method(globalThis, 'fetch', async () => Response.json({ integrations: fresh }))
  await v.refreshHealth()
  answering.mock.restore()
  assert.equal(status('github'), 'No token yet')
  for (const which of ['github', 'google']) {
    assert.equal(row(which).hidden, false, which)
    assert.doesNotMatch(box(which).innerHTML, /<select|replaces/, which)
  }
  // The same key picked again is a key to save.
  press('github', 'infisical')
  await settled()
  menu('github', 'key', JSON.stringify(['/', 'GITHUB_TOKEN']))
  await stored(() => submit('github'))
  assert.deepEqual(sent.at(-1), { which: 'github', ref: { provider: 'infisical', project: 'p1', path: '/', key: 'GITHUB_TOKEN' } })
})

test('a key picked and not saved stays on screen when the saved one is removed', async (t) => {
  const { v, sent, row, menu, submit, settled, stored } = choosing(t, REFFED)
  await settled()
  menu('github', 'key', JSON.stringify(['/ci', 'OTHER']))
  const { ref, ...github } = REFFED.github
  const answering = t.mock.method(globalThis, 'fetch', async () => Response.json({ integrations: { ...REFFED, github } }))
  await v.refreshHealth()
  answering.mock.restore()
  assert.equal(row('github').hidden, true)
  await stored(() => submit('github'))
  assert.deepEqual(sent.at(-1).ref, { provider: 'infisical', project: 'p1', path: '/ci', key: 'OTHER' })
})

test('Keys and tokens names each entry’s provider, once there is one', () => {
  const list = {}
  const secrets = [
    { name: 'github', kind: 'token', hint: 'outpost › GITHUB_TOKEN', ref: REF },
    { name: 'jenkins', kind: 'token', hint: '…9f2c' },
    { name: 'jenkins-notify', kind: 'token', hint: '…1234' },
    { name: 'trigger-deploy', kind: 'token', hint: '…5678' },
    { name: 'ntfy-token', kind: 'token', hint: 'an ntfy access token' },
    { name: 'google-oauth', kind: 'token', hint: 'signed in through Google' },
    { name: 'monarch-oauth', kind: 'token', hint: 'signed in through Monarch' },
  ]
  const lines = (integrations) => {
    secretMethods.paintSecrets.call({ secrets, integrations, $: () => list })
    return [...list.innerHTML.matchAll(/<small>(.*?)<\/small>/g)].map((m) => m[1])
  }
  const signIns = ['token · signed in through Google', 'token · signed in through Monarch']
  assert.deepEqual(lines(SERVER), ['Infisical — outpost › GITHUB_TOKEN', 'Entered — ending …9f2c', 'token · …1234', 'token · …5678', 'Entered — an ntfy access token', ...signIns])
  assert.deepEqual(lines(NONE).slice(1), ['token · …9f2c', 'token · …1234', 'token · …5678', 'token · an ntfy access token', ...signIns])
})

test('one project’s failure is not shown under another’s keys', async (t) => {
  const { box, press, menu, settled } = choosing(t, SERVER)
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.includes('project=p1')) return Response.json({ ok: false, error: 'Infisical has no such folder' }, { status: 400 })
    if (url.includes('project=')) return Response.json({ ok: true, keys: [{ path: '/', key: 'OTHER' }] })
    return Response.json({ ok: true, projects: [{ id: 'p1', name: 'first' }, { id: 'p2', name: 'second' }] })
  })
  press('github', 'infisical')
  await settled()
  assert.match(box('github').innerHTML, /data-state="err">Infisical has no such folder</)
  menu('github', 'project', 'p2')
  assert.doesNotMatch(box('github').innerHTML, /data-state="err"/)
  assert.match(box('github').innerHTML, />Loading…</)
  await settled()
  assert.doesNotMatch(box('github').innerHTML, /data-state="err"/)
  assert.match(box('github').innerHTML, />OTHER</)
})

test('a Save that picked no other key leaves it in the environment it was picked from', async (t) => {
  const moved = { ...REFFED, infisical: { ...SERVER.infisical, environment: 'staging' } }
  const { box, sent, press, menu, submit, settled, stored } = choosing(t, moved)
  await settled()
  assert.match(box('github').innerHTML, /read from prod, and a Save keeps it there\. Another key picked here is read from staging\./)
  await stored(() => submit('github'))
  assert.deepEqual(sent.at(-1), { which: 'github' })
  press('github', 'infisical')
  await settled()
  await stored(() => submit('github'))
  assert.deepEqual(sent.at(-1), { which: 'github' })
  await settled()
  menu('github', 'key', JSON.stringify(['/ci', 'OTHER']))
  await stored(() => submit('github'))
  assert.deepEqual(sent.at(-1).ref, { provider: 'infisical', project: 'p1', path: '/ci', key: 'OTHER' })
})

// ── the form behind Change, and the links that open a service filled in ──────────────

test('what is saved folds its form to a line until Change, and Cancel puts the form back', async (t) => {
  const { v, field, form, press } = opened(t)
  const edit = () => form('jenkins').querySelector('.int-edit')
  assert.equal(edit().hidden, true)
  assert.equal(form('jenkins').querySelector('[data-int=test]').hidden, false)
  await press(form('jenkins'), 'data-int', { int: 'edit' })
  assert.deepEqual([edit().hidden, edit().dataset.brief], [false, 'true'])
  await press(form('jenkins'), 'data-int', { int: 'steps' })
  assert.deepEqual([edit().hidden, edit().dataset.brief], [false, 'false'])
  field('jenkins', 'url').value = 'typed'
  // A re-read of the statuses neither shuts it nor writes in it.
  v.drawIntegrations(structuredClone(SERVER))
  assert.deepEqual([edit().hidden, field('jenkins', 'url').value], [false, 'typed'])
  await press(form('jenkins'), 'data-int', { int: 'cancel' })
  assert.deepEqual([edit().hidden, field('jenkins', 'url').value], [true, 'https://jenkins.lan'])
})

test('with nothing saved the form is open with its steps, and only Claude can be tested', (t) => {
  const { v, form } = opened(t)
  v.setIntegrations({})
  for (const which of FORMS) {
    assert.equal(form(which).querySelector('[data-int=test]').hidden, which !== 'claude', which)
    if (which === 'monarch') continue
    const edit = form(which).querySelector('.int-edit')
    assert.deepEqual([edit.hidden, edit.dataset.brief], [false, 'false'], which)
    assert.equal(form(which).querySelector('[data-int=edit]').hidden, true, which)
  }
  // Google's sign-in goes through the client, so it waits for one.
  assert.equal(form('google').querySelector('[data-signin=start]').disabled, true)
})

test('the first Save is tested at once, a later one is not', async (t) => {
  const { v, form, stored } = opened(t)
  const asked = []
  t.mock.method(globalThis, 'fetch', async (url) => {
    asked.push(url)
    return Response.json({ ok: true, login: 'me', integrations: SERVER, secrets: [] })
  })
  const save = async () => {
    asked.length = 0
    await stored(() => form('github').fire('submit', { preventDefault() {} }))
    return asked.filter((u) => u === '/api/integrations/test').length
  }
  assert.equal(await save(), 0)
  v.setIntegrations({ ...SERVER, github: { configured: false } })
  assert.equal(await save(), 1)
  assert.match(form('github').querySelector('.int-say').textContent, /^Connected — logged in as me/)
  assert.equal(form('github').querySelector('.int-edit').hidden, true)
})

test('GitHub and Cloudflare open with the token’s form filled in', () => {
  const github = new URL(GITHUB_TOKEN_URL)
  assert.equal(github.origin + github.pathname, 'https://github.com/settings/personal-access-tokens/new')
  assert.deepEqual(Object.fromEntries(github.searchParams), {
    name: 'Outpost',
    description: 'Outpost: chats read, push and open pull requests',
    expires_in: '366',
    contents: 'write',
    pull_requests: 'write',
    statuses: 'write',
    issues: 'write',
    actions: 'read',
  })
  const cloudflare = new URL(CLOUDFLARE_TOKEN_URL).searchParams
  assert.deepEqual(JSON.parse(cloudflare.get('permissionGroupKeys')).map((p) => `${p.key}:${p.type}`), ['account_settings:read', 'argotunnel:edit', 'zone:read', 'dns:edit'])
  assert.deepEqual([cloudflare.get('accountId'), cloudflare.get('zoneId'), cloudflare.get('name')], ['*', 'all', 'Outpost'])
})

test('a link into the person’s own server follows the address typed, and only an http one', () => {
  assert.equal(ownLink(' https://jenkins.lan/ ', '/manage/configureSecurity/'), 'https://jenkins.lan/manage/configureSecurity/')
  assert.equal(ownLink('http://box:8080/jenkins', '/user/{user}/security/', 'out post'), 'http://box:8080/jenkins/user/out%20post/security/')
  assert.equal(ownLink('http://box', '/user/{user}/security/'), 'http://box/user/outpost/security/')
  for (const bad of ['', 'jenkins.lan', 'javascript:alert(1)', 'https://']) assert.equal(ownLink(bad, '/x'), '', bad)
})
