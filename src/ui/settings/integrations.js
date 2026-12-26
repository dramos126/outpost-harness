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

/**
 * How to make each token, in the section that takes it. A year-long token is made once and
 * forgotten; the day it expires is the day nobody remembers which permissions it had. So the
 * recipe lives where the token is pasted, not in a chat or a doc somebody has to find.
 */
const HOWTO = {
  claude: `
          <details class="howto">
            <summary>Which to use, and how to get it</summary>
            <ol>
              <li><b>Your subscription</b> (Pro or Max): <b>Sign in with Claude</b> above does it all — Outpost runs <code>claude setup-token</code> itself, you sign in through the link and paste back the code, and the token it makes (a year long) goes straight into the store. Or run <code>claude setup-token</code> yourself anywhere and paste the <code>sk-ant-oat…</code> token below. Chats spend your plan's limits, as they do now.</li>
              <li><b>An API key</b>: <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noopener">console.anthropic.com</a> › <b>API keys</b> › <b>Create key</b>. It starts <code>sk-ant-api</code>. Chats are billed per token and the usage panel has no plan limits to show.</li>
              <li>Paste either below — which kind it is is read off the token — then Test, which asks Claude for one word with it.</li>
              <li>A chat already running keeps the sign-in it started with until it is restarted.</li>
            </ol>
          </details>`,
  github: `
          <details class="howto">
            <summary>How to make this token</summary>
            <ol>
              <li>On GitHub: your picture › <b>Settings</b> › <b>Developer settings</b> › <b>Personal access tokens</b> › <b>Fine-grained tokens</b> › <b>Generate new token</b>.</li>
              <li><b>Name</b> it (Outpost), and pick an <b>expiration</b>. When it expires, every GitHub tool here stops until a new one is pasted; Test shows the date.</li>
              <li><b>Resource owner</b>: you. <b>Repository access</b>: <b>All repositories</b>, so repos added to Outpost later are covered — or <b>Only select repositories</b>, and add each one as it joins.</li>
              <li><b>Repository permissions</b>, and nothing else:
                <table>
                  <tr><th>Permission</th><th>Access</th><th>What Outpost uses it for</th></tr>
                  <tr><td>Contents</td><td>Read and write</td><td>clone, fetch, push</td></tr>
                  <tr><td>Pull requests</td><td>Read and write</td><td>a branch's pull request, opening one</td></tr>
                  <tr><td>Commit statuses</td><td>Read and write</td><td>the checks beside a pull request, and posting Outpost’s own</td></tr>
                  <tr><td>Metadata</td><td>Read-only</td><td>required; GitHub sets it</td></tr>
                  <tr><td>Workflows</td><td>Read and write</td><td>only if a repo has <code>.github/workflows</code> a chat will change</td></tr>
                </table>
              </li>
              <li><b>Generate token</b>, copy it — GitHub shows it once — and paste it below. Then Test, which also posts one status, <code>outpost/test</code>, on a commit of its own that is on no branch.</li>
            </ol>
          </details>`,
  jenkins: `
          <details class="howto">
            <summary>How to make this token</summary>
            <ol>
              <li>Make a Jenkins user for Outpost — <b>Manage Jenkins</b> › <b>Users</b> › <b>Create User</b>, named <code>outpost</code> — so the builds it starts read “Started by user outpost” in the history.</li>
              <li>Give it permissions — not on the user's own page, but in <b>Manage Jenkins</b> › <b>Security</b> › <b>Authorization</b>, as <b>Matrix-based security</b> (the Matrix Authorization Strategy plugin, if it is not offered). Keep your own account on <b>Overall/Administer</b> before saving, or you lock yourself out. Add the user by its ID and tick <b>Overall/Read</b>, <b>Job/Read</b>, <b>Job/ExtendedRead</b> (what a job runs, without which none can be free; the Extended Read Permission plugin offers it), <b>Job/Build</b> and <b>Job/Cancel</b>, and <b>Job/Create</b> for chats to make jobs — nothing under Credentials, nothing else. A job a chat makes checks its repo out with the credential whose ID you type below.</li>
              <li>Log in as <code>outpost</code>: its name (top right) › <b>Security</b> › <b>API Token</b> › <b>Add new Token</b>. Name it (Outpost), <b>Generate</b>, copy it — Jenkins shows it once — and paste it below with the user's name and your Jenkins address. Then Test.</li>
            </ol>
          </details>`,
  homeassistant: `
          <details class="howto">
            <summary>How to make this token</summary>
            <ol>
              <li>Make a user for Outpost — <b>Settings</b> › <b>People</b> › <b>Users</b> › <b>Add user</b>, named <code>Outpost</code> — and make it an <b>administrator</b>: editing automations, dashboards and rooms needs one. Its own user means its changes show under its name in the logbook, and it can be switched off alone.</li>
              <li>Log in as that user: its profile (bottom left) › <b>Security</b> › <b>Long-lived access tokens</b> › <b>Create token</b>. Name it (Outpost), copy it — Home Assistant shows it once — and paste it below with Home Assistant's address, the one this machine reaches it on. Then Test.</li>
              <li>A change a chat makes because you asked for it in your message runs straight away; one the chat decides on by itself asks you first.</li>
            </ol>
          </details>`,
  monarch: `
          <details class="howto">
            <summary>How connecting works</summary>
            <ol>
              <li><b>Connect</b> opens Monarch's own page asking whether Outpost may read and change your data. Sign in to Monarch there if it asks, and allow it. Outpost never sees your password.</li>
              <li>Monarch then sends your browser to a <code>localhost</code> address that does not load. That is expected: copy the whole address from the address bar, paste it here, and Finish.</li>
              <li>Test lists the tools Monarch offers. Chats started from New chat can then use them. A chat reads freely; every change it wants to make — a category, a budget amount — asks you first, on the chat. <b>Disconnect</b> withdraws Outpost's access; so does removing it in Monarch's own settings.</li>
            </ol>
          </details>`,
  // Two ways to make the client, shown by the Workspace box (google/client.mjs): Google's
  // one-page setup for a personal account, the console's own steps for a Workspace one.
  google: `
          <details class="howto">
            <summary>How to make the client, and connect</summary>
            <ol data-google="personal">
              <li>Open Google Cloud's <a href="https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&amp;clientType=web&amp;isAgent=true" target="_blank" rel="noopener">personal setup page</a>, signed in as the Google account chats should use. Pick a project, or <b>Create a new project</b>. It turns on Drive, Docs, Sheets, Calendar, Tasks and Gmail and their tools for AI assistants.</li>
              <li>Name the client <code>Outpost</code>. Under <b>Authorized redirect URIs</b>, <b>+ Add URI</b>: <code>http://localhost:33419/callback</code>. Keep <b>Use this client for an AI-powered agent</b> ticked, accept the policy and <b>Continue</b>.</li>
              <li>Copy the <b>Client ID</b> and <b>Client secret</b> into the boxes below and <b>Save</b>.</li>
            </ol>
            <ol data-google="workspace" hidden>
              <li>In the <a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noopener">Google Cloud console</a>, make a project (or pick one). Turn on <a href="https://console.cloud.google.com/flows/enableapi?apiid=drive.googleapis.com,docs.googleapis.com,sheets.googleapis.com,calendar-json.googleapis.com,tasks.googleapis.com,gmail.googleapis.com" target="_blank" rel="noopener">Drive, Docs, Sheets, Calendar, Tasks and Gmail</a>, and <a href="https://console.cloud.google.com/flows/enableapi?apiid=drivemcp.googleapis.com,docsmcp.googleapis.com,sheetsmcp.googleapis.com,calendarmcp.googleapis.com,tasksmcp.googleapis.com,gmailmcp.googleapis.com" target="_blank" rel="noopener">their MCP servers</a>.</li>
              <li><b>Google Auth Platform</b> › <b>Branding</b> › <b>Get started</b>: app name <code>Outpost</code> and your email. <b>Audience</b>: <b>Internal</b> — only your organization, and no sign-in that runs out every week.</li>
              <li><b>Clients</b> › <b>Create client</b> › <b>Web application</b>, named <code>Outpost</code>. Under <b>Authorized redirect URIs</b>, add <code>http://localhost:33419/callback</code>. Tick <b>Use this client for an AI-powered agent</b>, <b>Create</b>, and copy the <b>Client ID</b> and <b>Client secret</b> into the boxes below. <b>Save</b>.</li>
              <li>If your organization limits apps, its admin allows this one in the Admin console › <b>Security</b> › <b>API controls</b>.</li>
            </ol>
            <ol start="4">
              <li><b>Connect</b> opens Google's page: pick the account and allow — tick every box it lists, or what you leave unticked is left out. If Google warns the app is not verified, it is your own: <b>Advanced</b> › <b>Go to Outpost</b>.</li>
              <li>Google then sends your browser to a <code>localhost</code> address that does not load. That is expected: copy the whole address, paste it here, and Finish. Test checks that Drive answers.</li>
              <li>Chats started from New chat can then use your Drive, Docs, Sheets, Calendar and Tasks, and read your Gmail — never send, delete or label mail. Making a doc, a sheet, an event or a to-do goes ahead. An edit goes ahead when your message asked for it, or the chat made the file; otherwise it asks you once per file. Deleting, sharing and inviting people always ask — a batch of them once. <b>Disconnect</b> withdraws Outpost's access; so does removing it under your Google Account › <b>Security</b>.</li>
            </ol>
          </details>`,
  cloudflare: `
          <details class="howto">
            <summary>How to make this token</summary>
            <ol>
              <li>In the Cloudflare dashboard: your profile (top right) › <b>API Tokens</b> › <b>Create Token</b>, and name it <code>Outpost</code>. Under <b>Policies</b> pick <b>Start from scratch</b>, not a ready-made policy: each grants more or less than chats need.</li>
              <li><b>Start with an Account policy</b>: <b>All accounts</b>, or yours. In <b>Search for permission groups</b>, tick <b>Account Settings</b>: Read (finding your account) and <b>Cloudflare Tunnel</b>: Edit (a tunnel's public hostnames).</li>
              <li><b>Add new policy</b> › <b>Zone policy</b>: all zones, or the ones chats should reach. Tick <b>Zone</b>: Read (listing your domains), <b>DNS</b>: Edit (records), and <b>Zone WAF</b>: Edit if chats should change firewall rules. Read instead of Edit for anything chats should only look at; never <b>API Tokens</b>, <b>Billing</b> or <b>Memberships</b>.</li>
              <li><b>Add new policy</b> › <b>User policy</b>: tick <b>User Details</b>: Read. Cloudflare's own search tools need it to see whose token it is.</li>
              <li>Leave <b>Client IP address filtering</b> empty — Cloudflare's own search tools refuse a filtered token. <b>Token expiration</b> is up to you: when it passes every Cloudflare tool stops, and Test shows the date.</li>
              <li><b>Continue to summary</b> › <b>Create Token</b>, copy it — Cloudflare shows it once — paste it below, Save, then Test.</li>
              <li>Chats started from New chat can then read and change what the token allows. A change your message asks for by name (“point app.example.com at the tunnel”) runs straight away. Anything else asks you once for the whole plan, showing each change and what it replaces. Anything that spends money always asks.</li>
            </ol>
          </details>`,
  infisical: `
          <details class="howto">
            <summary>How to make the login</summary>
            <ol>
              <li>In Infisical, your organization’s <b>Access Control</b> › <b>Machine Identities</b> › <b>Create</b>: a machine identity named <code>Outpost</code>, with the lowest organization role offered.</li>
              <li>Give it <b>Universal Auth</b> and copy its <b>Client ID</b>. <b>Add Client Secret</b> and copy that too — it is shown once. Set it no expiry and no limit of uses, or Outpost stops reading when it runs out.</li>
              <li>In each project Outpost may read: <b>Access Control</b> › <b>Machine Identities</b> › <b>Add Machine Identity to Project</b> › <b>Assign Existing</b>, pick <code>Outpost</code>, with the role <b>Viewer</b>.</li>
              <li>Fill in Infisical’s address, the ID and the secret below, Save, then Test: it names the projects the login can read.</li>
            </ol>
          </details>`,
}

/** Each job's level, painted by jenkins-levels.ts once the page is open. */
const LEVELS = `
          <div class="int-sub levels">
            <h4>Jobs</h4>
            <p class="why">Whether a chat may start or stop a job. <b>Free</b> goes ahead, in a routine too, until what the job runs changes. <b>Ask</b> asks you every time, and is refused where nobody is watching. <b>Off</b> is started only in Jenkins. Any chat can read any job.</p>
            <div class="state lvl-say" data-state="off"></div>
            <div class="lvl-rows"></div>
          </div>`

/**
 * Jenkins's last part: the token it presents when it reports a build. Generated here, not
 * pasted — shown once with a Copy button and the steps to put it in Jenkins, the way GitHub
 * shows a token it has just made — and then only its last four characters, ever (setup.md).
 */
const NOTIFY = `
          <div class="int-sub notify">
            <h4>Build results</h4>
            <p class="why">Jenkins tells Outpost when a build finishes, so the chat whose work it was hears — woken on a failure, or answered while it waits. Jenkins proves it is Jenkins with a token of its own.</p>
            <div class="state notify-status" data-state="off"></div>
            <div class="row"><button class="btn" type="button" data-notify="generate">Generate a token</button><button class="btn ghost" type="button" data-notify="clear" hidden>Remove it</button></div>
            <div class="notify-once" hidden>
              <p class="why"><b>Copy it now — Outpost will not show it again.</b> If it is lost, generate a new one.</p>
              <div class="row"><code class="mono notify-value"></code><button class="btn sm" type="button" data-notify="copy">Copy</button></div>
              <ol class="notify-steps">
                <li>In Jenkins: <b>Manage Jenkins</b> › <b>Credentials</b> › <b>System</b> › <b>Global credentials (unrestricted)</b> › <b>Add Credentials</b>.</li>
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
            </details>
          </div>`

/**
 * `sub` heads the connection's half where a section has more (Jenkins); `after` is the rest. `token: false` for a section connected by a sign-in alone, with nothing to save (Monarch).
 */
const section = (which, title, lede, fields, { sub = '', after = '', token = true, save = token, remove = 'Remove the token' } = {}) => `
        <section class="group${sub ? ' halves' : ''}" id="g-${which}">
          <h3 class="int-title">${LOGO[which]}${title}</h3>
          ${HEALTH_LINE}
          <p class="lede">${lede}</p>
          <div class="int-sub">${sub ? `<h4>${sub}</h4>` : ''}${HOWTO[which] || ''}
          <div class="state int-status" data-state="off"></div>
          <form class="int-form" data-which="${which}">
            ${fields}
            ${PICKS[which] && token ? '<div class="provider-choice"></div>' : ''}
            ${token ? '<div class="row secret-row"><label class="sub grow"><span>Token</span><input class="input mono" name="token" type="password" autocomplete="off" spellcheck="false" /></label></div>' : ''}
            <div class="row">${save ? '<button class="btn primary" type="submit">Save</button>' : ''}<button class="btn" type="button" data-int="test">Test</button><button class="btn ghost" type="button" data-int="clear" hidden>${remove}</button></div>
            <div class="state int-say" data-state="off"></div>
            <div class="state int-statuses" data-state="off" hidden></div>
            <div class="state int-required" data-state="off" hidden></div>
          </form>
          </div>${after}
        </section>`

export const html =
  section(
    'claude',
    'Claude',
    'How chats sign in to Claude: your subscription, through a token made for Outpost, or an API key. With neither, they use this machine’s own <code>claude</code> login — which works, but stays behind if Outpost moves, and a chat in a container cannot use it.',
    // Sign in with Claude: Outpost runs `claude setup-token` itself and keeps the token it
    // prints; nobody copies a token out of a terminal (claude-auth.mjs).
    `<div class="claude-signin">
              <div class="row"><button class="btn primary" type="button" data-signin="start">Sign in with Claude</button></div>
              <div class="signin-step" hidden>
                <ol class="why">
                  <li><a class="signin-link" target="_blank" rel="noopener">Open this link</a> and sign in to your Claude account.</li>
                  <li>Claude shows a code. Copy it, paste it here, and Finish.</li>
                </ol>
                <div class="row"><label class="sub grow"><span>Code</span><input class="input mono" name="signinCode" autocomplete="off" autocapitalize="off" spellcheck="false" /></label><button class="btn primary" type="button" data-signin="finish">Finish</button><button class="btn ghost" type="button" data-signin="cancel">Cancel</button></div>
              </div>
              <div class="state signin-say" data-state="off"></div>
              <p class="why">Or paste a subscription token or an API key yourself:</p>
            </div>`
  ) +
  section(
    'github',
    'GitHub',
    'For a repo on GitHub: whether a branch has a pull request and how its checks went, and opening one when work is finished. One fine-grained token from GitHub, pasted here.',
    '',
    { sub: 'Token', after: appsHtml }
  ) +
  section(
    'jenkins',
    'Jenkins',
    'A job’s builds for a chat to look at, starting one as its job’s level allows, and hearing when one finishes.',
    // The checkout credential is an id, not a secret: every job a chat makes checks its repo out
    // with it, and no chat chooses another (integrations-ci.md). Without it no job is made.
    `<div class="row"><label class="sub grow"><span>Jenkins URL</span><input class="input mono" name="url" placeholder="https://jenkins.lan" /></label><label class="sub"><span>User</span><input class="input" name="user" placeholder="outpost" /></label></div>
            <div class="row"><label class="sub grow"><span>Checkout credential (its ID in Jenkins, for jobs chats make)</span><input class="input mono" name="checkoutCredential" placeholder="github-checkout" autocomplete="off" spellcheck="false" /></label></div>`,
    { sub: 'Connection', after: LEVELS + NOTIFY }
  ) +
  section(
    'homeassistant',
    'Home Assistant',
    'Every chat can look around the house — devices, rooms, automations, dashboards, the log — and change it: sort devices into rooms, write automations, lay out dashboards.',
    `<div class="row"><label class="sub grow"><span>Home Assistant URL</span><input class="input mono" name="url" placeholder="http://homeassistant.local:8123" /></label></div>`
  ) +
  section(
    'monarch',
    'Monarch',
    'Your money in Monarch, for a chat to summarize and plan with: accounts and net worth, transactions, budgets, cash flow, recurring bills — through Monarch’s own tools for AI assistants. A change asks you first.',
    // Connected on Monarch's own page, the address it lands on pasted back (monarch/client.mjs).
    `<div class="claude-signin">
              <div class="row"><button class="btn primary" type="button" data-signin="start">Connect to Monarch</button></div>
              <div class="signin-step" hidden>
                <ol class="why">
                  <li><a class="signin-link" target="_blank" rel="noopener">Open Monarch's page</a>, sign in if it asks, and allow Outpost to read and change your data.</li>
                  <li>The page it sends you to will not load. Copy its whole address — it starts <code>http://localhost</code> — paste it here, and Finish.</li>
                </ol>
                <div class="row"><label class="sub grow"><span>Address</span><input class="input mono" name="signinCode" autocomplete="off" autocapitalize="off" spellcheck="false" /></label><button class="btn primary" type="button" data-signin="finish">Finish</button><button class="btn ghost" type="button" data-signin="cancel">Cancel</button></div>
              </div>
              <div class="state signin-say" data-state="off"></div>
            </div>`,
    { token: false, remove: 'Disconnect' }
  ) +
  section(
    'google',
    'Google',
    'Your Drive, Docs, Sheets, Calendar and Tasks, for a chat to find, read and write — draft a doc, fill in a sheet, put an event with its alerts on the calendar, add a to-do — and your Gmail, to read only. Through Google’s own tools for AI assistants. Deleting, sharing and inviting people ask you first.',
    // The client the owner made in Google Cloud, then Connected on Google's own page, the address
    // it lands on pasted back (google/client.mjs).
    `<label class="check"><input type="checkbox" name="workspace" /> A Google Workspace account (work or school), not a personal one</label>
            <div class="row"><label class="sub grow"><span>Client ID</span><input class="input mono" name="clientId" placeholder="….apps.googleusercontent.com" autocomplete="off" autocapitalize="off" spellcheck="false" /></label></div>
            <div class="provider-choice"></div>
            <div class="row secret-row"><label class="sub grow"><span>Client secret</span><input class="input mono" name="clientSecret" type="password" autocomplete="off" spellcheck="false" /></label></div>
            <div class="claude-signin">
              <div class="row"><button class="btn" type="button" data-signin="start">Connect to Google</button></div>
              <div class="signin-step" hidden>
                <ol class="why">
                  <li><a class="signin-link" target="_blank" rel="noopener">Open Google's page</a>, pick the account, and allow Outpost.</li>
                  <li>The page it sends you to will not load. Copy its whole address — it starts <code>http://localhost</code> — paste it here, and Finish.</li>
                </ol>
                <div class="row"><label class="sub grow"><span>Address</span><input class="input mono" name="signinCode" autocomplete="off" autocapitalize="off" spellcheck="false" /></label><button class="btn primary" type="button" data-signin="finish">Finish</button><button class="btn ghost" type="button" data-signin="cancel">Cancel</button></div>
              </div>
              <div class="state signin-say" data-state="off"></div>
            </div>`,
    { token: false, save: true, remove: 'Disconnect' }
  ) +
  section(
    'cloudflare',
    'Cloudflare',
    'Your DNS records, tunnel routes and firewall rules, for a chat to read and change through Cloudflare’s API. It finds endpoints and reads the docs with Cloudflare’s own tools. A change you did not ask for by name asks you first, once for a whole plan.',
    ''
  )

/** The providers' sections, after Hosts' in the page as in the list. */
export const providersHtml = section(
  'infisical',
  'Infisical',
  'A provider: optional. Lets Outpost read keys from your Infisical, so each is saved in one place. Outpost can only read there, never change anything.',
  `<div class="provider-fields">
              <div class="row"><label class="sub grow"><span>Infisical URL</span><input class="input mono" name="url" placeholder="https://app.infisical.com" autocomplete="off" autocapitalize="off" spellcheck="false" /></label></div>
              <div class="row"><label class="sub"><span>Environment</span><select class="select" name="environment">${environmentOptions('prod')}</select></label></div>
              <div class="row"><label class="sub grow"><span>Client ID</span><input class="input mono" name="clientId" autocomplete="off" autocapitalize="off" spellcheck="false" /></label></div>
              <div class="row"><label class="sub grow"><span>Client secret</span><input class="input mono" name="clientSecret" type="password" autocomplete="off" spellcheck="false" /></label></div>
            </div>`,
  { token: false, save: true, remove: 'Remove' }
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
        : 'No client yet — make one in Google Cloud (the steps above), paste its ID and secret, and Save'
    const form = g.querySelector('.int-form')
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
    for (const form of this.el.querySelectorAll('.int-form[data-which]')) {
      const which = form.dataset.which
      const { name } = INTEGRATIONS.find((i) => i.id === which)
      if (PICKS[which]) this.choices[which] = providerChoice(form.querySelector('.provider-choice'), form.querySelector('.secret-row'))
      // Claude's sign-in is its own route: a pasted credential whose kind the server reads.
      const save = (body) => (which === 'claude' ? saveClaudeAuth(body) : saveIntegrations({ which, ...body }))
      const say = (text, kind = 'off') => {
        const el = form.querySelector('.int-say')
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
        try {
          saved(await save(body))
          say(`${name} saved`, 'on')
        } catch (err) {
          say(err.message || 'Could not save that', 'err')
        }
      })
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
        if (b.dataset.int === 'clear') {
          try {
            saved(await save({ clear: true }))
            say(which === 'monarch' || which === 'google' ? `Disconnected — Outpost’s access to ${name} is withdrawn` : which === 'infisical' ? 'Infisical removed' : 'Token removed')
          } catch (err) {
            say(err.message || 'Could not remove it', 'err')
          }
          return
        }
        b.disabled = true
        say(`Testing ${name}…`)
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
          say(r.ok ? ok : which === 'claude' ? `${r.error} (signed in with ${r.via})` : r.error, r.ok && !short ? 'on' : 'err')
          if (r.statuses) sayProbe('.int-statuses', r.statuses)
          if (r.required) sayProbe('.int-required', r.required)
        } catch (err) {
          say(err.message || 'That did not work', 'err')
        } finally {
          b.disabled = false
          this.refreshHealth()
        }
      })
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
              say(`Connected${g.account ? ` as ${g.account}` : ''}. Press Test below to check Drive answers.`, 'on')
            },
          }
        : which === 'monarch'
        ? {
            start: startMonarchSignIn,
            finish: finishMonarchSignIn,
            asking: 'Asking Monarch for its approval page…',
            done: (r) => {
              this.onToast('Connected to Monarch')
              say(`Connected — Outpost may read your Monarch data${r.integrations?.monarch?.writes ? ', and change it when you say yes' : ', but Monarch did not allow changes'}. Press Test below to see the tools Monarch offers.`, 'on')
            },
          }
        : {
            start: startClaudeSignIn,
            finish: finishClaudeSignIn,
            asking: 'Asking Claude for a sign-in link…',
            done: (r) => {
              const c = r.integrations?.claude || {}
              this.onToast(`Signed in to Claude — token ending ${c.hint}`)
              say(`Signed in — subscription token saved, ending ${c.hint}. New chats sign in with it; press Test below to check it answers.`, 'on')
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
