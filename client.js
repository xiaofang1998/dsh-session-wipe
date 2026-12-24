window.__ModuleLoader__.load({
  id: 'dsh-session-wipe',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement

    const NS = 'session-wipe'
    const WIPE_ENDPOINT = '/api/session-wipe'

    const zh = {
      'menu.delete': '彻底删除会话',
      'menu.deleteArchived': '彻底删除全部已归档会话',
      'dialog.title': '彻底删除会话？',
      'dialog.titleArchived': '彻底删除全部已归档会话？',
      'dialog.desc': '将永久删除会话“{title}”及其所有子代理会话。此操作无法撤销。',
      'dialog.descArchived': '将永久删除全部已归档会话（共 {count} 个）及其所有子代理会话。此操作无法撤销。',
      'dialog.untitled': '未命名会话',
      'dialog.stop': '删除前会先停止这些会话及子代理中正在运行的工作。',
      'dialog.remove': '随后删除会话日志、缓存的投影、搜索索引条目，以及工作区中的归档、置顶和成员记录。',
      'dialog.keep': '共享附件文件会保留。分叉出的会话不随父会话删除。',
      'dialog.cancel': '取消',
      'dialog.confirm': '彻底删除',
      'dialog.pending': '正在彻底删除…',
      'error.failed': '删除未完成。',
      'error.partial': '已删除 {count} 个会话，但其他清理步骤未完成。',
      'error.http': '服务器返回 HTTP {status}。',
      'error.network': '无法连接到 DSH，未确认删除结果。请刷新会话列表后重试。',
      'error.invalid': 'DSH 返回了无法识别的响应，未确认删除结果。请刷新会话列表后重试。',
      'error.detail': '服务信息：{message}',
      'notice.deleted': '已彻底删除 {count} 个会话。',
      'notice.indexWarning': '搜索索引未能立即同步；稍后搜索或重启 DSH 可重新同步。',
      'notice.refreshFailed': '会话列表未能刷新；请重新加载页面查看最新列表。',
    }

    const en = {
      'menu.delete': 'Delete session permanently',
      'menu.deleteArchived': 'Delete all archived sessions permanently',
      'dialog.title': 'Delete this session permanently?',
      'dialog.titleArchived': 'Delete all archived sessions permanently?',
      'dialog.desc': 'This permanently deletes the session “{title}” and all of its subagent sessions. This cannot be undone.',
      'dialog.descArchived': 'This permanently deletes all archived sessions ({count} in total) and all of their subagent sessions. This cannot be undone.',
      'dialog.untitled': 'Untitled session',
      'dialog.stop': 'Any running work in these sessions and their subagents is stopped first.',
      'dialog.remove': 'Session logs, cached projections, search-index entries, and workspace archive, pin, and membership records are then removed.',
      'dialog.keep': 'Shared attachment files are kept. Forked sessions are not deleted with their parent.',
      'dialog.cancel': 'Cancel',
      'dialog.confirm': 'Delete permanently',
      'dialog.pending': 'Deleting permanently…',
      'error.failed': 'Deletion did not complete.',
      'error.partial': 'Deleted {count} session(s), but other cleanup steps did not complete.',
      'error.http': 'The server answered HTTP {status}.',
      'error.network': 'Could not reach DSH, so the deletion result is unknown. Refresh the session list and try again.',
      'error.invalid': 'DSH returned an unrecognized response, so the deletion result is unknown. Refresh the session list and try again.',
      'error.detail': 'Service message: {message}',
      'notice.deleted': 'Permanently deleted {count} session(s).',
      'notice.indexWarning': 'The search index could not sync immediately; search again later or restart DSH to retry.',
      'notice.refreshFailed': 'The session list could not refresh; reload the page to see the latest list.',
    }

    const CSS = [
      '.sw-root{position:fixed;inset:0;z-index:1000;box-sizing:border-box;display:flex;align-items:center;justify-content:center;padding:24px;pointer-events:auto;color:var(--dsw-alias-label-primary,#1f2328);font-family:inherit}',
      '.sw-backdrop{position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.42));backdrop-filter:var(--dsw-mask-blur,blur(2px))}',
      '.sw-dialog{position:relative;z-index:1;box-sizing:border-box;width:min(460px,100%);max-height:calc(100vh - 48px);overflow:auto;outline:none;padding:24px;border:0.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.28));border-radius:var(--dsw-radius-panel,16px);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1f2328);box-shadow:var(--dsw-elevation-prominent,0 20px 60px rgba(0,0,0,.28))}',
      '.sw-title{margin:0 0 10px;font-size:18px;line-height:26px;font-weight:600}',
      '.sw-lead{margin:0;font-size:14px;line-height:22px}',
      '.sw-points{display:grid;gap:8px;margin:14px 0 0;padding:0 0 0 20px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary,#59636e)}',
      '.sw-points li::marker{color:var(--dsw-alias-label-tertiary,#8b949e)}',
      '.sw-status{margin:16px 0 0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary,#59636e)}',
      '.sw-error{margin:16px 0 0;font-size:13px;line-height:20px;color:var(--dsw-alias-state-error-primary,#c62828);overflow-wrap:anywhere}',
      '.sw-footer{display:flex;justify-content:flex-end;gap:8px;margin-top:22px}',
      '.sw-button{height:36px;padding:0 16px;border-radius:var(--dsw-radius-md,8px);font:inherit;font-size:13px;line-height:34px;cursor:pointer}',
      '.sw-button:disabled{cursor:not-allowed;opacity:.5}',
      '.sw-button:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#3b82f6));outline-offset:2px}',
      '.sw-secondary{border:0.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));background:transparent;color:inherit}',
      '.sw-secondary:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}',
      '.sw-danger{border:1px solid transparent;background:var(--dsw-alias-state-error-primary,#c62828);color:#fff}',
      '.sw-danger:hover:not(:disabled){filter:brightness(1.06)}',
      '@media (max-width:480px){.sw-root{padding:12px}.sw-dialog{padding:20px;max-height:calc(100vh - 24px)}.sw-footer{flex-wrap:wrap}}',
    ].join('')

    function TrashIcon({ size = 14 } = {}) {
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      },
        h('path', { d: 'M4 7h16' }),
        h('path', { d: 'M10 11v6' }),
        h('path', { d: 'M14 11v6' }),
        h('path', { d: 'M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12' }),
        h('path', { d: 'M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2' }),
      )
    }

    function createRequestStore() {
      let current = null
      let sequence = 0
      const listeners = new Set()
      const emit = () => {
        for (const listener of [...listeners]) listener()
      }
      return {
        getSnapshot: () => current,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        show(request) {
          current = { ...request, seq: ++sequence }
          emit()
        },
        clear() {
          if (current === null) return
          current = null
          emit()
        },
      }
    }

    function openSessionId(ctx) {
      let workspace
      try {
        workspace = ctx.get('uiWorkspace')
      } catch {
        return undefined
      }
      if (workspace === undefined || workspace === null) return undefined
      const main = workspace.mainReference?.sessionId
      if (typeof main === 'string') return main
      try {
        const selection = workspace.selection?.getSnapshot?.()?.sessionId
        return typeof selection === 'string' ? selection : undefined
      } catch {
        return undefined
      }
    }

    function leaveDeletedConversation(ctx, deletedIds) {
      if (!Array.isArray(deletedIds) || deletedIds.length === 0) return false
      const open = openSessionId(ctx)
      if (open === undefined || !deletedIds.includes(open)) return false
      try {
        ctx.get('uiWorkspace')?.clearMain?.()
        return true
      } catch {
        return false
      }
    }

    function deletedIdsOf(payload) {
      return Array.isArray(payload?.deletedSessionIds)
        ? payload.deletedSessionIds.filter(id => typeof id === 'string')
        : []
    }

    function WipeConfirm({ request, submit, close, t }) {
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const busyRef = React.useRef(busy)
      const closeRef = React.useRef(close)
      const dialogRef = React.useRef(null)
      const cancelRef = React.useRef(null)
      const previousFocus = React.useRef(null)
      busyRef.current = busy
      closeRef.current = close
      const titleId = React.useId() + '-title'
      const descId = React.useId() + '-desc'
      const single = request.kind === 'session'

      const requestClose = () => {
        if (!busyRef.current) closeRef.current()
      }

      React.useLayoutEffect(() => {
        const previous = document.activeElement
        previousFocus.current = previous instanceof HTMLElement ? previous : null
        const initial = cancelRef.current ?? dialogRef.current
        if (initial !== null && typeof initial.focus === 'function') {
          initial.focus({ preventScroll: true })
        }
        return () => {
          const target = previousFocus.current
          previousFocus.current = null
          if (target !== null && target.isConnected && typeof target.focus === 'function') {
            try { target.focus({ preventScroll: true }) } catch {}
          }
        }
      }, [])

      React.useEffect(() => {
        const onKeyDown = (event) => {
          if (event.defaultPrevented || event.isComposing) return
          const dialog = dialogRef.current
          if (dialog === null) return
          if (event.key === 'Escape') {
            if (busyRef.current) return
            event.preventDefault()
            event.stopPropagation()
            closeRef.current()
            return
          }
          if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return
          const items = [...dialog.querySelectorAll('button:not(:disabled), [href], [tabindex="0"]:not(:disabled)')]
          if (items.length === 0) {
            event.preventDefault()
            dialog.focus({ preventScroll: true })
            return
          }
          const first = items[0]
          const last = items[items.length - 1]
          const active = document.activeElement
          const inside = active !== null && active !== dialog && dialog.contains(active)
          if (event.shiftKey) {
            if (!inside || active === first) {
              event.preventDefault()
              last.focus()
            }
          } else if (!inside || active === last) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => { document.removeEventListener('keydown', onKeyDown, true) }
      }, [])

      const confirm = async () => {
        if (busyRef.current) return
        busyRef.current = true
        setBusy(true)
        setError('')
        try {
          await submit(request)
        } catch (cause) {
          busyRef.current = false
          setBusy(false)
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      }

      if (typeof document === 'undefined') return null
      return createPortal(
        h('div', { className: 'sw-root', role: 'presentation', 'data-window-drag-exclude': true },
          h('style', null, CSS),
          h('div', { className: 'sw-backdrop', 'aria-hidden': true, onClick: requestClose }),
          h('div', {
            ref: dialogRef,
            className: 'sw-dialog',
            role: 'alertdialog',
            'aria-modal': 'true',
            'aria-labelledby': titleId,
            'aria-describedby': descId,
            'aria-busy': busy,
            tabIndex: -1,
          },
            h('h2', { id: titleId, className: 'sw-title' }, t(single ? 'dialog.title' : 'dialog.titleArchived')),
            h('div', { id: descId },
              h('p', { className: 'sw-lead' }, single
                ? t('dialog.desc', { title: request.title || request.sessionId })
                : t('dialog.descArchived', { count: request.count })),
              h('ul', { className: 'sw-points' },
                h('li', null, t('dialog.stop')),
                h('li', null, t('dialog.remove')),
                h('li', null, t('dialog.keep')),
              ),
            ),
            busy ? h('p', { className: 'sw-status', role: 'status' }, t('dialog.pending')) : null,
            error !== '' ? h('p', { className: 'sw-error', role: 'alert' }, error) : null,
            h('div', { className: 'sw-footer' },
              h('button', {
                ref: cancelRef, type: 'button', className: 'sw-button sw-secondary',
                disabled: busy, onClick: requestClose,
              }, t('dialog.cancel')),
              h('button', {
                type: 'button', className: 'sw-button sw-danger',
                disabled: busy, onClick: confirm,
              }, t('dialog.confirm')),
            ),
          ),
        ),
        document.body,
      )
    }

    function WipeDialog({ useRequest, submit, close, t }) {
      const request = useRequest(value => value)
      if (request === null) return null
      return h(WipeConfirm, { key: request.seq, request, submit, close, t })
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-wipe: dictionaries')
      const t = ctx.locale.bind(NS)
      const requestStore = createRequestStore()
      const refreshSessions = async () => {
        try {
          await ctx.sessions.refresh()
          return true
        } catch {
          return false
        }
      }
      const leaveIfOpen = (deletedIds) => {
        if (deletedIds.length > 0) leaveDeletedConversation(ctx, deletedIds)
      }
      const failureText = (payload, response) => {
        const parts = [t('error.failed')]
        const deleted = deletedIdsOf(payload)
        if (deleted.length > 0) parts.push(t('error.partial', { count: deleted.length }))
        const message = typeof payload?.message === 'string' ? payload.message.trim() : ''
        parts.push(message !== '' ? t('error.detail', { message }) : t('error.http', { status: String(response.status) }))
        return parts.join(' ')
      }

      const submit = async (request) => {
        const body = request.kind === 'archived'
          ? { kind: 'archived' }
          : { kind: 'session', sessionId: request.sessionId }
        let response
        try {
          response = await fetch(WIPE_ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
        } catch {
          throw new Error(t('error.network'))
        }
        let payload = null
        try { payload = await response.json() } catch { payload = null }
        const deletedIds = deletedIdsOf(payload)

        if (!response.ok) {
          let refreshed = true
          if (deletedIds.length > 0) {
            refreshed = await refreshSessions()
            leaveIfOpen(deletedIds)
          }
          const failure = failureText(payload, response)
          throw new Error(refreshed ? failure : failure + ' ' + t('notice.refreshFailed'))
        }

        if (payload === null || payload.ok !== true || !Array.isArray(payload.deletedSessionIds)) {
          const refreshed = await refreshSessions()
          leaveIfOpen(deletedIds)
          throw new Error(t('error.invalid') + (refreshed ? '' : ' ' + t('notice.refreshFailed')))
        }

        const deleted = deletedIdsOf(payload)
        if (request.kind === 'archived' && deleted.length > 0
          && typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
          // DSH 0.3.0-rc.5 can leave the workspace sidebar stuck after a
          // multi-session removal. A fresh document rebuilds it with the
          // surviving unarchived sessions.
          requestStore.clear()
          window.location.reload()
          return
        }
        const refreshed = await refreshSessions()
        leaveIfOpen(deleted)
        requestStore.clear()

        let notice = t('notice.deleted', { count: deleted.length })
        if (!refreshed) notice += ' ' + t('notice.refreshFailed')
        if (Array.isArray(payload.warnings) && payload.warnings.length > 0) {
          notice += ' ' + t('notice.indexWarning')
        }
        ctx.contextMenus.notify(notice, true)
      }

      const openSessionWipe = (sessionId, displayTitle) => {
        requestStore.show({
          kind: 'session',
          sessionId,
          title: typeof displayTitle === 'string' && displayTitle.trim() !== '' ? displayTitle : t('dialog.untitled'),
        })
      }

      const openArchivedWipe = () => {
        const archived = ctx.workspaces.list.getSnapshot().archivedSessionIds
        requestStore.show({ kind: 'archived', count: Array.isArray(archived) ? archived.length : 0 })
      }

      ctx.effect(() => ctx.contextMenus.register({
        id: 'session.wipe',
        target: 'session',
        order: 560,
        observe: () => [ctx.workspaces.list, ctx.locale],
        resolve: (target) => {
          const archivedIds = ctx.workspaces.list.getSnapshot().archivedSessionIds ?? []
          const actions = [{
            id: 'permanentDelete',
            label: t('menu.delete'),
            icon: { key: 'session-wipe' },
            danger: true,
            separatorBefore: true,
            run: () => { openSessionWipe(target.sessionId, target.displayTitle) },
          }]
          if (archivedIds.includes(target.sessionId)) {
            actions.push({
              id: 'permanentDeleteArchived',
              label: t('menu.deleteArchived'),
              icon: { key: 'session-wipe' },
              danger: true,
              afterContent: true,
              run: () => { openArchivedWipe() },
            })
          }
          return actions
        },
      }), 'session-wipe: session menu')

      ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
        name: 'contextMenu.icon',
        key: 'session-wipe',
      }, TrashIcon))

      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'session-wipe.dialog',
        locale: NS,
        inject: () => ({
          hooks: { request: requestStore },
          submit,
          close: () => { requestStore.clear() },
        }),
      }, WipeDialog))
    }

    return {
      inject: ['slots', 'locale', 'sessions', 'contextMenus', 'workspaces'],
      apply,
    }
  },
})
