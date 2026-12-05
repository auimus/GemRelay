import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, net, Notification, safeStorage, shell } from 'electron';
import { existsSync } from 'node:fs';
import { realpath, readFile, mkdir, writeFile, lstat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { discover } from './bridge/discovery.mjs';
import { localStore, store } from './storage.mjs';
import { workspaceTaskStore } from './bridge/workspace-tasks.mjs';
import { tunnelController } from './ngrok.mjs';
import { createStudioTray } from './tray.mjs';
import { iconPath } from './icons.mjs';
import { localActivity } from './activity.mjs';
import { upstreamHub, upstreamAvailable } from './bridge/upstream.mjs';
import { createReleaseUpdates } from './updates.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const page = pathToFileURL(path.join(root, '../renderer/index.html')).href;
const qa = !app.isPackaged && process.argv.includes('--qa') && process.env.AGY_STUDIO_QA_DIR;
const review = !app.isPackaged && process.argv.includes('--review') && process.env.AGY_STUDIO_QA_DIR;
if (qa || review) app.setPath('userData', path.join(qa || review, 'isolated-user-data'));
else {
  const storeDirectory = app.getPath('userData');
  const hasData = dir => ['settings.json', 'antigravity-projects.json'].some(file => existsSync(path.join(dir, file)));
  if (!hasData(storeDirectory)) {
    const legacy = ['Workspace Relay', 'Antigravity Bridge'].map(name => path.join(app.getPath('appData'), name)).find(hasData);
    if (legacy) app.setPath('userData', legacy);
  }
}
app.setName('GemRelay');
if (!app.requestSingleInstanceLock()) app.exit(0);
let win, tunnel, tray, backgroundNote, token = '', persistent, quitting = false, shownBackgroundTip = false;
const official = {
  ngrok: 'https://dashboard.ngrok.com/',
  terms: 'https://ngrok.com/tos',
  gemini: 'https://gemini.google.com/customize/connectors',
};

function vaultFile(file) {
  let queued = Promise.resolve();
  const serial = operation => {
    const job = queued.then(operation);
    queued = job.catch(() => {});
    return job;
  };
  return {
    async load() {
      try {
        const stat = await lstat(file);
        if (!stat.isFile() || stat.size > 1024 * 1024) return undefined;
        return (await safeStorage.decryptStringAsync(await readFile(file))).result;
      } catch { return undefined; }
    },
    save: text => serial(async () => store(file, await safeStorage.encryptStringAsync(text))),
    clear: () => serial(async () => { await unlink(file).catch(e => { if (e.code !== 'ENOENT') throw e; }); }),
  };
}

async function boot() {
  const folder = app.getPath('userData');
  const data = await localStore(folder);
  const activity = await localActivity(folder);
  const tasks = workspaceTaskStore({ file: path.join(folder, '.gemrelay-task-profiles.json'), registry: data.registry, save: store });
  persistent = (await safeStorage.isAsyncEncryptionAvailable().catch(() => false)) && (process.platform !== 'linux' ||
    ![undefined, 'basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend?.()));
  const ownToken = persistent && vaultFile(path.join(folder, 'ngrok-token.vault'));
  token = ownToken ? (await ownToken.load()) ?? '' : '';
  const oauth = persistent && vaultFile(path.join(folder, 'oauth-sessions.vault'));
  let oauthGeneration = 0;
  const change = state => {
    tray?.update(state.phase);
    if (win && !win.isDestroyed()) win.webContents.send('studio:status', publicState(state));
  };
  const publicState = ({ phase, message, url }) => ({
    phase, message, url, manualOAuth: tunnel.manualClientStatus(), diagnostics: tunnel.diagnosticStatus(),
  });
  const qaTransport = qa ? (await import('../../tests/desktop-tunnel.mjs')).fixtureTransport() : undefined;
  const writeClipboard = qaTransport?.writeClipboard ?? (text => clipboard.writeText(text));
  const openExternal = qaTransport?.openExternal ?? (url => shell.openExternal(url));
  const updates = createReleaseUpdates({ version: app.getVersion(), request: qaTransport?.requestUpdate ?? ((url, options) => {
    if (review) throw Error('隔离走查不连接公网。');
    return net.fetch(url, { ...options, cache: 'no-store' });
  }) });
  tunnel = tunnelController({ folder, registry: data.registry, change, onToolCall: activity.record, tasks,
    onTaskPending: () => { reopen(); if (win && !win.isDestroyed()) win.webContents.send('studio:task-pending'); },
    encodeImage(bytes, maxSize) {
      let img = nativeImage.createFromBuffer(bytes);
      if (img.isEmpty()) throw Error('Invalid image.');
      const initial = img.getSize();
      const factor = maxSize / Math.max(initial.width, initial.height);
      if (factor < 1) img = img.resize({ width: Math.max(1, Math.floor(initial.width * factor)), quality: 'good' });
      let output = img.toPNG();
      while (output.length > 1024 * 1024 && img.getSize().width > 64 && img.getSize().height > 64) {
        img = img.resize({ width: Math.max(1, Math.floor(img.getSize().width * 0.7)) });
        output = img.toPNG();
      }
      return { bytes: output, ...img.getSize(), mimeType: 'image/png' };
    },
    createExtensions: !qa && !review ? () => upstreamHub({ registry: data.registry }) : undefined,
    ...qaTransport?.options, vault: oauth ? async origin => {
    const generation = oauthGeneration;
    let prior;
    try { const old = JSON.parse(await oauth.load() ?? '{}'); if (old.origin === origin) prior = old.state; }
    catch { /* stale or unreadable state requires fresh authorization */ }
    return {
      load: () => prior,
      save: state => generation === oauthGeneration ? oauth.save(JSON.stringify({ origin, state })) : Promise.reject(Error('OAuth storage was revoked')),
    };
  } : undefined });
  const request = async action => {
    if (action === 'copyUrl') {
      const url = tunnel.snapshot().url;
      if (!url) throw Error('请先启动连接。');
      clipboard.writeText(url); return;
    }
    if (action === 'openUpdateRelease') await openExternal(updates.downloadPage());
    else if (Object.hasOwn(official, action)) await openExternal(official[action]);
    else throw Error('未知操作。');
  };
  const handlers = {
    activity: () => activity.snapshot(),
    checkForUpdate: () => updates.check(),
    async snapshot() {
      return { projects: await data.projects(), settings: await data.getSettings(), tokenSaved: !!token,
        persistent, status: publicState(tunnel.snapshot()), platform: process.platform, version: app.getVersion() };
    },
    async add() {
      if (qa) return data.add(path.join(qa, '测试项目'));
      const result = await dialog.showOpenDialog(win, { title: '选择 Gemini 可访问的项目目录', properties: ['openDirectory'] });
      if (!result.canceled && result.filePaths[0]) return data.add(result.filePaths[0]);
    },
    async import() {
      const result = await dialog.showOpenDialog(win, { title: '导入旧面板的 antigravity-projects.json', properties: ['openFile'],
        filters: [{ name: '项目清单', extensions: ['json'] }] });
      if (!result.canceled && result.filePaths[0]) return data.import(result.filePaths[0]);
    },
    async permission(id, access) {
      await data.permission(id, access);
      if (access === 'read') { tunnel.revokeProjectTasks(id); await tasks.enable(id, false); }
    },
    async remove(id) { await data.remove(id); tunnel.revokeProjectTasks(id); await tasks.remove(id); },
    async taskSnapshot(id) {
      const project = (await data.projects()).find(item => item.id === id);
      return { config: project ? await tasks.list(id) : { enabled: false, profiles: [] }, jobs: tunnel.localJobs() };
    },
    async taskEnable(id, enabled) {
      await tasks.enable(id, enabled);
      if (!enabled) tunnel.revokeProjectTasks(id);
    },
    taskAdd: profile => tasks.add(profile),
    taskRemove: (id, taskId) => tasks.remove(id, taskId),
    taskDecision: (jobId, approve) => tunnel.taskDecision(jobId, approve),
    taskCancel: jobId => tunnel.cancelTask(jobId),
    async taskPick(kind) {
      if (kind !== 'exe' && kind !== 'npm') throw Error('未知的文件类型。');
      const selected = await dialog.showOpenDialog(win, { title: kind === 'npm' ? '选择 npm-cli.js' : '选择本机开发程序',
        properties: ['openFile'], ...(kind === 'npm' || process.platform === 'win32' ?
          { filters: [{ name: kind === 'npm' ? 'npm CLI' : '程序', extensions: [kind === 'npm' ? 'js' : 'exe'] }] } : {}) });
      return selected.filePaths[0] ?? '';
    },
    copyId: async id => {
      if (!(await data.projects()).some(x => x.id === id)) throw Error('项目已被移除。');
      clipboard.writeText(id);
    },
    async saveSettings(domain, updatedToken) {
      if (!['error', 'offline'].includes(tunnel.snapshot().phase)) throw Error('停止连接后再更新配置。');
      if (typeof updatedToken !== 'string' || (updatedToken.length && !/^[A-Za-z0-9_-]{12,300}$/.test(updatedToken)))
        throw Error('Authtoken 格式不正确。请从 ngrok 控制台复制。');
      await data.setOrigin(domain);
      if (updatedToken) {
        if (ownToken) await ownToken.save(updatedToken);
        token = updatedToken;
      }
    },
    async clearToken() { tunnel.stop(); if (ownToken) await ownToken.clear(); token = ''; },
    async revoke() { oauthGeneration++; tunnel.stop(); if (oauth) await oauth.clear(); },
    setupManualClient: redirect => tunnel.setupManualClient(redirect),
    copyManualCredential: field => { writeClipboard(tunnel.manualCredential(field)); },
    startDiagnostics: () => { tunnel.startDiagnostics(); },
    copyDiagnostics: () => { writeClipboard(tunnel.diagnosticText()); },
    async start() {
      if (review) throw Error('隔离走查不连接公网。');
      const { origin } = await data.getSettings();
      return publicState(await tunnel.start(origin, token));
    },
    stop() { return publicState(tunnel.stop()); },
    quit() { setImmediate(() => app.quit()); },
    action: request,
    async resources() {
      const cat = await discover();
      return { servers: [...cat.servers.values()].map(item =>
        ({ id: item.id, name: item.name, source: item.source, transport: item.transport,
          enabled: item.enabled, available: upstreamAvailable(item) })),
        skills: [...cat.skills.values()].map(({ id, name, source, description }) => ({ id, name, source, description })),
        warnings: cat.warnings.length };
    }
  };
  for (const [name, handler] of Object.entries(handlers))
    ipcMain.handle('studio:' + name, async (event, ...args) => {
      if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame ||
          event.senderFrame.url !== page) return { error: '请求来源不正确。' };
      try { return { data: await handler(...args) }; }
      catch (e) {
        return { error: e.name === 'ZodError' || e.code ? '操作失败。请检查本机目录、配置和权限。' : String(e.message).slice(0, 190) };
      }
    });
  try {
    tray = createStudioTray({ reopen, stop: () => tunnel.stop(), quit: () => app.quit() });
  } catch { /* Reopen via the launcher even on systems without a visible tray. */ }
  await createWindow();
  if (qa) {
    const { smoke } = await import('../../tests/desktop-smoke.mjs');
    await smoke(win, qa, { mkdir, writeFile, realpath, readFile }, { reopen, tunnel, qaTransport, trayAvailable: !!tray });
  }
}

async function createWindow() {
  if (process.platform === 'darwin' && !app.isPackaged) app.dock?.setIcon(nativeImage.createFromPath(iconPath('gemrelay.png')));
  win = new BrowserWindow({ width: 1160, height: 790, minWidth: 880, minHeight: 640, show: false,
    backgroundColor: '#0d101b', title: 'GemRelay',
    ...(process.platform !== 'darwin' ? { icon: nativeImage.createFromPath(iconPath('gemrelay.png')) } : {}),
    titleBarStyle: 'hidden',
    ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 15, y: 14 } }
      : { titleBarOverlay: { color: '#0d101b', symbolColor: '#b6bdd4', height: 42 } }),
    webPreferences: { preload: path.join(root, '../preload/index.cjs'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, webviewTag: false, devTools: !app.isPackaged, ...(qa ? { offscreen: true } : {}) } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_c, _p, callback) => callback(false));
  win.webContents.session.setPermissionCheckHandler(() => false);
  if (!qa) win.once('ready-to-show', () => win.show());
  win.on('close', e => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!qa && !review && !shownBackgroundTip && Notification.isSupported()) {
      shownBackgroundTip = true;
      backgroundNote = new Notification({ title: 'GemRelay 仍在后台',
        body: '从托盘或重新启动应用，可打开同一个窗口。' });
      backgroundNote.on('click', reopen);
      backgroundNote.on('close', () => { backgroundNote = undefined; });
      backgroundNote.show();
    }
  });
  if (process.platform === 'win32') win.on('session-end', () => { quitting = true; tunnel.stop(); tray?.destroy(); });
  await win.loadFile(fileURLToPath(page));
}
function reopen() {
  if (quitting || !win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
}
let drainingWrites = false;
app.on('before-quit', event => {
  quitting = true;
  if (drainingWrites) { event.preventDefault(); return; }
  tunnel?.stop();
  if (tunnel?.hasPendingWrites) {
    event.preventDefault();
    drainingWrites = true;
    void tunnel.drainWrites().finally(() => { drainingWrites = false; app.quit(); });
    return;
  }
  tray?.destroy();
});
app.on('second-instance', reopen);
app.on('activate', reopen);
app.whenReady().then(boot).catch(e => {
  if (qa) {
    void writeFile(path.join(qa, 'verification.log'), e.stack ?? String(e)).finally(() => app.exit(1));
  } else { dialog.showErrorBox('GemRelay', '启动失败。请检查本机应用数据目录。'); app.exit(1); }
});
