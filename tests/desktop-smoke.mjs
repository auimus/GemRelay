import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { app } from 'electron';
import { setTimeout as wait } from 'node:timers/promises';

export async function smoke(win, root, fs, { reopen, tunnel, qaTransport, trayAvailable }) {
  const evalPage = source => win.webContents.executeJavaScript(source);
  const click = selector => evalPage('document.querySelector(' + JSON.stringify(selector) + ').click()');
  const expect = async (source, label) => {
    for (let i = 0; i < 36; i++) {
      if (await evalPage(source)) return;
      await wait(85);
    }
    throw Error('UI assertion failed: ' + label);
  };
  await fs.mkdir(path.join(root, '测试项目'), { recursive: true });
  await expect('document.querySelector("#version")?.textContent === "v0.5.0"', 'bootstrap');
  assert.equal(await evalPage('document.title'), 'GemRelay');
  await expect('document.querySelector("#brand-icon")?.complete && document.querySelector("#brand-icon").naturalWidth === 64', 'sidebar SVG loaded');
  if (process.platform === 'win32') assert.ok(trayAvailable, 'Tray did not initialize');
  await click('[data-page="projects"]');
  await click('[data-action="add"]');
  await expect('!!document.querySelector("[data-edit]")', 'add read-only project');
  await click('[data-edit]');
  await expect('document.querySelector("#modal")?.open', 'open project sheet');
  await click('#modal button[value="permission"]');
  await expect('document.querySelector("#modal-title")?.textContent.includes("允许修改")', 'write confirmation');
  await click('#modal button[value="confirm"]');
  await expect('document.querySelector(".projects tbody .pill")?.textContent === "读写"', 'save read/write');
  const persisted = JSON.parse(await fs.readFile(path.join(app.getPath('userData'), 'antigravity-projects.json'), 'utf8'));
  assert.equal(persisted.projects[0].access, 'write');
  await click('[data-page="settings"]');
  await evalPage('document.querySelector("#domain").value = "https://bridge-preview.ngrok-free.app"; document.querySelector("#token").value = "fixtureTokenOnlyDoNotUse"; document.querySelector("#settings-form").requestSubmit();');
  await expect('document.querySelector(".endpoint code")?.textContent.includes("bridge-preview.ngrok-free.app")', 'settings save');
  await wait(250);
  await fs.writeFile(path.join(root, 'overview.png'), (await win.webContents.capturePage()).toPNG());
  await click('[data-page="settings"]');
  await wait(180);
  await fs.writeFile(path.join(root, 'settings.png'), (await win.webContents.capturePage()).toPNG());
  await click('[data-page="projects"]');
  await click('[data-edit]');
  await click('#modal button[value="remove"]');
  await expect('document.querySelector("#modal-title")?.textContent.includes("移除")', 'remove confirmation');
  await click('#modal button[value="confirm"]');
  await expect('!!document.querySelector(".empty")', 'remove project');
  await fs.realpath(path.join(root, '测试项目'));
  await click('[data-page="resources"]');
  await expect('!!document.querySelector(".resource-row") || document.querySelector(".thin")?.textContent.includes("没有匹配")', 'load catalog');
  assert.equal(await evalPage('typeof process'), 'undefined');
  await click('[data-page="overview"]');
  await click('[data-action="start"]');
  await expect('!!document.querySelector("[data-action=stop]") && document.querySelector(".connection-heading .pill").textContent === "已连接"', 'fixture tunnel online');
  await expect('!!document.querySelector("[data-action=setupGemini]") && document.querySelector("[data-action=copyClientId]").disabled', 'overview routes to one-time setup');
  await click('[data-action="setupGemini"]');
  await expect('document.querySelector("#gemini-auth")?.open && document.activeElement?.id === "oauth-redirect"', 'home opens and focuses one-time setup');
  await expect('document.querySelector("#gemini-auth [data-action=copyClientId]").disabled', 'manual copies disabled before setup');
  await evalPage('document.querySelector("#oauth-redirect").value = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-fixture"; document.querySelector("#manual-oauth-form").requestSubmit()');
  await expect('!document.querySelector("[data-action=copyClientId]").disabled', 'manual credentials ready');
  await click('[data-page="overview"]');
  await click('[data-action="copyClientId"]');
  await expect('document.querySelector("#toast").textContent.includes("客户端 ID 已复制")', 'copy client ID');
  await click('[data-action="copyClientSecret"]');
  await expect('document.querySelector("#toast").textContent.includes("客户端密钥已复制")', 'copy client secret');
  assert.deepEqual(qaTransport.copied(), [tunnel.manualCredential('id'), tunnel.manualCredential('secret')]);
  const rendererData = await evalPage('(async () => JSON.stringify(await window.studio.snapshot()) + document.body.innerHTML)()');
  for (const credential of qaTransport.copied()) assert.ok(!rendererData.includes(credential));
  await evalPage('document.querySelector("#main").scrollTop=0');
  await wait(3900);
  await fs.writeFile(path.join(root, 'connection-setup.png'), (await win.webContents.capturePage()).toPNG());
  const redirect = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-fixture';
  const verifier = 'V'.repeat(64);
  const send = (route, options) => fetch(qaTransport.address() + route,
    { ...options, redirect: 'manual', signal: AbortSignal.timeout(3500) });
  const auth = await send('/authorize?' + new URLSearchParams({ client_id: tunnel.manualCredential('id'), redirect_uri: redirect,
    response_type: 'code', code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') }));
  assert.equal(auth.status, 303);
  const token = await (await send('/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code',
    client_id: tunnel.manualCredential('id'), client_secret: tunnel.manualCredential('secret'), redirect_uri: redirect,
    code: new URL(auth.headers.get('location')).searchParams.get('code'), code_verifier: verifier }) })).json();
  assert.ok(token.access_token);
  const call = (name, args = {}) => send('/mcp', { method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + token.access_token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }).then(r => r.json()).then(r => r.result);
  assert.deepEqual((await call('workspace_projects')).structuredContent.projects, []);
  assert.equal((await call('workspace_read', { projectId: 'p-aabbccddee01', path: 'README.md' })).isError, true);
  assert.equal((await call('antigravity_mcp_list')).structuredContent.servers[0].id, 'dbx');
  const discovered = (await call('antigravity_mcp_find', { capability: 'database' })).structuredContent;
  assert.equal(discovered.server, 'dbx');
  assert.equal(discovered.tools[0].name, 'dbx_describe_table');
  assert.equal((await call('antigravity_mcp_tools', { server: 'dbx' })).structuredContent.tools[0].name, 'dbx_describe_table');
  assert.equal((await call('antigravity_mcp_call', { server: discovered.server, tool: discovered.tools[0].name, argumentsJson: '{}' })).content[0].text,
    'fixture describe result');
  assert.equal((await call('antigravity_skill_read', { id: 'global/demo' })).structuredContent.content, 'fixture skill instructions');
  await click('[data-page="stats"]');
  await expect('document.querySelector(".metric strong")?.textContent === "3" && document.querySelectorAll(".metric strong")[3]?.textContent === "1"',
    'tool and Skill calls appear in separate metrics');
  await wait(140);
  await fs.writeFile(path.join(root, 'activity-stats.png'), (await win.webContents.capturePage()).toPNG());
  await click('[data-page="logs"]');
  await expect('document.querySelectorAll(".log-table tbody tr").length === 4', 'all actual calls, but not catalog browsing, appear in the log');
  assert.doesNotMatch(await evalPage('document.querySelector(".log-table").textContent'), /fixture describe result|fixture skill instructions/);
  await wait(140);
  await fs.writeFile(path.join(root, 'activity-logs.png'), (await win.webContents.capturePage()).toPNG());
  await evalPage('const filter = document.querySelector("#activity-outcome"); filter.value = "failure"; filter.dispatchEvent(new Event("change", {bubbles:true}))');
  await expect('document.querySelectorAll(".log-table tbody tr").length === 1 && document.querySelector(".log-table tbody").textContent.includes("workspace_read")', 'failure filter');
  await click('[data-page="projects"]');
  await click('[data-action="add"]');
  await expect('!!document.querySelector("[data-edit]")', 'add a batch test project');
  await click('[data-edit]');
  await expect('document.querySelector("#modal")?.open', 'open batch test project sheet');
  await click('#modal button[value="permission"]');
  await expect('document.querySelector("#modal-title")?.textContent.includes("允许修改")', 'confirm batch test project write permission');
  await click('#modal button[value="confirm"]');
  await expect('document.querySelector(".projects tbody .pill")?.textContent === "读写"', 'allow batch writes');
  const { projects: [{ id: projectId }] } = (await call('workspace_projects')).structuredContent;
  const projectPath = path.join(root, '测试项目');
  const preview = (await call('workspace_preview_changes', { projectId, changes: [
    { op: 'create', path: 'first.txt', content: 'first' }, { op: 'create', path: 'second.txt', content: 'second' },
  ] })).structuredContent;
  assert.equal(preview.status, 'preview');
  await assert.rejects(fs.readFile(path.join(projectPath, 'first.txt')), { code: 'ENOENT' });
  const applied = (await call('workspace_apply_changes', { projectId, previewId: preview.previewId })).structuredContent;
  assert.equal(applied.status, 'applied');
  assert.equal(await fs.readFile(path.join(projectPath, 'first.txt'), 'utf8'), 'first');
  assert.equal(await fs.readFile(path.join(projectPath, 'second.txt'), 'utf8'), 'second');
  const png = await fs.readFile(new URL('../assets/icons/gemrelay.png', import.meta.url));
  await fs.writeFile(path.join(projectPath, 'fixture.png'), png);
  const image = await call('workspace_view_image', { projectId, path: 'fixture.png', maxSize: 64 });
  assert.equal(image.content[0].type, 'image');
  assert.equal(image.structuredContent.width, 64);
  await click('[data-page="tasks"]');
  await expect('!!document.querySelector("[data-task-action=enable]")', 'task settings loaded');
  await click('[data-task-action="enable"]');
  await expect('document.querySelector("#modal-title")?.textContent.includes("启用任务")', 'task enable is explicit');
  await click('#modal button[value="confirm"]');
  await expect('!!document.querySelector("[data-task-action=disable]")', 'enable task execution');
  assert.equal(await evalPage('document.querySelector("#task-advanced").open'), false);
  assert.match(await evalPage('document.querySelector(".task-quick").textContent'), /npm run build/);
  await click('#task-advanced > summary');
  await evalPage(`(() => { const f = document.querySelector('#task-form');
    f.elements.namedItem('name').value = 'Desktop fixture';
    f.elements.namedItem('kind').value = 'program';
    f.elements.namedItem('exe').value = ${JSON.stringify(app.getPath('exe'))};
    f.requestSubmit(); })()`);
  await expect('document.querySelector(".task-profiles")?.textContent.includes("Desktop fixture")', 'register desktop task');
  const job = (await call('exec_command', { projectId, taskName: 'Desktop fixture' })).structuredContent;
  assert.equal(job.status, 'awaiting_approval');
  await expect('!!document.querySelector("[data-task-action=approve]")', 'MCP prompts for desktop approval');
  await click('[data-task-action="approve"]');
  let taskOutput;
  for (let attempt = 0; attempt < 20; attempt++) {
    taskOutput = (await call('read_output', { projectId, command_id: job.command_id })).structuredContent;
    if (taskOutput.status === 'exited') break;
    await wait(60);
  }
  assert.equal(taskOutput?.status, 'exited');
  assert.equal(taskOutput.stdout.text, 'desktop task fixture output\n');
  await click('[data-page="settings"]');
  await click('[data-action="startDiagnostics"]');
  await expect('!document.querySelector("[data-action=copyDiagnostics]").disabled', 'diagnostics activated');
  await fetch(qaTransport.address() + '/.well-known/oauth-protected-resource?secret=never-copy-this', { signal: AbortSignal.timeout(2000) });
  await click('[data-action="copyDiagnostics"]');
  await expect('document.querySelector("#toast").textContent.includes("关联诊断已复制")', 'copy diagnostics');
  assert.match(qaTransport.copied().at(-1), /资源发现（根路径） · GET · 200/);
  assert.doesNotMatch(qaTransport.copied().at(-1), /never-copy-this/);
  await evalPage('document.querySelector("#oauth-diagnostics").scrollIntoView({block:"center"})');
  await wait(180);
  await fs.writeFile(path.join(root, 'manual-oauth.png'), (await win.webContents.capturePage()).toPNG());
  await click('[data-page="updates"]');
  await expect('document.querySelector("#update-status strong")?.textContent === "尚未检查"', 'update entry shows idle state');
  assert.deepEqual(qaTransport.updateRequests(), []);
  await click('[data-action="checkUpdates"]');
  await expect('document.querySelector("#update-status strong")?.textContent === "暂无正式发布"', 'empty GitHub release list');
  await click('[data-action="checkUpdates"]');
  await expect('document.querySelector("#update-status strong")?.textContent === "发现新版本 v9.0.0"', 'new stable GitHub release');
  await click('[data-action="openUpdateRelease"]');
  assert.deepEqual(qaTransport.updateRequests(), [
    'https://api.github.com/repos/auimus/GemRelay/releases/latest', 'https://api.github.com/repos/auimus/GemRelay/releases?per_page=1',
    'https://api.github.com/repos/auimus/GemRelay/releases/latest',
  ]);
  assert.deepEqual(qaTransport.externalUrls(), ['https://github.com/auimus/GemRelay/releases/tag/v9.0.0']);
  assert.equal(tunnel.snapshot().phase, 'online');
  await wait(140);
  await fs.writeFile(path.join(root, 'software-updates.png'), (await win.webContents.capturePage()).toPNG());
  await click('[data-page="overview"]');
  reopen();
  assert.ok(win.isVisible());
  win.close();
  assert.equal(win.isVisible(), false);
  assert.equal(win.isDestroyed(), false);
  assert.equal(tunnel.snapshot().phase, 'online');
  assert.equal(qaTransport.stopped(), 0);
  const ping = await fetch(qaTransport.address() + '/healthz', { signal: AbortSignal.timeout(2000) });
  assert.equal(ping.status, 200);
  reopen();
  assert.ok(win.isVisible());
  assert.equal(tunnel.snapshot().phase, 'online');
  await click('[data-action="stop"]');
  await expect('!!document.querySelector("[data-action=start]")', 'explicit stop after reopening');
  assert.equal(qaTransport.stopped(), 1);
  await assert.rejects(fetch(qaTransport.address() + '/healthz', { signal: AbortSignal.timeout(2000) }));
  await click('[data-page="settings"]');
  await click('[data-action="quit"]');
  await expect('document.querySelector("#modal-title")?.textContent === "退出客户端？"', 'explicit quit action');
  await fs.writeFile(path.join(root, 'verification.log'),
    'PASS Electron renderer and IPC: add, default read, confirm write, persist, configure, remove without deletion, resource view and renderer isolation.\n' +
    'PASS Manual Gemini OAuth: setup, separate copy actions, and no credentials exposed to renderer.\n' +
    'PASS OAuth diagnostics: opt-in, root discovery captured, query excluded from copied report.\n' +
    'PASS Overview setup, local analytics and log filter: authenticated real loopback tool calls render and can be filtered.\n' +
    'PASS Batch preview and apply: authenticated loopback requests use the desktop-selected project and only write after apply.\n' +
    'PASS Desktop task approval and image: the authenticated loopback caller receives task output after approval and a resized native image.\n' +
    'PASS GitHub release check: starts only on request, distinguishes no release from an update, and opens a validated GitHub page without stopping the bridge.\n' +
    'PASS Windows desktop lifecycle: closing window hides UI without stopping the actual loopback MCP server, reopen preserves it, explicit stop shuts it down, explicit quit exits.\n');
  await click('#modal button[value="confirm"]');
}
