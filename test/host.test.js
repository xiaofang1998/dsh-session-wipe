import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, MAX_BODY_BYTES, performWipe, WIPE_PATH } from '../index.js'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + 2000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await delay(5)
  }
}

function requestFor(body) {
  return new Request('http://localhost' + WIPE_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function createHarness(t) {
  const base = await mkdtemp(join(TEST_DIR, '.tmp-wipe-'))
  const root = join(base, 'sessions')
  await mkdir(root, { recursive: true })
  t.after(async () => { await rm(base, { recursive: true, force: true }) })

  const events = []
  const warnLogs = []
  const log = event => events.push(event)
  const sessionDir = id => join(root, 'project', id)
  const sessionFile = id => join(sessionDir(id), 'session.jsonl')
  const snapshots = new Map()
  const pending = new Map()
  const writers = new Map()
  const cacheRows = new Set()
  const liveAgents = new Map()
  const liveSessions = new Map()
  const workspaceMembers = new Set()
  const archivedSessionIds = []
  const pinnedSessionIds = []
  const failWorkspaceDetach = new Set()
  const flags = { failSearch: false }
  const routes = []
  const searchCalls = []

  const entity = {
    id: 'workspace-1',
    get sessionIds() { return [...workspaceMembers] },
    async detachSession(id) {
      log(`workspace.detach:${id}`)
      if (failWorkspaceDetach.has(id)) throw new Error('simulated workspace write failure')
      workspaceMembers.delete(id)
    },
  }
  const registry = {
    archivedSessionIds,
    pinnedSessionIds,
    headers: new Map(),
    sessionPaths: new Map(),
    missingSessionPaths: new Set(),
    invalidSessionPaths: new Map(),
    async unarchiveSession(id) {
      log(`registry.unarchive:${id}`)
      for (let index = archivedSessionIds.length - 1; index >= 0; index -= 1) {
        if (archivedSessionIds[index] === id) archivedSessionIds.splice(index, 1)
      }
    },
    async unpinSession(id) {
      log(`registry.unpin:${id}`)
      for (let index = pinnedSessionIds.length - 1; index >= 0; index -= 1) {
        if (pinnedSessionIds[index] === id) pinnedSessionIds.splice(index, 1)
      }
    },
    get(id) { return this.entities.get(id) },
    list() { return [...this.entities.values()] },
    entities: new Map([[entity.id, entity]]),
  }

  const persistence = {
    config: { root },
    tracker: {
      writers,
      pendingOf: id => pending.get(id),
    },
    async list() { return [...snapshots.values()] },
    async stat(id) { return snapshots.get(id) },
  }

  const agents = {
    store: liveAgents,
    get(id) { return liveAgents.get(id)?.agent },
    list() { return [...liveAgents.values()].map(entry => entry.agent) },
    detachEntered(entry) {
      log(`agent.detach:${entry.id}`)
      if (liveAgents.get(entry.id) === entry) liveAgents.delete(entry.id)
    },
  }
  const sessions = {
    store: liveSessions,
    get(id) { return liveSessions.get(id)?.session },
    list() { return [...liveSessions.values()].map(entry => entry.session) },
  }
  const projectionCache = {
    requireTable() {
      return {
        async delete(id) {
          log(`cache.delete:${id}`)
          cacheRows.delete(id)
        },
      }
    },
  }
  const sessionQuery = {
    async searchSessions(request) {
      searchCalls.push(request)
      log(`search:${request.query}`)
      if (flags.failSearch === 'disabled') {
        const error = new Error('session search is disabled')
        error.code = 'SESSION_QUERY_SEARCH_DISABLED'
        throw error
      }
      if (flags.failSearch) throw new Error('simulated index failure')
      return { items: [] }
    },
  }
  const optional = { sessionProjectionCache: projectionCache, sessionQuery }
  const ctx = {
    sessionPersistence: persistence,
    sessions,
    agents,
    workspaceRegistry: registry,
    get(key) { return optional[key] },
    logger: { warn(message) { warnLogs.push(message) } },
    effect(fn) { const disposer = fn(); return disposer },
    connection: {
      fetch: {
        register(route) {
          routes.push(route)
          return () => {}
        },
      },
    },
  }

  async function addPersisted(id, header = {}) {
    const fullHeader = { id, createdAt: 1, ...header }
    await mkdir(sessionDir(id), { recursive: true })
    await writeFile(sessionFile(id), `log-${id}`, 'utf8')
    const snapshot = { header: fullHeader, location: { kind: 'jsonl', path: sessionFile(id) } }
    snapshots.set(id, snapshot)
    pending.delete(id)
    registry.headers.set(id, fullHeader)
    registry.sessionPaths.set(id, join(root, 'project'))
    workspaceMembers.add(id)
    return snapshot
  }

  function makeLive(id, { whenIdleGate } = {}) {
    const header = snapshots.get(id)?.header ?? pending.get(id)?.header ?? { id, createdAt: 1 }
    const agent = {
      id,
      cancel(cause) { log(`agent.cancel:${id}:${cause.kind}`) },
      async whenIdle() {
        log(`agent.whenIdle:${id}`)
        if (whenIdleGate !== undefined) await whenIdleGate
      },
      scope: {
        async dispose() { log(`agent.scope.dispose:${id}`) },
      },
    }
    const entry = { id, agent }
    liveAgents.set(id, entry)
    const session = { id, header }
    const sessionEntry = {
      id,
      session,
      detach() {
        log(`session.detach:${id}`)
        if (liveSessions.get(id) === sessionEntry) liveSessions.delete(id)
        log(`cache.put:${id}`)
        cacheRows.add(id)
      },
    }
    liveSessions.set(id, sessionEntry)
    if (!writers.has(id)) {
      const handle = {
        id,
        async close() {
          log(`writer.close:${id}`)
          await Promise.resolve()
          if (writers.get(id) === handle) writers.delete(id)
        },
      }
      writers.set(id, handle)
    }
    return { agent, entry, session, sessionEntry }
  }

  async function addPendingLive(id) {
    const header = { id, createdAt: 1 }
    pending.set(id, { header })
    snapshots.set(id, { header })
    registry.headers.set(id, header)
    registry.sessionPaths.set(id, join(root, 'project'))
    workspaceMembers.add(id)
    const live = makeLive(id)
    const handle = writers.get(id)
    handle.close = async () => {
      log(`writer.close:${id}`)
      if (writers.get(id) === handle) writers.delete(id)
      pending.delete(id)
      await mkdir(sessionDir(id), { recursive: true })
      await writeFile(sessionFile(id), 'materialized', 'utf8')
      snapshots.set(id, { header, location: { kind: 'jsonl', path: sessionFile(id) } })
    }
    return live
  }

  return {
    ctx, root, events, warnLogs, log, sessionDir, sessionFile, snapshots, pending, writers,
    cacheRows, liveAgents, liveSessions, workspaceMembers, archivedSessionIds, pinnedSessionIds,
    failWorkspaceDetach, flags, routes, searchCalls, registry, addPersisted, makeLive, addPendingLive,
  }
}

test('single wipe removes the lineage logs, projections and workspace accounting but keeps the fork', async t => {
  const h = await createHarness(t)
  await h.addPersisted('root', { title: 'Root' })
  await h.addPersisted('sub', { origin: 'subagent', parentSession: 'root' })
  await h.addPersisted('grand', { origin: 'subagent', parentSession: 'sub' })
  await h.addPersisted('fork', { origin: 'fork', parentSession: 'root' })
  h.archivedSessionIds.push('root', 'sub')
  h.pinnedSessionIds.push('grand', 'fork')
  for (const id of ['root', 'sub', 'grand', 'fork']) {
    h.cacheRows.add(id)
    h.registry.missingSessionPaths.add(id)
  }

  const result = await performWipe(h.ctx, { kind: 'session', sessionId: 'root' })

  assert.deepEqual(result, {
    ok: true, deletedSessionIds: ['root', 'sub', 'grand'], failed: [], warnings: [],
  })
  for (const id of ['root', 'sub', 'grand']) {
    assert.equal(existsSync(h.sessionDir(id)), false, `log directory ${id}`)
    assert.equal(h.cacheRows.has(id), false, `cache row ${id}`)
    assert.equal(h.archivedSessionIds.includes(id), false)
    assert.equal(h.pinnedSessionIds.includes(id), false)
    assert.equal(h.workspaceMembers.has(id), false)
    assert.equal(h.registry.headers.has(id), false)
    assert.equal(h.registry.sessionPaths.has(id), false)
    assert.equal(h.registry.missingSessionPaths.has(id), false)
  }
  assert.equal(existsSync(h.sessionDir('fork')), true)
  assert.equal(h.cacheRows.has('fork'), true)
  assert.equal(h.workspaceMembers.has('fork'), true)
  assert.equal(h.archivedSessionIds.includes('fork'), false)
  assert.equal(h.pinnedSessionIds.includes('fork'), true)
  assert.deepEqual(h.searchCalls, [{ query: '__dsh_session_wipe__', limit: 1 }])
})

test('a blocked subagent keeps the rest of its lineage on disk for a safe retry', async t => {
  const h = await createHarness(t)
  await h.addPersisted('root')
  await h.addPersisted('sub', { origin: 'subagent', parentSession: 'root' })
  h.cacheRows.add('root')
  h.cacheRows.add('sub')
  h.snapshots.get('sub').location.path = join(h.root, 'project', 'wrong-id', 'session.jsonl')

  const result = await performWipe(h.ctx, { kind: 'session', sessionId: 'root' })

  assert.equal(result.ok, false)
  assert.deepEqual(result.deletedSessionIds, [])
  assert.deepEqual(result.failed.map(entry => entry.sessionId).sort(), ['root', 'sub'])
  assert.equal(existsSync(h.sessionDir('root')), true)
  assert.equal(existsSync(h.sessionDir('sub')), true)
  assert.equal(h.cacheRows.has('root'), true)
  assert.equal(h.cacheRows.has('sub'), true)
  assert.equal(h.workspaceMembers.has('root'), true)
  assert.equal(h.workspaceMembers.has('sub'), true)
})

test('a live lineage is released deepest-first before cache cleanup, file removal and accounting', async t => {
  const h = await createHarness(t)
  for (const [id, header] of [
    ['root', {}], ['sub', { origin: 'subagent', parentSession: 'root' }],
    ['grand', { origin: 'subagent', parentSession: 'sub' }],
  ]) {
    await h.addPersisted(id, header)
    h.makeLive(id)
    h.cacheRows.add(id)
    h.pinnedSessionIds.push(id)
    h.registry.invalidSessionPaths.set(id, 'stale')
  }

  const result = await performWipe(h.ctx, { kind: 'session', sessionId: 'root' })

  assert.equal(result.ok, true)
  assert.deepEqual(result.deletedSessionIds, ['root', 'sub', 'grand'])
  assert.equal(h.liveAgents.size, 0)
  assert.equal(h.liveSessions.size, 0)
  assert.equal(h.writers.size, 0)
  assert.equal(h.cacheRows.size, 0)
  assert.equal(h.workspaceMembers.size, 0)
  assert.equal(h.pinnedSessionIds.length, 0)
  for (const id of ['root', 'sub', 'grand']) {
    assert.equal(h.registry.invalidSessionPaths.has(id), false)
    assert.equal(existsSync(h.sessionDir(id)), false)
  }
  assert.deepEqual(h.events.filter(event => /^(agent\.|writer\.|session\.detach)/.test(event)), [
    'agent.cancel:grand:disposed', 'agent.whenIdle:grand', 'agent.scope.dispose:grand',
    'writer.close:grand', 'agent.detach:grand', 'session.detach:grand',
    'agent.cancel:sub:disposed', 'agent.whenIdle:sub', 'agent.scope.dispose:sub',
    'writer.close:sub', 'agent.detach:sub', 'session.detach:sub',
    'agent.cancel:root:disposed', 'agent.whenIdle:root', 'agent.scope.dispose:root',
    'writer.close:root', 'agent.detach:root', 'session.detach:root',
  ])
  for (const id of ['root', 'sub', 'grand']) {
    const disposed = h.events.indexOf(`session.detach:${id}`)
    const cached = h.events.indexOf(`cache.delete:${id}`)
    const detached = h.events.indexOf(`workspace.detach:${id}`)
    assert.equal(disposed >= 0, true)
    assert.equal(cached > disposed, true, `cache delete after dispose for ${id}`)
    assert.equal(h.events.indexOf(`cache.put:${id}`) < cached, true, `disposed flush is before cache delete for ${id}`)
    assert.equal(detached > cached, true, `accounting cleanup after file cleanup for ${id}`)
  }
  assert.equal(h.searchCalls.length, 1)
})

test('a missing session is an idempotent success that still removes stale derived state', async t => {
  const h = await createHarness(t)
  const ghost = 'sess_missing-123'
  h.cacheRows.add(ghost)
  h.archivedSessionIds.push(ghost)
  h.pinnedSessionIds.push(ghost)
  h.workspaceMembers.add(ghost)
  h.registry.headers.set(ghost, { id: ghost })
  h.registry.sessionPaths.set(ghost, join(h.root, 'project'))
  h.registry.missingSessionPaths.add(ghost)
  h.registry.invalidSessionPaths.set(ghost, 'stale')

  const result = await performWipe(h.ctx, { kind: 'session', sessionId: ghost })

  assert.deepEqual(result, { ok: true, deletedSessionIds: [ghost], failed: [], warnings: [] })
  assert.equal(h.cacheRows.has(ghost), false)
  assert.equal(h.workspaceMembers.has(ghost), false)
  assert.equal(h.archivedSessionIds.includes(ghost), false)
  assert.equal(h.pinnedSessionIds.includes(ghost), false)
  assert.equal(h.registry.headers.has(ghost), false)
  assert.equal(h.registry.sessionPaths.has(ghost), false)
  assert.equal(h.registry.missingSessionPaths.has(ghost), false)
  assert.equal(h.registry.invalidSessionPaths.has(ghost), false)
  assert.deepEqual(h.searchCalls, [{ query: '__dsh_session_wipe__', limit: 1 }])
})

test('an unmaterialized live session is released, then its directory is resolved again before removal', async t => {
  const h = await createHarness(t)
  await h.addPendingLive('pending-live')
  assert.equal(h.snapshots.get('pending-live').location, undefined)

  const result = await performWipe(h.ctx, { kind: 'session', sessionId: 'pending-live' })

  assert.deepEqual(result, { ok: true, deletedSessionIds: ['pending-live'], failed: [], warnings: [] })
  assert.equal(h.liveAgents.size, 0)
  assert.equal(h.liveSessions.size, 0)
  assert.equal(h.writers.size, 0)
  assert.equal(h.pending.size, 0)
  assert.equal(existsSync(h.sessionDir('pending-live')), false)
  assert.equal(h.cacheRows.has('pending-live'), false)
})

test('archived wipe snapshots its roots, dedupes overlapping lineages and succeeds when none exist', async t => {
  const h = await createHarness(t)
  const empty = await performWipe(h.ctx, { kind: 'archived' })
  assert.deepEqual(empty, { ok: true, deletedSessionIds: [], failed: [], warnings: [] })
  assert.equal(h.searchCalls.length, 0)

  await h.addPersisted('a', {})
  await h.addPersisted('a-child', { origin: 'subagent', parentSession: 'a' })
  await h.addPersisted('b', {})
  await h.addPersisted('b-child', { origin: 'subagent', parentSession: 'b' })
  await h.addPersisted('not-archived', {})
  h.archivedSessionIds.push('a', 'a-child', 'b', 'a')

  const result = await performWipe(h.ctx, { kind: 'archived' })

  assert.deepEqual(result, {
    ok: true, deletedSessionIds: ['a', 'a-child', 'b', 'b-child'], failed: [], warnings: [],
  })
  assert.equal(existsSync(h.sessionDir('not-archived')), true)
  assert.equal(h.workspaceMembers.has('not-archived'), true)
  assert.equal(h.archivedSessionIds.length, 0)
  assert.equal(h.searchCalls.length, 1)
})

test('a workspace cleanup failure is reported as a partial failure without hiding deleted logs', async t => {
  const h = await createHarness(t)
  await h.addPersisted('root')
  h.failWorkspaceDetach.add('root')
  apply(h.ctx)
  assert.equal(h.routes.length, 1)

  const response = await h.routes[0].fetch(requestFor({ kind: 'session', sessionId: 'root' }))
  assert.equal(response.status, 500)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const payload = await response.json()
  assert.equal(payload.ok, false)
  assert.equal(payload.error, 'session-wipe/failed')
  assert.deepEqual(payload.deletedSessionIds, ['root'])
  assert.equal(payload.failed.length, 1)
  assert.equal(payload.failed[0].sessionId, 'root')
  assert.match(payload.failed[0].message, /simulated workspace write failure/)
  assert.equal(typeof payload.message, 'string')
  assert.equal(existsSync(h.sessionDir('root')), false)
  assert.equal(h.workspaceMembers.has('root'), true)
  assert.equal(h.registry.headers.has('root'), true)
  assert.equal(h.warnLogs.some(line => line.includes('could not completely delete')), true)
})

test('search reconciliation failure is a nonfatal warning', async t => {
  const h = await createHarness(t)
  await h.addPersisted('root')
  h.flags.failSearch = true
  const result = await performWipe(h.ctx, { kind: 'session', sessionId: 'root' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.deletedSessionIds, ['root'])
  assert.deepEqual(result.failed, [])
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /Search-index reconciliation failed: simulated index failure/)
  assert.equal(existsSync(h.sessionDir('root')), false)
})

test('a deployment with search deliberately disabled deletes without an index warning', async t => {
  const h = await createHarness(t)
  await h.addPersisted('root')
  h.flags.failSearch = 'disabled'
  const result = await performWipe(h.ctx, { kind: 'session', sessionId: 'root' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.deletedSessionIds, ['root'])
  assert.deepEqual(result.warnings, [])
  assert.equal(existsSync(h.sessionDir('root')), false)
})

test('the owner route validates body envelopes and returns JSON with no-store on every failure', async t => {
  const h = await createHarness(t)
  apply(h.ctx)
  assert.equal(h.routes.length, 1)
  const route = h.routes[0]
  assert.equal(route.path, WIPE_PATH)
  assert.deepEqual(route.methods, ['POST'])
  assert.equal(route.requestBody, 'buffered')
  assert.equal(typeof route.fetch, 'function')

  const invalid = await route.fetch(requestFor({ kind: 'session', sessionId: '../outside' }))
  assert.equal(invalid.status, 400)
  assert.equal(invalid.headers.get('cache-control'), 'no-store')
  assert.equal((await invalid.json()).error, 'session-wipe/bad-request')

  const wrongType = await route.fetch(new Request('http://localhost' + WIPE_PATH, {
    method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"kind":"archived"}',
  }))
  assert.equal(wrongType.status, 415)
  assert.equal(wrongType.headers.get('cache-control'), 'no-store')
  assert.equal((await wrongType.json()).error, 'session-wipe/unsupported-media-type')

  const huge = await route.fetch(new Request('http://localhost' + WIPE_PATH, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: ' '.repeat(MAX_BODY_BYTES + 1),
  }))
  assert.equal(huge.status, 413)
  assert.equal(huge.headers.get('cache-control'), 'no-store')
  assert.equal((await huge.json()).error, 'session-wipe/payload-too-large')

  const empty = await route.fetch(requestFor({ kind: 'archived' }))
  assert.equal(empty.status, 200)
  assert.equal(empty.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await empty.json(), {
    ok: true, deletedSessionIds: [], failed: [], warnings: [],
  })
  assert.equal(h.searchCalls.length, 0)

  await h.addPersisted('sess_ok')
  const success = await route.fetch(requestFor({ kind: 'session', sessionId: 'sess_ok' }))
  assert.equal(success.status, 200)
  assert.equal(success.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await success.json(), {
    ok: true, deletedSessionIds: ['sess_ok'], failed: [], warnings: [],
  })
})

test('concurrent route requests share one promise-chain queue', async t => {
  const h = await createHarness(t)
  const gate = deferred()
  await h.addPersisted('slow')
  await h.addPersisted('next')
  h.makeLive('slow', { whenIdleGate: gate.promise })
  h.makeLive('next')
  apply(h.ctx)
  const route = h.routes[0]

  const first = route.fetch(requestFor({ kind: 'session', sessionId: 'slow' }))
  await waitFor(() => h.events.includes('agent.whenIdle:slow'), 'first request to reach whenIdle')
  const second = route.fetch(requestFor({ kind: 'session', sessionId: 'next' }))
  await delay(30)
  assert.equal(h.events.some(event => event.startsWith('agent.cancel:next')), false)
  assert.equal(existsSync(h.sessionDir('next')), true)

  gate.resolve()
  const [firstResponse, secondResponse] = await Promise.all([first, second])
  assert.equal(firstResponse.status, 200)
  assert.equal(secondResponse.status, 200)
  assert.equal((await firstResponse.json()).deletedSessionIds.length, 1)
  assert.equal((await secondResponse.json()).deletedSessionIds.length, 1)
  const firstFinished = h.events.indexOf('workspace.detach:slow')
  const secondStarted = h.events.indexOf('agent.cancel:next:disposed')
  assert.equal(firstFinished >= 0, true)
  assert.equal(secondStarted > firstFinished, true, 'second request starts after the first is finished')
})
