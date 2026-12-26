/**
 * Settings → Notifications: the ntfy server, the Discord webhook, a test, and the restarts switch.
 *
 * The webhook and ntfy's access token are write-only — the page is told "configured, ending
 * …abc123" or "with a token", never either value (resilience.md) — and the switch moves when the
 * server says it moved, never on the click, because a toggle that slid across on its own would
 * report a preference the supervisor has never heard of. With a provider set up, either may be
 * picked from it instead (provider.js), and then the page says where it is read from.
 */
import { fetchNotify, fetchSecrets, saveNotify, testNotify } from '../../api.js'
import { INTEGRATIONS, providersSetUp } from './integrations.js'
import { providerChoice } from './provider.js'

export const html = `
        <section class="group halves" id="g-notify">
          <h3>Notifications</h3>
          <p class="lede">A stalled session matters most when you are not looking at this page. Outpost can tell you through an ntfy server, which sends to the ntfy app on your phone, or through a Discord webhook. With both, Discord is the backup: it gets a message only when ntfy did not take it.</p>
          <div class="int-sub">
            <h4>ntfy</h4>
            <div class="state" data-of="ntfy" data-state="loading">Checking…</div>
            <form class="int-form" data-form="ntfy">
              <div class="row"><label class="sub grow"><span>Server address</span><input class="input mono" name="server" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://ntfy.example.com" /></label></div>
              <div class="row"><label class="sub grow"><span>Topic</span><input class="input mono" name="topic" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="outpost" /></label></div>
              <div class="provider-choice"></div>
              <div class="row secret-row"><label class="sub grow"><span>Access token</span><input class="input mono" name="token" type="password" autocomplete="off" spellcheck="false" /></label></div>
              <div class="row">
                <button class="btn primary" type="submit">Save</button>
                <button class="btn ghost" type="button" data-notify="untoken" hidden>Remove the token</button>
                <button class="btn ghost" type="button" data-notify="clear-ntfy" hidden>Clear</button>
              </div>
            </form>
          </div>
          <div class="int-sub">
            <h4>Discord</h4>
            <div class="state" data-of="discord" data-state="loading">Checking…</div>
            <div class="provider-choice" data-of-choice="discord"></div>
            <input class="hook" type="password" autocomplete="off" spellcheck="false" aria-label="Discord webhook" placeholder="https://discord.com/api/webhooks/…" />
            <div class="row">
              <button class="btn primary" data-notify="save">Save</button>
              <button class="btn ghost" data-notify="clear">Clear</button>
            </div>
          </div>
          <div class="int-sub">
            <div class="row"><button class="btn" data-notify="test">Send a test</button></div>
            <div class="state" data-of="test" data-state="off" role="status"></div>
          </div>
          <label class="switch-row">
            <span><b>Tell me about restarts</b><small>A message each time Outpost sends a stalled session on again.</small></span>
            <button class="toggle" role="switch" aria-checked="false" data-notify="restarts"></button>
          </label>
        </section>`

export const methods = {
  /** Each *Provider* choice, with the providers set up now; what was pressed and picked stays. */
  _paintNotifyChoices() {
    const providers = providersSetUp(this.integrations)
    for (const [of, choice] of Object.entries(this.notifyChoices || {})) choice.draw({ providers, saved: this.notifySaved[of] })
  },

  _wireNotify() {
    const g = this.$('#g-notify')
    const input = g.querySelector('.hook')
    const form = g.querySelector('[data-form=ntfy]')
    const opt = g.querySelector('[data-notify=restarts]')
    const say = (of, kind, text) => {
      const el = g.querySelector(`.state[data-of=${of}]`)
      el.dataset.state = kind
      el.textContent = text
    }

    // The *Provider* choice over ntfy's token and over the webhook (provider.js), and what is saved
    // of each, for the choices to be drawn again when a provider is set up or removed.
    this.notifyChoices = {
      ntfy: providerChoice(form.querySelector('.provider-choice'), form.querySelector('.secret-row')),
      discord: providerChoice(g.querySelector('[data-of-choice=discord]'), input),
    }
    this.notifySaved = {}
    const fromProvider = ({ ref, hint }) => `${INTEGRATIONS.find((i) => i.id === ref.provider)?.name || ref.provider} — ${hint}`

    // `draw…` writes no field, so a re-read keeps what is typed and not saved; `fill…` does.
    const drawNtfy = (n) => {
      const token = n.ref ? `token from ${fromProvider(n)}` : n.token ? 'with a token' : 'no token'
      say(
        'ntfy',
        n.tokenMissing || n.error ? 'err' : n.configured ? 'on' : 'off',
        n.tokenMissing
          ? 'The settings name an access token this machine does not have for this server — paste it again.'
          : n.configured
            ? `Configured — ${n.server}, topic ${n.topic}, ${token}${n.error ? `. ${n.error}` : ''}`
            : 'Not configured'
      )
      form.elements.token.placeholder = n.token ? 'Saved — paste a new one to replace it' : 'Only if your server asks for one'
      form.querySelector('[data-notify=untoken]').hidden = !(n.token || n.tokenMissing)
      form.querySelector('[data-notify=clear-ntfy]').hidden = !n.configured
      this.notifySaved.ntfy = n.ref ? { ref: n.ref, hint: n.hint } : {}
    }
    const fillNtfy = (n) => {
      form.elements.server.value = n.server
      form.elements.topic.value = n.topic
      form.elements.token.value = ''
      this.notifyChoices.ntfy.reset()
    }
    const drawDiscord = (d, ntfy) => {
      const what = d.ref ? fromProvider(d) : d.hint ? `webhook ending ${d.hint}` : 'a webhook is saved'
      say(
        'discord',
        d.error ? 'err' : d.configured ? 'on' : 'off',
        d.configured
          ? `Configured — ${what}${ntfy.configured ? ', as the backup' : ''}${d.error ? `. ${d.error}` : ''}`
          : ntfy.configured
            ? 'Not configured — with no backup, a message ntfy does not take is lost.'
            : 'Not configured'
      )
      input.placeholder = d.configured ? 'Paste a new webhook to replace it' : 'https://discord.com/api/webhooks/…'
      this.notifySaved.discord = d.ref ? { ref: d.ref, hint: d.hint } : {}
    }
    // Never repopulated with the URL, because the server does not return it. An empty box over a
    // configured webhook means "leave it alone".
    const fillDiscord = () => {
      input.value = ''
      this.notifyChoices.discord.reset()
    }
    const paintRestarts = (s) => opt.setAttribute('aria-checked', String(Boolean(s.onRestart)))
    /** The halves whose fields have yet to be written, and how many reads and saves there have been. */
    const owed = new Set()
    let turn = 0
    const paint = (s) => {
      if (owed.delete('ntfy')) fillNtfy(s.ntfy)
      if (owed.delete('discord')) fillDiscord()
      drawNtfy(s.ntfy)
      drawDiscord(s.discord, s.ntfy)
      paintRestarts(s)
      this._paintNotifyChoices()
    }
    const read = () => {
      const mine = ++turn
      return fetchNotify()
        .then((s) => mine === turn && paint(s))
        .catch((err) => {
          if (mine !== turn) return
          for (const of of ['ntfy', 'discord']) say(of, 'err', err.message || 'Could not read the notification settings')
        })
    }
    this.loadNotify = () => {
      owed.add('ntfy').add('discord')
      return read()
    }
    // General opened again: a key may have been removed under Keys and tokens since.
    this.refreshNotify = read
    this.loadNotify()

    /**
     * Save one destination and repaint what the save bears on: the other half keeps what is typed
     * in it and not saved. Keys and tokens lists what the store gained or lost, so it is read again.
     */
    const save = async (of, body, done) => {
      const s = await saveNotify(body)
      turn++
      owed.add(of)
      paint(s)
      say('test', 'off', '')
      this.onToast(done)
      fetchSecrets()
        .then((r) => this.setSecrets(r.secrets || []))
        .catch(() => {})
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      const { server, topic, token } = form.elements
      try {
        // The token: typed in the box, the key picked, or neither for the key saved already.
        const secret = this.notifyChoices.ntfy.body('token', token.value.trim())
        if (secret.ref) say('ntfy', 'off', 'Reading the key…')
        await save('ntfy', { ntfy: { server: server.value.trim(), topic: topic.value.trim(), ...secret } }, 'ntfy saved')
      } catch (err) {
        say('ntfy', 'err', err.message || 'Could not save that')
      }
    })

    g.addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-notify]')
      if (!b) return
      const act = b.dataset.notify
      // Where a failure is said: beside the button that failed.
      const of = act === 'untoken' || act === 'clear-ntfy' ? 'ntfy' : act === 'test' || act === 'restarts' ? 'test' : 'discord'
      b.disabled = true
      try {
        if (act === 'save') {
          const sent = this.notifyChoices.discord.body('discordWebhook', input.value.trim())
          if (sent.discordWebhook === '') return say(of, 'err', 'Paste a webhook URL first')
          if (sent.ref) say(of, 'off', 'Reading the key…')
          await save(of, sent.ref ? { discordRef: sent.ref } : sent, 'Webhook saved')
        } else if (act === 'clear') {
          await save(of, { discordWebhook: '' }, 'Webhook cleared')
        } else if (act === 'untoken') {
          await save(of, { ntfy: { clearToken: true } }, 'Token removed')
        } else if (act === 'clear-ntfy') {
          await save(of, { ntfy: null }, 'ntfy cleared')
        } else if (act === 'test') {
          say(of, 'off', 'Sending…')
          const { via } = await testNotify()
          say(of, 'on', `Test message sent to ${via}`)
        } else if (act === 'restarts') {
          // Sent on its own, with no destination beside it: the server reads an absent one as
          // "leave it alone", which is what lets this be a toggle at all.
          const next = opt.getAttribute('aria-checked') !== 'true'
          const saved = await saveNotify({ onRestart: next })
          turn++
          paintRestarts(saved)
          this.onToast(next ? 'Restarts will be announced' : 'Restarts will not be announced')
        }
      } catch (err) {
        say(of, 'err', err.message || 'That did not work')
      } finally {
        b.disabled = false
      }
    })
  },
}
