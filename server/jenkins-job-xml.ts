/**
 * A Jenkins job's `config.xml` as Outpost writes and judges it (integrations-ci-jobs.md): the
 * template (`jobXml`), the template check that tells Outpost's own unedited job from one made or
 * edited by hand (`checkJob`), what a hand-made config holds that the template lacks, named by
 * kind and never by value (`differences`), `<properties>` and `<disabled>` carried byte for byte
 * into a new config (`carry`), and a config's fingerprint (`fingerprint`).
 *
 * Pure: nothing here calls Jenkins. Nothing here answers a value of a config either — a
 * hand-made job's can hold an inline script, a token or an address with a password in it, and
 * what leaves is an element's name, a class's short name or a count.
 */
import { createHash } from 'node:crypto'
import { CONFIG_CAP, CONFIG_DEPTH, XML_TOKEN, readJobConfig, unxml } from './integrations.mjs'
import { scrub } from './search/index.mjs'

/** A value as XML text: every one in the template goes through this, whatever was checked before. */
export const xmlText = (v: unknown): string =>
  String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')

export type JobFields = { url: string; credential: string; branch: string; script: string; description: string }

/**
 * The config of every job Outpost makes: Pipeline from SCM, the five fields and the description
 * filled in, each escaped. `<properties/>` is empty: the Jenkinsfile's `properties([...])` writes
 * it on each build. `credential` is the owner's checkout credential from Settings, never a chat's.
 *
 * `<lightweight>true</lightweight>` is required, not a tidy default: with it Jenkins reads the
 * Jenkinsfile without checking the repo out, so the only checkout a build records — and the only
 * one a push is compared with — is the Jenkinsfile's own `checkout`, whose included regions keep a
 * push to another job's folder from starting this one. A heavyweight read records the whole repo
 * too, and every push to it would build every job.
 */
export function jobXml({ url, credential, branch, script, description }: JobFields): string {
  return `<?xml version='1.1' encoding='UTF-8'?>
<flow-definition>
  <description>${xmlText(description)}</description>
  <keepDependencies>false</keepDependencies>
  <properties/>
  <definition class="org.jenkinsci.plugins.workflow.cps.CpsScmFlowDefinition">
    <scm class="hudson.plugins.git.GitSCM">
      <configVersion>2</configVersion>
      <userRemoteConfigs>
        <hudson.plugins.git.UserRemoteConfig>
          <url>${xmlText(url)}</url>
          <credentialsId>${xmlText(credential)}</credentialsId>
        </hudson.plugins.git.UserRemoteConfig>
      </userRemoteConfigs>
      <branches><hudson.plugins.git.BranchSpec><name>${xmlText(`*/${branch}`)}</name></hudson.plugins.git.BranchSpec></branches>
      <extensions/>
    </scm>
    <scriptPath>${xmlText(script)}</scriptPath>
    <lightweight>true</lightweight>
  </definition>
  <triggers/>
  <disabled>false</disabled>
</flow-definition>
`
}

/** An element of a config: its name, attributes, child elements, text (a leaf's), and where it sits in the text. */
export type XNode = { name: string; attrs: Map<string, string>; kids: XNode[]; text: string; start: number; end: number }

const ATTR = /([^\s=]+)\s*=\s*(["'])([^]*?)\2/g

/**
 * A config read into elements, or null for a body past `CONFIG_CAP` or `CONFIG_DEPTH`, one that
 * does not parse to its end, or whose tags do not close in order. One token at a time where the
 * last ended (`XML_TOKEN`, integrations.mjs), as `readJobConfig` reads: no input makes it search
 * again from every character. `start` and `end` are offsets into the text, so an element can be
 * carried into another config as it is (`carry`).
 */
export function parseXml(xml: string): XNode | null {
  const body = String(xml)
  if (body.length > CONFIG_CAP) return null
  const stack: XNode[] = []
  let root: XNode | null = null
  let end = 0
  for (const m of body.matchAll(XML_TOKEN)) {
    const at = m.index ?? 0
    end = at + m[0].length
    const top = stack[stack.length - 1]
    if (m[1] !== undefined) {
      if (top) top.text += m[1]
    } else if (m[6] !== undefined) {
      if (top) top.text += unxml(m[6])
    } else if (!m[3]) {
      // A comment, the declaration or a doctype: nothing of the job's.
    } else if (m[2]) {
      const node = stack.pop()
      if (!node || node.name !== m[3]) return null
      node.end = end
    } else {
      if (!top && root) return null
      const attrs = new Map<string, string>()
      for (const a of (m[4] || '').matchAll(ATTR)) attrs.set(a[1], unxml(a[3]))
      const node: XNode = { name: m[3], attrs, kids: [], text: '', start: at, end: 0 }
      if (top) top.kids.push(node)
      else root = node
      if (m[5]) node.end = end
      else if (stack.push(node) > CONFIG_DEPTH) return null
    }
  }
  return root && !stack.length && end === body.length ? root : null
}

/** An element's attributes less `plugin`, which Jenkins adds with each plugin's version. */
const attrsKey = (n: XNode): string =>
  [...n.attrs]
    .filter(([k]) => k !== 'plugin')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(' ')

/**
 * An element as a string two equal configs share: plugin attributes, whitespace around a leaf's
 * text and the order of siblings aside. Jenkins writes its own order and versions on each save.
 */
function canon(n: XNode): string {
  const body = n.kids.length ? n.kids.map(canon).sort().join('') : JSON.stringify(n.text.trim())
  return `<${n.name} ${attrsKey(n)}>${body}</>`
}

/**
 * What the template check leaves out at the top: what the Jenkinsfile's `properties([...])` step
 * writes, whether the job is disabled, the description (the marker on its last line is checked
 * apart), and `<actions>` — Jenkins's own state, which a Declarative Pipeline's build fills
 * (`DeclarativeJobAction`, `DeclarativeJobPropertyTrackerAction`): read as an edit, Outpost's job
 * would be hand-made after its first build.
 */
const OUTSIDE = new Set(['properties', 'disabled', 'description', 'actions'])

/** What a write after a create carries from the job as Jenkins has it, byte for byte (`carry`). */
export const CARRIED = ['actions', 'properties', 'disabled']

/** A value a card may show only when `scrub` leaves it as it is: one shaped like a secret is not shown. */
export const safe = (v: string): string => (scrub(v) === v ? v : '(not shown)')

/**
 * What Jenkins writes back into a config Outpost posted, on its first save, that the template
 * lacks: empty actions, and the git plugin's two empty submodule settings. Each is the value
 * Jenkins would assume without it, so it is no edit.
 */
function jenkinsDefault(at: string, n: XNode): boolean {
  const empty = !n.kids.length && !n.text.trim()
  if (at === '') return n.name === 'actions' && empty
  if (at === 'definition/scm') return (n.name === 'doGenerateSubmoduleConfigurations' && n.text.trim() === 'false') || (n.name === 'submoduleCfg' && empty)
  return false
}

export const first = (n: XNode | undefined, ...names: string[]): XNode | undefined => names.reduce<XNode | undefined>((at, name) => at?.kids.find((k) => k.name === name), n)

/** A class or element name's last segment (`hudson.plugins.git.extensions.impl.CleanBeforeCheckout` → `CleanBeforeCheckout`): code, not a value. */
export function shortName(s: string): string {
  const last = String(s).split('.').pop() || ''
  return /^[A-Za-z_][\w$-]{0,99}$/.test(last) && scrub(last) === last ? last : 'an element Outpost cannot name'
}
/** An element's name, said as it is: a config's element names are the code's (XStream's), not values. */
const elementName = (s: string): string => (/^[A-Za-z_][\w.$-]{0,149}$/.test(s) && scrub(s) === s ? s : 'an element Outpost cannot name')

/** How many lines a text has, for an inline script: a count, never a line of it. */
const lineCount = (s: string): number => String(s).replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n').length

type Acc = { items: string[]; extensions: string[]; remotes: number; branches: number }

/** An element the job has and the template has not, named by kind (*What it drops*). */
function extra(n: XNode, at: string, acc: Acc): void {
  const p = at ? `${at}/${n.name}` : n.name
  if (at === 'definition/scm/extensions') acc.extensions.push(shortName(n.name))
  else if (at === 'definition/scm/userRemoteConfigs') acc.remotes++
  else if (at === 'definition/scm/branches') acc.branches++
  else if (at === 'triggers') acc.items.push(`a trigger set on its page (${shortName(n.name)})`)
  else if (p === 'authToken') acc.items.push('a token to start it by URL')
  else if (p === 'displayName') acc.items.push('a display name')
  else if (p === 'quietPeriod') acc.items.push('a quiet period')
  else if (p === 'definition/scm/browser') acc.items.push('a repository browser')
  else if (at.endsWith('/hudson.plugins.git.UserRemoteConfig') && n.name === 'refspec') acc.items.push('a refspec')
  else if (at.endsWith('/hudson.plugins.git.UserRemoteConfig') && n.name === 'name') acc.items.push("a remote's name")
  else acc.items.push(elementName(n.name))
}

/** An element both have, set otherwise in the job. */
function differ(n: XNode, at: string, acc: Acc): void {
  const p = at ? `${at}/${n.name}` : n.name
  const cls = n.attrs.get('class') || ''
  if (p === 'definition') acc.items.push(/CpsFlowDefinition$/.test(cls) ? `an inline script (${lineCount(first(n, 'script')?.text || '')} lines)` : `another kind of definition (${shortName(cls)})`)
  else if (p === 'definition/scm') acc.items.push(`another kind of checkout (${shortName(cls)})`)
  else if (p === 'definition/lightweight') acc.items.push('a full checkout before the Jenkinsfile is read')
  else if (p === 'definition/scm/branches/hudson.plugins.git.BranchSpec/name') acc.items.push('a branch spec of another form')
  else extra(n, at, acc)
}

/** An element the template has and the job lacks. */
function missing(n: XNode, at: string, acc: Acc): void {
  const p = at ? `${at}/${n.name}` : n.name
  if (p === 'definition/lightweight') acc.items.push('a full checkout before the Jenkinsfile is read')
  else acc.items.push(`no ${elementName(n.name)}`)
}

function compare(cur: XNode, tpl: XNode, at: string, acc: Acc): void {
  const left = [...tpl.kids]
  for (const c of cur.kids) {
    if (at === '' && OUTSIDE.has(c.name)) continue
    const i = left.findIndex((t) => t.name === c.name)
    if (i < 0) {
      if (!jenkinsDefault(at, c)) extra(c, at, acc)
      continue
    }
    const [t] = left.splice(i, 1)
    if (canon(c) === canon(t)) continue
    if (attrsKey(c) !== attrsKey(t) || (!c.kids.length && !t.kids.length)) differ(c, at, acc)
    else compare(c, t, at ? `${at}/${c.name}` : c.name, acc)
  }
  for (const t of left) if (!(at === '' && OUTSIDE.has(t.name))) missing(t, at, acc)
}

/** The most a list of what differs names before it ends *and N more*. */
export const NAMED_MOST = 20
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** A list cut to `NAMED_MOST`, its tail counted. */
export function capped(list: string[], most = NAMED_MOST): string[] {
  return list.length > most ? [...list.slice(0, most), `and ${list.length - most} more`] : list
}

/**
 * What a job's config holds outside `<properties>`, `<disabled>` and the description that the
 * template written from its own fields lacks or sets otherwise, named by kind: never a value.
 */
export function differences(cur: XNode, tpl: XNode): string[] {
  const acc: Acc = { items: [], extensions: [], remotes: 0, branches: 0 }
  if (cur.name !== tpl.name) return [`another kind of job (${elementName(cur.name)})`]
  compare(cur, tpl, '', acc)
  const out = [...acc.items]
  if (acc.extensions.length) out.push(`${plural(acc.extensions.length, 'SCM extension', 'SCM extensions')} (${capped(acc.extensions).join(', ')})`)
  if (acc.remotes) out.push(plural(acc.remotes, 'more remote', 'more remotes'))
  if (acc.branches) out.push(plural(acc.branches, 'more branch spec', 'more branch specs'))
  return out
}

const GIT_REMOTE = ['definition', 'scm', 'userRemoteConfigs', 'hudson.plugins.git.UserRemoteConfig']

/**
 * A job's config judged: `{ kind, outposts, madeBy, differs, fields, disabled }`, or null for one
 * Outpost cannot read. `outposts` is the template check (docs/proposals/jenkins-jobs.md): the
 * marker last in the description, and the config less `<properties>`, `<disabled>` and the
 * description equal to the template written from its own fields. `differs` names what the job
 * has that the template lacks (`differences`), for a Pipeline job; `fields` are what an update
 * keeps — the remote's address among them, which is never shown (`remoteRepo` is).
 */
export function checkJob(xml: string) {
  const root = parseXml(xml)
  const read = readJobConfig(xml)
  if (!root || 'unreadable' in read) return null
  const remote = first(root, ...GIT_REMOTE)
  const fields = {
    url: (first(remote, 'url')?.text || '').trim(),
    credential: (first(remote, 'credentialsId')?.text || '').trim(),
    branch: read.branch,
    script: read.script,
  }
  const pipeline = read.kind === 'pipeline-scm' || read.kind === 'pipeline-script'
  const tpl = parseXml(jobXml({ ...fields, description: '' }))
  // An element twice at the top: Outpost reads the first, Jenkins uses the last, and a write that
  // carries one drops the other unlisted.
  const seen = new Set<string>()
  const repeats = [...new Set(root.kids.map((k) => k.name).filter((n) => seen.has(n) || !seen.add(n)))].map(elementName)
  const differs = [...(pipeline && tpl ? differences(root, tpl) : []), ...repeats.map((n) => `two or more <${n}> at its top`)]
  return { kind: read.kind, madeBy: read.madeBy, description: read.description, outposts: read.kind === 'pipeline-scm' && read.madeBy === 'outpost' && !differs.length, differs, repeats, fields, disabled: read.disabled }
}

/** An element less what Jenkins adds on its own save (`jenkinsDefault`), all the way down. */
function withoutDefaults(n: XNode, at: string): XNode {
  const inner = at === '' ? '' : at === '.' ? n.name : `${at}/${n.name}`
  return { ...n, kids: n.kids.filter((k) => !jenkinsDefault(inner, k)).map((k) => withoutDefaults(k, inner || '.')) }
}

/**
 * A config less `<actions>`, `<properties>` and `<disabled>`, plugin attributes, whitespace and
 * what Jenkins adds on its own save aside, hashed: what a job's config was, so a later read can tell whether
 * it changed since — a rewrite's record keeps the one of what it wrote, and the first build
 * after must not read as an edit. Empty for one that does not parse.
 */
export function fingerprint(xml: string): string {
  const root = parseXml(xml)
  if (!root) return ''
  const kept = withoutDefaults({ ...root, kids: root.kids.filter((k) => !CARRIED.includes(k.name)) }, '')
  return createHash('sha256').update(canon(kept)).digest('hex')
}

/**
 * `next` with each top-level element of `cur` named in `names` put in its place, byte for byte as
 * Jenkins wrote it. `<properties>` holds what the Jenkinsfile's last build wrote — a cron job's
 * schedule among it, and a job with no trigger never builds again to write it back — and
 * `<disabled>` whether the owner turned the job off. One `cur` lacks keeps `next`'s.
 */
export function carry(next: string, cur: string, names: string[]): string {
  const a = parseXml(next)
  const b = parseXml(cur)
  if (!a || !b) throw new Error('a config Outpost cannot read')
  const edits: [number, number, string][] = []
  // Just inside the root's opening tag, for one `next` lacks: a saved config without `<disabled>`
  // would otherwise turn a disabled job back on, while the card says it keeps its state.
  const inside = next.indexOf('>', a.start) + 1
  for (const name of names) {
    const from = b.kids.find((k) => k.name === name)
    const to = a.kids.find((k) => k.name === name)
    if (from && to) edits.push([to.start, to.end, cur.slice(from.start, from.end)])
    else if (from) edits.push([inside, inside, `\n  ${cur.slice(from.start, from.end)}`])
  }
  let out = next
  for (const [s, e, text] of edits.sort((x, y) => y[0] - x[0] || y[1] - x[1])) out = out.slice(0, s) + text + out.slice(e)
  return out
}
