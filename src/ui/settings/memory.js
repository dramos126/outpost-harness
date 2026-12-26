/**
 * Settings → Memory: the profile every chat starts with, and the topics a chat loads when the
 * talk turns to one (integrations.md, *The person's memory*).
 *
 * Every save names the version it was made from, so a chat's save in between is refused here
 * rather than overwritten from a page left open; the page then reloads and says so.
 */
import { deleteMemoryTopic, fetchMemory, fetchMemoryTopic, saveMemoryTopic, saveProfile } from '../../api.js'
import { escape } from './escape.js'

export const html = `
        <section class="group" id="g-profile">
          <h3>Profile</h3>
          <p class="lede">Every chat starts with this: how to answer you, how you like to work, a few facts about you. Keep it short — every message of every chat carries it. A chat that wants to change it asks you first.</p>
          <textarea class="input mem-text" name="profile" rows="6" spellcheck="true"></textarea>
          <div class="row between"><small class="mem-count"></small>
            <span class="row"><button class="btn primary" data-mem="save-profile">Save</button><button class="btn ghost" data-mem="reset-profile">Use the default</button></span>
          </div>
          <div class="state" data-state="off" data-mem-state="profile"></div>
        </section>
        <section class="group" id="g-topics">
          <h3>Topics</h3>
          <p class="lede">Notes on one subject — a project, travel, the garden. A chat sees only each topic's name and line, and loads the notes when the talk turns to it. Chats keep them up to date.</p>
          <div class="mem-topics"></div>
          <div class="row"><button class="btn" data-mem="new">New topic</button></div>
          <div class="mem-editor" hidden>
            <div class="env-form-title" data-mem-title>New topic</div>
            <input class="input" name="topic-name" placeholder="a name, e.g. travel" autocomplete="off" spellcheck="false" />
            <input class="input" name="topic-desc" placeholder="One line on what it covers" autocomplete="off" />
            <textarea class="input mem-text" name="topic-text" rows="14" spellcheck="true"></textarea>
            <div class="row"><button class="btn primary" data-mem="save-topic">Save</button><button class="btn ghost" data-mem="cancel">Cancel</button></div>
          </div>
          <div class="state" data-state="off" data-mem-state="topics"></div>
        </section>`

const when = (iso) => {
  const t = Date.parse(iso || '')
  return Number.isFinite(t) ? new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : ''
}
const size = (bytes) => (bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`)

export const methods = {
  /** Read the profile and topics from the server and paint both. */
  loadMemory() {
    return fetchMemory()
      .then((m) => this.setMemory(m))
      .catch((err) => this._memSay('profile', err.message || 'Could not read your memory', 'err'))
  },

  setMemory(m) {
    this.memory = m
    const box = this.$('#g-profile textarea[name=profile]')
    box.value = m.profile.text
    box.placeholder = m.profile.custom ? 'Empty: chats start with no profile' : ''
    this._memCount()
    this.paintMemoryTopics()
  },

  _memSay(which, text, kind = 'off') {
    const el = this.$(`[data-mem-state=${which}]`)
    el.dataset.state = kind
    el.textContent = text
  },

  /** How long the profile is against its limit, and whether it is the default. */
  _memCount() {
    const m = this.memory
    if (!m) return
    const n = this.$('#g-profile textarea[name=profile]').value.trim().length
    const what = !m.profile.custom && this.$('#g-profile textarea[name=profile]').value.trim() === m.profile.default ? 'The default · ' : ''
    this.$('#g-profile .mem-count').textContent = `${what}${n} of ${m.profile.max} characters`
  },

  paintMemoryTopics() {
    const el = this.$('#g-topics .mem-topics')
    const topics = this.memory?.topics || []
    if (!topics.length) {
      el.innerHTML = `<div class="why">No topics yet. Ask a chat to keep notes on something, or make one here.</div>`
      return
    }
    el.innerHTML = topics
      .map(
        (t) =>
          `<div class="secret"><div class="row between">` +
          `<span class="who"><b>${escape(t.name)}</b><small>${escape(t.description)}</small><small>${size(t.bytes)}${t.updated ? ` · ${escape(when(t.updated))}` : ''}${t.by ? ` · ${escape(t.by)}` : ''}</small></span>` +
          `<span class="row"><button class="btn sm" data-mem="edit" data-name="${escape(t.name)}">Edit</button><button class="btn sm ghost danger" data-mem="delete" data-name="${escape(t.name)}">Delete</button></span>` +
          `</div></div>`
      )
      .join('')
  },

  /** Open the editor on a topic (`topic`), or empty for a new one. */
  _memEdit(topic) {
    const g = this.$('#g-topics')
    const name = g.querySelector('input[name=topic-name]')
    this.memEditing = topic ? { name: topic.name, base: topic.version } : null
    g.querySelector('[data-mem-title]').textContent = topic ? `Topic ${topic.name}` : 'New topic'
    name.value = topic?.name || ''
    name.disabled = Boolean(topic)
    g.querySelector('input[name=topic-desc]').value = topic?.description || ''
    g.querySelector('textarea[name=topic-text]').value = topic?.text || ''
    g.querySelector('.mem-editor').hidden = false
    ;(topic ? g.querySelector('textarea[name=topic-text]') : name).focus()
  },

  _memClose() {
    this.memEditing = null
    this.$('#g-topics .mem-editor').hidden = true
  },

  _wireMemory() {
    const profile = this.$('#g-profile')
    const topics = this.$('#g-topics')
    profile.querySelector('textarea[name=profile]').addEventListener('input', () => this._memCount())

    profile.addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-mem]')
      if (!b || !this.memory) return
      const reset = b.dataset.mem === 'reset-profile'
      b.disabled = true
      try {
        const res = await saveProfile({ text: profile.querySelector('textarea[name=profile]').value, base: this.memory.profile.version, reset })
        this.memory.profile = { ...this.memory.profile, ...res.profile }
        this.setMemory(this.memory)
        this._memSay('profile', '')
        this.onToast(reset ? 'Back to the default profile; new chats start with it' : 'Profile saved; new chats start with it')
      } catch (err) {
        this._memSay('profile', err.message || 'That did not save', 'err')
      } finally {
        b.disabled = false
      }
    })

    topics.addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-mem]')
      if (!b) return
      const act = b.dataset.mem
      b.disabled = true
      try {
        if (act === 'new') this._memEdit(null)
        else if (act === 'cancel') this._memClose()
        else if (act === 'edit') this._memEdit((await fetchMemoryTopic(b.dataset.name)).topic)
        else if (act === 'save-topic') {
          const editing = this.memEditing
          const name = editing ? editing.name : topics.querySelector('input[name=topic-name]').value
          const res = await saveMemoryTopic({
            name,
            base: editing?.base || '',
            description: topics.querySelector('input[name=topic-desc]').value,
            text: topics.querySelector('textarea[name=topic-text]').value,
          })
          this._memClose()
          this._memSay('topics', '')
          this.onToast(`Topic ${res.topic.name} saved`)
          await this.loadMemory()
        } else if (act === 'delete') {
          // Two clicks: a topic is notes no chat can bring back, and the page draws no dialogs.
          if (!b.dataset.armed) {
            b.dataset.armed = '1'
            b.textContent = 'Delete it?'
            return
          }
          await deleteMemoryTopic(b.dataset.name)
          if (this.memEditing?.name === b.dataset.name) this._memClose()
          this.onToast(`Topic ${b.dataset.name} deleted`)
          await this.loadMemory()
        }
      } catch (err) {
        this._memSay('topics', err.message || 'That did not work', 'err')
      } finally {
        b.disabled = false
      }
    })
  },
}
