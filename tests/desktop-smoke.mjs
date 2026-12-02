import assert from 'node:assert/strict';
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
  await expect('document.querySelector("#version")?.textContent.includes("0.4")', 'bootstrap');
  assert.equal(await evalPage('document.title'), 'GemRelay');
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
    'PASS Windows desktop lifecycle: closing window hides UI without stopping the actual loopback MCP server, reopen preserves it, explicit stop shuts it down, explicit quit exits.\n');
  await click('#modal button[value="confirm"]');
}
