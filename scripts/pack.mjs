import { packager } from '@electron/packager';
import { fileURLToPath } from 'node:url';
import { rebuild } from '@electron/rebuild';
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const platform = args[0] || process.platform;
const arch = args[1] || process.arch;
if (!['darwin', 'win32', 'linux'].includes(platform) || !['x64', 'arm64'].includes(arch))
  throw Error('Usage: npm run pack -- [darwin|win32|linux] [x64|arm64]');
const iconFile = { darwin: 'gemrelay.icns', win32: 'gemrelay.ico' }[platform];
if (platform !== 'win32') {
  if (platform !== process.platform || arch !== process.arch) throw Error('PTY builds require a matching macOS or Linux host and architecture.');
  const { version } = JSON.parse(readFileSync(new URL('../node_modules/electron/package.json', import.meta.url), 'utf8'));
  await rebuild({ buildPath: process.cwd(), electronVersion: version, arch, onlyModules: ['node-pty'], force: true });
}
const packages = await packager({
  dir: '.', name: 'GemRelay', appBundleId: 'com.antigravitybridge.studio',
  platform, arch, asar: { unpackDir: '**/node-pty' }, prune: true, overwrite: true, out: process.env.GEMRELAY_PACK_OUT || 'dist',
  ...(iconFile ? { icon: fileURLToPath(new URL('../assets/icons/' + iconFile, import.meta.url)) } : {}),
  ignore: [/^\/(?:\.git(?:hub|$)|dist|tests|scripts|bridge)(?:\/|$)/, /^\/(?:\.env|\.npmrc)/],
});
console.log(packages.map(p => 'Built: ' + p).join('\n'));
