/**
 * The settings view: a menu of pages on the left and the chosen page beside it. Each group is
 * a file under `settings/` that brings its section of the markup and its methods; this file
 * decides which page each group is on, wires them once, and reads their state when the view
 * opens.
 *
 * It used to be one long scroll of cards, eleven of them, centred in the pane with the space
 * beside them empty — a page that did not look like the rest of Outpost. The menu fills that
 * space, a page is sections divided by a hairline rather than cards, and General is what
 * opens. On a phone there is no room for the menu beside anything, so Settings opens on the
 * list of pages and a page is a screen of its own, with Back to the list (ui-settings.md).
 * Integrations has a list of its own, which takes the menu's place and shows one at a time.
 *
 * Everything but appearance lives on the server and is fetched, saved and tested over the API.
 */
import { fetchContextLimits, fetchEnvironments, fetchGitIdentity, fetchIntegrations, fetchPlanLimits, fetchPushDefault, fetchSecrets } from '../api.js'
import { ICON, isPhone } from './shell.js'
import * as appearance from './settings/appearance.js'
import * as catalogue from './settings/catalogue.js'
import * as secrets from './settings/secrets.js'
import * as environments from './settings/environments.js'
import * as integrations from './settings/integrations.js'
import * as aging from './settings/aging.js'
import * as workspaces from './settings/workspaces.js'
import * as setup from './settings/setup.js'
import * as notify from './settings/notify.js'
import * as account from './settings/account.js'
import * as about from './settings/about.js'
import * as context from './settings/context.js'
import * as planLimits from './settings/plan-limits.js'
import * as containers from './settings/containers.js'
import * as memory from './settings/memory.js'
import * as githubApps from './settings/github-apps.js'
import { LOGO } from './settings/logos.js'

// main.js applies the cached look on boot, before there is a view, and the roster's on each
// push; it imports all three from here.
export { applyRosterAppearance, applyTheme, readTheme } from './settings/appearance.js'

const { INTEGRATIONS } = integrations

/**
 * The pages, in menu order, and the groups each holds, in page order. The first is the one a
 * wide screen opens on. A page with one group draws no heading for it: the page's title says
 * it already.
 */
const PAGES = [
  { id: 'general', title: 'General', groups: [appearance, context, planLimits, notify, account, setup, containers, about] },
  // The profile every chat starts with and the topics chats load (integrations.md).
  { id: 'memory', title: 'Memory', groups: [memory] },
  { id: 'repos', title: 'Repos', groups: [catalogue] },
  { id: 'integrations', title: 'Integrations', groups: [integrations, environments, { html: integrations.providersHtml }] },
  { id: 'keys', title: 'Keys and tokens', groups: [secrets] },
  { id: 'workspaces', title: 'Workspaces', groups: [workspaces] },
  { id: 'storage', title: 'Storage', groups: [aging] },
  // The host's shell, drawn into the slot by main.js while this page shows (terminal.js).
  { id: 'terminal', title: 'Terminal', groups: [{ html: '<div class="term-slot"></div>' }] },
]

/**
 * The level a page opens on (`data-set`): `menu`, `list` or `page`. Only a phone stops at
 * Integrations' list; a wide screen has the first one open beside it.
 */
export const openedLevel = (page, phone) => (phone && page === 'integrations' ? 'list' : 'page')

/** Where Back goes: one level up on a phone, and out to the chats from the menu or a wide screen. */
export function backLevel(level, page, phone) {
  if (!phone || level === 'menu') return 'chats'
  return level === 'page' && page === 'integrations' ? 'list' : 'menu'
}

/** The header's words: on a phone, the name of the screen below. */
export function headTitle(level, page, integration, phone) {
  if (!phone || level === 'menu') return 'Settings'
  if (level === 'page' && page === 'integrations') return INTEGRATIONS.find((i) => i.id === integration).name
  return PAGES.find((p) => p.id === page).title
}

export class SettingsView {
  /**
   * `onBack()` returns to the chats; `onLogout()` ends this browser's session;
   * `ensureModels()` fetches the model list for the New chat dialog the first time the page
   * needs it. `onTerminal(slot)` says the Terminal page opened, with the element to draw it
   * in, and `onTerminal(null)` that it was left: a host shell lives only while its page shows.
   */
  constructor(el, { onToast, onBack, onLogout, ensureModels, onCatalogue, onRestore, onTerminal }) {
    this.onTerminal = onTerminal || (() => {})
    this.el = el
    this.onToast = onToast
    this.onRestore = onRestore || (() => {})
    this.onCatalogue = onCatalogue || (() => {})
    this.catalogue = []
    this.editing = ''
    this.onBack = onBack
    this.onLogout = onLogout
    this.ensureModels = ensureModels
    this.account = { passwordAuth: false, user: '' }
    this.about = { launcher: '', harnesses: [] }
    this.page = PAGES[0].id
    this.integration = INTEGRATIONS[0].id
    this.el.innerHTML = `
      <header class="view-head">
        <button class="btn icon back" data-act="back" aria-label="Back">${ICON.back}</button>
        <h1>Settings</h1>
      </header>
      <div class="set-body">
        <nav class="set-nav set-menu" aria-label="Settings">${PAGES.map(
          (p) => `<button type="button" class="set-link" data-page="${p.id}">${p.title}${p.id === 'workspaces' ? '<span class="ws-badge" hidden></span>' : ''}<span class="chev" aria-hidden="true">›</span></button>`
        ).join('')}</nav>
        <nav class="set-nav set-int" aria-label="Integrations">
          <button type="button" class="btn ghost set-up">‹ All settings</button>${INTEGRATIONS.map(
            (i, n) => `${i.provider && !INTEGRATIONS[n - 1]?.provider ? '<h3 class="set-head">Providers</h3>' : ''}<button type="button" class="set-link" data-integration="${i.id}">${LOGO[i.id]}${i.name}${integrations.HEALTH_DOT}<span class="chev" aria-hidden="true">›</span></button>`
          ).join('')}</nav>
        <div class="set-pages">${PAGES.map(
          (p) => `<div class="set-page" data-page="${p.id}" hidden><h2 class="set-title">${p.title}</h2>${p.groups.map((g) => g.html).join('')}</div>`
        ).join('')}</div>
      </div>`
    this.$ = (sel) => this.el.querySelector(sel)
    this._wire()
    this.paintTheme()
  }

  _wire() {
    this.$('[data-act=back]').addEventListener('click', () => this.back())
    // Every "Integrations › <name>" link on any page (`linkIntegrations`), drawn now or later.
    this.el.addEventListener('click', (e) => {
      const link = e.target.closest('[data-open-integration]')
      if (link) this.openIntegration(link.dataset.openIntegration)
    })
    this.$('.set-menu').addEventListener('click', (e) => {
      const b = e.target.closest('[data-page]')
      if (b) this.openPage(b.dataset.page)
    })
    this.$('.set-int').addEventListener('click', (e) => {
      const b = e.target.closest('[data-integration]')
      if (b) return this.openIntegration(b.dataset.integration)
      if (!e.target.closest('.set-up')) return
      if (isPhone()) this.showMenu()
      else this.openPage(PAGES[0].id)
    })
    this._wireAppearance()
    this._wireContextLimits()
    this._wirePlanLimits()
    this._wireAccount()
    this._wireNotify()
    this._wireCatalogue()
    this._wireSecrets()
    this._wireEnvironments()
    this._wireSetup()
    this._wireAging()
    this._wireWorkspaceDecisions()
    this._wireIntegrations()
    this._wireGithubApps()
    this._wireContainers()
    this._wireAbout()
    this._wireMemory()
  }

  /**
   * Show one page. On a phone that is a screen of its own, titled with the page's name.
   * Integrations' is its list, with `integration` (else the first) open underneath, so a screen
   * that widens has a section to draw beside it.
   */
  openPage(id, integration) {
    const page = PAGES.find((p) => p.id === id) || PAGES[0]
    if (this.page === 'terminal' && page.id !== 'terminal') this.onTerminal(null)
    this.page = page.id
    this.el.dataset.page = page.id
    for (const el of this.el.querySelectorAll('.set-page')) el.hidden = el.dataset.page !== page.id
    for (const b of this.el.querySelectorAll('.set-menu .set-link')) {
      if (b.dataset.page === page.id) b.setAttribute('aria-current', 'page')
      else b.removeAttribute('aria-current')
    }
    if (page.id === 'integrations') {
      this._chooseIntegration(integration)
      this.refreshHealth()
    }
    if (page.id === 'general') this.refreshNotify?.()
    if (page.id === 'repos') this.refreshEnvSaved?.()
    this._setLevel(openedLevel(page.id, isPhone()))
    if (page.id === 'terminal') this.onTerminal(this.$('.term-slot'))
  }

  /** Open one integration, from anywhere in Settings: on a phone, its own screen and not the list. */
  openIntegration(id) {
    this.openPage('integrations', id)
    this._setLevel('page')
  }

  /**
   * Draw one integration's section and hide the others. Hidden, never removed: the page paints and
   * wires them all, and typed values, a sign-in under way and the notify token shown once have to
   * be there on the way back.
   */
  _chooseIntegration(id) {
    const chosen = INTEGRATIONS.find((i) => i.id === id) || INTEGRATIONS[0]
    this.integration = chosen.id
    for (const s of this.el.querySelectorAll('.set-page[data-page=integrations] > .group')) s.hidden = s.id !== chosen.section
    for (const b of this.el.querySelectorAll('.set-int .set-link')) {
      if (b.dataset.integration === chosen.id) b.setAttribute('aria-current', 'page')
      else b.removeAttribute('aria-current')
    }
    if (chosen.id === 'jenkins') this.loadJobLevels({ fresh: true })
  }

  /** Which of the menu, the list and the page a phone draws (`data-set`), and the header for it. */
  _setLevel(level) {
    this.el.dataset.set = level
    this.$('.view-head h1').textContent = headTitle(level, this.page, this.integration, isPhone())
    // Only once it is drawn: a hidden element takes no scrollTop, and comes back where the last page was left.
    if (level === 'page') this.$('.set-pages').scrollTop = 0
  }

  /** The list of pages, as the whole screen. Only a phone ever shows it alone. */
  showMenu() {
    if (this.page === 'terminal') this.onTerminal(null)
    this._setLevel('menu')
  }

  /** Back: one level up on a phone, otherwise out of Settings to the chats. */
  back() {
    const to = backLevel(this.el.dataset.set, this.page, isPhone())
    if (to === 'chats') this.onBack()
    else if (to === 'menu') this.showMenu()
    else this._setLevel(to)
  }

  /**
   * Called when the view opens. A wide screen opens on General, every time — Settings is
   * visited, not lived in, so the page last looked at is not remembered. A phone opens on the
   * list. Every group's state is read now, not at boot.
   */
  show() {
    this.el.hidden = false
    // A repo's page left open last time is not where Settings opens; the list is.
    this.$('.cat-form').hidden = true
    this.$('.cat-list').hidden = false
    this.$('.cat-lede').hidden = false
    this.$('.push-default').hidden = false
    // A notify token shown once is not still on screen the next time Settings opens.
    this.$('.notify-once').hidden = true
    this.$('.notify-value').textContent = ''
    // General is open underneath the phone's list too, so a screen that widens — a rotated
    // tablet, a dragged window — has a page to show beside the menu rather than an empty pane.
    this.openPage(PAGES[0].id)
    if (isPhone()) this.showMenu()
    this.ensureModels()
    fetchSecrets()
      .then((r) => this.setSecrets(r.secrets || []))
      .catch(() => {})
    fetchEnvironments()
      .then((r) => this.setEnvironments(r.environments || []))
      .catch(() => {})
    this.loadAging()
    this.loadWorkspaceDecisions()
    fetchContextLimits()
      .then((r) => this.setContextLimits(r.limits))
      .catch(() => {})
    fetchPlanLimits()
      .then((r) => this.setPlanLimits(r.limits))
      .catch(() => {})
    fetchIntegrations()
      .then((r) => this.setIntegrations(r.integrations || {}))
      .catch(() => {})
    fetchGitIdentity()
      .then((r) => this.setGitIdentity(r))
      .catch(() => {})
    fetchPushDefault()
      .then((r) => this.setPushDefault(r.push))
      .catch(() => {})
    this.loadContainers?.()
    this.loadMemory()
  }
}

// Each group brings its own methods; the view is one object, so they share `this` — the
// secrets list feeds the catalogue's and the hosts' dropdowns, so they are not separate views.
const GROUPS = { appearance, context, planLimits, catalogue, secrets, environments, integrations, aging, workspaces, setup, notify, account, about, containers, memory, githubApps }
// One object means one namespace, and `Object.assign` lets a later group's method replace an
// earlier one's without a word: Jenkins's `_wireNotify` was replaced by Discord's, so Generate
// was never wired and Discord's listeners went on twice. A clash is said on the console.
const owners = new Map()
for (const [group, m] of Object.entries(GROUPS)) {
  for (const name of Object.keys(m.methods || {})) {
    if (owners.has(name)) console.error(`[outpost] settings: ${group} and ${owners.get(name)} both define ${name}; ${group}'s wins and the other's never runs`)
    owners.set(name, group)
  }
}
Object.assign(SettingsView.prototype, ...Object.values(GROUPS).map((g) => g.methods))
