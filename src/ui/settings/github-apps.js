/**
 * Settings › Integrations › GitHub › Apps: Outpost's own GitHub Apps (server/github-apps.mjs),
 * one row each — made on GitHub by the owner's press, installed on the repos they choose,
 * given a new key, tested, removed. The part of the GitHub section under its token; `integrations.js` draws it.
 *
 * Creating one leaves the page: the manifest is posted to GitHub as a form, and GitHub sends
 * the browser back here with a code (`appReturn`, api.js), which `finishGithubApp` posts.
 */
import { finishGithubApp as finishApp, removeGithubApp, saveGithubAppKey, startGithubApp, testGithubApp } from '../../api.js'
import { escape } from './escape.js'

// Written out, not through `part`: integrations.js imports this file, so it cannot be imported back.
export const appsHtml = `
          <div class="int-part apps">
            <div class="int-what"><h4>Apps</h4><p class="why">Optional. Two GitHub Apps of your own, so a run that builds or reviews acts under the app’s name and not yours. Each is private to your account, holds only what its job needs and has no webhook. Chats go on using the token.</p></div>
            <div class="int-does">
              <div class="app-rows"></div>
              <div class="state apps-say" data-state="off"></div>
              <details class="howto">
                <summary>How to set them up</summary>
                <ol>
                  <li><b>Create on GitHub</b> opens GitHub with the app’s name and permissions filled in. Change the name there if it is taken — names are shared across all of GitHub — then press <b>Create GitHub App</b>. GitHub brings you back here.</li>
                  <li><b>Install or change repos</b>: your account, <b>Only select repositories</b>, tick the repos, <b>Install</b>.</li>
                  <li><b>Test</b> says which of Outpost’s repos it is installed on, and what it lacks.</li>
                </ol>
              </details>
            </div>
          </div>`

/** Where a key is pasted: the only way one reaches a machine that did not make the app. */
const keyBox = (a) =>
  `<p>Make a new private key on <a href="${escape(a.settingsUrl)}" target="_blank" rel="noopener">${escape(a.name)}’s page on GitHub</a> (Private keys), then paste the downloaded .pem file here.</p>` +
  `<textarea class="input mono" data-app-key rows="3" spellcheck="false" autocomplete="off" aria-label="Private key of ${escape(a.name)}" placeholder="-----BEGIN RSA PRIVATE KEY-----"></textarea>` +
  `<div class="row"><button class="btn sm${a.keyHere ? '' : ' primary'}" type="button" data-app-act="key">Save key</button></div>`

/** One app's row: what it is, what can be done with it, what it may do, and its last Test. */
export function appRow(a, test) {
  const about = !a.made
    ? `Not made · ${a.does}`
    : !a.keyHere
      ? 'Its private key is not on this machine'
      : `${a.botLogin}${a.owner ? ` · ${a.owner}’s account` : ''} · ${a.does}`
  const actions = !a.made
    ? `<button class="btn sm primary" type="button" data-app-act="create">Create on GitHub</button>`
    : (a.keyHere
        ? `<a class="btn sm" href="${escape(a.installUrl)}" target="_blank" rel="noopener">Install or change repos</a><button class="btn sm" type="button" data-app-act="test">Test</button>`
        : '')
  const remove = `<div class="row"><button class="btn sm ghost danger" type="button" data-app-act="remove">Remove</button></div>`
  const lines = typeof test === 'string' ? [{ ok: null, text: test }] : test || []
  return (
    `<div class="app-row" data-app="${escape(a.id)}">` +
    `<div class="int-saved"><span class="who"><b>${escape(a.name)}</b><small>${escape(about)}</small></span><span class="int-acts">${actions}</span></div>` +
    (a.made && !a.keyHere ? `<div class="howto app-key">${keyBox(a)}</div>` : '') +
    `<details class="howto may"><summary>${a.made ? 'Permissions, key and removal' : 'What it may do'}</summary>` +
    a.may.map((p) => `<p><b>${escape(p.name)}</b>, ${p.level === 'write' ? 'read and write' : 'read-only'}: ${escape(p.why)}</p>`).join('') +
    `<p><b>Metadata</b>, read-only: required, GitHub sets it</p>` +
    (a.made && a.keyHere ? `<details class="howto app-key"><summary>Replace its key</summary>${keyBox(a)}</details>` : '') +
    (a.made ? remove : '') +
    `</details>` +
    lines.map((l) => `<div class="state" data-state="${l.ok ? 'on' : l.ok === false ? 'err' : 'off'}">${escape(l.text)}</div>`).join('') +
    `</div>`
  )
}

/**
 * A form post, the only way GitHub takes a manifest. The page is left for GitHub's. The page is
 * served `no-referrer`, which sends this post as `Origin: null`; it names its origin instead,
 * which GitHub is told anyway by the manifest's redirect.
 */
function postToGithub({ action, manifest }) {
  const policy = document.createElement('meta')
  policy.name = 'referrer'
  policy.content = 'origin'
  document.head.append(policy)
  // Put back if the navigation does not happen; a page that left has no use for it.
  setTimeout(() => policy.remove(), 5000)
  const form = document.createElement('form')
  form.method = 'post'
  form.action = action
  const field = document.createElement('input')
  field.type = 'hidden'
  field.name = 'manifest'
  field.value = manifest
  form.append(field)
  document.body.append(form)
  form.submit()
  form.remove()
}

export const methods = {
  paintGithubApps(apps) {
    this.githubApps = apps
    this.appTests ||= {}
    const box = this.$('#g-github .app-rows')
    // A repaint (the store was read again) must not shut what somebody opened, or drop a pasted key.
    const of = (el) => el.closest('[data-app]').dataset.app
    const open = [...box.querySelectorAll('[data-app] details[open]')].map((d) => [of(d), d.classList.contains('app-key') ? 'app-key' : 'may'])
    const typed = [...box.querySelectorAll('textarea[data-app-key]')].map((t) => [of(t), t.value])
    box.innerHTML = apps.map((a) => appRow(a, this.appTests[a.id])).join('')
    for (const [id, part] of open) box.querySelector(`[data-app="${id}"] details.${part}`)?.setAttribute('open', '')
    for (const [id, value] of typed) {
      const field = box.querySelector(`[data-app="${id}"] textarea[data-app-key]`)
      if (field) field.value = value
    }
  },

  _sayGithubApps(text, kind = 'off') {
    const say = this.$('#g-github .apps-say')
    say.dataset.state = kind
    say.textContent = text
  },

  /** The browser is back from GitHub with the code for an app just made: trade it, and say what is next. */
  async finishGithubApp(back) {
    this._sayGithubApps('Finishing with GitHub…')
    this.$('#g-github .apps').scrollIntoView()
    try {
      const r = await finishApp(back)
      this.drawIntegrations(r.integrations)
      this._sayGithubApps(`${r.name} is made. Next: Install or change repos, then Test.`, 'on')
      this.onToast(`${r.name} is made`)
    } catch (err) {
      this._sayGithubApps(err.message || 'Could not finish', 'err')
    }
    this.$('#g-github .apps').scrollIntoView()
  },

  _wireGithubApps() {
    const box = this.$('#g-github .app-rows')
    let armed = ''
    box.addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-app-act]')
      if (!b) return
      const id = b.closest('[data-app]').dataset.app
      const act = b.dataset.appAct
      const repaint = () => this.paintGithubApps(this.githubApps)
      // Removing forgets a key GitHub will not give again: a second press.
      if (act === 'remove' && armed !== id) {
        armed = id
        b.textContent = 'Remove it? Its key is forgotten'
        setTimeout(() => {
          if (armed !== id) return
          armed = ''
          repaint()
        }, 6000)
        return
      }
      armed = ''
      b.disabled = true
      try {
        if (act === 'create') {
          this._sayGithubApps('Opening GitHub…')
          postToGithub(await startGithubApp(id))
        } else if (act === 'key') {
          const field = () => box.querySelector(`[data-app="${id}"] textarea[data-app-key]`)
          this._sayGithubApps('Asking GitHub whose key that is…')
          const r = await saveGithubAppKey(id, field().value)
          // Emptied and shut before the repaint, which would otherwise put both back.
          field().value = ''
          box.querySelector(`[data-app="${id}"] details.app-key`)?.removeAttribute('open')
          delete this.appTests[id]
          this.drawIntegrations(r.integrations)
          this._sayGithubApps(`The key of ${r.name} is saved. Test says whether it can act.`, 'on')
        } else if (act === 'test') {
          this.appTests[id] = 'Testing…'
          repaint()
          this.appTests[id] = (await testGithubApp(id)).lines
          repaint()
        } else {
          const r = await removeGithubApp(id)
          delete this.appTests[id]
          this.drawIntegrations(r.integrations)
          this._sayGithubApps(`${r.name} removed from this Outpost. The app itself still exists on GitHub: delete it there.`)
          if (r.deleteUrl) {
            const link = document.createElement('a')
            link.href = r.deleteUrl
            link.target = '_blank'
            link.rel = 'noopener'
            link.textContent = 'Open its page on GitHub'
            this.$('#g-github .apps-say').append(' ', link)
          }
        }
      } catch (err) {
        if (act === 'test') {
          this.appTests[id] = [{ ok: false, text: err.message || 'That did not work' }]
          repaint()
        } else this._sayGithubApps(err.message || 'That did not work', 'err')
      } finally {
        b.disabled = false
      }
    })
  },
}
