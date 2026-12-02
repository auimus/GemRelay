# GemRelay

把本机的项目交给 Gemini 继续编辑，同时在桌面端管理哪些项目可读、可写。内置的 ngrok 集成使用账户分配的免费 HTTPS 域名；切换项目、更改权限和重启隧道都不需要换地址。

## 架构

<p align="center">
  <img src="./assets/readme/architecture.svg" width="100%" alt="Gemini 经 ngrok HTTPS 隧道调用 GemRelay 的本机 MCP 桥；桥接服务按桌面端登记的项目 ID 和权限访问项目目录。">
</p>

Gemini 始终调用同一个由 ngrok 提供的 HTTPS `/mcp` 地址，完成 OAuth 配对后通过项目 ID 切换目录。GemRelay 每次调用都核对当前权限：默认只读，写入需在桌面端为该项目开启读写。Antigravity 的 MCP 和 Skill 仅在桌面端盘点，不经公网转发。

## 第一次使用

1. 运行对应系统的桌面程序，进入 **连接设置**。
2. 在 [ngrok Dashboard](https://dashboard.ngrok.com/) 获取免费 Dev Domain 和你的 Authtoken，在客户端保存。支持 `*.ngrok-free.app` 和 `*.ngrok-free.dev`。
3. 返回 **连接概览 → 启动连接**。首次启动时，客户端从官方渠道下载并缓存当前架构的 ngrok CLI，不要求全局安装或执行终端命令。
4. 在 Gemini 的关联应用中填入客户端复制的 `https://你的域名/mcp`，名称填 `GemRelay`，客户端 ID 和密钥留空。若浏览器显示 ngrok 提示页，点击继续；到达授权页后，再输入客户端复制的配对码。
5. 在面板里添加项目。让 Gemini 调用 `workspace_projects`，随后在每次文件操作里使用对应项目 ID。默认只读；升级读写需要在桌面端确认。

免费版有流量和请求额度。没有 Quick Tunnel 的两小时终止计时；机器和程序仍须在线。关闭窗口只隐藏界面，隧道在后台继续运行。托盘或 macOS 菜单栏可重新打开、停止连接或退出客户端；桌面不显示托盘时，从应用启动器再打开即可恢复原窗口。退出客户端或手动停止会关闭隧道。不默认随开机启动。

系统有安全存储时，Authtoken 和 Gemini OAuth 会话加密落地；同一域名重启可继续使用未过期会话。Linux 缺少可用密钥库时，不明文持久化，重启需要重新录入及授权。

## 项目权限

- `workspace_list` 和 `workspace_read` 操作本机登记的目录；`workspace_write` 只允许在读写项目中新增或替换受支持的 UTF-8 文本文件。写入已有文件时要提供读取返回的 revision。
- 移除项目只撤销访问，不删除文件。权限每次调用重新读取；同一个目录及互相包含的目录不会重复共享。
- 连接会经过 ngrok 和 Gemini。不要选择包含未获准外传的数据的目录；文件名和扩展名筛选不是秘密扫描器。终端、数据库、执行项目代码、Antigravity MCP 和 Skill 正文不经由此公网端口。**本机资源**是 Antigravity 盘点视图。
- 旧 Windows 面板可通过 **项目管理 → 导入旧清单** 导入 `antigravity-projects.json`，保留 ID，重新按只读登记。不同电脑的本地路径需要重新选择。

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

macOS Intel 使用 `darwin x64`，Linux ARM 使用 `linux arm64`。打包目录为 `dist/`。如果从 Windows 为 Unix 系统生成归档，使用 `python scripts/portable-tar.py <构建目录> <输出.tar.gz>` 保留程序的可执行权限。当前发布流程不做代码签名、macOS 公证或自动发布；正式发 Release 前应配置供应链审查、签名和发布规则。

账户令牌、OAuth 会话、项目登记、下载的 CLI 都在各系统的应用数据目录，不进入 Git。不把 ngrok 二进制提交进仓库或随发布包再分发；客户端在本机首次启动时直接下载。开源前请由项目所有者选择许可证。

参考：[ngrok 免费版](https://ngrok.com/docs/pricing-limits/free-plan-limits) · [ngrok 服务条款](https://ngrok.com/tos) · [Electron 安全指南](https://www.electronjs.org/docs/latest/tutorial/security/)。
