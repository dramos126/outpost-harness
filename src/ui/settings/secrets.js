/**
 * Settings → Secrets: the store's public view, and the three ways to put something in it.
 */
import { addSecret, removeSecret } from '../../api.js'
import { escape } from './escape.js'
import { INTEGRATIONS, providersSetUp } from './integrations.js'

const providerName = (id) => INTEGRATIONS.find((i) => i.id === id)?.name || id

const MADE = /^(jenkins-notify|monarch-oauth|google-oauth)$|^trigger-/

/**
 * What a token's line says of it. One a provider keeps names the provider, project and key. Once a
 * provider is set up a typed one says it was entered; with none, the list reads as it always did.
 * Nobody types what Outpost makes or renews itself (`MADE`): the Jenkins notify token, each call
 * trigger's (`trigger-<name>`) and the Monarch and Google sign-ins. A hint of words, as ntfy's is,
 * claims no ending.
 */
function tokenLine(s, providers) {
  if (s.ref) return `${escape(providerName(s.ref.provider))} — ${escape(s.hint)}`
  if (providers && !MADE.test(s.name)) return `Entered — ${s.hint.startsWith('…') ? 'ending ' : ''}${escape(s.hint)}`
  return `token · ${escape(s.hint)}`
}

export const html = `
        <section class="group" id="g-secrets">
          <h3>Secrets</h3>
          <p class="lede">Kept on this machine only and never shown again. An access key made here never leaves it: give its public half to a machine or to GitHub and Outpost can reach them. Lost with the machine, by design.</p>
          <div class="secrets"></div>
          <div class="row">
            <input class="input" name="secret-name" placeholder="a name, e.g. outpost-key" />
            <button class="btn" data-secret="generate">Make an access key</button>
            <button class="btn ghost" data-secret="token">Add a token</button>
            <button class="btn ghost" data-secret="key">Paste an existing key</button>
          </div>
          <textarea class="input mono" name="secret-value" rows="3" hidden placeholder=""></textarea>
          <div class="row" hidden data-secret-confirm><button class="btn primary" data-secret="save">Save</button><button class="btn ghost" data-secret="cancel">Cancel</button></div>
          <div class="row lock-confirm" hidden><label class="sub grow"><span>This changes a locked variable — your Outpost password to confirm</span><input class="input" name="lockPassword" type="password" autocomplete="current-password" /></label><button class="btn" data-secret="unlock">Confirm</button></div>
          <div class="state" data-state="off"></div>
        </section>`

export const methods = {
  setSecrets(secrets) {
    this.secrets = secrets
    this.paintSecrets()
    this.paintHostKeyChoices()
  },

  paintSecrets() {
    const el = this.$('.secrets')
    if (!(this.secrets || []).length) {
      el.innerHTML = `<div class="why">Nothing yet. Make an access key so this Outpost can reach your machines and GitHub.</div>`
      return
    }
    const providers = providersSetUp(this.integrations).length > 0
    el.innerHTML = this.secrets
      .map(
        (s) =>
          `<div class="secret">` +
          `<div class="row between"><span class="who"><b>${escape(s.name)}</b><small>${s.kind === 'app-key' ? 'GitHub App’s key · made by GitHub' : s.kind === 'provider-login' ? `Infisical’s login · ${escape(s.hint)}` : s.kind === 'ssh-key' ? `${s.generated ? 'access key · made here' : 'access key · pasted'} · ${escape(s.hint)}` : tokenLine(s, providers)}${s.fingerprint ? ` · ${escape(s.fingerprint)}` : ''}</small></span>` +
          `<span class="row">${s.publicKey ? `<button class="btn sm" data-secret="copy" data-name="${escape(s.name)}">Copy public key</button>` : ''}<button class="btn sm ghost danger" data-secret="remove" data-name="${escape(s.name)}">Remove</button></span></div>` +
          (s.publicKey ? `<pre class="pubkey">${escape(s.publicKey)}</pre>` : '') +
          `</div>`
      )
      .join('')
  },

  _wireSecrets() {
    const g = this.$('#g-secrets')
    const name = g.querySelector('input[name=secret-name]')
    const value = g.querySelector('textarea[name=secret-value]')
    const confirm = g.querySelector('[data-secret-confirm]')
    const state = g.querySelector('.state')
    const say = (text, kind = 'off') => {
      state.dataset.state = kind
      state.textContent = text
    }
    let mode = ''
    // A locked variable's secret is refused until the owner's password comes with it (setup.md):
    // the change is kept here, and Confirm sends the same one again.
    const lock = g.querySelector('.lock-confirm')
    const password = g.querySelector('input[name=lockPassword]')
    let pending = null
    const unlock = () => {
      pending = null
      lock.hidden = true
      password.value = ''
    }
    const change = async (send, given) => {
      try {
        await send(given)
        say('')
        unlock()
      } catch (err) {
        if (/locked variable/i.test(err.message || '')) {
          pending = send
          lock.hidden = false
          password.value = ''
          password.focus()
        }
        throw err
      }
    }
    password.addEventListener('keydown', (e) => e.key === 'Enter' && g.querySelector('[data-secret=unlock]').click())
    // `addToken` replaces an entry whole: typing over a key a provider keeps says so first.
    let warned = false
    const warnOver = () => {
      const over = mode === 'token' && (this.secrets || []).find((s) => s.ref && s.name === name.value)
      if (over) say(`Saving replaces the key ${over.name} reads from ${providerName(over.ref.provider)} (${over.hint}).`)
      else if (warned) say('')
      warned = Boolean(over)
    }
    name.addEventListener('input', warnOver)
    const hideValue = () => {
      mode = ''
      value.hidden = true
      value.value = ''
      confirm.hidden = true
    }
    // Makes or saves one secret, with the name and value as they were when it was asked for.
    const add = (action, as, text, done) => async (given) => {
      const res = await addSecret(action, as, text, given)
      this.setSecrets(res.secrets || [])
      this.paintAuthChoices(this.$('.cat-form select[name=auth]').value)
      name.value = ''
      done(res.secret.name)
    }
    g.addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-secret]')
      if (!b) return
      const act = b.dataset.secret
      try {
        if (act === 'generate') {
          b.disabled = true
          await change(add('generate', name.value, '', (made) => this.onToast(`Key ${made} generated — copy its public half where it needs to go`)))
        } else if (act === 'token' || act === 'key') {
          mode = act
          value.hidden = false
          value.placeholder = act === 'token' ? 'the token' : '-----BEGIN OPENSSH PRIVATE KEY-----'
          confirm.hidden = false
          value.focus()
          warnOver()
        } else if (act === 'cancel') {
          hideValue()
          unlock()
          say('')
        } else if (act === 'save') {
          b.disabled = true
          await change(add(mode, name.value, value.value, (saved) => {
            hideValue()
            this.onToast(`${saved} saved`)
          }))
        } else if (act === 'unlock') {
          if (!pending || !password.value) return
          b.disabled = true
          await change(pending, password.value)
        } else if (act === 'copy') {
          const s = this.secrets.find((x) => x.name === b.dataset.name)
          if (!s) return
          try {
            await navigator.clipboard.writeText(s.publicKey)
            this.onToast('Public key copied')
          } catch {
            say('Could not reach the clipboard — select the key below and copy it', 'err')
          }
        } else if (act === 'remove') {
          const gone = b.dataset.name
          await change(async (given) => {
            const res = await removeSecret(gone, given)
            this.setSecrets(res.secrets || [])
            this.paintAuthChoices(this.$('.cat-form select[name=auth]').value)
            this.onToast(`${gone} removed`)
          })
        }
      } catch (err) {
        say(err.message || 'That did not work', 'err')
      } finally {
        b.disabled = false
      }
    })
  },
}
