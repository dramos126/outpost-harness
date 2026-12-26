/**
 * Telling you about a session when you are not looking at the page.
 *
 * The whole point of the stalled status is the case where you are *not* watching: a rate limit
 * that lands twenty minutes into a long run is precisely the one nobody sees. A toast in a tab
 * that is not in front of anybody is not a notification, so this reaches off the machine.
 *
 * It goes to an ntfy server when one is set up, and to a Discord webhook when none is, or when
 * ntfy did not take the message.
 *
 * The webhook URL is a credential — anyone holding it can post into that channel as you — so
 * it is a secret in the store (`discord-webhook`, setup.md), like every other credential
 * Outpost holds, and never handed back to the page: the settings UI gets "configured, ending
 * in …abc123" and a box to replace it. Whether restarts are worth a message is a setting, in
 * `settings.json` with the rest, so it travels with an export and the URL is re-entered with
 * the other secrets on a new machine — one list, not two (docs/proposals/settings.md, phase 3).
 *
 * ntfy's access token is one too (`ntfy-token`); its address and topic are settings. Either may
 * be a key a provider keeps (setup.md, *References*), checked as an entered one before each use.
 *
 * What each event is worth saying, and how loudly, is here, in Discord's markdown; how to talk to
 * each destination is `discord.mjs` and `ntfy.mjs`. Another one is a sibling of those and a
 * branch in `deliver`, not a change to any caller.
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { readJsonFile } from '../lib/fsutil.mjs'
import { readSettings, writeSettings } from '../config.mjs'
import { addToken, readPicked, removeSecret, secretKind, tokenEntry } from '../secrets/index.mjs'
import { postDiscord, looksLikeWebhook, tablesAsLists, quote, COLOR } from './discord.mjs'
import { ntfyAddress, postNtfy, validNtfyToken, validTopic } from './ntfy.mjs'

/** Where the webhook used to live, read once to move it into the store and then removed. */
const OLD_FILE = process.env.OUTPOST_NOTIFY || path.join(os.homedir(), '.outpost-notify.json')
/** The secret the webhook URL is kept under. */
export const WEBHOOK_SECRET = 'discord-webhook'
/** The secret ntfy's access token is kept under. */
export const NTFY_SECRET = 'ntfy-token'

/**
 * How loud a message is on ntfy: 3 is an ordinary notification with a sound, 2 goes to the list
 * without one. Quiet for what is only news, so that a sound still means the person is wanted.
 */
const NEEDS_YOU = 3
const QUIET = 2

/** Whether the old file has been looked for this run: it is moved once, and then is not there. */
let migrated = false

/**
 * The old file, moved: its URL into the store, its switch into `settings.json`, then the file
 * removed so the credential is not in two places. Done once, on the first read after the
 * upgrade; a file that will not parse is set aside rather than read as "nothing configured",
 * as before. An entry already there is never written over, whatever its value reads as: it may
 * be a reference whose provider does not answer.
 */
async function migrate() {
  const raw = await readJsonFile(OLD_FILE, { aside: true }).catch((err) => {
    console.warn(`[outpost] ${err.message}; its webhook was not moved`)
    return undefined
  })
  if (!raw) return
  const url = typeof raw.discordWebhook === 'string' ? raw.discordWebhook.trim() : ''
  if (url && !(await secretKind(WEBHOOK_SECRET))) await addToken(WEBHOOK_SECRET, url)
  if (raw.onRestart === true) {
    const s = await readSettings()
    await writeSettings({ ...s, notify: { ...s.notify, onRestart: true } })
  }
  await fsp.rm(OLD_FILE, { force: true })
  console.log(`[outpost] moved the Discord webhook from ${OLD_FILE} into the secret store`)
}

async function migrateOnce() {
  if (migrated) return
  migrated = true
  await migrate().catch((err) => console.warn(`[outpost] could not move the old webhook file: ${err?.message || err}`))
}

const ntfySet = (ntfy) => Boolean(ntfy.server && ntfy.topic)
const webhookSaved = async () => (await secretKind(WEBHOOK_SECRET)) === 'token'

/**
 * Whether a message goes anywhere at all, read from the settings and the store's index alone:
 * `usableTools` asks on every MCP message, which must not wait on a provider.
 */
export async function notifyConfigured() {
  await migrateOnce()
  return ntfySet((await readSettings()).notify.ntfy) || webhookSaved()
}

/**
 * A destination's key: `{ value, error }`, so that one that cannot be read does not take the other
 * with it. A value that fails `check` is not used and is `error` too: a key read from a provider
 * can be changed there into anything after it was saved. No error holds a part of the value.
 */
const readKey = (entry, check) =>
  entry
    .read()
    .then((value) => {
      if (value) check(value)
      return { value, error: '' }
    })
    .catch((err) => ({ value: '', error: String(err?.message || err) }))

/** The check a webhook passes before it is saved, and before each use. */
const checkWebhook = (url) => {
  if (!looksLikeWebhook(url)) throw new Error('That value is not a Discord webhook URL')
}

/** ntfy's token the same: what an HTTP header can carry. */
const checkNtfyToken = (token) => {
  if (!validNtfyToken(token)) throw new Error('That value is not an ntfy access token')
}

/**
 * The destinations and the switch, read each time rather than kept: both are cheap reads of files
 * read on change, and a webhook removed under Keys and tokens has to stop the next message,
 * not the next restart. ntfy's token is the one the settings name, and only for the server it was
 * saved for: an address changed since, by whatever changed it, gets none. `discord` is whether a
 * webhook is saved; its URL or the token that could not be read is `''`, with why beside it.
 * `ref` and `hint` are each key's, when a provider keeps it (`tokenEntry`).
 */
async function load() {
  await migrateOnce()
  const { ntfy, onRestart } = (await readSettings()).notify
  const none = { ref: null, hint: '', read: async () => '' }
  const [hook, key] = await Promise.all([tokenEntry(WEBHOOK_SECRET), ntfy.secret === NTFY_SECRET ? tokenEntry(NTFY_SECRET, ntfy.server) : none])
  const [webhook, token] = await Promise.all([readKey(hook, checkWebhook), readKey(key, checkNtfyToken)])
  return {
    discord: hook.saved,
    discordFrom: { ref: hook.ref, hint: hook.hint },
    discordWebhook: webhook.value,
    discordError: webhook.error,
    ntfy: { ...ntfy, from: { ref: key.ref, hint: key.hint }, token: token.value, error: token.error },
    onRestart: Boolean(onRestart),
  }
}

/**
 * What the page is allowed to know: `configured`, whether a message goes anywhere at all; for
 * Discord, just enough of the URL to recognise which webhook it is, never the URL; for ntfy its
 * address and topic, and of the token only that there is one — or that the settings name one
 * this machine does not have for that server (`tokenMissing`), as after an import. A key that is
 * a reference comes with where it is read from, `ref` and its entry's `hint`, never the end of the
 * value; one that could not be read is still configured, with why in `error`.
 */
export async function notifySettings() {
  const c = await load()
  const { server, topic, token, error, from } = c.ntfy
  const { ref, hint } = c.discordFrom
  const shown = ref ? hint : c.discordWebhook ? `…${c.discordWebhook.slice(-6)}` : ''
  return {
    configured: ntfySet(c.ntfy) || c.discord,
    ntfy: { configured: ntfySet(c.ntfy), server, topic, token: Boolean(token || error), tokenMissing: Boolean(c.ntfy.secret && !token && !error), ...(from.ref ? from : {}), ...(error ? { error } : {}) },
    discord: { configured: c.discord, hint: shown, ...(ref ? { ref } : {}), ...(c.discordError ? { error: c.discordError } : {}) },
    onRestart: c.onRestart,
  }
}

/**
 * What a save asks of ntfy, checked: `{ error }`, or `{ server, topic, token, ref }` as they are
 * to be, `token` undefined to leave the one kept alone and `''` to remove it, `ref` a key picked
 * from a provider, still to be read. A field left out keeps its value; a new server needs its
 * token again, pasted or picked. Nothing refused is quoted back in an error: an address can have a
 * password in it.
 */
function ntfyChange(raw, now) {
  if (raw === null) return { server: '', topic: '', token: '' }
  if (typeof raw !== 'object') return { error: 'ntfy takes a server, a topic and a token' }
  const server = raw.server === undefined ? now.server : ntfyAddress(raw.server)
  if (!server) return { error: 'Give the ntfy server’s address alone, like https://ntfy.example.com — no topic after it, and no user or password in it' }
  const topic = raw.topic === undefined ? now.topic : String(raw.topic ?? '').trim()
  if (!validTopic(topic)) return { error: 'An ntfy topic is up to 64 letters, digits, dashes and underscores' }
  const ref = raw.clearToken === true ? undefined : raw.ref
  const token = ref ? '' : String(raw.token ?? '').trim()
  if (token && !validNtfyToken(token)) return { error: 'That does not look like an ntfy access token' }
  if (now.secret && server !== now.server && !token && !ref && raw.clearToken !== true) return { error: `The saved token is for ${now.server} and is not sent to another server. Paste one for ${server}, or remove the saved one first` }
  return { server, topic, token: token || (raw.clearToken === true ? '' : undefined), ref }
}

/**
 * Save the settings. Each field is left alone when absent, so the page can save one destination,
 * or toggle `onRestart`, without holding the other's credential in order to send it back. An
 * empty `discordWebhook` clears it; `ntfy: null` clears ntfy, its token too, and a blank `token`
 * in it keeps the one there is (`clearToken` removes it). `discordRef` and `ntfy.ref` are keys
 * picked from a provider in place of typed ones. All of it is checked before any of it is written.
 * Only a key picked in this save is read, so a provider that does not answer stops no other save.
 */
export async function saveNotifySettings({ discordWebhook, discordRef, ntfy, onRestart }) {
  await migrateOnce()
  try {
    const url = discordRef ? '' : String(discordWebhook || '').trim()
    if (url && !looksLikeWebhook(url)) {
      return { ok: false, error: 'That does not look like a Discord webhook URL' }
    }
    const next = ntfy === undefined ? null : ntfyChange(ntfy, (await readSettings()).notify.ntfy)
    if (next?.error) return { ok: false, error: next.error }
    // Read before anything is written: a key that cannot be read, or holds something else, saves nothing.
    const pickedWebhook = discordRef ? await readPicked(discordRef, checkWebhook) : null
    const pickedToken = next?.ref ? await readPicked(next.ref, checkNtfyToken) : null
    if (pickedWebhook) await pickedWebhook(WEBHOOK_SECRET)
    else if (discordWebhook !== undefined) {
      if (url) await addToken(WEBHOOK_SECRET, url)
      else await removeSecret(WEBHOOK_SECRET).catch(() => {})
    }
    // Its hint is words, not the token's last characters: a person may choose a short one.
    if (pickedToken) await pickedToken(NTFY_SECRET, { server: next.server })
    else if (next?.token) await addToken(NTFY_SECRET, next.token, { hint: 'an ntfy access token', server: next.server })
    else if (next?.token === '') await removeSecret(NTFY_SECRET)
    if (next || onRestart !== undefined) {
      const s = await readSettings()
      const notify = { ...s.notify }
      if (next) notify.ntfy = { server: next.server, topic: next.topic, secret: next.token === '' ? '' : next.token || next.ref ? NTFY_SECRET : s.notify.ntfy.secret }
      if (onRestart !== undefined) notify.onRestart = Boolean(onRestart)
      await writeSettings({ ...s, notify })
    }
  } catch (err) {
    return { ok: false, error: `Could not save: ${err?.message || err}` }
  }
  return { ok: true, ...(await notifySettings()) }
}

/**
 * Post a test message, so "configured" can mean "verified" rather than "typed". It goes to ntfy
 * alone when that is set up: caught by Discord, a wrong token would read as one that works.
 */
export async function testNotify() {
  const c = await load()
  const message = {
    title: 'Outpost is wired up',
    description: 'This is a test message. Stalled sessions and failed restarts will arrive here.',
    color: COLOR.green,
    priority: NEEDS_YOU,
    tag: 'white_check_mark',
  }
  if (ntfySet(c.ntfy)) {
    const r = await toNtfy(c, message)
    if (r.ok) return { ok: true, via: 'ntfy' }
    return { ok: false, error: `ntfy did not take the test: ${r.error}. Until it does, ${c.discordWebhook ? 'messages go to Discord' : 'nothing reaches you'}.` }
  }
  if (!c.discord) return { ok: false, error: 'Neither ntfy nor a Discord webhook is configured' }
  return { ...(await toDiscord(c, message)), via: 'Discord' }
}

/** A token that could not be read sends nothing: without it the message would go as nobody. */
const toNtfy = async (c, message) => (c.ntfy.error ? { ok: false, error: c.ntfy.error } : postNtfy(c.ntfy, message))
const toDiscord = async (c, message) => (c.discordError ? { ok: false, error: c.discordError } : postDiscord(c.discordWebhook, message))

/**
 * A time for a reader, not for this process. Discord's `<t:seconds:t>` renders in the timezone
 * of whoever is looking; formatting it here stamps the server's, and this one runs in UTC, so
 * "restarting at 06:44 PM" arrived under a post Discord had already localised to 2:33 PM. ntfy
 * has nothing like it, so `ntfy.mjs` puts it in words that need no zone.
 */
const clock = (ts) => (ts ? `<t:${Math.floor(ts / 1000)}:t>` : '')

/** A name for the session, best effort: the thread's title, else the repo it is in. */
const nameOf = (e) =>
  e.thread?.title || e.label || (e.cwd ? path.basename(e.cwd) : '') || 'A session'

/** Jobs named in one `jenkins-confirm`: past these the message only counts them. */
const CONFIRMS_SHOWN = 8

const SUMMARY_MAX = 3500
const summaryOf = (text) => {
  const t = String(text).trim()
  return t.length > SUMMARY_MAX ? `${t.slice(0, SUMMARY_MAX).trimEnd()}…\n\n*The rest is in the chat in Outpost.*` : t
}

const whereOf = (e) => e.thread?.project || (e.cwd ? path.basename(e.cwd) : '')

/**
 * One event -> what to say about it, or `null` for one not worth a message.
 *
 * `restarted` is the only optional one, and it is off by default: on a bad afternoon it is
 * five messages per session saying the machine is handling it, which is exactly the traffic
 * that teaches you to mute a channel — and muting it loses the one message that mattered.
 *
 * `color` is Discord's; `priority` and `tag`, an emoji by ntfy's name for it, are ntfy's, which
 * puts `footer` under the text.
 */
function compose(event, config) {
  const who = nameOf(event)
  const where = whereOf(event)
  const suffix = where ? ` · ${where}` : ''

  switch (event.event) {
    case 'stalled':
      return {
        title: `Stalled — ${event.failure.label}`,
        description: [
          `**${who}**${suffix} stopped mid-turn.`,
          event.failure.detail ? quote(event.failure.detail) : '',
          event.nextAt
            ? `Restarting automatically at **${clock(event.nextAt)}** — ${event.why}.`
            : 'Nothing is scheduled; it needs you.',
        ]
          .filter(Boolean)
          .join('\n\n'),
        color: COLOR.amber,
        priority: event.nextAt ? QUIET : NEEDS_YOU,
        tag: event.nextAt ? 'hourglass_flowing_sand' : 'warning',
      }

    case 'broken':
      return {
        title: `Needs you — ${event.failure.label}`,
        description: [
          `**${who}**${suffix} stopped and will not be restarted automatically.`,
          event.failure.detail ? quote(event.failure.detail) : '',
          event.failure.class === 'account'
            ? 'This is your account rather than this session — every session on the machine is affected.'
            : 'Retrying this turn would fail the same way; it needs a different prompt.',
        ]
          .filter(Boolean)
          .join('\n\n'),
        color: COLOR.red,
        priority: NEEDS_YOU,
        tag: 'x',
      }

    case 'restarted':
      if (!config.onRestart) return null
      return {
        title: `Restarted — attempt ${event.attempt} of ${event.max}`,
        description: `**${who}**${suffix} was sent on again after **${event.failure.label}**.`,
        color: COLOR.grey,
        priority: QUIET,
        tag: 'arrows_counterclockwise',
        footer: event.manual ? 'You asked for this one' : 'Automatic',
      }

    case 'exhausted':
      return {
        title: `Gave up after ${event.attempts} attempts`,
        description: `**${who}**${suffix} has stalled ${event.attempts} times on **${event.failure.label}**. Outpost will not try again on its own — restart it from the panel when you are ready.`,
        color: COLOR.red,
        priority: NEEDS_YOU,
        tag: 'no_entry',
      }

    // A limit reset with a chat too large to wake by itself (resilience.md): the person chooses
    // between resuming at the price of a full rewrite and starting fresh from the handoff.
    case 'held':
      return {
        title: 'Limit reset — held for you',
        description: `**${who}**${suffix} stopped on **${event.failure.label}**, and the limit has reset. It carries ${Math.round((event.context || 0) / 1000)}k tokens of context, above red, so it was not sent on: resuming rewrites all of it at full price. Resume it, or start it fresh from its handoff, in Outpost.`,
        color: COLOR.amber,
        priority: NEEDS_YOU,
        tag: 'raised_hand',
      }

    // A handoff written while the person was away (handoff.md `tellReady`): what asked for it,
    // and that it waits in the chat to start fresh from.
    case 'handoff-ready': {
      const why = { away: 'you went away', idle: 'it sat idle 50 minutes, before its cache expired', limit: 'the plan neared its limit' }[event.trigger] || 'it was asked for'
      return {
        title: 'Handoff ready',
        description: `**${who}**${suffix} wrote its handoff because ${why}${event.how === 'fallback' ? ' — summarised from the transcript, so read it first' : ''}. Start fresh from it in Outpost when you are back.`,
        color: COLOR.green,
        priority: QUIET,
        tag: 'memo',
      }
    }

    case 'gave-up':
      return {
        title: 'Could not restart',
        description: [`**${who}**${suffix} stalled and Outpost could not send to it.`, quote(event.reason)].join('\n\n'),
        color: COLOR.red,
        priority: NEEDS_YOU,
        tag: 'x',
      }

    // A routine's run ending (routines.md): a `done` says what it changed, a `needs-you` the
    // question it was promoted to a chat with, a failure what stopped it. A `nothing` is never
    // told — a run with nothing to say is the point of a routine.
    case 'routine-ended': {
      const words = { done: 'done', 'needs-you': 'needs you', failed: `failed (${event.reason || 'error'})` }
      return {
        title: `Routine ${words[event.outcome] || event.outcome} — ${event.label}`,
        // The run's own text is the report the owner made the routine for, so it goes in the
        // message; cut to fit under Discord's 4096-character description with room to spare.
        description: event.summary
          ? `**${who}**${event.outcome === 'needs-you' ? ' needs you; it is a chat in Outpost now.' : event.outcome === 'done' ? ' is done.' : ' stopped.'}\n\n${summaryOf(event.summary)}`
          : `**${who}** ${event.outcome === 'done' ? 'is done' : `stopped (${words[event.outcome] || event.outcome})`}. Open it in Outpost to read what it did.`,
        color: event.outcome === 'done' ? COLOR.grey : event.outcome === 'needs-you' ? COLOR.amber : COLOR.red,
        priority: event.outcome === 'done' ? QUIET : NEEDS_YOU,
        tag: event.outcome === 'done' ? 'white_check_mark' : event.outcome === 'needs-you' ? 'question' : 'x',
      }
    }

    // Jobs put on the lists of the repos they build, or that ask to be, where the owner had set one
    // by hand (jenkins-lists.ts): one message however many one pass found.
    case 'jenkins-lists':
    case 'jenkins-lists-confirm': {
      const asks = event.event === 'jenkins-lists-confirm'
      const shown = event.jobs.slice(0, CONFIRMS_SHOWN)
      const more = event.jobs.length - shown.length
      const one = event.jobs.length === 1
      return {
        title: asks ? `${one ? `A Jenkins job's repo waits for you — ${event.jobs[0].job}` : `${event.jobs.length} Jenkins jobs' repos wait for you`}` : one ? `Jenkins job listed — ${event.jobs[0].job}` : `${event.jobs.length} Jenkins jobs listed`,
        description: [
          shown.map((j) => `**${j.job}**: ${j.moves.map((m) => `${m.on ? 'on' : 'off'} ${m.name}'s jobs`).join(', ')}`).join('\n'),
          ...(more > 0 ? [`…and ${more} more.`] : []),
          asks
            ? 'You set these by hand, so nothing changes until you approve it in Settings › Integrations › Jenkins.'
            : 'By what their builds check out. A push to a repo waits on its jobs; to change one, tick or untick it in Settings › Repos.',
        ].join('\n\n'),
        color: asks ? COLOR.amber : COLOR.grey,
        priority: asks ? NEEDS_YOU : QUIET,
        tag: asks ? 'question' : 'new',
      }
    }

    // Jobs waiting for the owner to say whether they are free (jenkins-levels.ts): one message
    // however many started waiting together. What a job changes is its Jenkinsfile's own words.
    case 'jenkins-confirm': {
      const shown = event.jobs.slice(0, CONFIRMS_SHOWN)
      const more = event.jobs.length - shown.length
      const many = event.jobs.length > 1
      return {
        title: many ? `${event.jobs.length} Jenkins jobs wait for you` : `A Jenkins job waits for you — ${event.jobs[0].job}`,
        description: [
          shown.map((j) => `**${j.job}** ${j.why === 'changed' ? 'was free, and what it runs has changed.' : 'asks to be free: started by any chat, nobody asked.'}${j.what ? `\n${quote(`Its Jenkinsfile says it changes: ${j.what}`)}` : ''}`).join('\n\n'),
          ...(more > 0 ? [`…and ${more} more.`] : []),
          `Until you confirm ${many ? 'one' : 'it'} in Outpost's Settings › Integrations › Jenkins, a chat asks before each start.`,
        ].join('\n\n'),
        color: COLOR.amber,
        priority: NEEDS_YOU,
        tag: 'question',
      }
    }

    // A build failed that no chat was waiting on, and its repo asked for a chat to look into
    // it (jenkins-results.mjs `failureChats`): one was started, or the one already on it told.
    case 'jenkins-failure-chat':
      // Held: no job list could be read, so whether the job is a branch of one on the repo's
      // list (a chat) or a job in a folder on it (none) waits for one (`routeHeld`).
      if (event.held)
        return {
          title: `${event.job} #${event.number} ${String(event.result || 'FAILURE').toLowerCase()} — held until Jenkins's job list answers`,
          description: `Outpost cannot read Jenkins's job list, so it cannot tell yet whether **${event.job}** is a branch of a job on **${event.label}**'s failure-chat list. If it is, a chat starts on it once the list can be read.`,
          color: COLOR.red,
          priority: NEEDS_YOU,
          tag: 'x',
        }
      return {
        title: `${event.job} #${event.number} ${String(event.result || 'FAILURE').toLowerCase()} — ${event.again ? 'its chat was told' : 'a chat is looking into it'}`,
        description: event.again
          ? `The chat already looking into **${event.job}** on **${event.label}** has been told of this failure too.`
          : `No chat was waiting on this build, so Outpost started one on **${event.label}** to find out why it failed. It reads and reports; it changes nothing. Open it in Outpost.`,
        color: COLOR.red,
        priority: NEEDS_YOU,
        tag: 'x',
      }

    // A chat's own message, sent with `discord_send` because the person asked it to report
    // there (integrations.md): the chat's words, under its name so a channel of several says who.
    case 'chat-message':
      return {
        title: event.title || `From ${who}`,
        description: summaryOf(tablesAsLists(event.message)),
        color: COLOR.green,
        priority: NEEDS_YOU,
        tag: 'speech_balloon',
        footer: `${who}${suffix}`,
      }

    // A repo dropped below the level of the repo standard it claims, or is back (levels.mjs).
    // The findings carry the repo's own words, so each is one quote line.
    case 'level-dropped':
      return {
        title: `Below the repo standard — ${event.label}`,
        description: [`**${event.label}** reaches level ${event.level} and claims ${event.claimed}.`, ...event.failing.map((f) => quote(`${f.rule}: ${f.findings[0]}`.slice(0, 300)))].join('\n'),
        color: COLOR.amber,
        priority: QUIET,
        tag: 'warning',
      }

    case 'level-recovered':
      return {
        title: `Meets the repo standard again — ${event.label}`,
        description: `**${event.label}** reaches level ${event.level} and claims ${event.claimed}.`,
        color: COLOR.green,
        priority: QUIET,
        tag: 'white_check_mark',
      }

    // A repo built automatically was found public as a run was about to start
    // (auto-implement.mjs). Said once, by the call that switched it off.
    case 'auto-implement-off':
      return {
        title: `Automatic building off — ${event.label}`,
        description: `**${event.label}** is public now, and anyone can file an issue on a public repo, so Outpost switched **Build issues automatically** off for it. No build was started.`,
        color: COLOR.amber,
        priority: NEEDS_YOU,
        tag: 'warning',
      }

    // The server merges by itself (lane-review.md, *Merged by itself*): once it has, or because GitHub
    // would not.
    case 'auto-merge': {
      // After a deploy that did not pass (lane-deploy.mjs). The lines carry Jenkins's words, so each is a quote.
      if (event.stopped)
        return {
          title: `Merging by itself stopped — ${event.label}`,
          description: [
            event.stopped.map((l) => quote(l)).join('\n'),
            `Merged: ${event.pulls.map((p) => `#${p.number} ${p.url}`).join(', ')}`,
            'Nothing more is merged by itself there until you press Resume merging on the Builds page. Nothing was reverted; builds and reviews go on.',
          ].join('\n\n'),
          color: COLOR.red,
          priority: NEEDS_YOU,
          tag: 'x',
        }
      const what = `${event.label} #${event.pr}`
      const title = event.title && `**${event.title}**`
      if (event.refused)
        return {
          title: `Not merged by itself — ${what}`,
          description: [title, quote(event.refused), event.url].filter(Boolean).join('\n\n'),
          color: COLOR.red,
          priority: NEEDS_YOU,
          tag: 'x',
        }
      const others = event.merged.filter((n) => n !== event.pr)
      return {
        title: `Merged by itself — ${what}`,
        description: [title, others.length && `With it, in one merge: ${others.map((n) => `#${n}`).join(', ')}.`, `It is in \`${event.trunk}\`.`, event.url].filter(Boolean).join('\n\n'),
        color: COLOR.green,
        priority: QUIET,
        tag: 'white_check_mark',
      }
    }

    // A build run ended, or was not started for text the owner did not approve (lane.md). All of
    // it is on GitHub too; this is what says to look.
    case 'build-ended': {
      const [title, color, tag] = {
        review: [event.auto ? 'Built and reviewed' : 'Built and reviewed, for you to merge', COLOR.green, 'white_check_mark'],
        'needs-you': ['Built and reviewed, for you to check', COLOR.amber, 'question'],
        stuck: ['Build stuck', COLOR.red, 'x'],
        edited: ['Not built: its text changed', COLOR.amber, 'warning'],
        // A walk fix that was merged and changed nothing for the walk (walk-fix.mjs).
        unfixed: ['Docs fix did not help', COLOR.red, 'x'],
      }[event.verdict]
      // A chat's pull request (lane-review.md): the lane built nothing, and the number is the pull request's.
      const chats = event.chat && { review: event.auto ? "A chat's pull request is approved" : "A chat's pull request is approved, for you to merge", stuck: "A chat's pull request is yours now" }[event.verdict]
      return {
        title: `${chats || title} — ${event.label} #${event.issue}`,
        description: [event.title && `**${event.title}**`, event.summary ? summaryOf(event.summary) : '', event.url].filter(Boolean).join('\n\n'),
        color,
        priority: NEEDS_YOU,
        tag,
      }
    }

    case 'routine-failed':
      return {
        title: `Routine could not start — ${event.label}`,
        description: quote(event.error),
        color: COLOR.red,
        priority: NEEDS_YOU,
        tag: 'x',
      }

    default:
      return null
  }
}

/**
 * One message to ntfy, or to Discord when there is no ntfy or it did not take it: the same
 * message twice, when ntfy took it and its answer was lost, over one that never came. The
 * answer's `via` is where it ended up, or was last refused, and `missed` why ntfy did not take
 * it. That is logged too, or an ntfy that has refused for a week looks like one that works.
 */
async function deliver(c, message) {
  let missed = ''
  if (ntfySet(c.ntfy)) {
    const r = await toNtfy(c, message)
    if (!r.ok) console.warn(`[outpost] ntfy did not take a notification: ${r.error}`)
    if (r.ok || !c.discord) return { ...r, via: 'ntfy' }
    missed = r.error
  }
  if (c.discordError) console.warn(`[outpost] a notification did not go to Discord: ${c.discordError}`)
  return { ...(await toDiscord(c, message)), via: 'Discord', ...(missed ? { missed } : {}) }
}

/**
 * Raise an event. Never throws and never blocks anything real: every caller is a supervisor
 * or a request handler that has already done the useful part of its job.
 */
export async function notify(event) {
  try {
    const c = await load()
    if (!ntfySet(c.ntfy) && !c.discord) return { ok: false, unconfigured: true, error: 'not configured' }
    const message = compose(event, c)
    if (!message) return { ok: true, skipped: true }
    return await deliver(c, message)
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
}
