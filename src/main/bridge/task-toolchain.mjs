import { constants } from 'node:fs';
import { access, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

const windows = process.platform === 'win32';
const comparable = value => windows ? value.toLowerCase() : value;
function protectedDirectory(value, root) {
  const relative = path.relative(comparable(root), comparable(value));
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

// Look up the desktop's installed toolchain, never a project-local shim or a caller-specified executable.
export async function findTaskToolchain(root, environment = process.env) {
  const pathname = Object.entries(environment).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  const paths = pathname.split(path.delimiter).map(value => value.replace(/^"(.*)"$/, '$1').trim());
  if (windows && environment.ProgramFiles) paths.push(path.join(environment.ProgramFiles, 'nodejs'));
  if (!windows) paths.push('/usr/local/bin', '/usr/bin', '/opt/homebrew/bin');
  const directories = [...new Set(paths.filter(value => path.isAbsolute(value) && (!windows || /^[a-z]:[\\/]/i.test(value))))].slice(0, 64);
  async function candidate(value, filename, executable = false) {
    if (protectedDirectory(path.resolve(value), root)) return null;
    try {
      const canonical = await realpath(value);
      if (protectedDirectory(canonical, root) || comparable(path.basename(canonical)) !== comparable(filename) ||
          !(await lstat(canonical)).isFile()) return null;
      if (executable && !windows) await access(canonical, constants.X_OK);
      return canonical;
    } catch { return null; }
  }
  const nodeFilename = windows ? 'node.exe' : 'node';
  for (const directory of directories) {
    const exe = await candidate(path.join(directory, nodeFilename), nodeFilename, true);
    if (!exe) continue;
    const nodeDirectory = path.dirname(exe);
    for (const relative of [path.join('node_modules', 'npm', 'bin', 'npm-cli.js'), path.join('..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      ...(!windows ? ['npm'] : [])]) {
      for (const base of new Set([nodeDirectory, directory])) {
        const npm = await candidate(path.resolve(base, relative), 'npm-cli.js');
        if (npm) return { exe, npm };
      }
    }
  }
  return null;
}
