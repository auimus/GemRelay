import { Menu, nativeImage, Tray } from 'electron';
import { iconPath } from './icons.mjs';

function icon() {
  if (process.platform === 'darwin') {
    const template = nativeImage.createFromPath(iconPath('trayTemplate.png'));
    template.setTemplateImage(true);
    return template;
  }
  if (process.platform === 'win32') {
    const image = nativeImage.createFromPath(iconPath('gemrelay.ico'));
    if (!image.isEmpty()) return image;
  }
  return nativeImage.createFromPath(iconPath('gemrelay.png'));
}

export function createStudioTray({ reopen, stop, quit }) {
  const tray = new Tray(icon());
  const update = phase => {
    if (tray.isDestroyed()) return;
    const statuses = { online: '已连接', starting: '连接中', error: '连接失败', offline: '未连接' };
    tray.setToolTip('GemRelay · ' + (statuses[phase] ?? statuses.offline));
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: statuses[phase] ?? statuses.offline, enabled: false },
      { type: 'separator' },
      { label: '打开 GemRelay', click: reopen },
      { label: '停止连接', enabled: phase === 'online' || phase === 'starting', click: stop },
      { type: 'separator' },
      { label: '退出客户端', click: quit },
    ]));
  };
  if (process.platform === 'win32') tray.on('double-click', reopen);
  if (process.platform === 'linux') tray.on('click', reopen);
  update('offline');
  return { update, destroy() { if (!tray.isDestroyed()) tray.destroy(); } };
}
