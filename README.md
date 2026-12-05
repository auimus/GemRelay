# GemRelay

把本机的项目交给 Gemini 继续编辑，同时在桌面端管理哪些项目可读、可写。内置的 ngrok 集成使用账户分配的免费 HTTPS 域名；切换项目、更改权限和重启隧道都不需要换地址。

[首次连接](#第一次使用) · [功能与使用指南](./docs/usage.md) · [任务与终端](./docs/usage.md#任务与终端) · [文件搜索](./docs/usage.md#文件搜索) · [Git 审阅](./docs/usage.md#git-审阅) · [多文件补丁示例](./docs/usage.md#多文件补丁先预览再应用)

## 工作原理

<p align="center">
  <img src="./assets/readme/architecture.svg" width="100%" alt="Gemini 的请求经 ngrok 的 HTTPS 入口到达本机 GemRelay；授权通过后，可以读写共享项目、调用受支持的 Antigravity 工具，或读取 Skill 说明。">
</p>

**Gemini 发请求 → ngrok 转发 → 本机 GemRelay 验证授权并分发。** ngrok 提供 HTTPS 入口，OAuth 授权由 GemRelay 验证。

- **读写共享项目**：用项目 ID 切换目录，不用换 MCP 地址。桌面面板可设置读写权限，默认只读；内置批量预览和回滚，FastCtx 仅作为可选的单文件后端。
- **调用 Antigravity 工具**：例如 Gemini 要查看 DBX 提供哪些能力，GemRelay 会向本机 DBX 获取工具列表。调用时，DBX 仍按自己的连接与权限执行。
- **读取 Skill 说明**：Gemini 可以参考 Skill 的 `SKILL.md`，GemRelay 不会运行其中的脚本。
- **运行项目任务**：启用后，在 Gemini 直接说「运行 `npm run build`」或「运行 `npm test`」，到桌面确认，再由 Gemini 读取结果。自定义程序和固定预设放在高级设置。

调用统计和日志保留在本机，可在 GemRelay 桌面面板查看。

## 第一次使用

1. 运行对应系统的桌面程序，进入 **连接设置**。
2. 在 [ngrok Dashboard](https://dashboard.ngrok.com/) 获取免费 Dev Domain 和你的 Authtoken，在客户端保存。支持 `*.ngrok-free.app` 和 `*.ngrok-free.dev`。
3. 返回 **连接概览 → 启动连接**。首次启动时，客户端从官方渠道下载并缓存当前架构的 ngrok CLI，不要求全局安装或执行终端命令。
4. 从 **连接概览** 复制 MCP 地址，在 Gemini 的自定义关联应用中填入该地址。展开 **其他设置 → 复制重定向 URI**，回到 GemRelay 首页的 **连接说明与重定向**，粘贴并生成。之后直接复制 **客户端 ID** 和 **客户端密钥**，填回 Gemini 并确认关联。已有同一应用的凭据可以复用。若出现 ngrok 提示页，点击继续。
5. 在面板里添加项目。让 Gemini 调用 `workspace_projects`，随后在每次文件操作里使用对应项目 ID。默认只读；升级读写需要在桌面端确认。

客户端凭据只能在本机生成，公网入口不接受注册。系统有安全存储时，同一地址重启连接后可继续复制已有凭据；撤销授权会一并清除。

如果提示“必须关联账号”，在 **连接设置 → 关联诊断** 点 **开始诊断**，回到 Gemini 重试一次，再点 **复制诊断**。报告只含请求阶段、方法、状态码和固定的错误分类，不含项目路径、请求参数或令牌。

免费版有流量和请求额度。没有 Quick Tunnel 的两小时终止计时；机器和程序仍须在线。关闭窗口只隐藏界面，隧道在后台继续运行。托盘或 macOS 菜单栏可重新打开、停止连接或退出客户端；桌面不显示托盘时，从应用启动器再打开即可恢复原窗口。退出客户端或手动停止会关闭隧道。不默认随开机启动。

系统有安全存储时，Authtoken 和 Gemini OAuth 会话加密落地；同一域名重启可继续使用未过期会话。Linux 缺少可用密钥库时，不明文持久化，重启需要重新录入及授权。

## 项目文件与权限

**基础文件工具随 GemRelay 自带。** 只想让 Gemini 操作你选中的本机项目，不需要安装 Antigravity、FastCtx 或 Git。Antigravity MCP 和 Skill 是按需启用的扩展，不影响基础文件工具。

例如直接在 Gemini 说：「在已共享的项目里搜索 `createWorkspaceApp`，读取匹配位置附近的代码，先预览你打算怎么改。」Gemini 可以按下面的顺序处理：

1. 用 `workspace_projects` 选择项目，再用 `workspace_search` 搜索字面文本，获取相对路径、行号和片段。不解释正则；扫描有预算，返回 `truncated: true` 时请缩小目录。搜索跳过不符合读取规则的文件。
2. 用 `workspace_read` 传入可选的 `startLine` 和 `lineCount`，只读取相关行。返回的 `revision` 始终对应完整文件。
3. 多文件变更默认用 `workspace_preview_changes`。先在 Gemini 中查看差异、删除项和移动目标，确认后再用 `workspace_apply_changes`。单文件接口仍保留：`workspace_patch` 默认只预览，`dryRun: false` 才写入；`workspace_write` 可新建文件或替换全文。

**批量变更**每次限一个读写项目、最多 10 项。支持 `edit`（`path`、`revision`、`edits`）、`create`（`path`、`content`）、`delete`（`path`、`revision`）和 `move`（`path`、`to`、`revision`）。使用项目相对路径和 `workspace_read` 返回的完整文件版本；父目录须已存在，目标文件不得被覆盖，路径不得重复。预览有内容截断标记，`previewId` 仅在原 OAuth 授权和项目下有效，10 分钟后过期。建议在 Gemini 关联应用里把批量应用工具设为「始终询问」。

若应用中途失败，GemRelay 会倒序还原它已经修改的文件。收到 `recovery_required` 时，先停止编辑，到本机 GemRelay 应用数据目录（与 `antigravity-projects.json` 同级）的 `.gemrelay-patch-recovery/<recoveryId>/` 查看 `manifest.recovery` 和对应的 `*.original` 备份；先与当前文件对比，再手动恢复，保留其他编辑器的改动。断电或进程被强制终止后不自动恢复。

只知道文件名时，用 `workspace_files` 递归查找，例如 `**/*.ts`。改完后可用 `workspace_git_status` 查看暂存区和工作区的文本文件改动，再用 `workspace_git_diff` 查看一个已保存的文件与 Git `HEAD` 的差异。两者均只读、无需安装 Git、不启动子进程、不访问远端。Git 审阅要求共享目录本身是含实际 `.git` 目录的仓库根目录；普通文件夹、Git worktree 或子模块仍可正常使用文件工具。

文件查找、Git 审阅、批量预览与失败回滚参考了 [Coding Tools MCP](https://github.com/xyTom/coding-tools-mcp) 的工作流，按 GemRelay 的项目权限模型独立实现。

- `workspace_list` 和 `workspace_read` 操作本机登记的目录；`workspace_write` 只允许在读写项目中新增或替换受支持的 UTF-8 文本文件。写入已有文件时要提供读取返回的 revision。
- 移除项目只撤销访问，不删除文件。权限每次调用重新读取；同一个目录及互相包含的目录不会重复共享。
- 连接会经过 ngrok 和 Gemini。不要选择不应外传的目录；文件名和扩展名筛选不是秘密扫描器。搜索和批量变更始终由 GemRelay 原生处理。配置 FastCtx 后，旧的单文件读写接口可让它读取文件或写暂存文件，权限、版本和最终写入检查仍由 GemRelay 执行。
- 旧 Windows 面板可通过 **项目管理 → 导入旧清单** 导入 `antigravity-projects.json`，保留 ID，重新按只读登记。不同电脑的本地路径需要重新选择。

## Antigravity MCP 与调用记录

有明确用途时，Gemini 可以直接调用 `antigravity_mcp_find`（例如 `capability: "database"`），一步找到 DBX 等已配置服务的工具和参数。它在同一个对话中可以复用已发现的工具；仍可按下面的流程手动浏览全部服务。

1. `antigravity_mcp_list` 列出本机配置及哪些服务可桥接。
2. `antigravity_mcp_tools` 用服务 ID 查询原工具说明和参数结构，支持搜索与分页。
3. `antigravity_mcp_call` 按发现的原名和参数调用。DBX 沿用本机 DBX 的连接和权限；FastCtx 调用需要登记的项目 ID 和相对文件路径。任意终端执行和不受支持的服务只保留在本机。
4. `antigravity_skills_list` 和 `antigravity_skill_read` 查找、分段读取可桥接的 Skill 指令，不运行脚本。

GemRelay 只在本机内存缓存工具清单和参数结构，有效期为 5 分钟；上游发送工具变更通知、断开或桥接停止时清空对应缓存。工具执行结果、数据库数据和凭据不做目录缓存。更改 Antigravity 的 MCP 配置后重启连接，重新读取配置。

**调用统计**按实际工具调用和 Skill 指令读取计数；**调用日志**在本机保留最近 300 条结果，可按名称和成功/失败筛选。记录不含凭据、工具参数、结果或项目文件路径。

升级后，如 Gemini 仍显示旧工具，在 **开发者模式 → Tool Schemas → Sync schema** 同步。GemRelay 随 MCP 握手提供与桌面版一致的图标，是否在自定义应用列表中显示由 Gemini 客户端决定。

## 检查更新

在桌面端打开 **软件更新 → 检查更新**，GemRelay 会匿名查询 [GitHub Releases](https://github.com/auimus/GemRelay/releases)，对比本机版本和最新正式版。草稿、预发布和 Actions 构建产物不参与检查。暂未发布正式版时，会明确显示「暂无正式发布」。

发现新版后点 **查看发布页**，在浏览器阅读说明并手动下载对应系统的构建。检查不会自动下载、安装、关闭客户端或停止桥接，也不需要配置 GitHub 令牌。

## 开发和打包

需要 Node.js 22.13+（CI 使用 Node.js 24）。运行时内置 Electron，不要求终端用户装 Node.js。

~~~text
src/
  main/          Electron 主进程、ngrok、存储与 OAuth/MCP
    bridge/
  preload/       渲染端可调用的窄 IPC
  renderer/      界面、样式与交互
tests/           项目权限、OAuth 和桌面回归
scripts/         平台打包入口
.github/workflows/  三平台构建
~~~

~~~sh
npm ci
npm test
npm start
npm run pack -- win32 x64
npm run pack -- darwin arm64
npm run pack -- linux x64
~~~

macOS Intel 使用 `darwin x64`，Linux ARM 使用 `linux arm64`。macOS/Linux 的 PTY 原生模块在匹配目标平台和架构的机器上为 Electron 重建，不跨平台打包。Windows 使用管道，不需要 PTY 模块。打包目录默认为 `dist/`。当前发布流程不做代码签名、macOS 公证或自动发布。

账户令牌、OAuth 会话、项目登记、下载的 CLI 都在各系统的应用数据目录，不进入 Git。不把 ngrok 二进制提交进仓库或随发布包再分发；客户端在本机首次启动时直接下载。仓库公开可读，尚未声明开源许可证。

参考：[ngrok 免费版](https://ngrok.com/docs/pricing-limits/free-plan-limits) · [ngrok 服务条款](https://ngrok.com/tos) · [Electron 安全指南](https://www.electronjs.org/docs/latest/tutorial/security/)。

修改应用图标时编辑 `assets/icons/gemrelay.svg`，再在有图形界面的环境运行 `npm run icons`，生成 Windows、macOS 和 Linux 使用的资源。日常打包直接使用仓库中已生成的文件。
