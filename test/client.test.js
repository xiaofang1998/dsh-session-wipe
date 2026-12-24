import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

test('the web half loads through the module loader and registers its menu, icon and overlay', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const definitions = []
  const reloads = []
  const window = {
    __ModuleLoader__: { load(definition) { definitions.push(definition) } },
    location: { reload() { reloads.push(true) } },
  }
  new Function('window', source)(window)
  assert.equal(definitions.length, 1)
  assert.equal(definitions[0].id, 'dsh-session-wipe')

  const React = { createElement() {} }
  const exported = definitions[0].factory(name => {
    if (name === 'react') return React
    if (name === 'react-dom') return { createPortal() {} }
    throw new Error(`unexpected module: ${name}`)
  })
  assert.deepEqual(exported.inject, ['slots', 'locale', 'sessions', 'contextMenus', 'workspaces'])

  const state = { archived: [] }
  const dictionaries = {}
  const menus = []
  const slots = []
  const workspaces = { list: { getSnapshot: () => ({ archivedSessionIds: state.archived }) } }
  const locale = {
    register(namespace, values) { dictionaries[namespace] = values; return () => {} },
    bind(namespace) { return key => dictionaries[namespace]?.zh?.[key] ?? key },
  }
  const ctx = {
    locale,
    workspaces,
    sessions: { refresh: async () => {} },
    contextMenus: {
      register(contribution) { menus.push(contribution); return () => {} },
      notify() {},
    },
    slots: {
      inject(name, callback) { return callback() },
      register(options, component) { slots.push({ options, component }); return () => {} },
    },
    effect(fn) { return fn() },
    get() { return undefined },
  }
  exported.apply(ctx)

  assert.equal(dictionaries['session-wipe'] !== undefined, true)
  assert.equal(menus.length, 1)
  const menu = menus[0]
  assert.equal(menu.target, 'session')
  assert.equal(menu.order, 560)
  assert.deepEqual(menu.observe({ sessionId: 's1' }), [workspaces.list, locale])

  const overlay = slots.find(slot => slot.options.name === 'shell.overlay')
  const icon = slots.find(slot => slot.options.name === 'contextMenu.icon')
  assert.equal(overlay.options.id, 'session-wipe.dialog')
  assert.equal(icon.options.key, 'session-wipe')
  assert.equal(typeof icon.component, 'function')
  const injected = overlay.options.inject()
  const requestStore = injected.hooks.request
  assert.equal(requestStore.getSnapshot(), null)

  const single = menu.resolve({ sessionId: 's1', displayTitle: '我的会话' })
  assert.equal(single.length, 1)
  assert.equal(single[0].label, '彻底删除会话')
  assert.equal(single[0].danger, true)
  assert.equal(single[0].separatorBefore, true)
  assert.deepEqual(single[0].icon, { key: 'session-wipe' })
  single[0].run()
  assert.deepEqual(
    (({ kind, sessionId, title }) => ({ kind, sessionId, title }))(requestStore.getSnapshot()),
    { kind: 'session', sessionId: 's1', title: '我的会话' },
  )

  state.archived = ['s1', 's2']
  const archived = menu.resolve({ sessionId: 's1', displayTitle: '我的会话' })
  assert.equal(archived.length, 2)
  assert.equal(archived[1].label, '彻底删除全部已归档会话')
  assert.equal(archived[1].danger, true)
  assert.equal(archived[1].afterContent, true)
  archived[1].run()
  assert.equal(requestStore.getSnapshot().kind, 'archived')
  assert.equal(requestStore.getSnapshot().count, 2)

  const notArchived = menu.resolve({ sessionId: 's3', displayTitle: '未归档' })
  assert.equal(notArchived.length, 1)
  assert.equal(notArchived[0].label, '彻底删除会话')

  const untitled = menu.resolve({ sessionId: 's4', displayTitle: '   ' })
  untitled[0].run()
  assert.equal(requestStore.getSnapshot().title, '未命名会话')

  let refreshes = 0
  ctx.sessions.refresh = async () => { refreshes += 1 }
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        deletedSessionIds: ['s1', 's2'],
        failed: [],
        warnings: [],
      }),
    })
    await injected.submit({ kind: 'archived' })
    assert.equal(reloads.length, 1)
    assert.equal(refreshes, 0)
    assert.equal(requestStore.getSnapshot(), null)

    reloads.length = 0
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        deletedSessionIds: ['s1'],
        failed: [],
        warnings: [],
      }),
    })
    await injected.submit({ kind: 'session', sessionId: 's1', title: '会话' })
    assert.equal(reloads.length, 0)
    assert.equal(refreshes, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})
