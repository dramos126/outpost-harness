// "Integrations › <name>" in Settings' own words is a link that opens it: what links, what stays
// plain, where the links are drawn, and that one click handler opens them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { linkIntegrations, methods as about } from '../src/ui/settings/about.js'
import { html as repoPage, methods as catalogue } from '../src/ui/settings/catalogue.js'
import { INTEGRATIONS } from '../src/ui/settings/integrations.js'
import { SettingsView } from '../src/ui/settings.js'

const link = (id, name) => `<button type="button" class="int-link" data-open-integration="${id}">Integrations › ${name}</button>`
const opened = (markup) => [...markup.matchAll(/data-open-integration="([a-z]+)"/g)].map((m) => m[1])

test('every integration’s name links to it', () => {
  for (const { id, name } of INTEGRATIONS) assert.equal(linkIntegrations(`Integrations › ${name}`), link(id, name))
})

test('a longer path opens the integration and keeps its tail as words', () => {
  assert.equal(linkIntegrations('Integrations › Jenkins › Build results'), `${link('jenkins', 'Jenkins')} › Build results`)
  assert.equal(linkIntegrations('Integrations › GitHub › Apps'), `${link('github', 'GitHub')} › Apps`)
})

test('an unknown name stays plain', () => {
  for (const text of ['Integrations › Jira', 'Integrations › Jenkinsfile', 'under Integrations', 'Settings › General']) {
    assert.equal(linkIntegrations(text), text)
  }
})

test('HTML in the text is escaped, around a link too', () => {
  assert.equal(
    linkIntegrations('<img src=x onerror="a()"> & Integrations › Hosts'),
    `&lt;img src=x onerror=&quot;a()&quot;&gt; &amp; ${link('hosts', 'Hosts')}`
  )
})

test('what this machine lacks links where it is entered, and not what is missing', () => {
  const drawn = about.missingHtml([{ what: '<b> Integrations › Claude', where: 'Integrations › Jenkins › Build results' }])
  assert.deepEqual(opened(drawn), ['jenkins'])
  assert.match(drawn, /<span>&lt;b&gt; Integrations › Claude<\/span>/)
})

test('a repo’s page links GitHub, Claude, Jenkins and Hosts', () => {
  assert.deepEqual(opened(repoPage).sort(), ['claude', 'github', 'hosts', 'jenkins'])
})

test('a repo’s "not set up" and "no hosts" lines link too', async () => {
  const els = {}
  const view = { $: (sel) => (els[sel] ||= { innerHTML: '', textContent: '' }), integrations: {}, environments: [] }
  for (const jenkinsJobs of [undefined, ['build']]) {
    await catalogue.paintJobs.call(view, { jenkinsJobs })
    assert.deepEqual(opened(els['.cat-jobs-say'].innerHTML), ['jenkins'])
  }
  catalogue.paintRepoHosts.call(view, [])
  assert.deepEqual(opened(els['.cat-hosts'].innerHTML), ['hosts'])
})

test('one click handler on the view opens whichever was pressed', () => {
  const heard = []
  const asked = []
  const view = Object.create(SettingsView.prototype)
  view.el = { addEventListener: (type, fn) => heard.push(fn) }
  view.$ = () => ({ addEventListener() {} })
  view.openIntegration = (id) => asked.push(id)
  for (const name of Object.getOwnPropertyNames(SettingsView.prototype)) {
    if (name !== '_wire' && name.startsWith('_wire')) view[name] = () => {}
  }
  view._wire()
  assert.equal(heard.length, 1)
  heard[0]({ target: { closest: () => ({ dataset: { openIntegration: 'jenkins' } }) } })
  heard[0]({ target: { closest: () => null } })
  assert.deepEqual(asked, ['jenkins'])
})
