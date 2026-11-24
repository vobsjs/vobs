/**
 * Verifies the real behavior of the **built artifact** (not the source) under DSH's client
 * module system — the same acceptance style as dsh-plugin's verify-client.mjs.
 *
 * Coverage:
 *   1. package.json dsh manifest (patch / platform / exports targets exist)
 *   2. cordis.patch.yml inserts this package and does not override official lines
 *   3. lib/index.js is a valid Host-side cordis plugin
 *   4. lib/client.js registers exactly one factory; executing it has no side effects
 *   5. apply() registers into `main` (keyed) + `sidebar.panellist`
 *   6. With fake sessions + remote.workspaceFiles services, the preview manifest flows
 *      through: the panel reaches `ready`, the page list renders, and page switching works
 *   7. The Remote call carries the REAL session identity of this DSH build (the `byId` key /
 *      row `id` — NOT the absent `sessionId` field; an empty id made the Host's
 *      workspaceFileScope lookup throw `gateway/lookup-failed` on a real install) and
 *      workspace-relative paths
 *   8. After effect cleanup the shadow root is emptied
 *   9. Real-Host missing-file semantics (both faces answer `workspace-file/not-found`): the
 *      panel shows the setup card WITHOUT a scary diagnostic; a broken manifest still errors
 *   10. No Host call at all when the session list exposes no usable identity
 *   11. The readBytes face (wire envelope + native bytes) reaches ready as well
 *
 * Run: node scripts/verify-studio.mjs
 */
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { JSDOM } from 'jsdom'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')

let failures = 0
let checks = 0

const check = (label, condition, detail = '') => {
  checks += 1
  if (condition) console.log(`  ok   ${label}`)
  else {
    failures += 1
    console.error(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

const section = title => console.log(`\n${title}`)
const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const until = async (predicate, tries = 50) => {
  for (let i = 0; i < tries; i += 1) {
    if (predicate()) return true
    await tick()
  }
  return predicate()
}

const fileExists = async target => {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

const resolveFromPackage = relative => path.join(pluginDir, String(relative).replace(/^\.\//u, ''))

/* ------------------------------------------------- 1. Manifest & patch consistency */

section('1. dsh manifest')
const manifest = JSON.parse(await readFile(path.join(pluginDir, 'package.json'), 'utf8'))
const dsh = manifest.dsh ?? {}

check('package name is valid', /^[a-z0-9][a-z0-9._~-]*$/u.test(manifest.name), manifest.name)
check('dsh.bundle.patch is declared', typeof dsh.bundle?.patch === 'string', JSON.stringify(dsh.bundle))
check('dsh.client.platform is web', dsh.client?.platform === 'web', String(dsh.client?.platform))

const patchPath = resolveFromPackage(dsh.bundle.patch)
check('patch file exists', await fileExists(patchPath))
const patchText = await readFile(patchPath, 'utf8')
check('patch inserts this package', patchText.includes('insert:') && patchText.includes(manifest.name))
check('patch does not override top-level ids (only appends its own line)', !/^-\s*id:/mu.test(patchText))
check(
  'patch self-registers the Studio MCP server (install = configure)',
  patchText.includes("'@deepseek-ai/dsh-mcp-client'") && patchText.includes('serverName: vobs-studio')
)
check(
  'MCP script path is a !!js expression (machine-independent, harness-home resolved)',
  patchText.includes('!!js') && patchText.includes('profiles/desktop/node_modules')
)

const hostPath = resolveFromPackage(manifest.exports['.'])
const clientPath = resolveFromPackage(manifest.exports['./client'])
check('exports["."] target exists', await fileExists(hostPath))
check('exports["./client"] target exists', await fileExists(clientPath))
check(
  'no install-time lifecycle hooks (DSH does not build)',
  manifest.scripts?.prepare === undefined && manifest.scripts?.postinstall === undefined
)
check(
  'no workspace: protocol dependencies',
  !JSON.stringify(manifest.devDependencies ?? {}).includes('workspace:')
)

/* ------------------------------------------------------- 2. Host-side plugin loads */

section('2. Host side')
const host = await import(pathToFileURL(hostPath).href)
check('exports a non-empty name', typeof host.name === 'string' && host.name.length > 0, String(host.name))
check('exports an apply function', typeof host.apply === 'function')
host.apply({})

/* ----------------------------------------------- 3. Client-side bundle & runtime */

section('3. Client side: factory registration')
const bundleCode = await readFile(clientPath, 'utf8')
check(
  'calls __ModuleLoader__.load exactly once',
  (bundleCode.match(/__ModuleLoader__\.load\(/gu) ?? []).length === 1
)
const requires = bundleCode.match(/require\((['"])[^'"]+\1\)/gu) ?? []
check('synchronous require only targets platform modules', requires.length > 0 && requires.every(call => call.includes('react')), requires.join(','))
check('no dynamic import (DSH only supports self-contained chunks)', !bundleCode.includes('import('))

const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
  runScripts: 'outside-only',
  pretendToBeVisual: true,
  url: 'http://127.0.0.1/'
})

const registry = new Map()
let loadCalls = 0
dom.window.__ModuleLoader__ = {
  load(entry) {
    loadCalls += 1
    registry.set(entry.id, entry.factory)
  }
}

dom.window.eval(bundleCode)

check('factory registered', registry.has(manifest.name), [...registry.keys()].join(','))
check(
  'executing the bundle only registers a factory, no module side effects',
  loadCalls === 1 && dom.window.document.body.childNodes.length === 0
)

/* --------------------------------------------- 4. apply() with fake DSH services */

section('4. apply(): slot registration with fake services')

const MANIFEST_JSON = JSON.stringify({
  version: 1,
  server: { origin: 'http://127.0.0.1:5218' },
  project: { name: 'demo-app', dir: 'demo-app' },
  pages: [
    { id: 'dashboard', title: 'Dashboard', route: '/pages/dashboard.html', file: 'pages/dashboard.html' },
    { id: 'settings', title: 'Settings', route: '/pages/settings.html', file: 'pages/settings.html' }
  ]
})

const SOURCE_PAGE = "import { createVobs } from '@vobs/vobs'\nexport function Home() { return null }\n"
const DESIGN_MD = '# DESIGN\n\n## Tone\n\n- print editorial, committed\n\n## Typography\n\n- **Fraunces** woff2 + argued CJK system stack\n'

/**
 * The REAL row shape of the installed DSH (0.2.0-rc.2), read from the asar:
 * `dsh-api-session-controller/lib/types/client/sessions/service.js → projectList()` stores
 * `byId[entry.sessionId] = { id: entry.sessionId, displayTitle, blank, updatedAt, cwd, … }`.
 * **The identity is the `byId` key / row `id`; there is no `sessionId` row field.** An older
 * fake here used `{ sessionId: 's1' }` rows, which hid a shipped regression: the panel read
 * `row.sessionId` → `undefined` → `''`, and the Host's `workspaceFileScope` lookup throws on
 * an empty id (`sessionPersistence.stat('')` → "cannot encode an empty path segment"), so
 * every read failed with the opaque `gateway/lookup-failed` seen on a real install.
 */
const SESSION_ID = 'session-76e6b88f-04f6-4576-a9cd-934e91d150ea'
const realSessionsSnapshot = () => ({
  ids: [SESSION_ID],
  byId: {
    [SESSION_ID]: {
      id: SESSION_ID,
      displayTitle: 'demo session',
      running: false,
      retainedBy: { gateway: 1 },
      blank: false,
      updatedAt: 9,
      cwd: 'C:/work/demo'
    }
  }
})

/** Every workspaceFiles call the panel made — the identity it sent is the assertion surface. */
const workspaceCalls = []
const recordWorkspaceCall = (method, sessionId, filePath) => {
  workspaceCalls.push({ method, sessionId: String(sessionId), path: String(filePath) })
}

const fakeServices = {
  sessions: {
    list: {
      getSnapshot: () => realSessionsSnapshot()
    }
  },
  remote: {
    workspaceFiles: {
      // Paths are workspace-RELATIVE (the Host contract: `lstat(path, { cwd: workspaceRoot })`
      // and `fs.resolve(path, { cwd: workspaceRoot })`), and every result is a wire envelope
      // ({ok, value} / {ok, error}).
      stat: async (sessionId, filePath) => {
        const p = String(filePath)
        recordWorkspaceCall('stat', sessionId, p)
        if (p === '.vobs/studio/preview.json') return { ok: true, value: { version: 'v1', bytes: MANIFEST_JSON.length } }
        if (p === 'demo-app/DESIGN.md') return { ok: true, value: { version: 'v1', bytes: DESIGN_MD.length } }
        return { ok: false, error: { code: 'workspace-file/not-found', message: p } }
      },
      read: async (sessionId, filePath, range) => {
        const p = String(filePath)
        recordWorkspaceCall('read', sessionId, p)
        if (p === '.vobs/studio/preview.json') return { ok: true, value: { text: MANIFEST_JSON, lines: MANIFEST_JSON.split('\n').length, eof: true } }
        if (p === 'demo-app/DESIGN.md') return { ok: true, value: { text: DESIGN_MD, lines: DESIGN_MD.split('\n').length, eof: true } }
        return { ok: false, error: { code: 'workspace-file/not-found', message: p } }
      }
    }
  }
}

const mainRegistrations = []
const railRegistrations = []
const toolviewRegistrations = []
const reactEffects = []

const slotsStub = {
  inject(name, callback) {
    return callback()
  },
  register(options, component) {
    if (options.name === 'main') mainRegistrations.push({ options, component })
    else if (options.name === 'sidebar.panellist') railRegistrations.push({ options, component })
    else if (options.name === 'tool.call.toolview') toolviewRegistrations.push({ options, component })
    return () => {}
  }
}

const requireStub = id => {
  if (id === 'react') return createReactStub(reactEffects)
  const service = fakeServices[id]
  if (service !== undefined) return service
  throw new Error(`verify: the artifact require()d a non-platform module ${id}`)
}

const plugin = registry.get(manifest.name)(requireStub)
check('factory returns the plugin object', typeof plugin === 'object' && plugin !== null && typeof plugin.apply === 'function')

// cordis's effect hooks the plugin teardown (which clears the polling interval) — without
// running it the process never exits.
const disposers = []
const declaredInject = new Set(['slots', ...(plugin.inject ?? [])])
// Real DSH only hands DECLARED services to ctx.get — a source that reads an undeclared
// service silently gets undefined (real-install regression this assertion guards against).
plugin.apply({
  slots: slotsStub,
  get(name) {
    if (!declaredInject.has(name)) throw new Error(`service "${name}" used but not declared in inject/injectServices`)
    return fakeServices[name]
  },
  effect(callback) {
    const dispose = callback()
    if (typeof dispose === 'function') disposers.push(dispose)
  }
})

check('registered into main', mainRegistrations.length === 1, `main=${mainRegistrations.length}`)
check(
  'main registration is keyed to vobs-studio',
  mainRegistrations[0]?.options?.name === 'main' && mainRegistrations[0]?.options?.key === 'vobs-studio',
  JSON.stringify(mainRegistrations[0]?.options)
)
check('registered into sidebar.panellist', railRegistrations.length === 1, `rail=${railRegistrations.length}`)
check(
  'sidebar entry id links to the panel key',
  railRegistrations[0]?.options?.id === 'vobs-studio',
  JSON.stringify(railRegistrations[0]?.options)
)

section('4b. toolview rows for the Studio MCP tools')
check(
  'four tool.call.toolview registrations (one per MCP tool)',
  toolviewRegistrations.length === 4,
  `toolview=${toolviewRegistrations.length}`
)
check(
  'toolview keys match the MCP tool names',
  ['design_contract', 'design_scaffold', 'design_check', 'design_preview_build'].every(tool =>
    toolviewRegistrations.some(r => r.options.key === tool)
  ),
  toolviewRegistrations.map(r => r.options.key).join(',')
)

/* --------------------------------------------- 5. Mount + manifest flows through */

section('5. Mount: ready state renders the workflow-status page')

const tree = mainRegistrations[0].component()
const hostElement = dom.window.document.createElement('div')
tree.props.ref.current = hostElement
dom.window.document.body.appendChild(hostElement)

const cleanups = []
for (const effect of reactEffects) {
  const cleanup = effect()
  if (typeof cleanup === 'function') cleanups.push(cleanup)
}

const shadow = hostElement.shadowRoot
check('host element has a shadow root', !!shadow)
check('shadow root contains <style> and the panel root', !!shadow?.querySelector('style') && !!shadow?.querySelector('.vobs-dsh-root'))
check('panel rendered', !!shadow?.querySelector('.studio'))

const ready = await until(() => shadow.querySelectorAll('.studio__page-btn').length === 2)
check('panel reached ready: status + page buttons render', ready, `page-btns=${shadow.querySelectorAll('.studio__page-btn').length}`)

section('5b. The Host read carries the REAL session identity (regression: gateway/lookup-failed)')
check('workspaceFiles was actually called', workspaceCalls.length > 0)
check(
  'every call sends the row identity (byId key / row.id), never an empty id',
  workspaceCalls.length > 0 && workspaceCalls.every(call => call.sessionId === SESSION_ID),
  workspaceCalls.map(call => `${call.method}:${call.sessionId === '' ? '<empty>' : call.sessionId}`).join(' | ')
)
check(
  'no call sends the legacy row.sessionId field (undefined on this DSH) as the id',
  workspaceCalls.every(call => call.sessionId !== 'undefined'),
  workspaceCalls.map(call => call.sessionId).join(',')
)
check(
  'manifest + DESIGN.md are requested workspace-RELATIVE (Host resolves cwd = workspaceRoot)',
  workspaceCalls.some(call => call.path === '.vobs/studio/preview.json') &&
    workspaceCalls.some(call => call.path === 'demo-app/DESIGN.md'),
  workspaceCalls.map(call => call.path).join(',')
)
check(
  'the paged read face is used when readBytes is absent',
  workspaceCalls.some(call => call.method === 'read'),
  workspaceCalls.map(call => call.method).join(',')
)

check('status shows page count and build version', (shadow.querySelector('.studio__status-text')?.textContent ?? '').includes('2 page(s)') && (shadow.querySelector('.studio__status-text')?.textContent ?? '').includes('v1'))
check('design card renders DESIGN.md with headings', (shadow.querySelector('.studio__design-body')?.textContent ?? '').includes('print editorial') && (shadow.querySelector('.studio__design-body')?.textContent ?? '').includes('Fraunces'))

const opened = []
dom.window.open = url => {
  opened.push(String(url))
  return null
}
// Guarded: a failing panel must report, not abort the whole verification run.
shadow.querySelectorAll('.studio__page-btn')[0]?.click()
await tick()
check('opening a page targets DSH browser URL', opened[0] === 'http://127.0.0.1:5218/pages/dashboard.html', String(opened[0]))

section('7. Cleanup')
for (const cleanup of cleanups) cleanup()
for (const dispose of disposers) dispose()
check('shadow root emptied after cleanup', (hostElement.shadowRoot?.childNodes.length ?? -1) === 0)

/* ------------------------------- 8. Real-Host missing-file semantics (recon'ed contract) */

// The asar's dsh-api-workspace-files typert shows every result schema is a plain object
// with no "absent" shape, so the Host THROWS for a missing file (observed live as
// "Unexpected end of JSON input"). The panel must answer that with the setup card.
// NOTE: section 7's cleanup already tore the data source down, so every case below
// re-applies the plugin (a fresh apply resets the module state and starts a new source).
section('8. Missing / broken manifest → guidance, not a JSON error')

const applyAndMount = () => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const dispose of disposers.splice(0)) dispose()
  mainRegistrations.length = 0
  railRegistrations.length = 0
  const effectMark = reactEffects.length
  plugin.apply({
    slots: slotsStub,
    get(name) {
      if (!declaredInject.has(name)) throw new Error(`service "${name}" used but not declared in inject/injectServices`)
      return fakeServices[name]
    },
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
    }
  })
  const mounted = mainRegistrations[0].component()
  const element = dom.window.document.createElement('div')
  mounted.props.ref.current = element
  dom.window.document.body.appendChild(element)
  for (const effect of reactEffects.slice(effectMark)) {
    const cleanup = effect()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
  }
  return element.shadowRoot
}

// 8a. The read completes with EMPTY content — decisive missing (stat is no longer part
// of the flow; the read is the single source of truth for existence).
fakeServices.remote.workspaceFiles.stat = async () => ({ ok: true, value: { version: 'v9', bytes: 0 } })
fakeServices.remote.workspaceFiles.read = async () => ({ ok: true, value: { text: '', lines: 0, eof: true } })
const shadowEmpty = applyAndMount()
const gone = await until(() => shadowEmpty?.querySelector('.studio__steps') !== null)
check('empty manifest content shows the setup card', gone)
check('empty state carries the diagnostic', (shadowEmpty?.querySelector('.studio__diag')?.textContent ?? '').includes('exists but is empty'))
check('no error notice in the empty state', shadowEmpty?.querySelector('.studio__error') === null)

// 8b. Services that throw like the real Host does for an absent file.
const realHostMissing = async () => {
  throw new Error('Unexpected end of JSON input')
}
fakeServices.remote.workspaceFiles.stat = realHostMissing
fakeServices.remote.workspaceFiles.read = realHostMissing
const shadow2 = applyAndMount()
const guided = await until(() => shadow2?.querySelector('.studio__steps') !== null)
check('host-style thrown "missing" shows the setup card', guided)
check('the card surfaces the Host error as a diagnostic', (shadow2?.querySelector('.studio__diag')?.textContent ?? '').includes('Unexpected end of JSON input'), shadow2?.querySelector('.studio__diag')?.textContent)
check('thrown missing state shows no error notice', shadow2?.querySelector('.studio__error') === null)

// 8c. A present but broken manifest is a real error, with an actionable message.
// (No click: a disposed-then-remounted host renders but does not re-dispatch events in
// jsdom, so a fresh apply is the honest way to drive the load.)
fakeServices.remote.workspaceFiles.stat = async () => ({ version: 2, bytes: 5 })
fakeServices.remote.workspaceFiles.read = async () => ({ text: '{"pag', eof: true })
const shadow3 = applyAndMount()
const failed = await until(() => shadow3?.querySelector('.studio__error') !== null)
const errorText = shadow3?.querySelector('.studio__error')?.textContent ?? ''
check('broken manifest JSON surfaces as an error', failed, errorText)
check('error message names the file and the fix', errorText.includes('not valid JSON') && errorText.includes('Rebuild'), errorText)

// 8d. No manifest yet: BOTH faces answer the typed not-found envelope. That is the normal
// first-run state, so the card must stay friendly (no red Host diagnostic), unlike a real
// transport/identity failure.
const notFound = async (sessionId, filePath) => {
  recordWorkspaceCall('read', sessionId, filePath)
  return { ok: false, error: { code: 'workspace-file/not-found', message: `no entry at "${filePath}"` } }
}
fakeServices.remote.workspaceFiles.stat = notFound
fakeServices.remote.workspaceFiles.read = notFound
const shadow4 = applyAndMount()
const firstRun = await until(() => shadow4?.querySelector('.studio__steps') !== null)
check('not-found (no build yet) shows the setup card', firstRun)
check(
  'not-found is not reported as a Host diagnostic',
  shadow4?.querySelector('.studio__diag') === null,
  shadow4?.querySelector('.studio__diag')?.textContent
)

// 8e. A session list with no usable identity must NOT reach the Host: an empty id makes the
// Host's workspaceFileScope lookup throw and the wire only says "gateway/lookup-failed".
const callsBeforeIdentityProbe = workspaceCalls.length
fakeServices.sessions.list.getSnapshot = () => ({
  ids: [''],
  byId: { '': { blank: false, updatedAt: 5, cwd: 'C:/work/demo' } }
})
fakeServices.remote.workspaceFiles.stat = async () => ({ ok: true, value: { version: 'v1' } })
fakeServices.remote.workspaceFiles.read = async () => ({ ok: true, value: { text: MANIFEST_JSON, lines: 1, eof: true } })
const shadow5 = applyAndMount()
const waited = await until(() => (shadow5?.querySelector('.studio__placeholder p')?.textContent ?? '').includes('no usable session id'))
check('an identity-less session list is reported as retrying, not as a Host failure', waited, shadow5?.querySelector('.studio__placeholder')?.textContent)
check(
  'no Host call is attempted without an identity (empty id would be gateway/lookup-failed)',
  workspaceCalls.length === callsBeforeIdentityProbe,
  workspaceCalls.slice(callsBeforeIdentityProbe).map(call => `${call.method}:<${call.sessionId}>`).join(',')
)
fakeServices.sessions.list.getSnapshot = () => realSessionsSnapshot()

// 8f. The readBytes face works too (wire envelope + native bytes, same absolutePath echo).
section('9. The readBytes face')
fakeServices.remote.workspaceFiles.stat = async () => ({ ok: true, value: { version: 'v1' } })
fakeServices.remote.workspaceFiles.read = async () => ({ ok: false, error: { code: 'workspace-file/unsupported', message: 'read unavailable' } })
fakeServices.remote.workspaceFiles.readBytes = async (sessionId, filePath) => {
  recordWorkspaceCall('readBytes', sessionId, filePath)
  const text = String(filePath) === 'demo-app/DESIGN.md' ? DESIGN_MD : String(filePath) === '.vobs/studio/preview.json' ? MANIFEST_JSON : undefined
  if (text === undefined) return { ok: false, error: { code: 'workspace-file/not-found', message: String(filePath) } }
  return { ok: true, value: { offset: 0, data: new TextEncoder().encode(text), eof: true, absolutePath: String(filePath), version: 'v1' } }
}
const shadow6 = applyAndMount()
const bytesReady = await until(() => shadow6?.querySelectorAll('.studio__page-btn').length === 2)
check('readBytes face reaches ready with the same identity', bytesReady)
check(
  'readBytes carries the real session identity',
  workspaceCalls.some(call => call.method === 'readBytes' && call.sessionId === SESSION_ID),
  workspaceCalls.filter(call => call.method === 'readBytes').map(call => call.sessionId).join(',')
)

section('10. Final cleanup')
for (const cleanup of cleanups.splice(0)) cleanup()
for (const dispose of disposers.splice(0)) dispose()
check('final mount emptied after cleanup', (shadow6?.childNodes.length ?? -1) === 0)

/* ------------------------------------------------------------------- Result */

console.log(`\n${checks - failures}/${checks} checks passed`)
if (failures > 0) {
  console.error(`${failures} checks failed`)
  process.exitCode = 1
}

/**
 * Tiny React stub: the adapter's host component only uses createElement / useRef / useEffect.
 * The verify script manually runs effects in React's commit order (after ref assignment).
 */
function createReactStub(effects) {
  return {
    createElement(type, props) {
      return { type, props: props ?? {} }
    },
    useRef(initial) {
      return { current: initial }
    },
    useEffect(effect) {
      effects.push(effect)
    }
  }
}
