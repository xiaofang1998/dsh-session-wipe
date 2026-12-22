import { rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'

export const name = 'dsh-session-wipe'
export const inject = ['sessionPersistence', 'sessions', 'agents', 'workspaceRegistry', 'connection']

export const WIPE_PATH = '/api/session-wipe'
export const MAX_BODY_BYTES = 1024

const SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/
const SEARCH_PROBE = '__dsh_session_wipe__'

export function isSessionId(value) {
  return typeof value === 'string' && SESSION_ID.test(value) && value !== '.' && value !== '..'
}

function describeError(error) {
  return error instanceof Error ? error.message || error.name : String(error)
}

function httpFailure(status, code, message) {
  return Object.assign(new Error(message), { status, code })
}

function jsonResponse(value, status = 200) {
  return Response.json(value, {
    status,
    headers: { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' },
  })
}

function isThenable(value) {
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function'
}

function optionalService(ctx, key) {
  try {
    return ctx.get?.(key)
  } catch {
    return undefined
  }
}

/** The backend's resolved directory layout, not a directory supplied by the caller. */
export function resolvePersistenceRoot(persistence) {
  const raw = persistence?.config?.root ?? persistence?.root
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error('session-wipe: cannot determine the session persistence root.')
  }
  return resolve(raw)
}

/**
 * Derive one session directory from a persistence snapshot and prove that it is
 * a session-owned directory below the configured persistence root.
 */
export function resolveSessionDirectory(sessionId, snapshot, persistenceRoot) {
  if (!isSessionId(sessionId)) throw new Error('session-wipe: invalid session id.')
  if (snapshot?.header?.id !== sessionId) {
    throw new Error(`session-wipe: persistence snapshot does not belong to "${sessionId}".`)
  }
  if (typeof persistenceRoot !== 'string' || persistenceRoot.length === 0) {
    throw new Error('session-wipe: the session persistence root is unavailable.')
  }
  const root = resolve(persistenceRoot)
  const location = snapshot.location
  if (location?.kind !== undefined && location.kind !== 'jsonl') {
    throw new Error(`session-wipe: unsupported persistence location for "${sessionId}" (expected per-session JSONL directories).`)
  }
  if (typeof location?.path !== 'string' || location.path.length === 0) {
    throw new Error(`session-wipe: persistence exposes no session-directory path for "${sessionId}" (expected per-session JSONL directories).`)
  }
  const directory = dirname(resolve(location.path))
  if (basename(directory) !== sessionId) {
    throw new Error(`session-wipe: session directory name does not match "${sessionId}".`)
  }
  const rel = relative(root, directory)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`session-wipe: session directory for "${sessionId}" is outside the persistence root.`)
  }
  return directory
}

/**
 * Root plus every subagent descendant, breadth-first and deduplicated.
 * Only `origin: 'subagent'` children follow their parent. Forks stay independent.
 */
export function collectLineage(roots, headers) {
  const rootList = Array.isArray(roots) ? roots : [roots]
  const childrenByParent = new Map()
  for (const header of Array.isArray(headers) ? headers : []) {
    if (header?.origin !== 'subagent' || typeof header.parentSession !== 'string') continue
    if (typeof header.id !== 'string' || header.id.length === 0) continue
    const siblings = childrenByParent.get(header.parentSession)
    if (siblings === undefined) childrenByParent.set(header.parentSession, [header.id])
    else siblings.push(header.id)
  }
  const lineage = []
  const visited = new Set()
  const queue = []
  for (const root of rootList) {
    if (typeof root !== 'string' || root.length === 0 || visited.has(root)) continue
    visited.add(root)
    queue.push(root)
    lineage.push(root)
  }
  for (let index = 0; index < queue.length; index += 1) {
    const parent = queue[index]
    for (const child of childrenByParent.get(parent) ?? []) {
      if (visited.has(child)) continue
      visited.add(child)
      queue.push(child)
      lineage.push(child)
    }
  }
  return lineage
}

/** Strict request-envelope validation; unknown fields are refused. */
export function parseWipeRequest(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: 'Request body must be a JSON object.' }
  }
  const keys = Object.keys(value)
  if (value.kind === 'archived') {
    if (keys.some(key => key !== 'kind')) {
      return { ok: false, message: 'An archived request accepts only the kind field.' }
    }
    return { ok: true, request: { kind: 'archived' } }
  }
  if (value.kind === 'session') {
    if (keys.some(key => key !== 'kind' && key !== 'sessionId')) {
      return { ok: false, message: 'A session request accepts only kind and sessionId.' }
    }
    if (!isSessionId(value.sessionId)) {
      return {
        ok: false,
        message: 'sessionId must be 1-128 letters, digits, dots, underscores or hyphens; "." and ".." are not allowed.',
      }
    }
    return { ok: true, request: { kind: 'session', sessionId: value.sessionId } }
  }
  return { ok: false, message: 'kind must be "session" or "archived".' }
}

/** Read a small JSON object without trusting Content-Length or buffering the error body onwards. */
export async function readJsonRequest(request, limit = MAX_BODY_BYTES) {
  const mediaType = (request.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase()
  if (mediaType !== 'application/json') {
    throw httpFailure(415, 'session-wipe/unsupported-media-type', 'Content-Type must be application/json.')
  }
  const declared = request.headers.get('content-length')
  if (declared !== null && Number(declared) > limit) {
    throw httpFailure(413, 'session-wipe/payload-too-large', `Request body must be at most ${limit} bytes.`)
  }
  if (request.body === null) {
    throw httpFailure(400, 'session-wipe/invalid-json', 'Request body must be a small JSON object.')
  }
  const reader = request.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      size += value.byteLength
      if (size > limit) {
        await reader.cancel().catch(() => {})
        throw httpFailure(413, 'session-wipe/payload-too-large', `Request body must be at most ${limit} bytes.`)
      }
      chunks.push(value)
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw httpFailure(400, 'session-wipe/invalid-json', 'Request body must be valid UTF-8 JSON.')
  }
  try {
    return JSON.parse(text)
  } catch {
    throw httpFailure(400, 'session-wipe/invalid-json', 'Request body must be valid JSON.')
  }
}

function readLiveRefs(ctx, id) {
  const agents = ctx.agents
  const sessions = ctx.sessions
  const agentStore = agents?.store
  const sessionStore = sessions?.store
  return {
    agent: typeof agents?.get === 'function' ? agents.get(id) : undefined,
    agentEntry: typeof agentStore?.get === 'function' ? agentStore.get(id) : undefined,
    session: typeof sessions?.get === 'function' ? sessions.get(id) : undefined,
    sessionEntry: typeof sessionStore?.get === 'function' ? sessionStore.get(id) : undefined,
  }
}

function writerMapOf(persistence) {
  const writers = persistence?.tracker?.writers
  if (writers === undefined || writers === null || typeof writers.get !== 'function') return undefined
  return writers
}

function assertNoLiveSession(ctx, id) {
  const refs = readLiveRefs(ctx, id)
  if (refs.agent !== undefined || refs.agentEntry !== undefined
    || refs.session !== undefined || refs.sessionEntry !== undefined) {
    throw new Error(`session "${id}" is live; refusing to remove or overwrite its data.`)
  }
}

function assertNoOpenWriter(ctx, id) {
  const writers = writerMapOf(ctx.sessionPersistence)
  if (writers === undefined) {
    throw new Error(`cannot verify that the persistence write handle for "${id}" is closed; refusing to remove its files.`)
  }
  if (writers.get(id) !== undefined) {
    throw new Error(`the persistence write handle for "${id}" is still open; refusing to remove its files.`)
  }
}

/** Close the JSONL write handle and wait for its final drain before touching its files. */
async function closePersistenceWriter(ctx, id, { required }) {
  const writers = writerMapOf(ctx.sessionPersistence)
  if (writers === undefined) {
    if (required) {
      throw new Error('cannot access the persistence write handles; refusing to remove session data.')
    }
    return
  }
  const handle = writers.get(id)
  if (handle === undefined || handle === null) return
  if (typeof handle.close !== 'function' && !isThenable(handle.closeCompletion)) {
    throw new Error(`the persistence write handle for "${id}" cannot be closed.`)
  }
  let closing
  if (typeof handle.close === 'function') closing = handle.close()
  if (isThenable(closing)) await closing
  if (isThenable(handle.closeCompletion)) await handle.closeCompletion
  if (writers.get(id) !== undefined) {
    throw new Error(`the persistence write handle for "${id}" is still registered after close.`)
  }
}

/**
 * Take one live session out of the runtime, in the agent loop's own teardown
 * order: stop and drain the agent, unwind its scope, close the write handle,
 * unregister the agent, then detach the session so the official events fire.
 * Any missing capability stops here, before any files are removed.
 */
async function releaseLiveSession(ctx, id, hasKnownDirectory) {
  const refs = readLiveRefs(ctx, id)
  const agentEntry = refs.agentEntry
  const agent = refs.agent ?? agentEntry?.agent
  const hasAgent = agentEntry !== undefined || refs.agent !== undefined
  const sessionEntry = refs.sessionEntry
  const hasSession = sessionEntry !== undefined || refs.session !== undefined

  if (!hasAgent && !hasSession) {
    await closePersistenceWriter(ctx, id, { required: hasKnownDirectory })
    return
  }
  if (hasAgent) {
    if (agentEntry === undefined) throw new Error('the agent store entry is missing.')
    if (agent === undefined || (agentEntry.agent !== undefined && agentEntry.agent !== agent)) {
      throw new Error('the agent registry entries disagree.')
    }
    if (typeof ctx.agents.detachEntered !== 'function') throw new Error('agents.detachEntered() is unavailable.')
    if (typeof ctx.agents.store?.get !== 'function') throw new Error('the agent store is unavailable.')
    if (typeof agent.cancel !== 'function') throw new Error('agent.cancel() is unavailable.')
    if (typeof agent.whenIdle !== 'function') throw new Error('agent.whenIdle() is unavailable.')
    if (typeof agent.scope?.dispose !== 'function') throw new Error('agent.scope.dispose() is unavailable.')
  }
  if (hasSession) {
    if (sessionEntry === undefined) throw new Error('the session store entry is missing.')
    if (typeof sessionEntry.detach !== 'function') throw new Error('the session store entry has no detach().')
    if (typeof ctx.sessions.get !== 'function' || typeof ctx.sessions.store?.get !== 'function') {
      throw new Error('the session store is unavailable.')
    }
  }
  if (writerMapOf(ctx.sessionPersistence) === undefined) {
    throw new Error('cannot access the persistence write handles; refusing to release a live session.')
  }

  if (hasAgent) {
    agent.cancel({ kind: 'disposed' })
    await agent.whenIdle()
    await agent.scope.dispose()
  }
  await closePersistenceWriter(ctx, id, { required: true })

  if (hasAgent) {
    const entry = ctx.agents.store.get(id)
    if (entry === undefined) throw new Error('the agent registry entry disappeared before it could be removed.')
    if (entry !== agentEntry) throw new Error('the agent registry entry changed during release.')
    ctx.agents.detachEntered(entry)
    if (ctx.agents.get(id) !== undefined || ctx.agents.store.get(id) !== undefined) {
      throw new Error('the agent is still registered after removal.')
    }
  }
  if (hasSession) {
    const entry = ctx.sessions.store.get(id)
    if (entry === undefined) throw new Error('the session store entry disappeared before it could be removed.')
    if (entry !== sessionEntry) throw new Error('the session store entry changed during release.')
    if (typeof entry.detach !== 'function') throw new Error('the session store entry has no detach().')
    entry.detach()
    if (ctx.sessions.get(id) !== undefined || ctx.sessions.store.get(id) !== undefined) {
      throw new Error('the session is still registered after removal.')
    }
  }
  if (ctx.agents?.get?.(id) !== undefined || ctx.sessions?.get?.(id) !== undefined) {
    throw new Error('a live session is still registered after release.')
  }
}

function isPendingSnapshot(persistence, id) {
  try {
    return typeof persistence?.tracker?.pendingOf === 'function'
      && persistence.tracker.pendingOf(id) !== undefined
  } catch {
    return false
  }
}

function forgetRegistryCaches(registry, id) {
  for (const key of ['headers', 'sessionPaths', 'missingSessionPaths', 'invalidSessionPaths']) {
    try {
      const cache = registry?.[key]
      if (cache !== undefined && cache !== null && typeof cache.delete === 'function') cache.delete(id)
    } catch {}
  }
}

/** Remove archive, pin, and membership state through the registry's public methods. */
async function cleanupWorkspace(ctx, id) {
  const errors = []
  const registry = ctx.workspaceRegistry
  if (registry === undefined || registry === null) return ['the workspace registry is unavailable.']
  let entities = []
  try {
    if (typeof registry.list !== 'function') throw new Error('workspaceRegistry.list() is unavailable.')
    const listed = registry.list()
    if (!Array.isArray(listed)) throw new Error('workspaceRegistry.list() did not return an array.')
    entities = listed
  } catch (error) {
    errors.push(`could not list workspaces: ${describeError(error)}`)
  }
  for (const entity of entities) {
    try {
      if (entity === undefined || entity === null || typeof entity.detachSession !== 'function') {
        throw new Error('entity.detachSession() is unavailable.')
      }
      await entity.detachSession(id)
    } catch (error) {
      errors.push(`could not detach from workspace "${entity?.id ?? 'unknown'}": ${describeError(error)}`)
    }
  }
  try {
    if (typeof registry.unarchiveSession !== 'function') throw new Error('workspaceRegistry.unarchiveSession() is unavailable.')
    await registry.unarchiveSession(id)
  } catch (error) {
    errors.push(`could not remove archived state: ${describeError(error)}`)
  }
  try {
    if (typeof registry.unpinSession !== 'function') throw new Error('workspaceRegistry.unpinSession() is unavailable.')
    await registry.unpinSession(id)
  } catch (error) {
    errors.push(`could not remove pinned state: ${describeError(error)}`)
  }
  if (errors.length === 0) forgetRegistryCaches(registry, id)
  return errors
}

/**
 * Delete the requested root(s) and their subagent lineages. Deletion is
 * serialized by the caller; `archived` roots are snapshotted when this runs.
 */
export async function performWipe(ctx, request) {
  const warnings = []
  const extraFailures = []
  const failures = new Map()
  const fail = (id, message) => {
    const key = String(id)
    const previous = failures.get(key)
    failures.set(key, previous === undefined ? message : `${previous}; ${message}`)
  }
  const persistence = ctx.sessionPersistence
  const registry = ctx.workspaceRegistry
  let roots
  if (request?.kind === 'archived') {
    const archived = registry?.archivedSessionIds
    if (!Array.isArray(archived)) {
      throw new Error('session-wipe: workspaceRegistry.archivedSessionIds is unavailable.')
    }
    if (archived.length === 0) return { ok: true, deletedSessionIds: [], failed: [], warnings }
    roots = []
    for (const id of archived) {
      if (typeof id === 'string' && id.length > 0) roots.push(id)
      else extraFailures.push({ sessionId: String(id), message: 'Archived session id is not a valid string.' })
    }
    if (roots.length === 0) {
      return {
        ok: false, deletedSessionIds: [], failed: [...extraFailures], warnings,
        message: 'No archived session could be deleted.',
      }
    }
  } else if (request?.kind === 'session') {
    if (!isSessionId(request.sessionId)) throw new Error('session-wipe: invalid session id.')
    roots = [request.sessionId]
  } else {
    throw new Error('session-wipe: invalid request.')
  }

  const snapshots = await persistence.list()
  if (!Array.isArray(snapshots)) throw new Error('session-wipe: sessionPersistence.list() did not return snapshots.')
  const headerById = new Map()
  const addHeader = (header) => {
    if (header === null || typeof header !== 'object' || typeof header.id !== 'string') return
    if (!headerById.has(header.id)) headerById.set(header.id, header)
  }
  for (const session of ctx.sessions.list() ?? []) addHeader(session?.header)
  for (const snapshot of snapshots) addHeader(snapshot?.header)
  const snapshotById = new Map()
  for (const snapshot of snapshots) {
    const header = snapshot?.header
    if (typeof header?.id !== 'string') continue
    const existing = snapshotById.get(header.id)
    if (existing === undefined || (existing.location === undefined && snapshot.location !== undefined)) {
      snapshotById.set(header.id, snapshot)
    }
  }

  const lineage = collectLineage(roots, [...headerById.values()])
  const items = new Map(lineage.map(id => [id, { id, directory: null, blocked: false }]))
  const parentById = new Map()
  const childrenById = new Map()
  for (const id of lineage) {
    const header = headerById.get(id)
    const parent = header?.origin === 'subagent' ? header.parentSession : undefined
    if (typeof parent !== 'string' || !items.has(parent)) continue
    parentById.set(id, parent)
    const children = childrenById.get(parent)
    if (children === undefined) childrenById.set(parent, [id])
    else children.push(id)
  }
  const blockDependents = () => {
    let changed = true
    while (changed) {
      changed = false
      for (const id of lineage) {
        const item = items.get(id)
        if (item.blocked) continue
        const parent = parentById.get(id)
        const blockedChild = (childrenById.get(id) ?? []).some(child => items.get(child).blocked)
        if (!blockedChild && (parent === undefined || !items.get(parent).blocked)) continue
        item.blocked = true
        changed = true
        fail(id, 'Skipped because another session in its lineage could not be prepared or released.')
      }
    }
  }
  const rootState = { value: undefined, error: undefined }
  const getRoot = () => {
    if (rootState.error !== undefined) throw rootState.error
    if (rootState.value === undefined) {
      try {
        rootState.value = resolvePersistenceRoot(persistence)
      } catch (error) {
        rootState.error = error
        throw error
      }
    }
    return rootState.value
  }

  for (const id of lineage) {
    const item = items.get(id)
    if (!isSessionId(id)) {
      fail(id, 'Invalid session id.')
      item.blocked = true
      continue
    }
    const snapshot = snapshotById.get(id)
    if (snapshot === undefined) continue
    if (snapshot.location !== undefined) {
      try {
        item.directory = resolveSessionDirectory(id, snapshot, getRoot())
      } catch (error) {
        fail(id, describeError(error))
        item.blocked = true
      }
      continue
    }
    if (isPendingSnapshot(persistence, id)) continue
    try {
      item.directory = resolveSessionDirectory(id, snapshot, getRoot())
    } catch (error) {
      fail(id, describeError(error))
      item.blocked = true
    }
  }
  for (const id of lineage) {
    const item = items.get(id)
    if (item.blocked || item.directory !== null || typeof persistence.stat === 'function') continue
    fail(id, 'sessionPersistence.stat() is unavailable; cannot verify that no log remains for this session.')
    item.blocked = true
  }
  blockDependents()

  // Release every live session deepest-first before removing any durable log.
  for (const id of [...lineage].reverse()) {
    const item = items.get(id)
    if (item.blocked) continue
    try {
      await releaseLiveSession(ctx, id, item.directory !== null)
    } catch (error) {
      fail(id, describeError(error))
      item.blocked = true
    }
  }
  blockDependents()

  const deleted = new Set()
  for (const id of lineage) {
    const item = items.get(id)
    if (item.blocked) continue
    try {
      assertNoLiveSession(ctx, id)
    } catch (error) {
      fail(id, describeError(error))
      continue
    }
    if (item.directory === null) {
      try {
        const snapshot = await persistence.stat(id)
        if (snapshot !== undefined) item.directory = resolveSessionDirectory(id, snapshot, getRoot())
      } catch (error) {
        fail(id, `could not resolve the session log directory: ${describeError(error)}`)
        continue
      }
    }
    if (item.directory !== null) {
      try {
        assertNoLiveSession(ctx, id)
        await closePersistenceWriter(ctx, id, { required: true })
      } catch (error) {
        fail(id, describeError(error))
        continue
      }
    }

    // The disposed event schedules a projection-cache flush; this delete is
    // queued after that flush and must stay on this side of the detach.
    const cache = optionalService(ctx, 'sessionProjectionCache')
    if (cache !== undefined) {
      try {
        if (typeof cache.requireTable !== 'function') throw new Error('requireTable() is unavailable.')
        const table = cache.requireTable()
        if (table === null || typeof table.delete !== 'function') throw new Error('the session table is unavailable.')
        await table.delete(id)
      } catch (error) {
        fail(id, `could not delete cached projections: ${describeError(error)}`)
        continue
      }
    }

    if (item.directory !== null) {
      try {
        assertNoLiveSession(ctx, id)
        assertNoOpenWriter(ctx, id)
      } catch (error) {
        fail(id, describeError(error))
        continue
      }
      try {
        await rm(item.directory, { recursive: true, force: true })
      } catch (error) {
        fail(id, `could not remove the session log directory: ${describeError(error)}`)
        continue
      }
    }
    // The durable log is gone from here on, so this id counts as deleted.
    deleted.add(id)

    const cleanupErrors = await cleanupWorkspace(ctx, id)
    if (cleanupErrors.length > 0) fail(id, cleanupErrors.join('; '))
  }

  // Search reconciles from the persistence listing while it serves this query.
  // This is deliberately best-effort and never turns a completed wipe into a failure.
  try {
    const query = optionalService(ctx, 'sessionQuery')
    if (query !== undefined) {
      if (typeof query.searchSessions !== 'function') {
        warnings.push('Search-index reconciliation is unavailable.')
      } else {
        await query.searchSessions({ query: SEARCH_PROBE, limit: 1 })
      }
    }
  } catch (error) {
    // The shipped web profile deliberately disables the search index. There is
    // nothing to reconcile in that deployment, so do not warn about it.
    if (error?.code !== 'SESSION_QUERY_SEARCH_DISABLED') {
      warnings.push(`Search-index reconciliation failed: ${describeError(error)}`)
    }
  }
  for (const warning of warnings) ctx.logger?.warn?.(`session-wipe: ${warning}`)

  const deletedSessionIds = lineage.filter(id => deleted.has(id))
  const failed = [...extraFailures, ...[...failures].map(([sessionId, message]) => ({ sessionId, message }))]
  for (const entry of failed) {
    ctx.logger?.warn?.(`session-wipe: could not completely delete "${entry.sessionId}": ${entry.message}`)
  }
  const ok = failed.length === 0
  const result = { ok, deletedSessionIds, failed, warnings }
  if (!ok) {
    result.message = deletedSessionIds.length > 0
      ? `Deleted ${deletedSessionIds.length} session(s), but cleanup did not complete for ${failed.length} session(s).`
      : `Could not delete the selected session(s); ${failed.length} failure(s) reported.`
  }
  return result
}

/**
 * Register the single owner-only route. Connection authenticates the peer and
 * its exact Fetch routes reject every principal except the owner.
 */
export function apply(ctx) {
  let tail = Promise.resolve()
  const enqueue = (work) => {
    const result = tail.then(work)
    tail = result.then(() => undefined, () => undefined)
    return result
  }
  ctx.effect(() => ctx.connection.fetch.register({
    path: WIPE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      try {
        const value = await readJsonRequest(request, MAX_BODY_BYTES)
        const parsed = parseWipeRequest(value)
        if (!parsed.ok) {
          return jsonResponse({
            ok: false, error: 'session-wipe/bad-request', message: parsed.message,
            deletedSessionIds: [], failed: [], warnings: [],
          }, 400)
        }
        const result = await enqueue(() => performWipe(ctx, parsed.request))
        if (result.ok) {
          return jsonResponse({
            ok: true, deletedSessionIds: result.deletedSessionIds, failed: [], warnings: result.warnings,
          }, 200)
        }
        return jsonResponse({
          ok: false, error: 'session-wipe/failed', message: result.message,
          deletedSessionIds: result.deletedSessionIds, failed: result.failed, warnings: result.warnings,
        }, 500)
      } catch (error) {
        const status = typeof error?.status === 'number' ? error.status : 500
        const code = typeof error?.code === 'string' ? error.code : 'session-wipe/failed'
        const message = describeError(error)
        if (status >= 500) ctx.logger?.warn?.(`session-wipe: request failed: ${message}`)
        return jsonResponse({
          ok: false, error: code, message, deletedSessionIds: [], failed: [], warnings: [],
        }, status)
      }
    },
  }), 'session-wipe: owner route')
}
