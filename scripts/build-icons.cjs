const { app, BrowserWindow } = require('electron');
const { readFile, writeFile } = require('node:fs/promises');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const directory = path.join(root, 'assets', 'icons');
const icoSizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const macTypes = {
  icp4: 16, icp5: 32, icp6: 64, ic07: 128, ic08: 256, ic09: 512, ic10: 1024,
  ic11: 32, ic12: 64, ic13: 256, ic14: 512,
};

function createIco(images) {
  const header = Buffer.alloc(6 + 16 * icoSizes.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(icoSizes.length, 4);
  let offset = header.length;
  for (const [index, size] of icoSizes.entries()) {
    const start = 6 + index * 16;
    const png = images.get(size);
    header[start] = header[start + 1] = size === 256 ? 0 : size;
    header.writeUInt16LE(1, start + 4);
    header.writeUInt16LE(32, start + 6);
    header.writeUInt32LE(png.length, start + 8);
    header.writeUInt32LE(offset, start + 12);
    offset += png.length;
  }
  return Buffer.concat([header, ...icoSizes.map(size => images.get(size))]);
}

function createIcns(images) {
  const chunks = [];
  for (const [type, size] of Object.entries(macTypes)) {
    const png = images.get(size);
    const header = Buffer.alloc(8);
    header.write(type, 0, 'ascii');
    header.writeUInt32BE(8 + png.length, 4);
    chunks.push(header, png);
  }
  const header = Buffer.alloc(8);
  header.write('icns', 0, 'ascii');
  header.writeUInt32BE(8 + chunks.reduce((length, chunk) => length + chunk.length, 0), 4);
  return Buffer.concat([header, ...chunks]);
}

app.disableHardwareAcceleration();
app.setName('GemRelay Icon Builder');
app.whenReady().then(async () => {
  const source = await readFile(path.join(directory, 'gemrelay.svg'), 'utf8');
  const glyph = source.match(/<g id="relay-mark">([\s\S]*?)<\/g>/)?.[1];
  const body = source.match(/<\/title>\s*([\s\S]*?)\s*<\/svg>/)?.[1];
  if (!glyph || !body) throw Error('Missing relay artwork in gemrelay.svg');
  const architecturePath = path.join(root, 'assets', 'readme', 'architecture.svg');
  const architecture = await readFile(architecturePath, 'utf8');
  const marker = /(<!-- gemrelay-icon:start -->)[\s\S]*?(<!-- gemrelay-icon:end -->)/;
  if (!marker.test(architecture)) throw Error('Missing icon placeholder in architecture.svg');
  const diagramIcon = architecture.replace(marker, (_match, start, end) =>
    start + '\n    <svg x="54" y="38" width="48" height="48" viewBox="0 0 64 64" aria-hidden="true">\n      ' +
    body.replace(/\n/g, '\n    ') + '\n    </svg>\n    ' + end);
  const template = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="10 10 44 44" width="44" height="44">' +
    glyph.replace(/fill="[^"]+"/g, 'fill="#000"') + '</svg>';
  const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  await window.loadURL('data:text/html,<meta charset=utf-8>');
  const render = async (svg, size) => {
    const url = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
    const png = await window.webContents.executeJavaScript(`(async () => {
      const art = new Image();
      art.src = ${JSON.stringify(url)};
      await art.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = ${size};
      canvas.getContext('2d').drawImage(art, 0, 0, ${size}, ${size});
      return canvas.toDataURL('image/png').split(',')[1];
    })()`);
    return Buffer.from(png, 'base64');
  };
  const platforms = new Map();
  for (const size of new Set([...icoSizes, ...Object.values(macTypes)]))
    platforms.set(size, await render(source, size));
  await Promise.all([
    writeFile(path.join(directory, 'gemrelay.png'), platforms.get(256)),
    writeFile(path.join(directory, 'gemrelay.ico'), createIco(platforms)),
    writeFile(path.join(directory, 'gemrelay.icns'), createIcns(platforms)),
    writeFile(path.join(directory, 'trayTemplate.png'), await render(template, 16)),
    writeFile(path.join(directory, 'trayTemplate@2x.png'), await render(template, 32)),
    writeFile(architecturePath, diagramIcon),
  ]);
  window.destroy();
  console.log('Generated GemRelay PNG, ICO, ICNS and two tray templates.');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
