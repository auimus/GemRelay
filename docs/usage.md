# GemRelay 功能与使用指南

第一次使用，请先按 [README 的连接步骤](../README.md#第一次使用) 启动 ngrok、关联 Gemini，并添加一个共享项目。刚配置好时，先选一个测试目录验证。读取项目不需要写权限；补丁、写入和批量预览需要在 **项目管理** 中将该项目设为 **读写**。

## 桌面端功能

| 功能 | 如何使用 |
| --- | --- |
| 连接概览 | 保存 ngrok 配置后点 **启动连接**，在线时复制 MCP 地址。展开 **连接说明与重定向**，首次关联时粘贴 Gemini 的重定向 URI，再把生成的客户端 ID 和密钥分别复制回 Gemini。 |
| 项目管理 | 点 **添加项目** 选择本机目录。新项目默认只读；点该行的管理按钮可改为读写或移除。移除只撤销访问，不删除文件。切换项目时只换项目 ID，不换 MCP 地址。 |
| 导入旧项目 | 在 **项目管理 → 导入旧清单** 选择旧面板的 `antigravity-projects.json`。保留能导入的项目 ID，权限重新设为只读。 |
| 本机资源 | 查看 GemRelay 发现了哪些 Antigravity MCP 和 Skill。已发现不等于可桥接；服务支持情况、上游权限和配置仍然有效。变更 Antigravity MCP 配置后重启连接。 |
| 调用统计与日志 | 在 **调用统计** 查看工具与 Skill 次数，在 **调用日志** 按名称、成功或失败筛选最近 300 条记录。日志不包含工具参数、结果或凭据。 |
| 关联诊断 | 关联失败时在 **连接设置 → 关联诊断** 点 **开始诊断**，到 Gemini 重试，再回来点 **复制诊断**。诊断记录的是请求阶段和结果，不含令牌。 |
| 后台运行与撤销 | 关窗口只隐藏界面，可用托盘、菜单栏或应用启动器重新打开。点 **停止连接** 或退出应用才会关闭隧道；如需同时清除 Gemini OAuth 授权，在 **连接设置** 选择 **撤销授权**。 |
| 软件更新 | 打开 **软件更新 → 检查更新**，比较 GitHub 正式发布。若有新版，点 **查看发布页** 后手动下载；不会自动安装或停止当前连接。 |

## 在 Gemini 使用项目工具

选用已关联的 GemRelay 后，可直接描述目标，不必在提示词里写工具名。共享了多个项目时，给出项目名或项目 ID。下面的名称也可用于 MCP 调试。

| 工具 | 用途和用法 |
| --- | --- |
| `workspace_projects` | 列出已共享项目、ID 和权限，不带参数。例：「列出我共享的项目和它们的读写权限。」 |
| `workspace_list` | 用 `projectId` 和 `directory` 列出一层目录，`.` 表示根目录；有 `nextOffset` 时可继续分页。例：「列出 Demo 项目的 `docs` 目录。」 |
| `workspace_read` | 用 `projectId` 和相对 `path` 读取 UTF-8 文件；用 `startLine` 和 `lineCount` 只读一段。即使只读几行，返回的 `revision` 也是完整文件版本。 |
| `workspace_write` | 新建或整份替换单个文件。传 `projectId`、`path`、`content` 和 `revision`；新建用 `revision: null`，覆盖时使用刚读出的版本。该工具会直接写入；要先审核，可用[批量预览](#多文件补丁先预览再应用)，即使只有一项。 |
| `workspace_patch` | 修改一个现有文件的指定行。传 `projectId`、`path`、`revision` 和 `edits`。行号从 1 开始，起止行都包含在内，范围须互不重叠；`lines: []` 是删除选中的行。默认仅预览，`dryRun: false` 才写入。 |

例如：「在 Demo 项目读取 `README.md` 的前 20 行，先给出替换第 3 行的预览，别写入。」

## 文件搜索

只知道文件名时，使用 `workspace_files`；只知道代码或文档里的一段文字时，使用 `workspace_search`。两者都递归扫描已共享项目，可通过 `directory` 缩小范围，默认从根目录 `.` 开始，不需要读写权限或 FastCtx。

| 工具 | 用途和用法 |
| --- | --- |
| `workspace_files` | 按文件名查找，返回相对路径，不读取内容。`pattern` 支持 `*`、`?` 和 `**`，例如 `**/*.ts`；可用 `limit` 控制返回条数。 |
| `workspace_search` | 在受支持的 UTF-8 文本中搜索 `query`，返回相对路径、行号、列号和片段。按字面文本匹配，不解释正则；默认不区分大小写，传 `caseSensitive: true` 可精确区分。需要完整上下文时，再用 `workspace_read` 读取相关行。 |

如果返回 `truncated: true`，缩小 `directory` 或收紧匹配条件再搜，不要把当前列表当成全部结果。隐藏目录、链接和不符合项目读取规则的文件会被跳过。

**Gemini 提示词示例：**

> 在 Demo 项目的 `src` 里找所有 TypeScript 文件，只列相对路径。然后在 `src` 搜索 `createWorkspaceApp`，列出匹配的文件、行号和片段，不修改文件。

<details>
<summary>查看 MCP 请求示例</summary>

`workspace_files`：

```json
{"projectId":"p-123456789abc","directory":"src","pattern":"**/*.ts","limit":30}
```

`workspace_search`：

```json
{"projectId":"p-123456789abc","directory":"src","query":"createWorkspaceApp","caseSensitive":true,"limit":20}
```

</details>

## Git 审阅

在 **项目管理** 里共享含实际 `.git` 目录的仓库根目录，只读权限就够。GemRelay 不调用 Git 命令、不访问远端，也不修改暂存区或工作文件。普通目录、子目录、使用 `.git` 文件指向其他位置的 worktree 和子模块仍可使用文件工具；Git 审阅需要仓库自带的本地 `.git` 目录。

| 工具 | 用途和用法 |
| --- | --- |
| `workspace_git_status` | 用 `projectId` 查看有改动的文本文件，包括未跟踪文件。每个文件分开返回 `staged`（暂存区相对 `HEAD`）和 `workingTree`（工作区相对暂存区）；可用 `limit` 限制文件数。 |
| `workspace_git_diff` | 用 `projectId` 和相对 `path` 查看单文件差异。比较的是本机 `HEAD` 与磁盘上最后保存的内容，合并了暂存和未暂存修改，不包含编辑器里还没保存的内容。`context` 控制差异周围的行数，默认 3。 |

如果返回 `available: false`，先检查是否共享了正确的仓库根目录。若 `truncated: true`，结果受扫描或差异大小限制；可指定一个文件查看，或缩小 `context`，再用文件读取补充上下文。不要把截断结果当成「没有改动」。

**Gemini 提示词示例：**

> 审阅 Demo 项目当前的 Git 改动，分别列出已暂存、未暂存和未跟踪的文件。再查看 `src/server.ts` 的已保存内容与 `HEAD` 有什么差异，归纳潜在问题。只审阅，不改文件、不暂存、不提交。

<details>
<summary>查看 MCP 请求示例</summary>

`workspace_git_status`：

```json
{"projectId":"p-123456789abc","limit":30}
```

`workspace_git_diff`：

```json
{"projectId":"p-123456789abc","path":"src/server.ts","context":3}
```

</details>

## 多文件补丁：先预览再应用

**Gemini 提示词示例**（请用测试项目里的真实文件名替换）：

> 在 Demo 项目把 `README.md` 第 2 行改成“使用说明”，新建 `notes.md`，删除 `draft.md`，把 `old-name.md` 移到 `docs/new-name.md`。先给我看整批预览，等我确认再写入。

1. Gemini 在 `workspace_preview_changes` 中提交全部变更。预览不写盘，返回各个文件的操作、差异摘要、`previewId` 和过期时间。看到 `previewTruncated: true` 时，先核对未显示的内容再确认。
2. 在 Gemini 对话里确认这一次预览；建议将 Gemini 关联应用里的批量应用工具设为 **始终询问**。
3. Gemini 用 `workspace_apply_changes` 传原 `projectId` 和 `previewId` 应用。同一预览只能执行一次。换授权会话、预览过期、或文件被改过时，重新预览并确认，不直接重试写入。

| 操作 | 每项必填字段 | 行为 |
| --- | --- | --- |
| `edit` | `path`、`revision`、`edits` | 替换现有文件中的指定行，沿用单文件补丁的行范围规则。 |
| `create` | `path`、`content` | 新建文本文件，目标必须不存在。 |
| `delete` | `path`、`revision` | 删除整个现有文件，而不是删除文件里的几行。 |
| `move` | `path`、`to`、`revision` | 移动或重命名文件，保留内容，目标必须不存在。 |

每项都要带 `op`。一次限一个读写项目、最多 10 项，单文件最大 128 KiB。路径用 `/` 分隔且相对项目根目录，父目录须已存在。路径不能重复，不支持在同一批次里交换文件名或先移动再编辑同一个文件。预览有效期为 10 分钟，并绑定项目和原 OAuth 授权会话。批量工具不依赖 FastCtx。

<details>
<summary>查看 MCP 请求示例</summary>

先通过 `workspace_read` 获取三个现有文件各自的 `revision`，替换下方示例值；项目 ID 同样取自 `workspace_projects`。

`workspace_preview_changes`：

```json
{
  "projectId": "p-123456789abc",
  "changes": [
    { "op": "edit", "path": "README.md", "revision": "<README.md 的 revision>", "edits": [{ "startLine": 2, "endLine": 2, "lines": ["使用说明"] }] },
    { "op": "create", "path": "notes.md", "content": "# 笔记\n" },
    { "op": "delete", "path": "draft.md", "revision": "<draft.md 的 revision>" },
    { "op": "move", "path": "old-name.md", "to": "docs/new-name.md", "revision": "<old-name.md 的 revision>" }
  ]
}
```

确认后，`workspace_apply_changes` 只接受项目 ID 和预览 ID，不接受新的变更内容：

```json
{
  "projectId": "p-123456789abc",
  "previewId": "<这次预览返回的 previewId>"
}
```

</details>

## 失败回滚与手动恢复

回滚是批量应用失败时的自动行为，不是成功应用后的「撤销」按钮。应用时的常见结果：

| 返回状态 | 接下来做什么 |
| --- | --- |
| `applied` | 批次已应用。可重新读取文件进行检查；重复提交不会再写一次。 |
| `invalid_preview` 或 `conflict` | 预览失效、项目权限有变或文件版本不一致。先读取最新状态，重新预览，确认后再应用。 |
| `failed` | 写入开始前失败，没有改动项目文件。检查本机目录、文件占用或权限。 |
| `rolled_back` | 中途失败，但 GemRelay 已还原本批次写入的文件。先查明失败原因，再重新预览。 |
| `recovery_required` | 回滚未完成，例如有文件被其他编辑器改动或锁定。不要直接重试；记下 `recoveryId` 和 `affectedPaths`。 |

手动恢复时，到 GemRelay 本机应用数据目录（与 `antigravity-projects.json` 同级）的 `.gemrelay-patch-recovery/<recoveryId>/` 打开 `manifest.recovery`。它列出项目相对路径、备份文件名和版本；`*.original` 保存写入前的字节。先对照当前文件再恢复，只处理受影响项，保留后来写入的改动。清单的 `original` 为 `null` 表示原先没有这个文件，不代表当前文件可以直接删除。恢复副本可能含项目敏感数据，只在本机处理。批次不保证所有文件在同一瞬间切换；断电或进程被强制终止后不会自动恢复。

## 调用 Antigravity MCP 和 Skill

这些工具需要用户已在本机配置相应上游；说明中的调用不等于自动开通账户、数据库等权限。

| 工具 | 用途和用法 |
| --- | --- |
| `antigravity_mcp_list` | 列出已配置服务及可桥接状态。例：「看看我有哪些可用的 Antigravity MCP。」 |
| `antigravity_mcp_find` | 按能力找工具，例如 `capability: "database"` 找 DBX。例：「先查有没有数据库工具，再列出已有连接。」 |
| `antigravity_mcp_tools` | 传服务 ID `server`，获取原工具名称、参数结构和说明；可用 `query` 筛选。 |
| `antigravity_mcp_call` | 使用 `server`、原工具名 `tool` 和 `arguments` 或 `argumentsJson` 调用；两种参数形式二选一。FastCtx 须附项目 ID 并使用相对路径，DBX 按其原有权限执行。 |
| `antigravity_skills_list` / `antigravity_skill_read` | 先列出本地 Skill，再用返回的 `id` 分页读取说明。GemRelay 不执行 Skill 脚本。 |

当前发布不包含远程终端，也不需要 Docker。任意执行命令不属于文件补丁能力。
