/**
 * Settings › Integrations › Claude, GitHub, Jenkins, Home Assistant, Monarch, Google and Cloudflare: each a
 * section of its own, shown one at a time, each taking its own token — Monarch and Google connected through their own
 * approval pages instead, Google with a client the owner makes in Google Cloud first. Under them,
 * headed *Providers*, where keys can be read from instead of pasted: Infisical, with its login.
 *
 * They were one block with one Save, GitHub's token and Jenkins's URL in rows one under the
 * other, and it was hard to see where one ended. And a token could only be chosen, from a
 * list of what Keys and tokens already held — so setting up GitHub meant going to another
 * page to make the token first. Now the token is pasted where it is used; the server keeps it
 * in the secret store under the integration's name, and the page is told only that there is
 * one and how it ends. With a provider set up, a token or Google's client secret may be picked
 * from it instead (provider.js).
 */
import { fetchIntegrations, fetchJenkinsLevel, fetchJenkinsLevels, fetchSecrets, finishClaudeSignIn, finishGoogleSignIn, finishMonarchSignIn, generateNotifyToken, saveClaudeAuth, saveIntegrations, saveJenkinsLevel, startClaudeSignIn, startGoogleSignIn, startMonarchSignIn, testIntegration } from '../../api.js'
import { escape } from './escape.js'
import { appsHtml } from './github-apps.js'
import { LevelsList } from './jenkins-levels.ts'
import { LOGO } from './logos.js'
import { providerChoice } from './provider.js'

/** The sections with a form of their own. */
const FORMS = ['claude', 'github', 'jenkins', 'homeassistant', 'monarch', 'google', 'cloudflare', 'infisical']

/** The sections whose secret may come from a provider, and the field each saves it as. Claude's is entered only. */
const PICKS = { github: 'token', jenkins: 'token', homeassistant: 'token', google: 'clientSecret', cloudflare: 'token' }

/** Infisical's three own environments, by their short names; Production unless changed. */
const ENVIRONMENTS = [['prod', 'Production'], ['staging', 'Staging'], ['dev', 'Development']]

/** Whether a section has something saved, so its form folds to a line. Google's form is its client's. */
const isSaved = (which, it) => Boolean(which === 'google' ? it?.client : it?.configured)

/** The menu, with the saved one added when it is none of the three, so a Save does not change it. */
const environmentOptions = (chosen) =>
  [...ENVIRONMENTS, ...(ENVIRONMENTS.some(([id]) => id === chosen) ? [] : [[chosen, chosen]])]
    .map(([id, name]) => `<option value="${escape(id)}">${escape(name)}</option>`)
    .join('')

const shortTime = (t) => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

/**
 * The integrations, in the order the list shows them and the page holds their sections. Hosts is
 * environments.js's section and keeps its old id. A `provider` holds keys for the others rather
 * than being a service a chat uses: they come last, under a heading of their own.
 */
export const INTEGRATIONS = [
  { id: 'claude', name: 'Claude', section: 'g-claude' },
  { id: 'github', name: 'GitHub', section: 'g-github' },
  { id: 'jenkins', name: 'Jenkins', section: 'g-jenkins' },
  { id: 'homeassistant', name: 'Home Assistant', section: 'g-homeassistant' },
  { id: 'monarch', name: 'Monarch', section: 'g-monarch' },
  { id: 'google', name: 'Google', section: 'g-google' },
  { id: 'cloudflare', name: 'Cloudflare', section: 'g-cloudflare' },
  { id: 'hosts', name: 'Hosts', section: 'g-env' },
  { id: 'infisical', name: 'Infisical', section: 'g-infisical', provider: true },
]

/** The providers set up, by the view: what a *Provider* choice offers beside *Enter*. */
export const providersSetUp = (view) =>
  INTEGRATIONS.filter((i) => i.provider && view?.[i.id]?.configured).map(({ id, name }) => ({ id, name, environment: view[id].environment }))

/**
 * Each status an integration can have (`health.status`, integrations.md *Whether it last
 * worked*), in the words its dot says as tooltip and to a screen reader.
 */
export const HEALTH = {
  connected: 'Connected',
  failing: 'Not connected',
  unchecked: 'Not checked yet',
  unconfigured: 'Not configured',
}

/** A row's dot in the list: hidden until the server has said, so it never claims what nobody read. */
export const HEALTH_DOT = '<span class="int-dot" role="img" hidden></span>'

/** Why a failing integration fails and when, at the top of its page; hidden otherwise. */
export const HEALTH_LINE = '<div class="state int-health" data-state="err" hidden></div>'

/** The same status in words, beside the page's title. */
export const HEALTH_PILL = '<span class="int-pill" hidden></span>'

/**
 * Links that open a service's own page with its form filled in, where the service offers that.
 * GitHub's takes a name, an expiry and each permission; which repos is the one thing it does not.
 * Cloudflare's drops a permission key it does not know without a word, so only four are sent and
 * the step names what is left to add by hand. `argotunnel` is not in Cloudflare's own table of
 * keys, and is untried: if the page opens without Cloudflare Tunnel, it belongs in that step.
 */
const query = (o) => new URLSearchParams(o).toString()
export const GITHUB_TOKEN_URL = `https://github.com/settings/personal-access-tokens/new?${query({
  name: 'Outpost',
  description: 'Outpost: chats read, push and open pull requests',
  expires_in: 366,
  contents: 'write',
  pull_requests: 'write',
  statuses: 'write',
  issues: 'write',
  actions: 'read',
})}`
export const CLOUDFLARE_TOKEN_URL = `https://dash.cloudflare.com/profile/api-tokens?${query({
  permissionGroupKeys: JSON.stringify([
    { key: 'account_settings', type: 'read' },
    { key: 'argotunnel', type: 'edit' },
    { key: 'zone', type: 'read' },
    { key: 'dns', type: 'edit' },
  ]),
  accountId: '*',
  zoneId: 'all',
  name: 'Outpost',
})}`
const GOOGLE_REDIRECT = 'http://localhost:33419/callback'

const link = (href, text, cls = 'btn primary') => `<a class="${cls}" href="${escape(href)}" target="_blank" rel="noopener">${text} ↗</a>`

/** A page on the person's own server: off until its address is typed (`paintOwnLinks`). `{user}` is the form's user. */
const own = (path, text, cls = 'btn') => `<a class="${cls}" data-path="${path}" aria-disabled="true" target="_blank" rel="noopener">${text} ↗</a>`

/** Where such a link goes for the address typed; '' while it is not an http address. */
export function ownLink(address, path, user = '') {
  const base = String(address || '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\/[^/\s]+/i.test(base)) return ''
  return base + path.replace('{user}', encodeURIComponent(user.trim() || 'outpost'))
}

/** The links of one integration's section, following its form's address. */
function paintOwnLinks(g) {
  const { elements } = g.querySelector('.int-form')
  for (const a of g.querySelectorAll('a[data-path]')) {
    const to = ownLink(elements.url.value, a.dataset.path, elements.user?.value)
    if (to) a.href = to
    else a.removeAttribute('href')
    a.setAttribute('aria-disabled', String(!to))
  }
}

/** One part of an integration's page: what it is on the left, its controls on the right. */
export const part = (title, why, does, cls = '') => `
          <div class="int-part${cls ? ` ${cls}` : ''}">
            <div class="int-what"><h4>${title}</h4><p class="why">${why}</p></div>
            <div class="int-does">${does}</div>
          </div>`

/**
 * The numbered steps that set an integration up, its fields in the step that asks for them. A
 * `make` step is work done elsewhere: hidden once there is something saved, when Change is
 * usually a paste, until *Show the steps* (`_paintEdit`).
 */
const step = (title, why, body = '', make = false) => `<li${make ? ' class="make"' : ''}><b>${title}</b>${why ? `<p class="why">${why}</p>` : ''}${body}</li>`
const steps = (...all) => `<ol class="int-steps">${all.join('')}</ol>`

const secretBox = (label = 'Token', name = 'token') =>
  `<div class="provider-choice"></div>
              <div class="row secret-row"><label class="sub grow"><span>${label}</span><input class="input mono" name="${name}" type="password" autocomplete="off" spellcheck="false" /></label></div>`
const box = (label, name, attrs = '') => `<label class="sub grow"><span>${label}</span><input class="input mono" name="${name}" autocomplete="off" autocapitalize="off" spellcheck="false" ${attrs}/></label>`
const row = (...boxes) => `<div class="row">${boxes.join('')}</div>`

/** What a token may do and why, folded under its form, in both states. */
const permissions = (rows, note = '') => `
              <details class="howto">
                <summary>What it may do</summary>
                <table>
                  <tr><th>Permission</th><th>Access</th><th>What Outpost uses it for</th></tr>
                  ${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}
                </table>${note ? `<p>${note}</p>` : ''}
              </details>`

/** The line of what is saved, with Test, Change and what else acts on it. */
const savedLine = (extra = '<button class="btn sm" type="button" data-int="edit">Change</button>') =>
  `<div class="int-saved"><div class="state int-status" data-state="off"></div><span class="int-acts"><button class="btn sm" type="button" data-int="test">Test</button>${extra}</span></div>`

/** The form a Change opens: open for good while nothing is saved. `more` is the direct link to a new token. */
const editor = (fields, { more = '', remove = 'Remove the token', clear = true } = {}) => `
              <div class="int-edit">
              <p class="why int-more">Need a new one? ${more ? `${more} or ` : ''}<button class="int-link" type="button" data-int="steps">${more ? 'show' : 'Show'} the steps</button></p>
              ${fields}
              <div class="row int-buttons"><button class="btn primary" type="submit">Save</button><button class="btn" type="button" data-int="cancel" hidden>Cancel</button>${clear ? `<button class="btn ghost danger" type="button" data-int="clear" hidden>${remove}</button>` : ''}</div>
              </div>`

const SAY = `<div class="state int-say" data-state="off"></div>
              <div class="state int-statuses" data-state="off" hidden></div>
              <div class="state int-required" data-state="off" hidden></div>`

const form = (which, inside) => `<form class="int-form" data-which="${which}">${inside}</form>`

/** The page's head and its parts. The status pill is the list's dot in words (`paintHealth`). */
const section = (which, title, lede, parts) => `
        <section class="group int-page" id="g-${which}">
          <div class="int-head"><h3 class="int-title">${LOGO[which]}${title}</h3><p class="lede">${lede}</p>${HEALTH_PILL}</div>
          ${HEALTH_LINE}${parts}
        </section>`

/** A sign-in on the service's own page: its button, then the link to open and what to paste back. */
const signIn = (start, items, label, cls = 'btn') => `<div class="claude-signin">
                <div class="row"><button class="${cls}" type="button" data-signin="start">${start}</button></div>
                <div class="signin-step" hidden>
                  <ol class="why">${items.map((i) => `<li>${i}</li>`).join('')}</ol>
                  <div class="row"><label class="sub grow"><span>${label}</span><input class="input mono" name="signinCode" autocomplete="off" autocapitalize="off" spellcheck="false" /></label><button class="btn primary" type="button" data-signin="finish">Finish</button><button class="btn ghost" type="button" data-signin="cancel">Cancel</button></div>
                </div>
              </div>`
const SIGNIN_SAY = '<div class="state signin-say" data-state="off"></div>'
const LANDS = 'The page it sends you to will not load. Copy its whole address — it starts <code>http://localhost</code> — paste it here, and Finish.'

/** Each job's level, painted by jenkins-levels.ts once the page is open. */
const LEVELS = part(
  'Jobs',
  'Whether a chat may start or stop a job. <b>Free</b> goes ahead, in a routine too, until what the job runs changes. <b>Ask</b> asks you every time, and is refused where nobody is watching. <b>Off</b> is started only in Jenkins. Any chat can read any job.',
  `<div class="state lvl-say" data-state="off"></div>
            <div class="lvl-rows"></div>`,
  'levels'
)

/**
 * Jenkins's last part: the token it presents when it reports a build. Generated here, not
 * pasted — shown once with a Copy button and the steps to put it in Jenkins, the way GitHub
 * shows a token it has just made — and then only its last four characters, ever (setup.md).
 */
const NOTIFY = part(
  'Build results',
  'Jenkins tells Outpost when a build finishes, so the chat whose work it was hears — woken on a failure, or answered while it waits. Jenkins proves it is Jenkins with a token of its own.',
  `<div class="int-saved"><div class="state notify-status" data-state="off"></div><span class="int-acts"><button class="btn sm" type="button" data-notify="generate">Generate a token</button><button class="btn sm ghost danger" type="button" data-notify="clear" hidden>Remove it</button></span></div>
            <div class="notify-once" hidden>
              <p class="why"><b>Copy it now — Outpost will not show it again.</b> If it is lost, generate a new one.</p>
              <div class="row"><code class="mono notify-value"></code><button class="btn sm" type="button" data-notify="copy">Copy</button></div>
              <ol class="notify-steps">
                <li>In Jenkins, ${own('/manage/credentials/store/system/domain/_/newCredentials', 'add a credential', 'int-own')} (<b>Manage Jenkins</b> › <b>Credentials</b> › <b>System</b> › <b>Global credentials</b> › <b>Add Credentials</b>).</li>
                <li><b>Kind</b>: Secret text. <b>Scope</b>: Global. <b>Secret</b>: paste the token. <b>ID</b>: <code>OUTPOST_NOTIFY_TOKEN</code> — the Jenkinsfile looks it up by that name. <b>Description</b>: Outpost notify token. <b>Create</b>.</li>
                <li>If it replaces an earlier one: open that credential instead, <b>Update</b>, and paste the new secret — the old one stopped working the moment this was generated.</li>
                <li>Add the step below to each job that should report.</li>
              </ol>
              <button class="btn sm" type="button" data-notify="done">Done — I have copied it</button>
            </div>
            <details class="howto">
              <summary>The step a Jenkinsfile needs</summary>
              <p>At the end of the job — in its <code>finally</code> or <code>post { always }</code>, so it runs whether the build passed or not. Wrapped in a <code>try</code>, so Outpost being down never fails a build:</p>
<pre class="mono">try {
  withCredentials([string(credentialsId: 'OUTPOST_NOTIFY_TOKEN', variable: 'OUTPOST_NOTIFY')]) {
    writeFile file: 'outpost-result.json', text: groovy.json.JsonOutput.toJson([
      job: env.JOB_NAME, number: env.BUILD_NUMBER,
      result: currentBuild.currentResult, commit: env.GIT_COMMIT ?: '',
      url: env.BUILD_URL, failed: []  // names of the stages that failed, if you track them
    ])
    sh 'curl -fsS -m 10 --retry 5 --retry-connrefused --retry-delay 2 -H "Authorization: Bearer $OUTPOST_NOTIFY" -H "Content-Type: application/json" --data @outpost-result.json <span class="notify-url"></span>'
  }
} catch (e) { echo "Outpost was not told: \${e}" }</pre>
              <p>A job that does not post is still followed for the builds Outpost starts itself — it asks Jenkins until they finish — but a build a push triggered is heard of only this way.</p>
            </details>`,
  'notify'
)

export const html =
  section(
    'claude',
    'Claude',
    'How chats sign in to Claude: your subscription, or an API key.',
    part(
      'Sign-in',
      'With nothing saved, chats use this machine’s own <code>claude</code> login. That stays behind if Outpost moves, and a chat in a container cannot use it.',
      form(
        'claude',
        // Sign in with Claude: Outpost runs `claude setup-token` itself and keeps the token it
        // prints; nobody copies a token out of a terminal (claude-auth.mjs). Its line is over the
        // form, which folds away once there is a token saved.
        `${savedLine()}${SIGNIN_SAY}
              <div class="int-edit">
              ${signIn('Sign in with Claude', ['<a class="signin-link" target="_blank" rel="noopener">Open this link</a> and sign in to your Claude account.', 'Claude shows a code. Copy it, paste it here, and Finish.'], 'Code', 'btn primary')}
              <p class="why int-or">Or paste a subscription token or an <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noopener">API key ↗</a> yourself:</p>
              <div class="row secret-row"><label class="sub grow"><span>Token</span><input class="input mono" name="token" type="password" autocomplete="off" spellcheck="false" /></label></div>
              <div class="row int-buttons"><button class="btn" type="submit">Save</button><button class="btn" type="button" data-int="cancel" hidden>Cancel</button><button class="btn ghost danger" type="button" data-int="clear" hidden>Remove the token</button></div>
              </div>
              ${SAY}
              <details class="howto">
                <summary>Which to use</summary>
                <ol>
                  <li><b>Your subscription</b> (Pro or Max): chats spend your plan's limits. <b>Sign in with Claude</b> makes a token a year long and keeps it. Or run <code>claude setup-token</code> yourself anywhere and paste the <code>sk-ant-oat…</code> token.</li>
                  <li><b>An API key</b> starts <code>sk-ant-api</code>. Chats are billed per token, and the usage panel has no plan limits to show.</li>
                  <li>Which kind it is is read off the token. Test asks Claude for one word with it.</li>
                  <li>A chat already running keeps the sign-in it started with until it is restarted.</li>
                </ol>
              </details>`
      )
    )
  ) +
  section(
    'github',
    'GitHub',
    'Pull requests, checks and issues, for chats and for unattended runs.',
    part(
      'Token',
      'What your chats use to read, push and open pull requests.',
      form(
        'github',
        `${savedLine()}${editor(
          steps(
            step(
              'Create it on GitHub',
              'The name, a one-year expiry and the permissions are filled in. Under <b>Repository access</b> pick <b>All repositories</b>, so repos added to Outpost later are covered, or choose them. Then <b>Generate token</b>. When it expires every GitHub tool here stops; Test shows the date.',
              row(link(GITHUB_TOKEN_URL, 'Open GitHub, filled in')),
              true
            ),
            step('Paste it here', 'GitHub shows it once.', secretBox())
          ),
          { more: link(GITHUB_TOKEN_URL, 'Make one on GitHub, filled in', 'int-own') }
        )}
              ${SAY}
              ${permissions(
                [
                  ['Contents', 'Read and write', 'clone, fetch, push'],
                  ['Pull requests', 'Read and write', 'a branch’s pull request, opening one'],
                  ['Commit statuses', 'Read and write', 'the checks beside a pull request, and posting Outpost’s own'],
                  ['Issues', 'Read and write', 'reading, filing, commenting on and labelling issues'],
                  ['Actions', 'Read-only', 'how a workflow’s runs went'],
                  ['Metadata', 'Read-only', 'required; GitHub sets it'],
                  ['Workflows', 'Read and write', 'add it by hand, only if a chat will change a repo’s <code>.github/workflows</code>'],
                ],
                'Test also posts one status, <code>outpost/test</code>, on a commit of its own that is on no branch.'
              )}`
      )
    ) + appsHtml
  ) +
  section(
    'jenkins',
    'Jenkins',
    'Chats read builds, start the ones you allow, and hear when one finishes.',
    part(
      'Connection',
      'The Jenkins user Outpost signs in as. Give it one of its own, so the builds it starts read “Started by user outpost”.',
      form(
        'jenkins',
        // The checkout credential is an id, not a secret: every job a chat makes checks its repo out
        // with it, and no chat chooses another (integrations-ci.md). Without it no job is made.
        `${savedLine()}${editor(
          steps(
            step('Your Jenkins address', '', row(box('Jenkins URL', 'url', 'placeholder="https://jenkins.lan" '), box('User', 'user', 'placeholder="outpost" '))),
            step('Make the user', 'Named <code>outpost</code>. Jenkins’s own form opens, empty.', row(own('/manage/securityRealm/addUser', 'Create the user')), true),
            step(
              'Give it permissions',
              'In <b>Authorization</b>, as <b>Matrix-based security</b> (the Matrix Authorization Strategy plugin, if it is not offered). Keep your own account on <b>Overall/Administer</b> before saving, or you lock yourself out. Add the user by its ID and tick what is listed under <b>What it may do</b>, nothing else.',
              row(own('/manage/configureSecurity/', 'Open Security')),
              true
            ),
            step('Make its token', 'Logged in to Jenkins as that user: <b>API Token</b> › <b>Add new Token</b>, name it Outpost, <b>Generate</b>.', row(own('/user/{user}/security/', 'Open its Security page')), true),
            step('Paste it here', 'Jenkins shows it once.', secretBox()),
            step('Checkout credential', 'Optional: the ID of the Jenkins credential that jobs made by chats check their repo out with. Without it chats make no jobs.', row(box('Checkout credential (its ID in Jenkins, for jobs chats make)', 'checkoutCredential', 'placeholder="github-checkout" ')))
          )
        )}
              ${SAY}
              ${permissions([
                ['Overall', 'Read', 'reaching Jenkins at all'],
                ['Job', 'Read', 'jobs and their builds'],
                ['Job', 'ExtendedRead', 'what a job runs, without which none can be free; the Extended Read Permission plugin offers it'],
                ['Job', 'Build, Cancel', 'starting and stopping the jobs you allow'],
                ['Job', 'Create', 'only for chats to make jobs'],
              ])}`
      )
    ) +
      LEVELS +
      NOTIFY
  ) +
  section(
    'homeassistant',
    'Home Assistant',
    'Chats look around the house and change it: rooms, automations, dashboards.',
    part(
      'Connection',
      'The address this machine reaches it on, and its token. A change you ask for in your message runs straight away; one the chat decides on by itself asks you first.',
      form(
        'homeassistant',
        `${savedLine()}${editor(
          steps(
            step('Your Home Assistant address', '', row(box('Home Assistant URL', 'url', 'placeholder="http://homeassistant.local:8123" '))),
            step(
              'Make a user',
              '<b>Add user</b>, named <code>Outpost</code>, as an <b>administrator</b>: editing automations, dashboards and rooms needs one. Its changes then show under its own name in the logbook, and it can be switched off alone.',
              row(own('/config/users', 'Open Users')),
              true
            ),
            step('Make its token', 'Logged in as that user: <b>Long-lived access tokens</b> › <b>Create token</b>, named Outpost.', row(own('/profile/security', 'Open its Security page')), true),
            step('Paste it here', 'Home Assistant shows it once.', secretBox())
          )
        )}
              ${SAY}`
      )
    )
  ) +
  section(
    'monarch',
    'Monarch',
    'Your money in Monarch, for a chat to summarize and plan with: accounts, transactions, budgets, cash flow, recurring bills.',
    part(
      'Account',
      'Connected on Monarch’s own page; Outpost never sees your password. A chat reads freely, and every change asks you first.',
      // Connected on Monarch's own page, the address it lands on pasted back (monarch/client.mjs).
      form(
        'monarch',
        `${savedLine('<button class="btn sm ghost danger" type="button" data-int="clear" hidden>Disconnect</button>')}
              ${signIn('Connect to Monarch', ['<a class="signin-link" target="_blank" rel="noopener">Open Monarch’s page</a>, sign in if it asks, and allow Outpost to read and change your data.', LANDS], 'Address')}
              ${SIGNIN_SAY}
              ${SAY}
              <p class="why">Test counts the tools Monarch offers. <b>Disconnect</b> withdraws Outpost’s access; so does removing it in Monarch’s own settings.</p>`
      )
    )
  ) +
  section(
    'google',
    'Google',
    'Your Drive, Docs, Sheets, Calendar and Tasks, for a chat to find, read and write, and your Gmail to read only.',
    // The client the owner made in Google Cloud, then Connected on Google's own page, the address
    // it lands on pasted back (google/client.mjs). One form over both parts: the sign-in uses the client.
    form(
      'google',
      part(
        'Client',
        'The Google Cloud client Outpost signs in through. You make it once.',
        `<label class="check"><input type="checkbox" name="workspace" /> A Google Workspace account (work or school), not a personal one</label>
              <div class="int-saved"><div class="state int-client" data-state="off"></div><span class="int-acts"><button class="btn sm" type="button" data-int="edit">Change</button></span></div>${editor(
          // Two ways to make the client, shown by the Workspace box: Google's one-page setup for a
          // personal account, the console's own steps for a Workspace one.
          `<div class="int-guide" data-google="personal">${steps(
            step(
              'Set up Google Cloud',
              'Signed in as the account chats should use. The page has the APIs chosen already; pick a project, or <b>Create a new project</b>.',
              row(link('https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true', 'Open Google, APIs chosen'))
            ),
            step(
              'Name the client <code>Outpost</code>',
              `Under <b>Authorized redirect URIs</b>, <b>+ Add URI</b>: <code class="redirect">${GOOGLE_REDIRECT}</code>. Keep <b>Use this client for an AI-powered agent</b> ticked, accept the policy and <b>Continue</b>.`,
              row('<button class="btn" type="button" data-int="copy-redirect">Copy the redirect address</button>')
            )
          )}</div>
              <div class="int-guide" data-google="workspace" hidden>${steps(
                step(
                  'Set up a project',
                  'Make one or pick one, then turn on the APIs and their MCP servers.',
                  row(
                    link('https://console.cloud.google.com/projectcreate', 'New project', 'btn'),
                    link('https://console.cloud.google.com/flows/enableapi?apiid=drive.googleapis.com,docs.googleapis.com,sheets.googleapis.com,calendar-json.googleapis.com,tasks.googleapis.com,gmail.googleapis.com', 'Turn on the APIs', 'btn'),
                    link('https://console.cloud.google.com/flows/enableapi?apiid=drivemcp.googleapis.com,docsmcp.googleapis.com,sheetsmcp.googleapis.com,calendarmcp.googleapis.com,tasksmcp.googleapis.com,gmailmcp.googleapis.com', 'Turn on the MCP servers', 'btn')
                  )
                ),
                step('Name the app', '<b>Google Auth Platform</b> › <b>Branding</b> › <b>Get started</b>: app name <code>Outpost</code> and your email. <b>Audience</b>: <b>Internal</b>, so only your organization, and no sign-in that runs out every week.'),
                step(
                  'Make the client',
                  `<b>Clients</b> › <b>Create client</b> › <b>Web application</b>, named <code>Outpost</code>. Under <b>Authorized redirect URIs</b>, add <code class="redirect">${GOOGLE_REDIRECT}</code>. Tick <b>Use this client for an AI-powered agent</b>, then <b>Create</b>. If your organization limits apps, its admin allows this one in the Admin console › <b>Security</b> › <b>API controls</b>.`,
                  row('<button class="btn" type="button" data-int="copy-redirect">Copy the redirect address</button>')
                )
              )}</div>
              ${row(box('Client ID', 'clientId', 'placeholder="….apps.googleusercontent.com" '))}
              ${secretBox('Client secret', 'clientSecret')}`,
          { clear: false }
        )}
              <div class="state int-say" data-state="off"></div>`
      ) +
        part(
          'Account',
          'Making a doc or an event goes ahead. An edit you did not ask for asks once per file. Deleting, sharing and inviting people always ask.',
          `${savedLine('<button class="btn sm ghost danger" type="button" data-int="clear" hidden>Disconnect</button>')}
              ${signIn('Connect to Google', ['<a class="signin-link" target="_blank" rel="noopener">Open Google’s page</a>, pick the account, and tick every box it lists. If it warns the app is not verified, it is your own: <b>Advanced</b> › <b>Go to Outpost</b>.', LANDS], 'Address')}
              ${SIGNIN_SAY}
              <p class="why">Outpost never sends, deletes or labels mail. <b>Disconnect</b> withdraws its access; so does removing it under your Google Account › <b>Security</b>.</p>
              <div class="state int-statuses" data-state="off" hidden></div><div class="state int-required" data-state="off" hidden></div>`
        )
    )
  ) +
  section(
    'cloudflare',
    'Cloudflare',
    'Chats read and change DNS records, tunnel routes and firewall rules.',
    part(
      'Token',
      'What chats may reach is what this token allows. A change you name in your message runs straight away; anything else asks once for the whole plan, and spending money always asks.',
      form(
        'cloudflare',
        `${savedLine()}${editor(
          steps(
            step(
              'Create it on Cloudflare',
              'The name and most permissions are filled in: check them against <b>What it may do</b>, since Cloudflare leaves out one it does not know without saying so. Add <b>User Details: Read</b> by hand, and <b>Zone WAF: Edit</b> if chats should change firewall rules. Leave <b>Client IP address filtering</b> empty.',
              row(link(CLOUDFLARE_TOKEN_URL, 'Open Cloudflare, filled in')),
              true
            ),
            step('Paste it here', 'Cloudflare shows it once.', secretBox())
          ),
          { more: link(CLOUDFLARE_TOKEN_URL, 'Make one on Cloudflare, mostly filled in', 'int-own') }
        )}
              ${SAY}
              ${permissions(
                [
                  ['Account Settings', 'Read', 'finding your account'],
                  ['Cloudflare Tunnel', 'Edit', 'a tunnel’s public hostnames'],
                  ['Zone', 'Read', 'listing your domains'],
                  ['DNS', 'Edit', 'records'],
                  ['User Details', 'Read', 'add by hand: Cloudflare’s own search tools check whose token it is'],
                  ['Zone WAF', 'Edit', 'add by hand, only if chats should change firewall rules'],
                ],
                'Read instead of Edit for anything chats should only look at; never <b>API Tokens</b>, <b>Billing</b> or <b>Memberships</b>. Cloudflare’s search tools refuse a token filtered by IP address. When it expires every Cloudflare tool stops; Test shows the date.'
              )}`
      )
    )
  )

/** The providers' sections, after Hosts' in the page as in the list. */
export const providersHtml = section(
  'infisical',
  'Infisical',
  'Optional. Outpost reads keys from your Infisical, so each is saved in one place. It can only read there, never change anything.',
  part(
    'Login',
    'A machine identity of its own, which can read only the projects you add it to.',
    form(
      'infisical',
      `${savedLine()}${editor(
        steps(
          step('Make the identity', 'In Infisical, your organization’s <b>Access Control</b> › <b>Machine Identities</b> › <b>Create</b>: named <code>Outpost</code>, with the lowest organization role offered.', '', true),
          step('Give it Universal Auth', 'Copy its <b>Client ID</b>. <b>Add Client Secret</b> and copy that too, as it is shown once. Set it no expiry and no limit of uses, or Outpost stops reading when it runs out.', '', true),
          step('Add it to each project', '<b>Access Control</b> › <b>Machine Identities</b> › <b>Add Machine Identity to Project</b> › <b>Assign Existing</b>, pick <code>Outpost</code>, with the role <b>Viewer</b>.', '', true),
          step(
            'Fill it in here',
            '',
            `<div class="provider-fields">
              ${row(box('Infisical URL', 'url', 'placeholder="https://app.infisical.com" '))}
              <div class="row"><label class="sub"><span>Environment</span><select class="select" name="environment">${environmentOptions('prod')}</select></label></div>
              ${row(box('Client ID', 'clientId'))}
              ${row(box('Client secret', 'clientSecret', 'type="password" '))}
            </div>`
          )
        ),
        { remove: 'Remove' }
      )}
              ${SAY}`
    )
  )
)

export const methods = {
  /**
   * The server's view (`{ github, jenkins, … }`, each with `configured`) on opening Settings:
   * every status drawn and every form filled.
   */
  setIntegrations(i) {
    this.drawIntegrations(i)
    for (const which of FORMS) this.fillIntegration(which)
  },

  /**
   * The statuses, buttons and placeholders of every section. It writes no field, so whatever
   * changes the view after opening keeps what is typed and not yet saved.
   */
  drawIntegrations(i) {
    // A new answer is newer than any read of the dots still on its way (`refreshHealth`).
    if (i !== this.integrations) this.healthReads = (this.healthReads || 0) + 1
    this.integrations = i
    this.paintHealth(i)
    this.loadJobLevels()
    this.paintGithubApps(i?.github?.apps || [])
    for (const which of FORMS) {
      const g = this.$(`#g-${which}`)
      const it = i?.[which] || {}
      this._paintEdit(which)
      // Infisical's status line follows its health, so `paintHealth` draws it.
      if (which === 'infisical') {
        this._paintInfisicalForm(g, it)
        continue
      }
      const status = g.querySelector('.int-status')
      status.dataset.state = it.configured ? 'on' : 'off'
      if (which === 'monarch') {
        this._paintMonarch(g, it, status)
        continue
      }
      if (which === 'google') {
        this._paintGoogle(g, it, status)
        continue
      }
      status.textContent =
        which === 'claude'
          ? it.configured
            ? `${it.kind === 'api' ? 'API key' : 'Subscription token'} saved — ending ${it.hint}. Chats sign in with it.`
            : it.named
              ? 'The settings name a token this machine does not have — paste it again. Until then chats use this machine’s own login.'
              : 'Nothing saved — chats use this machine’s own claude login'
          : it.ref
            ? `${INTEGRATIONS.find((p) => p.id === it.ref.provider)?.name || it.ref.provider} — ${it.hint}`
            : it.configured
              ? `Token ${providersSetUp(i).length ? 'entered' : 'saved'} — ending ${it.hint}`
              : 'No token yet'
      const form = g.querySelector('.int-form')
      form.elements.token.placeholder = it.configured
        ? 'Paste a new token to replace it'
        : { claude: 'Paste a subscription token (sk-ant-oat…) or an API key (sk-ant-api…)', github: 'Paste a GitHub token', jenkins: 'Paste a Jenkins API token', homeassistant: 'Paste a long-lived access token', cloudflare: 'Paste a Cloudflare API token' }[which]
      form.querySelector('[data-int=clear]').hidden = !it.configured
      if (which === 'jenkins') {
        const n = g.querySelector('.notify-status')
        n.dataset.state = it.notifyConfigured ? 'on' : 'off'
        n.textContent = it.notifyConfigured ? `Token made — ending ${it.notifyHint}` : 'No token yet — Jenkins cannot report builds'
        g.querySelector('[data-notify=generate]').textContent = it.notifyConfigured ? 'Generate a new one' : 'Generate a token'
        g.querySelector('[data-notify=clear]').hidden = !it.notifyConfigured
        // Where the Jenkinsfile posts: this page's own address, which is how Jenkins reaches it too.
        for (const el of g.querySelectorAll('.notify-url')) el.textContent = `${location.origin}/api/jenkins/notify`
      }
    }
    this._paintProviderChoices()
  },

  /**
   * What is saved is one line with Test and Change; its form is open while nothing is, or after
   * Change (`editing`), and shut again by that form's own Save, Remove or Cancel. With something
   * saved its steps done elsewhere stay folded until asked for (`'steps'`). Monarch has no form.
   */
  _paintEdit(which) {
    const g = this.$(`#g-${which}`)
    const form = g.querySelector('.int-form')
    const saved = isSaved(which, this.integrations?.[which])
    // Claude's Test answers with nothing saved too: by this machine's own login.
    form.querySelector('[data-int=test]').hidden = which !== 'claude' && !this.integrations?.[which]?.configured
    if (which === 'monarch') return
    const editing = this.editing?.[which]
    const edit = form.querySelector('.int-edit')
    edit.hidden = saved && !editing
    edit.dataset.brief = String(Boolean(saved && editing !== 'steps'))
    const change = form.querySelector('[data-int=edit]')
    change.hidden = !saved
    change.setAttribute('aria-expanded', String(!edit.hidden))
    form.querySelector('[data-int=cancel]').hidden = !saved
    form.querySelector('[type=submit]').textContent = saved || which === 'google' ? 'Save' : 'Save and test'
    if (which === 'jenkins' || which === 'homeassistant') paintOwnLinks(g)
  },

  /**
   * Each form's *Provider* choice, and Keys and tokens, which names each entry's provider once one
   * is set up. A choice keeps what was pressed and picked in it.
   */
  _paintProviderChoices() {
    const providers = providersSetUp(this.integrations)
    for (const [which, choice] of Object.entries(this.choices || {})) {
      const it = this.integrations?.[which] || {}
      choice.draw({ providers, saved: which === 'google' ? { ref: it.secretRef, hint: it.secretHint } : { ref: it.ref, hint: it.hint } })
    }
    this._paintNotifyChoices?.()
    this._paintEnvChoices?.()
    if (this.secrets) this.paintSecrets()
  },

  /**
   * One form's fields from the view already drawn, its secret field blanked. Only for opening
   * Settings and for that form's own Save or Remove: it overwrites what is typed.
   */
  fillIntegration(which) {
    // Monarch's form has nothing kept in it.
    if (which === 'monarch') return
    this.choices?.[which]?.reset()
    if (this.editing) this.editing[which] = ''
    this._fillFields(which)
    this._paintEdit(which)
  },

  _fillFields(which) {
    const g = this.$(`#g-${which}`)
    const it = this.integrations?.[which] || {}
    const { elements } = g.querySelector('.int-form')
    if (which === 'infisical') {
      const environment = it.environment || 'prod'
      elements.url.value = it.url || ''
      elements.environment.innerHTML = environmentOptions(environment)
      elements.environment.value = environment
      elements.clientId.value = it.clientId || ''
      elements.clientSecret.value = ''
      return
    }
    if (which === 'google') {
      elements.clientId.value = it.clientId || ''
      elements.clientSecret.value = ''
      elements.workspace.checked = Boolean(it.workspace)
      this._googleSteps(g, Boolean(it.workspace))
      return
    }
    elements.token.value = ''
    if (which === 'homeassistant' || which === 'jenkins') elements.url.value = it.url || ''
    if (which === 'jenkins') {
      elements.user.value = it.user || ''
      elements.checkoutCredential.value = it.checkoutCredential || ''
    }
  },

  /**
   * The list's dots, and on a failing integration's page why and when. It writes nothing else, so
   * it is safe over a half-typed form.
   */
  paintHealth(i) {
    for (const { id, section } of INTEGRATIONS) {
      const health = i?.[id]?.health
      const words = HEALTH[health?.status]
      const dot = this.$(`.set-int .set-link[data-integration="${id}"] .int-dot`)
      dot.hidden = !words
      if (words) {
        dot.dataset.health = health.status
        dot.title = words
        dot.setAttribute('aria-label', words)
      }
      const pill = this.$(`#${section} .int-pill`)
      pill.hidden = !words
      pill.dataset.health = health?.status || ''
      pill.textContent = words || ''
      const line = this.$(`#${section} .int-health`)
      line.hidden = health?.status !== 'failing'
      line.textContent = line.hidden ? '' : this._whyFailing(id, health)
    }
    this._paintInfisical(i?.infisical)
  },

  /**
   * Infisical's status: how many keys come from it, and while it does not answer, since when. Part
   * of `paintHealth`, so a Test or a read of the statuses brings it up to date.
   */
  _paintInfisical(it) {
    if (!it) return
    const status = this.$('#g-infisical .int-status')
    const keys = it.keys === 1 ? '1 key comes from here' : it.keys ? `${it.keys} keys come from here` : 'no key comes from here yet'
    const { status: health, down, answeredAt } = it.health || {}
    const [text, state] = !it.configured
      ? [it.url && !it.secret ? 'No client secret for this address — paste it and Save' : 'Not set up', 'off']
      : down
        ? [`Infisical does not answer — ${answeredAt ? `it last answered ${shortTime(answeredAt)}` : 'it has not answered yet'}${it.keys ? `. ${keys}; the values last read go on being used` : ''}`, 'err']
        : health === 'failing'
          ? [`Infisical refuses this login — ${keys}`, 'err']
          : health === 'connected'
            ? [`Connected — ${keys}`, 'on']
            : [`Saved, not checked yet — ${keys}`, 'off']
    status.dataset.state = state
    status.textContent = text
  },

  /** Infisical's placeholder and Remove: its secret is never shown back, not even its end. */
  _paintInfisicalForm(g, it) {
    const form = g.querySelector('.int-form')
    form.elements.clientSecret.placeholder = it.secret ? 'Saved — paste a new one to replace it' : 'Paste the client secret'
    form.querySelector('[data-int=clear]').hidden = !(it.url || it.secret)
  },

  /**
   * The server's reasons are fixed sentences. For Hosts it lists every host it has a failure of
   * (`failing`); one whose Test failed on this page with no such record is named after them.
   */
  _whyFailing(id, { reason, at, failing = [] }) {
    const when = (t) => (t ? ` (${shortTime(t)})` : '')
    if (id !== 'hosts') return `${HEALTH.failing}${reason ? ` — ${reason}` : ''}${when(at)}`
    const said = `${HEALTH.failing} — ${failing.map((h) => `${h.name}: ${h.reason}${when(h.at)}`).join('; ')}`
    const listed = new Set(failing.map((h) => h.name))
    const others = (this.environments || []).map((e) => e.name).filter((n) => this.results?.get(n)?.ok === false && !listed.has(n))
    return others.length ? `${said}. Also failed a Test on this page: ${others.join(', ')}` : said
  },

  /**
   * Read the statuses again and draw them: Keys and tokens can remove an entry or type over it,
   * which no health says, and a Save sends nothing for the key it believes saved already. No field
   * is written. A read that another answer has overtaken is dropped.
   */
  async refreshHealth() {
    const read = (this.healthReads = (this.healthReads || 0) + 1)
    let fresh
    try {
      fresh = (await fetchIntegrations()).integrations || {}
    } catch {
      return // The page keeps what it last said; the action that asked has its own line.
    }
    if (read !== this.healthReads) return
    // Before the opening read has answered there are no forms to draw over, only the dots.
    if (!this.integrations) return this.paintHealth(fresh)
    this.drawIntegrations(fresh)
  },

  /**
   * Monarch: connected or not, and whether Monarch let it change things — no token was pasted, so
   * there is no end of one to show. A sign-in from before changes were asked for reads only, and
   * says how to change that.
   */
  _paintMonarch(g, it, status) {
    status.textContent = !it.configured
      ? 'Not connected'
      : it.writes
        ? 'Connected — chats can read your Monarch data, and change it when you say yes'
        : 'Connected to read only — Connect again to let chats change things, each asked of you first'
    const form = g.querySelector('.int-form')
    form.querySelector('[data-int=clear]').hidden = !it.configured
    form.querySelector('[data-signin=start]').textContent = it.configured ? 'Connect again' : 'Connect to Monarch'
  },

  /**
   * Google: whether the client is saved, then whether Outpost is signed in and as whom — no token
   * was pasted, and the client's secret is never shown back, not even its end.
   */
  _paintGoogle(g, it, status) {
    const NAMES = { drive: 'Drive', calendar: 'Calendar', docs: 'Docs', sheets: 'Sheets', tasks: 'Tasks', gmail: 'Gmail' }
    const missing = (it.missing || []).map((s) => NAMES[s] || s)
    status.textContent = it.configured
      ? `Connected${it.account ? ` as ${it.account}` : ''} — chats can use your Drive, Docs, Sheets, Calendar and Tasks, and read Gmail${missing.length ? `. Not allowed yet: ${missing.join(', ')} — Connect again to add ${missing.length === 1 ? 'it' : 'them'}` : ''}`
      : it.client
        ? 'Client saved — Connect to sign in'
        : 'Not connected — save the client first'
    const client = g.querySelector('.int-client')
    client.dataset.state = it.client ? 'on' : 'off'
    client.textContent = it.client ? `${it.clientId || 'Client saved'} — secret ${it.secretRef ? `from ${INTEGRATIONS.find((p) => p.id === it.secretRef.provider)?.name || it.secretRef.provider}, ${it.secretHint}` : 'saved'}` : 'No client yet'
    const form = g.querySelector('.int-form')
    form.querySelector('[data-signin=start]').disabled = !it.client
    form.elements.clientSecret.placeholder = it.client ? 'Saved — paste a new one to replace it' : 'Paste the client secret'
    form.querySelector('[data-int=clear]').hidden = !it.configured
    form.querySelector('[data-signin=start]').textContent = it.configured ? 'Connect again' : 'Connect to Google'
  },

  /** The Workspace box picks which setup steps show. */
  _googleSteps(g, workspace) {
    g.querySelector('[data-google=personal]').hidden = workspace
    g.querySelector('[data-google=workspace]').hidden = !workspace
  },

  _wireIntegrations() {
    this.choices = {}
    this.editing = {}
    for (const form of this.el.querySelectorAll('.int-form[data-which]')) {
      const which = form.dataset.which
      const { name } = INTEGRATIONS.find((i) => i.id === which)
      if (PICKS[which]) this.choices[which] = providerChoice(form.querySelector('.provider-choice'), form.querySelector('.secret-row'))
      // Claude's sign-in is its own route: a pasted credential whose kind the server reads.
      const save = (body) => (which === 'claude' ? saveClaudeAuth(body) : saveIntegrations({ which, ...body }))
      // Google's Test and Disconnect are the account's, a part below its client's own line.
      const ofAccount = which === 'google' ? '.signin-say' : '.int-say'
      const say = (text, kind = 'off', line = '.int-say') => {
        const el = form.querySelector(line)
        el.dataset.state = kind
        el.textContent = text
        sayProbe('.int-statuses', null)
        sayProbe('.int-required', null)
      }
      // GitHub's Test: whether the token may write commit statuses, and read what a branch
      // requires, each on a line of its own so a refusal does not read as a token that does not work.
      const sayProbe = (line, s) => {
        const el = form.querySelector(line)
        el.hidden = !s
        el.dataset.state = s?.ok ? 'on' : s?.ok === false ? 'err' : 'off'
        el.textContent = s?.text || ''
      }
      // The store gained or lost a token; Secrets lists it, so it is read again.
      const stored = (res) => {
        this.drawIntegrations(res.integrations)
        fetchSecrets()
          .then((r) => this.setSecrets(r.secrets || []))
          .catch(() => {})
      }
      // A Save or Remove also fills its own form, and no other.
      const saved = (res) => {
        stored(res)
        this.fillIntegration(which)
      }
      form.addEventListener('submit', async (e) => {
        e.preventDefault()
        // Monarch has nothing to save: Enter in its form is not a Save of an empty token.
        if (which === 'monarch') return
        // Google's is the client: its id, its secret when one is pasted, and the Workspace box.
        const { elements } = form
        const body =
          which === 'google'
            ? { clientId: elements.clientId.value, workspace: elements.workspace.checked }
            : which === 'infisical'
              ? { url: elements.url.value, environment: elements.environment.value, clientId: elements.clientId.value, clientSecret: elements.clientSecret.value }
              : {}
        // The secret: typed in the box, or the key picked from a provider.
        const field = PICKS[which] || (which === 'claude' ? 'token' : '')
        try {
          if (field) Object.assign(body, this.choices[which]?.body(field, elements[field].value) ?? { [field]: elements[field].value })
        } catch (err) {
          return say(err.message, 'err')
        }
        if (body.ref) say('Reading the key…')
        if (which === 'jenkins') Object.assign(body, { url: form.elements.url.value, user: form.elements.user.value, checkoutCredential: form.elements.checkoutCredential.value })
        if (which === 'homeassistant') body.url = form.elements.url.value
        // The first Save is tested at once, as its button says; a later one is left to the person.
        const first = which !== 'google' && !isSaved(which, this.integrations?.[which])
        try {
          saved(await save(body))
          say(`${name} saved`, 'on')
          if (first && isSaved(which, this.integrations?.[which])) await test(form.querySelector('[data-int=test]'))
        } catch (err) {
          say(err.message || 'Could not save that', 'err')
        }
      })
      // The links into a server of the person's own follow its address as it is typed.
      if (which === 'jenkins' || which === 'homeassistant') form.addEventListener('input', () => paintOwnLinks(form.closest('.group')))
      // The Workspace box changes the steps at once, and is kept: it is a choice, not a credential.
      form.elements.workspace?.addEventListener('change', async () => {
        const g = form.closest('.group')
        this._googleSteps(g, form.elements.workspace.checked)
        try {
          this.drawIntegrations((await saveIntegrations({ which, workspace: form.elements.workspace.checked })).integrations)
        } catch (err) {
          say(err.message || 'Could not save that', 'err')
        }
      })
      // Enter in the sign-in's code box is Finish, not the form's Save of an empty token field.
      form.elements.signinCode?.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return
        e.preventDefault()
        form.querySelector('[data-signin=finish]').click()
      })
      form.addEventListener('click', async (e) => {
        const sb = e.target.closest('button[data-signin]')
        if (sb) return this._signIn(which, form, sb, stored)
        const b = e.target.closest('button[data-int]')
        if (!b) return
        const act = b.dataset.int
        if (act === 'cancel') {
          say('')
          return this.fillIntegration(which)
        }
        if (act === 'edit' || act === 'steps') {
          // Change again shuts the form and keeps what is typed in it; Cancel puts it back.
          this.editing[which] = act === 'steps' ? 'steps' : this.editing[which] ? '' : 'fields'
          return this._paintEdit(which)
        }
        if (act === 'copy-redirect') {
          try {
            await copyText(b.closest('li').querySelector('code.redirect'))
            b.textContent = 'Copied'
            setTimeout(() => (b.textContent = 'Copy the redirect address'), 1500)
          } catch {
            say('Could not reach the clipboard — select the address and copy it', 'err')
          }
          return
        }
        if (act === 'clear') {
          try {
            saved(await save({ clear: true }))
            say(which === 'monarch' || which === 'google' ? `Disconnected — Outpost’s access to ${name} is withdrawn` : which === 'infisical' ? 'Infisical removed' : 'Token removed', 'off', ofAccount)
          } catch (err) {
            say(err.message || 'Could not remove it', 'err', ofAccount)
          }
          return
        }
        await test(b)
      })
      const test = async (b) => {
        b.disabled = true
        say(`Testing ${name}…`, 'off', ofAccount)
        try {
          const r = await testIntegration(which)
          // The expiry is the one thing about a token nobody can see on GitHub's page without
          // going looking, and the thing that stops everything when it passes.
          const expires = r.expiresAt ? ` · token expires ${new Date(r.expiresAt).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}` : r.expires ? ` · token expires ${r.expires}` : ''
          const ok =
            which === 'claude'
              ? `Claude answered “${r.answer}”, signed in with ${r.via}`
              : which === 'github'
                ? `Connected — logged in as ${r.login}${expires}`
                : which === 'homeassistant'
                  ? `Connected to ${r.name || 'Home Assistant'} ${r.version} as ${r.user}${r.admin ? '' : ' — not an administrator, so chats can look but not change automations, dashboards or rooms'}`
                  : which === 'monarch'
                    ? `Connected — Monarch offers ${r.tools} tool${r.tools === 1 ? '' : 's'}: ${r.reads} to read, ${r.changes} to change${r.writes ? ', each asked of you first' : ', which this sign-in may not use — Connect again'}`
                    : which === 'google'
                      ? `Connected${r.account ? ` as ${r.account}` : ''} — Drive answered, and Google offers ${r.tools} tools: ${r.reads} to read, ${r.changes} to change${r.missing?.length ? `. Not reached: ${r.missing.join('; ')}` : ''}${r.notGranted?.length ? `. Not allowed by this sign-in: ${r.notGranted.join(', ')} — Connect again` : ''}`
                      : which === 'infisical'
                        ? r.projects?.length
                          ? `Infisical answers. This login can read: ${r.projects.join(', ')}`
                          : 'Infisical answers, but this login can read no project — add the machine identity to each project Outpost may read'
                        : which === 'cloudflare'
                        ? `Connected — the token reaches ${r.zoneCount} zone${r.zoneCount === 1 ? '' : 's'}${r.zones?.length ? `: ${r.zones.slice(0, 5).join(', ')}${r.zoneCount > 5 ? '…' : ''}` : ''}${expires}${r.docs ? `. Finding endpoints will not work: ${r.docs}` : ''}`
                        : `Connected — ${r.jobs?.length} job${r.jobs?.length === 1 ? '' : 's'} visible${r.opens?.length ? `. But this login can open ${r.opens.join(' and ')}, so it can do more than read and build jobs — give Outpost a Jenkins user of its own` : ''}`
          // A token that can only read is the usual first mistake, and a Jenkins login that can
          // administer the usual second: each said as a warning, not a pass.
          const short = (which === 'homeassistant' && r.ok && !r.admin) || (which === 'cloudflare' && r.ok && (r.docs || !r.zoneCount)) || (which === 'jenkins' && r.ok && r.opens?.length) || (which === 'infisical' && r.ok && !r.projects?.length)
          say(r.ok ? ok : which === 'claude' ? `${r.error} (signed in with ${r.via})` : r.error, r.ok && !short ? 'on' : 'err', ofAccount)
          if (r.statuses) sayProbe('.int-statuses', r.statuses)
          if (r.required) sayProbe('.int-required', r.required)
        } catch (err) {
          say(err.message || 'That did not work', 'err', ofAccount)
        } finally {
          b.disabled = false
          this.refreshHealth()
        }
      }
    }
    this._wireJenkinsNotify()
    this._wireJobLevels()
  },

  /**
   * The Jenkins jobs and their levels (`LevelsList`). Read only while Jenkins is the integration
   * open, since it asks Jenkins and fetches repos: when it opens (`fresh`), and when Jenkins's own
   * settings change.
   */
  async loadJobLevels({ fresh = false } = {}) {
    if (this.page !== 'integrations' || this.integration !== 'jenkins' || !this.integrations) return
    const j = this.integrations.jenkins || {}
    const key = [j.configured, j.url, j.user, j.hint].join('|')
    if (!fresh && key === this.levelsFor) return
    this.levelsFor = key
    if (!j.configured || !j.url) return this.levels.clear('Jenkins is not set up yet.')
    await this.levels.load()
  },

  _sayLevel(text, kind = 'off') {
    const say = this.$('#g-jenkins .lvl-say')
    say.dataset.state = kind
    say.textContent = text
    say.hidden = !text
  },

  /** A level chosen, a waiting job confirmed or declined: sent by `LevelsList`, which says what to draw. */
  _wireJobLevels() {
    const box = this.$('#g-jenkins .lvl-rows')
    const rowOf = (job) => [...box.querySelectorAll('.lvl-row')].find((el) => el.dataset.job === job)
    this.levels = new LevelsList(
      { list: fetchJenkinsLevels, one: fetchJenkinsLevel, save: saveJenkinsLevel },
      {
        all: (html) => (box.innerHTML = html),
        one: (job, html) => {
          const el = rowOf(job)
          if (el) el.outerHTML = html
        },
        hold: (job) => {
          for (const el of rowOf(job)?.querySelectorAll('select, button') || []) el.disabled = true
        },
        say: (text, kind) => this._sayLevel(text, kind),
      }
    )
    box.addEventListener('change', (e) => {
      const row = e.target.closest('.lvl-row')
      if (row) this.levels.send(row.dataset.job, { level: e.target.value })
    })
    box.addEventListener('click', (e) => {
      const act = e.target.closest('button[data-level]')?.dataset.level
      if (!act) return
      if (act === 'found') return this.levels.found()
      this.levels.send(e.target.closest('.lvl-row').dataset.job, act === 'confirm' ? { level: 'free' } : act === 'decline' ? { decline: true } : { move: act === 'move-yes' ? 'yes' : 'no' })
    })
  },

  /**
   * Sign in with Claude, and Connect Monarch or Google: Start answers the link to sign in with,
   * the code Claude then shows — or the address Monarch's or Google's page lands on — is pasted
   * back, and the server saves the token it gets; the page never holds it.
   */
  async _signIn(which, form, b, stored) {
    const how =
      which === 'google'
        ? {
            start: startGoogleSignIn,
            finish: finishGoogleSignIn,
            asking: 'Asking Google for its consent page…',
            done: (r) => {
              const g = r.integrations?.google || {}
              this.onToast('Connected to Google')
              say(`Connected${g.account ? ` as ${g.account}` : ''}. Press Test to check Drive answers.`, 'on')
            },
          }
        : which === 'monarch'
        ? {
            start: startMonarchSignIn,
            finish: finishMonarchSignIn,
            asking: 'Asking Monarch for its approval page…',
            done: (r) => {
              this.onToast('Connected to Monarch')
              say(`Connected — Outpost may read your Monarch data${r.integrations?.monarch?.writes ? ', and change it when you say yes' : ', but Monarch did not allow changes'}. Press Test to see the tools Monarch offers.`, 'on')
            },
          }
        : {
            start: startClaudeSignIn,
            finish: finishClaudeSignIn,
            asking: 'Asking Claude for a sign-in link…',
            done: (r) => {
              const c = r.integrations?.claude || {}
              this.onToast(`Signed in to Claude — token ending ${c.hint}`)
              say(`Signed in — subscription token saved, ending ${c.hint}. New chats sign in with it; press Test to check it answers.`, 'on')
            },
          }
    const step = form.querySelector('.signin-step')
    // Said beside the button that was pressed: the form's own line is under the token field,
    // off the screen of a phone, and a sign-in that ended with no word was the first report.
    const out = form.querySelector('.signin-say')
    const say = (text, kind = 'off') => {
      out.dataset.state = kind
      out.textContent = text
    }
    const act = b.dataset.signin
    if (act === 'cancel') {
      step.hidden = true
      say('')
      return
    }
    b.disabled = true
    try {
      if (act === 'start') {
        say(how.asking)
        step.hidden = true
        const r = await how.start()
        if (!r.ok) return say(r.error || 'Could not start a sign-in', 'err')
        form.querySelector('.signin-link').href = r.url
        form.elements.signinCode.value = ''
        step.hidden = false
        say('')
      } else if (act === 'finish') {
        say('Finishing the sign-in — this can take a few seconds…')
        const r = await how.finish(form.elements.signinCode.value)
        if (!r.ok) {
          // The program ends on a refusal: the link is spent, so the step goes and Start is again the way.
          step.hidden = true
          this.onToast('Sign-in did not finish', 'err')
          return say(r.error || 'That did not work', 'err')
        }
        step.hidden = true
        // Claude's sign-in saves the token its form is for, so the form shuts as after a Save.
        if (which === 'claude') this.editing.claude = ''
        stored(r)
        how.done(r)
      }
    } catch (err) {
      say(err.message || 'That did not work', 'err')
    } finally {
      b.disabled = false
    }
  },

  /**
   * Jenkins's Build results: Generate, the token shown once with Copy and the steps for
   * Jenkins, Done to put it away, and Remove. A token already made is replaced only on a
   * second press, because the copy in Jenkins stops working the moment it is.
   */
  _wireJenkinsNotify() {
    const g = this.$('#g-jenkins .notify')
    const once = g.querySelector('.notify-once')
    const value = g.querySelector('.notify-value')
    const status = g.querySelector('.notify-status')
    const say = (text, kind = 'off') => {
      status.dataset.state = kind
      status.textContent = text
    }
    const putAway = () => {
      once.hidden = true
      value.textContent = ''
    }
    let armed = null
    g.addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-notify]')
      if (!b) return
      const act = b.dataset.notify
      if (act === 'generate') {
        if (this.integrations?.jenkins?.notifyConfigured && armed !== b) {
          armed = b
          b.textContent = 'Replace it? Jenkins’s copy stops working'
          setTimeout(() => {
            if (armed !== b) return
            armed = null
            b.textContent = 'Generate a new one'
          }, 6000)
          return
        }
        armed = null
        b.disabled = true
        try {
          const res = await generateNotifyToken()
          this.drawIntegrations(res.integrations)
          value.textContent = res.token
          once.hidden = false
          say(`Token made — ending ${res.integrations.jenkins.notifyHint}. Copy it below; it is not shown again.`, 'on')
        } catch (err) {
          say(err.message || 'Could not make a token', 'err')
        } finally {
          b.disabled = false
        }
      } else if (act === 'copy') {
        try {
          await copyText(value)
          b.textContent = 'Copied'
          setTimeout(() => (b.textContent = 'Copy'), 1500)
        } catch {
          say('Could not reach the clipboard — select the token and copy it', 'err')
        }
      } else if (act === 'done') {
        putAway()
      } else if (act === 'clear') {
        try {
          putAway()
          this.drawIntegrations((await saveIntegrations({ which: 'jenkins', clearNotify: true })).integrations)
          say('Token removed — Jenkins can no longer report builds')
        } catch (err) {
          say(err.message || 'Could not remove it', 'err')
        }
      }
    })
  },
}

/**
 * Put an element's text on the clipboard: `navigator.clipboard` on a secure origin, and the old
 * select-and-copy on plain http over the LAN, where the page usually is (markdown.js does the
 * same for code blocks).
 */
export async function copyText(el) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(el.textContent)
  const range = document.createRange()
  range.selectNodeContents(el)
  const sel = window.getSelection()
  sel.removeAllRanges()
  sel.addRange(range)
  const ok = document.execCommand('copy')
  if (!ok) throw new Error('copy refused')
}
