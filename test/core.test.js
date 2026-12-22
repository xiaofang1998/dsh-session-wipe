import test from 'node:test'
import assert from 'node:assert/strict'
import { basename, join, resolve } from 'node:path'
import {
  MAX_BODY_BYTES,
  collectLineage,
  isSessionId,
  parseWipeRequest,
  readJsonRequest,
  resolvePersistenceRoot,
  resolveSessionDirectory,
} from '../index.js'

function snapshot(id, file, kind = 'jsonl') {
  return { header: { id }, location: { kind, path: file } }
}

test('session id grammar accepts legacy styles and rejects traversal or invalid characters', () => {
  for (const id of [
    'session-1234',
    'sess_abc.def-1',
    '550e8400-e29b-41d4-a716-446655440000',
    'A'.repeat(128),
    '.hidden',
    '_raw',
  ]) assert.equal(isSessionId(id), true, id)

  for (const value of [
    '', '.', '..', 'A'.repeat(129), '../x', 'a/b', 'a\\b', 'with space', 'a\u0000b',
    '会话', 'name:stream', undefined, null, 42, {}, [],
  ]) assert.equal(isSessionId(value), false, String(value))
})

test('request parser accepts only the two strict envelopes', () => {
  assert.deepEqual(parseWipeRequest({ kind: 'session', sessionId: 'sess_123' }), {
    ok: true, request: { kind: 'session', sessionId: 'sess_123' },
  })
  assert.deepEqual(parseWipeRequest({ kind: 'archived' }), {
    ok: true, request: { kind: 'archived' },
  })
  for (const value of [
    null, [], 'session', { kind: 'session' }, { kind: 'session', sessionId: '../x' },
    { kind: 'session', sessionId: 'ok', path: '/tmp/anywhere' },
    { kind: 'archived', sessionId: 'ok' }, { kind: 'archived', extra: true }, { kind: 'other' },
  ]) {
    const parsed = parseWipeRequest(value)
    assert.equal(parsed.ok, false, JSON.stringify(value))
    assert.equal(typeof parsed.message, 'string')
  }
})

test('persistence root resolution honours config.root or the resolved root', () => {
  const configured = resolve('fixtures', 'configured')
  assert.equal(resolvePersistenceRoot({ config: { root: configured } }), configured)
  assert.equal(resolvePersistenceRoot({ config: { root: 'relative-root' } }), resolve('relative-root'))
  assert.equal(resolvePersistenceRoot({ root: configured }), configured)
  assert.equal(resolvePersistenceRoot({ config: { root: configured }, root: resolve('elsewhere') }), configured)
  assert.throws(() => resolvePersistenceRoot({}), /cannot determine the session persistence root/)
})

test('session directory is derived from the snapshot and kept strictly inside the root', () => {
  const root = resolve('fixtures', 'sessions')
  const id = 'sess_abc-123'
  const file = join(root, '--project--', id, 'session.jsonl')
  const valid = snapshot(id, file)
  assert.equal(resolveSessionDirectory(id, valid, root), join(root, '--project--', id))
  assert.equal(
    resolveSessionDirectory(id, { header: { id }, location: { path: file } }, root),
    join(root, '--project--', id),
  )

  const cases = [
    [id, snapshot('other', file), root, /does not belong to/],
    [id, snapshot(id, join(root, '--project--', 'another-id', 'session.jsonl')), root, /does not match/],
    [id, snapshot(id, join(resolve(root, '..'), 'outside', id, 'session.jsonl')), root, /outside the persistence root/],
    [id, snapshot(id, join(root, '..', 'outside', id, 'session.jsonl')), root, /outside the persistence root/],
    [basename(root), snapshot(basename(root), join(root, 'session.jsonl')), root, /outside the persistence root/],
    [id, { header: { id } }, root, /no session-directory path/],
    [id, { header: { id }, location: { kind: 'jsonl' } }, root, /no session-directory path/],
    [id, snapshot(id, file, 'sqlite'), root, /unsupported persistence location/],
    ['..', snapshot('..', join(root, '..', 'outside', '..', 'session.jsonl')), root, /invalid session id/],
    [id, valid, '', /persistence root is unavailable/],
  ]
  for (const [requestedId, value, persistenceRoot, expected] of cases) {
    assert.throws(() => resolveSessionDirectory(requestedId, value, persistenceRoot), expected)
  }
})

test('lineage follows only subagent origins through nested children and keeps forks', () => {
  const headers = [
    { id: 'root', origin: undefined },
    { id: 'sub-b', origin: 'subagent', parentSession: 'root' },
    { id: 'sub-c', origin: 'subagent', parentSession: 'root' },
    { id: 'nested-d', origin: 'subagent', parentSession: 'sub-b' },
    { id: 'deep-e', origin: 'subagent', parentSession: 'nested-d' },
    { id: 'fork-f', origin: 'fork', parentSession: 'root' },
    { id: 'fork-g', parentSession: 'root' },
    { id: 'side-h', origin: 'side', parentSession: 'root' },
    { id: 'rewind-i', origin: 'rewind', parentSession: 'sub-c' },
    { id: 'duplicate-b', origin: 'subagent', parentSession: 'root' },
    { id: 'sub-b', origin: 'subagent', parentSession: 'root' },
  ]
  assert.deepEqual(collectLineage('root', headers), ['root', 'sub-b', 'sub-c', 'duplicate-b', 'nested-d', 'deep-e'])
  assert.deepEqual(collectLineage('sub-b', headers), ['sub-b', 'nested-d', 'deep-e'])
  assert.deepEqual(collectLineage('fork-f', headers), ['fork-f'])
  assert.deepEqual(collectLineage('missing', headers), ['missing'])
  assert.deepEqual(collectLineage('root', []), ['root'])
})

test('multi-root lineage dedupes overlapping archived roots and descendants', () => {
  const headers = [
    { id: 'root-a' },
    { id: 'child-b', origin: 'subagent', parentSession: 'root-a' },
    { id: 'child-c', origin: 'subagent', parentSession: 'root-a' },
    { id: 'grand-d', origin: 'subagent', parentSession: 'child-b' },
  ]
  assert.deepEqual(collectLineage(['root-a', 'child-b', 'root-a', 'child-c'], headers), [
    'root-a', 'child-b', 'child-c', 'grand-d',
  ])
  assert.deepEqual(collectLineage([], headers), [])
  assert.deepEqual(collectLineage(['root-a', '', null, 'root-a'], headers), ['root-a', 'child-b', 'child-c', 'grand-d'])
})

test('lineage is cycle-safe', () => {
  const headers = [
    { id: 'x', origin: 'subagent', parentSession: 'y' },
    { id: 'y', origin: 'subagent', parentSession: 'x' },
    { id: 'z', origin: 'subagent', parentSession: 'z' },
  ]
  assert.deepEqual(collectLineage('x', headers), ['x', 'y'])
  assert.deepEqual(collectLineage('z', headers), ['z'])
  assert.deepEqual(collectLineage(['x', 'y'], headers), ['x', 'y'])
})

test('JSON request reader enforces media type, size and valid JSON', async () => {
  const ok = await readJsonRequest(new Request('http://localhost/api/session-wipe', {
    method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' },
    body: '{"kind":"archived"}',
  }))
  assert.deepEqual(ok, { kind: 'archived' })

  await assert.rejects(
    readJsonRequest(new Request('http://localhost/api/session-wipe', {
      method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"kind":"archived"}',
    })),
    error => error.status === 415 && error.code === 'session-wipe/unsupported-media-type',
  )
  await assert.rejects(
    readJsonRequest(new Request('http://localhost/api/session-wipe', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(MAX_BODY_BYTES + 1),
    })),
    error => error.status === 413 && error.code === 'session-wipe/payload-too-large',
  )
  await assert.rejects(
    readJsonRequest(new Request('http://localhost/api/session-wipe', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"kind":',
    })),
    error => error.status === 400 && error.code === 'session-wipe/invalid-json',
  )
  await assert.rejects(
    readJsonRequest(new Request('http://localhost/api/session-wipe', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '\u0000',
    })),
    error => error.status === 400 && error.code === 'session-wipe/invalid-json',
  )
})
