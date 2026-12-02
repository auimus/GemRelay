import { packager } from '@electron/packager';
const args = process.argv.slice(2);
const platform = args[0] || process.platform;
const arch = args[1] || process.arch;
if (!['darwin', 'win32', 'linux'].includes(platform) || !['x64', 'arm64'].includes(arch))
  throw Error('Usage: npm run pack -- [darwin|win32|linux] [x64|arm64]');
const packages = await packager({
  dir: '.', name: 'GemRelay', appBundleId: 'com.antigravitybridge.studio',
  platform, arch, asar: true, prune: true, overwrite: true, out: 'dist',
  ignore: [/^\/(?:\.git(?:hub|$)|dist|tests|scripts|bridge)(?:\/|$)/, /^\/(?:\.env|\.npmrc)/],
});
console.log(packages.map(p => 'Built: ' + p).join('\n'));
