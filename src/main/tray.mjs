import { Menu, nativeImage, Tray } from 'electron';

function orbitIcon(size, template) {
  const bitmap = Buffer.alloc(size * size * 4);
  const scale = size / 24;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = (x + .5) / scale - 12, v = (y + .5) / scale - 12;
    const p = (u + v) * Math.SQRT1_2, q = (v - u) * Math.SQRT1_2;
    const ellipse = Math.sqrt((p / 8.6) ** 2 + (q / 4.2) ** 2);
    const ring = Math.max(0, Math.min(1, (0.15 - Math.abs(ellipse - 1)) * 11));
    const dot = Math.max(0, Math.min(1, (2.25 - Math.hypot(u, v)) * 1.8));
    const ink = Math.max(ring, dot);
    const i = (y * size + x) * 4;
    if (template) bitmap[i + 3] = Math.round(255 * ink);
    else {
      const edge = Math.min(1, Math.max(0, 11.1 - Math.hypot(u, v)));
      bitmap[i] = Math.round((200 + ink * 55) * edge);
      bitmap[i + 1] = Math.round((85 + ink * 145) * edge);
      bitmap[i + 2] = Math.round((92 + ink * 145) * edge);
      bitmap[i + 3] = Math.round(255 * edge);
    }
  }
  return bitmap;
}

function icon() {
  const isMac = process.platform === 'darwin';
  const size = isMac ? 16 : 32;
  const image = nativeImage.createFromBitmap(orbitIcon(size, isMac), { width: size, height: size });
  if (isMac) {
    const retina = nativeImage.createFromBitmap(orbitIcon(32, true), { width: 32, height: 32 });
    image.addRepresentation({ scaleFactor: 2, buffer: retina.toPNG() });
    image.setTemplateImage(true);
  }
  return image;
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
