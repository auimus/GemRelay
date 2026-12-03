import { packager } from '@electron/packager';
import { fileURLToPath } from 'node:url';
const args = process.argv.slice(2);
const platform = args[0] || process.platform;
const arch = args[1] || process.arch;
if (!['darwin', 'win32', 'linux'].includes(platform) || !['x64', 'arm64'].includes(arch))
  throw Error('Usage: npm run pack -- [darwin|win32|linux] [x64|arm64]');
const iconFile = { darwin: 'gemrelay.icns', win32: 'gemrelay.ico' }[platform];
const packages = await packager({
  dir: '.', name: 'GemRelay', appBundleId: 'com.antigravitybridge.studio',
  platform, arch, asar: true, prune: true, overwrite: true, out: 'dist',
  ...(iconFile ? { icon: fileURLToPath(new URL('../assets/icons/' + iconFile, import.meta.url)) } : {}),
  // Only ship application code, assets, package metadata, licenses and dependencies.
  ignore: file => {
    const relative = file.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!relative) return false;
    const first = relative.split('/')[0];
    return !['src', 'assets', 'node_modules', 'package.json', 'LICENSE',
      'THIRD-PARTY-NOTICES.txt'].includes(first);
  },
});
console.log(packages.map(p => 'Built: ' + p).join('\n'));
