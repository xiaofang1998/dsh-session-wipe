# dsh-session-wipe

DSH 的会话彻底删除插件。它把危险操作放在会话右键菜单里，并在真正删除前要求一次明确的确认。已适配 DSH `0.3.0-rc.4` 和 `0.3.0-rc.5`，版本范围见下文。

## 用法

在侧栏右键一个会话，选择「彻底删除会话」。确认框会显示会话标题、不可撤销提示，以及被清理的数据范围。确认后插件先停止并释放相关运行中的会话，再删除数据。

要删除全部已归档会话，先把侧栏筛选切到已归档，然后右键任意一个已归档会话，选择「彻底删除全部已归档会话」。这个入口只在被右键的会话当前属于已归档集合时出现。确认框显示点击时的已归档会话数量；Host 在请求真正执行时重新读取已归档集合，因此那时的集合才是实际删除范围。

已归档会话仍保留普通会话的「彻底删除会话」动作。该动作只删除这一条会话及其子代理会话，不会扩大到其他已归档会话。

## 删除范围

「彻底删除会话」删除被选会话及其全部后代子代理会话。

「彻底删除全部已归档会话」以执行时的已归档会话为根，逐个删除根及各自的后代子代理会话，重复的会话只处理一次。

对每个被处理的会话，插件会：

- 停止该会话及其子代理的运行中工作，取消当前工作，等待空闲并释放 Agent 作用域，再关闭持久化写入句柄。
- 从运行中的 Agent 注册表、会话存储中移除该会话，使会话列表和已打开面板能更新。
- 删除该会话的持久化日志目录、缓存投影（`sessionProjectionCache`），并触发搜索索引的重新对账。
- 从工作区记录中移除归档、置顶和成员关系。工作区目录本身、其他会话和其他工作区不受影响。

分叉出来的会话（fork）是独立会话，不随父会话删除。由 `origin: 'subagent'` 和 `parentSession` 建立的后代关系才会跟随删除，且会去重、防循环。删除日志前，如果一条血缘里任何一个会话未通过路径检查或无法安全释放，这一整条血缘都会保留日志并返回失败，方便重试，不会只删掉其中一部分。

## 保留范围

以下内容不在本插件的删除范围内：

- 共享附件文件。即使附件曾在该会话中出现，也不会删除附件存储。
- 定时任务与自动化任务记录。它们可能仍引用已删除的会话；需要时请自行停用或删除对应任务。
- 外部 Git 工作树、项目目录和项目文件。
- 工作区自身的记录和目录。

确认框也说明了共享附件会保留。插件不会把这次操作描述成删除整个磁盘或工作区。

## 运行中的会话

对仍在内存中的会话，插件按当前 Agent 循环的释放顺序处理：`cancel({ kind: 'disposed' })` → `whenIdle()` → `scope.dispose()` → 关闭持久化写入句柄 → 注销 Agent → 从会话存储 `detach()`。所有会话都先按后代优先释放，然后才删除日志。写入句柄没有关闭、存储条目缺失或释放后仍能解析到 live 会话时，该会话会失败并保留日志，避免在活跃写入器下删除文件。

单个会话删除成功后，浏览器端刷新会话列表；如果当前打开的会话在删除集合中，会清空主面板。工作区列表由 Host 的实时事件更新，不需要额外刷新。批量删除全部已归档会话成功后，客户端会重新加载页面，让 DSH `0.3.0-rc.5` 从完整状态重建侧栏，避免批量移除后停留在空白的工作区视图。删除失败且有部分会话已经删掉时，客户端仍会刷新列表、清空已删除的打开会话，并保留错误对话框。

## 安装

在桌面端打开「插件」页，选择「添加插件」，粘贴仓库地址：

```text
https://github.com/xiaofang1998/dsh-session-wipe
```

安装后重启 DSH。命令行使用：

```sh
dsh plugin --profile <profile> add github:xiaofang1998/dsh-session-wipe
```

插件已收录到 [DSH Plugin Market](https://dsh-plugin.market/plugin/xiaofang1998/dsh-session-wipe)。

插件需要 DSH 0.3 系列（最低 `0.3.0-rc.4`）和 Node.js 22 或更新版本。

## 失败与接口

插件只注册一个精确路由 `POST /api/session-wipe`。它使用 Connection 的 owner-only 精确 Fetch 路由，不额外接受路径、工作目录或存储根参数。请求体是下列两种 JSON 之一：

```json
{ "kind": "session", "sessionId": "session-id" }
```

```json
{ "kind": "archived" }
```

所有删除请求在插件内排成一个队列，顺序执行。请求体限制为 1024 字节，必须是 `application/json`，只接受上述字段。`sessionId` 只允许 1 到 128 个字母、数字、`.`、`_`、`-`，拒绝 `.`、`..`、斜杠和其他字符。会话目录必须来自持久化的 `stat`/`list` 快照 `location.path`：目录名必须等于请求的会话 ID，并且位于解析后的持久化根目录之内。

成功时返回 HTTP 200：

```json
{ "ok": true, "deletedSessionIds": ["..."], "failed": [], "warnings": [] }
```

没有已归档会话时，`archived` 请求成功并返回空的 `deletedSessionIds`。错误的请求体返回 4xx JSON；日志移除失败或派生数据清理失败返回 HTTP 500 和 `error: "session-wipe/failed"`、`message`、`deletedSessionIds`、`failed: [{ "sessionId", "message" }]`、`warnings`。`deletedSessionIds` 表示日志目录已经移除或确认不存在的会话；如果日志移除后工作区清理才失败，该 ID 会留在 `deletedSessionIds` 中，同时出现在 `failed` 中。重试同一删除是幂等的：已缺失的 live 会话、日志或会话记录仍会清理残留的投影、索引和记账状态。

搜索索引对账使用一次 `ctx.sessionQuery.searchSessions({ query: '__dsh_session_wipe__', limit: 1 })`。启用搜索索引时，它清掉已删除会话的索引行。部署把搜索索引设为禁用时会跳过这一步，不产生警告。其他失败只放进 `warnings`，不会把已完成的日志删除变成失败。响应绝不会包含会话正文、搜索结果或附件内容。所有路由错误都带 `cache-control: no-store`。

## 兼容性与边界

- 兼容范围是 DSH `^0.3.0-rc.4`，需要 Node.js 22 或更新版本。分别在 `0.3.0-rc.4` 和 `0.3.0-rc.5` 上验证过；当前桌面版 `0.3.0-rc.5` 仍使用同一套 JSONL 持久化和运行时入口。
- 只支持当前默认的 JSONL 持久化：每个会话一个目录，快照带 `location.path`。没有该路径的持久化提供方（例如 SQLite 分段存储）会被路径守卫拒绝，不会删除它的数据库或猜测路径。
- 右键菜单、图标、浮层、locale、HTTP 精确路由和公开的会话/工作区事件使用当前公开或已观察到的扩展点。DSH 没有公开的“永久删除会话”API，因此释放 live 会话和关闭 JSONL 写入器依赖当前可用的运行时形态：`agents.store` / `agents.detachEntered`、`sessions.store` 条目的 `detach()`、`sessionPersistence.tracker.writers`、`sessionProjectionCache.requireTable()`，以及 `uiWorkspace` 的 `mainReference` / `selection` / `clearMain()`。这些入口都有特性检查；缺失时释放会报错并停止删除该会话，而不是跳过保护。
- 工作区缓存（`headers`、`sessionPaths`、`missingSessionPaths`、`invalidSessionPaths`）只在通过公开方法移除归档、置顶和成员关系之后做 best-effort 清理。它们的名称不是公开契约；清理失败不影响通过公开方法已经移除的状态。
- 插件不执行跨进程锁协调。它假设当前 DSH 进程是这些会话的写入者；同一条队列只串行化本插件的删除请求，不阻止其他客户端在删除期间重新打开同一会话。打开会话或写入中的外部进程不是本插件能安全处理的场景。

## 验证

在仓库根目录运行：

```powershell
node --check index.js
node --check client.js
node --test
```

测试覆盖 ID 语法、路径约束、lineage 对 fork、嵌套子代理、去重和循环的处理、请求体与严格信封校验、Web 端通过模块加载器注册菜单、图标和浮层，以及用内存假上下文驱动的删除流程、释放顺序、幂等清理、部分失败和搜索对账警告。测试目录中的临时文件由测试自行创建并删除。

实际的隔离 DSH 浏览器验证和结果见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。

## 文件

- `index.js`：Host 端删除管线、守卫和 owner 路由。
- `client.js`：Web 端右键贡献、确认对话框、请求和通知。
- `locale/zh.json`、`locale/en.json`：插件列表中的标题与简介。
- `icon.svg`、`cordis.patch.yml`、`package.json`：插件图标、Host 挂载与包清单。
- `test/core.test.js`、`test/host.test.js`、`test/client.test.js`：`node:test` 测试，分别覆盖纯守卫、lineage 和请求解析，假上下文里的 Host 删除流程、部分失败和队列，以及 Web 端加载与菜单贡献。

## 许可

MIT，作者 xiaofang1998。仓库：https://github.com/xiaofang1998/dsh-session-wipe
