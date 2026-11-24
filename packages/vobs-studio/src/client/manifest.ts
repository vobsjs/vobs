/**
 * Data source for the Studio preview: reads `.vobs/studio/preview.json` from the
 * session workspace.
 *
 * Who writes the manifest: the design tooling (`design_preview_build` / the agent's
 * skill instructions) — the panel is read-only and executes nothing. DSH's Remote set
 * is read-only and the panel cannot start processes, so the manifest is the contract
 * between the generation side and this panel:
 *
 * ```json
 * {
 *   "version": 1,
 *   "server": { "origin": "http://127.0.0.1:5218" },
 *   "project": { "name": "my-app", "dir": "my-app" },
 *   "pages": [{ "id": "dashboard", "title": "Dashboard", "route": "/", "file": "dashboard.html" }]
 * }
 * ```
 *
 * Polling rather than a change stream, same rationale as the devkit's Project page:
 * `stat()`'s shape is verified against a live DSH; `changes()` is not.
 */
import { state, type Signal } from '@vobs/vobs'
import type { DshClientContext } from '@vobs/dsh'

/** Path of the preview manifest relative to the workspace root. */
export const MANIFEST_PATH = '.vobs/studio/preview.json'

export interface PreviewPage {
  readonly id: string
  readonly title: string
  readonly route?: string
  readonly file: string
}

export interface PreviewManifest {
  readonly version?: number
  readonly server?: { readonly origin?: string }
  readonly project?: { readonly name?: string; readonly dir?: string }
  readonly pages?: readonly PreviewPage[]
}

export type StudioStatus = 'unavailable' | 'loading' | 'missing' | 'ready' | 'error'

export interface StudioState {
  readonly status: StudioStatus
  readonly sessionId?: string
  readonly workspace?: string
  readonly message: string
  /** Why the last read failed — surfaced in the panel so silence never hides a Host error. */
  readonly diagnostic?: string
  readonly manifest?: PreviewManifest
  /** DESIGN.md of the generated project — the design-direction card. Re-read only when the manifest version changes. */
  readonly designMdText?: string
  readonly designMdNote?: string
}

export interface StudioSource {
  readonly state: Signal<StudioState>
  refresh(): void
  dispose(): void
}

/* ------------------------------------------------- Defensive reads of DSH services */

/**
 * One row of this DSH build's session-list snapshot.
 *
 * Verified in the installed asar (`dsh-api-session-controller/lib/types/client/sessions/
 * service.js` → `projectList()`): the snapshot is `{ ids, byId }` and every row is built as
 * `byId[entry.sessionId] = { id: entry.sessionId, displayTitle, blank, updatedAt, cwd, … }`.
 * **The identity is the `byId` key / the row's `id` — there is no `sessionId` row field**
 * (an older documented shape had one). Reading `row.sessionId` therefore produced
 * `undefined` → `''`, and the Host's `workspaceFileScope` lookup resolves that id through
 * `sessionPersistence.stat('')`, which throws ("cannot encode an empty path segment") — the
 * wire only reports the opaque `gateway/lookup-failed` that shipped on a real install.
 * Every known key is tried; an empty id is NEVER sent.
 */
interface SessionRow {
  readonly id?: string
  readonly sessionId?: string
  readonly key?: string
  readonly uuid?: string
  readonly title?: string
  readonly blank?: boolean
  readonly updatedAt?: number
  readonly cwd?: string
}

interface SnapshotStore<T> {
  getSnapshot(): T
  subscribe?(listener: () => void): () => void
}

/** Outcome of choosing the session whose workspace the panel follows. */
type SessionPick =
  | { readonly kind: 'ok'; readonly id: string; readonly identityKey: string; readonly workspace?: string }
  | { readonly kind: 'no-service' }
  | { readonly kind: 'no-identity' }

/** Row fields that have carried the session identity across DSH versions. */
const IDENTITY_KEYS = ['id', 'sessionId', 'key', 'uuid'] as const

/**
 * First non-empty identity of one row, preferring the list map key — on this build the key
 * IS the session id (`byId[entry.sessionId]`), so it outranks any field.
 */
function identityOf(row: SessionRow, mapKey: string | undefined): { id: string; key: string } | undefined {
  const candidates: { value: unknown; key: string }[] = [{ value: mapKey, key: 'byId key' }]
  const record = row as Record<string, unknown>
  for (const key of IDENTITY_KEYS) candidates.push({ value: record[key], key })
  for (const candidate of candidates) {
    if (typeof candidate.value === 'string' && candidate.value.trim() !== '') {
      return { id: candidate.value.trim(), key: candidate.key }
    }
  }
  return undefined
}

/**
 * Which session to use as the current workspace: the most recently updated non-blank row,
 * preferring rows that expose a `cwd` (a row without one cannot give a readable
 * "Workspace:" line — subagent-catalog placeholders carry none).
 *
 * The panel is a global page (DSH hands a `main` slot no session identity), so "most
 * recently updated" is the honest available signal: it is the session the user last used,
 * which is where the build they are looking at came from.
 */
function pickSession(ctx: DshClientContext | undefined): SessionPick {
  const list = (ctx?.get?.('sessions') as { list?: SnapshotStore<{ ids?: unknown; byId?: Record<string, SessionRow> }> } | undefined)?.list
  if (list === undefined || typeof list.getSnapshot !== 'function') return { kind: 'no-service' }

  let snapshot: { ids?: unknown; byId?: Record<string, SessionRow> }
  try {
    snapshot = list.getSnapshot()
  } catch {
    return { kind: 'no-service' }
  }

  const candidates = Object.entries(snapshot.byId ?? {})
    .map(([mapKey, row]) => ({ row, identity: identityOf(row, mapKey) }))
    .filter((candidate): candidate is { row: SessionRow; identity: { id: string; key: string } } =>
      candidate.identity !== undefined && candidate.row.blank !== true
    )
  if (candidates.length === 0) return { kind: 'no-identity' }

  const withWorkspace = candidates.filter(candidate => typeof candidate.row.cwd === 'string' && candidate.row.cwd.trim() !== '')
  const pool = withWorkspace.length > 0 ? withWorkspace : candidates
  const newest = [...pool].sort((a, b) => (b.row.updatedAt ?? 0) - (a.row.updatedAt ?? 0))[0]
  const workspace = typeof newest.row.cwd === 'string' && newest.row.cwd.trim() !== '' ? newest.row.cwd : undefined
  return { kind: 'ok', id: newest.identity.id, identityKey: newest.identity.key, workspace }
}

/**
 * Wire envelope: this DSH version's workspaceFiles Remote methods return a RESULT UNION,
 * not the bare payload — `{ ok: true, value }` on success, `{ ok: false, error }` on
 * failure (verified against typert.host.js and the official sidebar-documentpreview,
 * which unwraps via `r.ok` / `r.value`). Bare payloads stay accepted for mocks/back-compat.
 */
export type RemoteResult<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } } | T

/**
 * Unwrap one Remote call result: envelope → value or a formatted failure; anything
 * without an `ok` field is treated as a bare payload (mocks, older shapes).
 */
function unwrapCall<T>(raw: unknown): { kind: 'value'; value: T } | { kind: 'failure'; reason: string; code: string } {
  if (raw !== null && typeof raw === 'object' && 'ok' in (raw as Record<string, unknown>)) {
    const r = raw as { ok?: unknown; value?: unknown; error?: { code?: unknown; message?: unknown } }
    if (r.ok === true) return { kind: 'value', value: r.value as T }
    const code = String(r.error?.code ?? 'unknown')
    const message = String(r.error?.message ?? 'remote call failed')
    return { kind: 'failure', reason: `${code}: ${message}`, code }
  }
  return { kind: 'value', value: raw as T }
}

export interface WorkspaceFilesApi {
  readonly stat?: (sessionId: string, path: string, signal?: unknown) => Promise<RemoteResult<{ absolutePath?: string; version?: string; bytes?: number }>>
  readonly read?: (
    sessionId: string,
    path: string,
    range?: { offset?: number; limit?: number },
    signal?: unknown
  ) => Promise<RemoteResult<{ text?: string; lines?: number; eof?: boolean; absolutePath?: string; version?: string; bytes?: number }>>
  readonly readBytes?: (
    sessionId: string,
    path: string,
    options?: { range?: unknown; baseFile?: string },
    signal?: unknown
  ) => Promise<RemoteResult<{ data?: Uint8Array; eof?: boolean; absolutePath?: string; version?: string; bytes?: number }>>
  readonly list?: (
    sessionId: string,
    path: string,
    signal?: unknown
  ) => Promise<RemoteResult<{ path?: string; entries?: readonly { name: string; type?: string; size?: number }[]; truncated?: boolean }>>
}

export function workspaceFilesOf(ctx: DshClientContext | undefined): WorkspaceFilesApi | undefined {
  const remote = ctx?.get?.('remote') as { workspaceFiles?: WorkspaceFilesApi } | undefined
  return remote?.workspaceFiles
}

/**
 * EVERY usable remote face, official-style first: official client plugins access
 * `ctx.remote.workspaceFiles` as a PROPERTY; the `ctx.get('remote')` face delivered
 * through the adapter is the fallback. Callers try each face until one returns real
 * content. (The result-envelope unwrap in unwrapCall applies to every face.)
 */
export function workspaceFacesOf(ctx: DshClientContext | undefined): WorkspaceFilesApi[] {
  const faces: WorkspaceFilesApi[] = []
  const viaProp = (ctx as unknown as { remote?: { workspaceFiles?: WorkspaceFilesApi } } | undefined)?.remote?.workspaceFiles
  if (viaProp !== undefined) faces.push(viaProp)
  const viaGet = workspaceFilesOf(ctx)
  if (viaGet !== undefined && viaGet !== viaProp) faces.push(viaGet)
  return faces
}

/**
 * Decide whether a byte sequence was obtained. Shape-checking (`byteLength` is a number)
 * holds across realms; `instanceof Uint8Array` does not.
 */
function asBytes(value: unknown): ArrayBufferView | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const candidate = (value as { data?: unknown }).data ?? value
  if (candidate === null || typeof candidate !== 'object') return undefined
  return typeof (candidate as { byteLength?: unknown }).byteLength === 'number'
    ? candidate as ArrayBufferView
    : undefined
}

/**
 * Read a file through EVERY remote face until one returns real content; aggregate the
 * per-face forensics so a total failure still carries the full evidence trail.
 *
 * `codes` are the typed failure codes of the failed faces: the caller uses them to tell the
 * EXPECTED first-run state (`workspace-file/not-found`, no build yet) from a real Host
 * failure, which must never be swallowed.
 */
async function readFileBest(faces: WorkspaceFilesApi[], sessionId: string, path: string): Promise<{ kind: 'ok'; text: string } | { kind: 'unreadable'; reason: string; codes: string[] }> {
  if (faces.length === 0) return { kind: 'unreadable', reason: 'no workspaceFiles face available', codes: [] }
  const reports: string[] = []
  const codes: string[] = []
  let allEmptyOk = true
  for (let i = 0; i < faces.length; i += 1) {
    const read = await readTextWithReason(faces[i], sessionId, path)
    const tag = `face[${i}]`
    if (read.kind === 'ok') {
      if (read.text.trim() !== '') return { kind: 'ok', text: read.text }
      reports.push(`${tag}: ok but empty${read.debug ? ` (${read.debug})` : ''}`)
    } else {
      allEmptyOk = false
      if (read.code !== undefined) codes.push(read.code)
      reports.push(`${tag}: ${read.reason}${read.debug ? ` (${read.debug})` : ''}`)
    }
  }
  if (allEmptyOk) return { kind: 'ok', text: '' }
  return { kind: 'unreadable', reason: reports.join(' | '), codes }
}

export async function readTextWithReason(api: WorkspaceFilesApi, sessionId: string, path: string): Promise<{ kind: 'ok'; text: string; debug?: string } | { kind: 'unreadable'; reason: string; code?: string; debug?: string }> {
  let sawChannel = false
  let allEmpty = true
  let reason: string | undefined
  let code: string | undefined
  const debug: string[] = []

  if (typeof api.readBytes === 'function') {
    sawChannel = true
    try {
      const unwrapped = unwrapCall<{ data?: Uint8Array }>(await api.readBytes(sessionId, path, {}))
      if (unwrapped.kind === 'failure') {
        allEmpty = false
        reason = unwrapped.reason
        code = unwrapped.code
        debug.push(`readBytes failed: ${reason}`)
      } else {
        const bytes = asBytes(unwrapped.value)
        const len = bytes !== undefined ? bytes.byteLength : -1
        debug.push(`readBytes{byteLength:${len}}`)
        if (bytes !== undefined && bytes.byteLength > 0) return { kind: 'ok', text: new TextDecoder().decode(bytes) }
        reason = 'readBytes returned no data'
      }
    } catch (error) {
      allEmpty = false
      reason = error instanceof Error ? error.message : String(error)
      debug.push(`readBytes threw: ${reason}`)
    }
  }

  if (typeof api.read === 'function') {
    sawChannel = true
    try {
      let text = ''
      let offset = 1 // line numbers are 1-based — the official paged reader starts at 1
      for (let page = 0; page < 20; page += 1) {
        const before = text
        const unwrapped = unwrapCall<{ text?: string; lines?: number; eof?: boolean; absolutePath?: string; version?: string; bytes?: number }>(await api.read(sessionId, path, { offset }))
        if (unwrapped.kind === 'failure') {
          allEmpty = false
          reason = unwrapped.reason
          code = unwrapped.code
          debug.push(`read failed: ${reason}`)
          break
        }
        const result = unwrapped.value
        if (result === undefined) {
          debug.push(`read{page:${page},result:undefined}`)
          break
        }
        if (page === 0) {
          // Forensics: the Host echoes what it resolved — absolutePath exposes the path
          // it actually used; bytes/version expose whether it saw the file at all.
          debug.push(`read{textLen:${typeof result.text === 'string' ? result.text.length : 'N/A'},lines:${JSON.stringify(result.lines)},eof:${JSON.stringify(result.eof)},absolutePath:${JSON.stringify(result.absolutePath)},version:${JSON.stringify(result.version)},bytes:${JSON.stringify(result.bytes)}}`)
        }
        if (page > 0 && !text.endsWith('\n')) text += '\n'
        text += result.text ?? ''
        // No-progress guard: a Host anomaly that answers every page with empty text and
        // eof=false would otherwise burn 20 IPC calls per poll and starve the renderer
        // (the UI-freeze incident). One empty page is enough to stop.
        if (text === before) break
        if (result.eof === true) break
        const lines = typeof result.lines === 'number' && result.lines > 0 ? result.lines : 1
        offset += lines
      }
      if (text !== '') return { kind: 'ok', text }
      reason = reason ?? 'the paged read returned empty text'
    } catch (error) {
      allEmpty = false
      reason = error instanceof Error ? error.message : String(error)
      debug.push(`read threw: ${reason}`)
    }
  }

  if (!sawChannel) return { kind: 'unreadable', reason: 'workspaceFiles has no usable read method' }
  if (allEmpty) return { kind: 'ok', text: '', debug: debug.join(' | ') } // the file exists with zero content
  return { kind: 'unreadable', reason: reason ?? 'the file could not be read', ...(code === undefined ? {} : { code }), debug: debug.join(' | ') }
}

/** Back-compat wrapper: text or undefined. */
export async function readWorkspaceText(api: WorkspaceFilesApi, sessionId: string, path: string): Promise<string | undefined> {
  const read = await readTextWithReason(api, sessionId, path)
  return read.kind === 'ok' ? read.text : undefined
}

/* ---------------------------------------------------------------- Data source */

export interface StudioSourceOptions {
  /** Polling interval (milliseconds). Defaults to 2500. Set 0 to disable polling (for tests). */
  readonly pollMs?: number
  /** Write into this signal instead of creating a new one (module-level state for render assembly). */
  readonly sink?: Signal<StudioState>
}

const EMPTY: StudioState = { status: 'loading', message: 'Reading the preview manifest…' }

/** Join a workspace (or any base dir) with a workspace-relative path into an absolute path. */
const joinPath = (base: string | undefined, rel: string): string => {
  if (base === undefined || base === '') return rel
  if (rel === '') return base.replace(/[\\/]+$/u, '')
  return `${base.replace(/[\\/]+$/u, '')}/${rel.replace(/^[\\/]+/u, '')}`
}

export { joinPath as joinWorkspace }

const MISSING_MESSAGE = 'No preview manifest yet. Generate pages first (the skill writes .vobs/studio/preview.json).'

export function createStudioSource(ctx: DshClientContext | undefined, options: StudioSourceOptions = {}): StudioSource {
  const pollMs = options.pollMs ?? 2500
  const studioState = options.sink ?? state<StudioState>(EMPTY, 'studio.state')
  studioState.value = EMPTY

  let lastDesignVersion: unknown
  let disposed = false
  let inFlight = false

  const setState = (patch: Partial<StudioState>): void => {
    studioState.value = { ...studioState.value, ...patch }
  }

  /**
   * Services are probed **on every tick**, not once at setup: on a real DSH the sessions /
   * remote services register AFTER client plugins load, so a setup-time probe permanently
   * fails (the exact bug seen in a real install — the Console avoids it by hot-swapping).
   * "unavailable" is therefore a retrying state, never terminal.
   */
  const showMissing = (sessionId: string, workspace: string | undefined, diagnostic?: string): void => {
    lastDesignVersion = undefined
    setState({ status: 'missing', sessionId, workspace, message: MISSING_MESSAGE, diagnostic, manifest: undefined })
  }

  const load = async (): Promise<void> => {
    if (disposed || inFlight) return
    inFlight = true
    let sessionId = ''
    let workspace: string | undefined
    try {
      const session = pickSession(ctx)
      const faces = workspaceFacesOf(ctx)
      if (session.kind !== 'ok' || faces.length === 0) {
        setState({
          status: 'unavailable',
          message: faces.length === 0
            ? 'Waiting for the workspace-files service — retrying…'
            : session.kind === 'no-service'
              ? 'Waiting for the sessions service (it registers after plugins load) — retrying…'
              : 'The session list exposed no usable session id — retrying…'
        })
        return
      }
      sessionId = session.id
      workspace = session.workspace

      /**
       * Paths are WORKSPACE-RELATIVE. The Host contract (`dsh-api-workspace-files`) resolves
       * every read with `cwd: workspaceRoot` — the selected session's header `cwd` — so the
       * relative form is exactly "this session's workspace" without composing an absolute
       * path (and without guessing the client's path separator). Existence is decided by the
       * read itself; `stat` is not part of this flow.
       */
      const manifestPath = MANIFEST_PATH

      const read = await readFileBest(faces, sessionId, manifestPath)
      if (read.kind === 'unreadable') {
        /**
         * One typed failure is EXPECTED: with no build yet, every face answers
         * `workspace-file/not-found`. That is the friendly setup card, not a Host error —
         * a red diagnostic there would train users to ignore it on a fresh install.
         * Everything else (transport failure, `gateway/lookup-failed`, schema mismatch…)
         * keeps surfacing the Host's real text.
         */
        const onlyMissing = read.codes.length > 0 && read.codes.every(code => code === 'workspace-file/not-found')
        if (studioState.value.status !== 'ready') showMissing(sessionId, workspace, onlyMissing ? undefined : read.reason)
        return
      }
      if (read.text.trim() === '') {
        showMissing(sessionId, workspace, 'the manifest file exists but is empty')
        return
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(read.text)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        setState({
          status: 'error',
          sessionId,
          workspace,
          message: `Preview manifest is not valid JSON (${reason}). Rebuild the preview to rewrite it.`
        })
        return
      }
      if (parsed === null || typeof parsed !== 'object') {
        setState({ status: 'error', sessionId, workspace, message: 'Preview manifest is not an object. Rebuild the preview to rewrite it.' })
        return
      }
      const manifest = parsed as PreviewManifest
      const pages = Array.isArray(manifest.pages) ? manifest.pages : []
      if (pages.length === 0) {
        setState({ status: 'error', sessionId, workspace, message: 'Preview manifest has no pages. Rebuild the preview to rewrite it.' })
        return
      }
      setState({ status: 'ready', sessionId, workspace, message: '', manifest })

      /**
       * DESIGN.md (the design-direction card) rides along with the manifest read, but is
       * re-read ONLY when the manifest version changes — one extra small-file read per
       * build, never per poll (the IPC budget that caused the freeze stays intact).
       */
      const version = manifest.version ?? 0
      if (version !== lastDesignVersion) {
        lastDesignVersion = version
        // Relative to the same workspace root; `project.dir` is workspace-relative in the manifest.
        const designPath = joinPath(String(manifest.project?.dir ?? ''), 'DESIGN.md')
        const design = await readFileBest(faces, sessionId, designPath)
        if (design.kind === 'ok' && design.text.trim() !== '') {
          setState({ designMdText: design.text, designMdNote: undefined })
        } else {
          setState({
            designMdText: undefined,
            designMdNote: design.kind === 'ok' ? 'DESIGN.md exists but is empty' : design.reason
          })
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setState({ status: 'error', sessionId, workspace, message })
    } finally {
      inFlight = false
    }
  }

  /**
   * Self-scheduling poll with BACKOFF: live refresh needs the fast cadence only when
   * ready; while missing/unavailable every tick burns stat+readBytes+read IPC against
   * the Host — a 4× slower cadence there keeps the renderer (and the Host) fluid.
   */
  let timer: ReturnType<typeof setTimeout> | undefined
  const schedule = (): void => {
    if (disposed) return
    const delay = studioState.value.status === 'ready' ? pollMs : pollMs * 4
    timer = setTimeout(() => {
      void load().finally(schedule)
    }, delay)
  }
  if (pollMs > 0) {
    void load().finally(schedule) // first load immediately, then the backoff cadence
  } else {
    void load()
  }

  return {
    state: studioState,
    refresh: () => { void load() },
    dispose: () => {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}

/** Resolve a page to a loadable URL. The static server is the only supported origin for now. */
export function pageUrl(manifest: PreviewManifest | undefined, page: PreviewPage): string | undefined {
  const origin = manifest?.server?.origin
  if (origin === undefined || origin === '') return undefined
  const base = origin.endsWith('/') ? origin.slice(0, -1) : origin
  const file = page.file.startsWith('/') ? page.file : `/${page.file}`
  return base + file
}
