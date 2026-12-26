// The dev server (`vite.config.js`, docs/modules/api.md *Two servers, one middleware*): Vite answers
// for any file in the checkout with no login, so Outpost's data folder must be refused wherever in
// it that folder is. Run on a copy of the checkout, so nothing is written into this one.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveConfig } from 'vite'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-dev-')))
const copy = path.join(tmp, 'checkout')
const children = []

after(async () => {
  await Promise.all(children.map((c) => c.exitCode ?? new Promise((resolve) => c.on('exit', resolve).kill())))
  fs.rmSync(tmp, { recursive: true, force: true })
})

fs.mkdirSync(path.join(copy, 'node_modules'), { recursive: true })
for (const n of ['server', 'src', 'public', 'index.html', 'package.json', 'vite.config.js']) {
  if (fs.existsSync(path.join(root, n))) fs.cpSync(path.join(root, n), path.join(copy, n), { recursive: true })
}
// Links one by one, not the folder: Vite writes its cache into `node_modules`.
for (const n of fs.readdirSync(path.join(root, 'node_modules'))) {
  if (!n.startsWith('.vite')) fs.symlinkSync(path.join(root, 'node_modules', n), path.join(copy, 'node_modules', n))
}

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

/** The dev server on a spare port with every path of its state under `tmp`; answers its port. */
async function devServer(env) {
  const port = await freePort()
  const home = path.join(tmp, `home-${port}`)
  fs.mkdirSync(home)
  const at = (n) => path.join(home, n)
  const child = spawn(process.execPath, [path.join(root, 'node_modules', 'vite', 'bin', 'vite.js')], {
    cwd: copy,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      OUTPOST_CONFIG: at('config'),
      OUTPOST_WORKSPACES: at('workspaces'),
      OUTPOST_MIRRORS: at('mirrors'),
      OUTPOST_SECRETS: at('secrets'),
      OUTPOST_SESSIONS: at('sessions'),
      OUTPOST_AUTH: at('auth.json'),
      OUTPOST_NOTIFY: at('no-notify.json'),
      OUTPOST_TOKEN: 'dev-test-token',
      PORT: String(port),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  let output = ''
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`the dev server did not start:\n${output}`)), 30000)
    const heard = (d) => {
      output += d
      if (output.includes('Outpost →')) resolve(clearTimeout(t))
    }
    child.stdout.on('data', heard)
    child.stderr.on('data', heard)
    child.on('exit', (code) => reject(new Error(`the dev server exited ${code}:\n${output}`)))
  })
  return port
}

/** One request with its path sent as written: `fetch` would tidy it first. */
const get = (port, target) =>
  new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: target }, (res) => {
        let body = ''
        res.on('data', (d) => (body += d))
        res.on('end', () => resolve({ status: res.statusCode, body }))
      })
      .on('error', reject)
  })

const SAID = 'said-only-in-the-data-folder'
const put = (dir) => {
  fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true })
  for (const n of ['tokens.json', 'search.db', 'uploads/shot.txt']) fs.writeFileSync(path.join(dir, n), JSON.stringify({ [SAID]: 1 }))
}

test('no file in the data folder is served before a login, in its default place or another in the checkout', async () => {
  // A name with glob characters in it is a folder like any other.
  const places = { data: {}, 'state (1) [b]': { OUTPOST_DATA: path.join(copy, 'state (1) [b]') } }
  await Promise.all(
    Object.entries(places).map(async ([name, env]) => {
      const dir = path.join(copy, name)
      put(dir)
      const port = await devServer(env)
      const url = encodeURI(name)
      for (const file of ['tokens.json', 'search.db', 'uploads/shot.txt']) {
        const plain = await get(port, `/${url}/${file}`)
        assert.equal(plain.status, 403, `/${url}/${file}`)
        const ways = [`/${url}/${file}?raw`, `/${url}/${file}?import&raw`, `/${url}/${file}?url&inline`, `/@fs${encodeURI(dir)}/${file}`, `/src/../${url}/${file}`, `/%${name.charCodeAt(0).toString(16)}${encodeURI(name.slice(1))}/${file}`]
        for (const way of ways) assert.ok(!(await get(port, way)).body.includes(SAID), way)
      }
      assert.equal((await get(port, '/api/threads')).status, 401)
      const page = await get(port, '/')
      assert.equal(page.status, 200)
      const script = /<script[^>]*src="(\/src\/[^"]+)"/.exec(page.body)?.[1]
      assert.ok(script, 'the page names its script')
      assert.equal((await get(port, script)).status, 200)
    })
  )
})

test('what Vite refuses by default is still refused', async () => {
  const config = fs.readFileSync(path.join(root, 'vite.config.js'), 'utf8')
  const { server } = await resolveConfig({ configFile: false, root: copy }, 'serve')
  for (const pattern of server.fs.deny) assert.ok(config.includes(`'${pattern}'`), pattern)
})
