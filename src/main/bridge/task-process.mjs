import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

// Only a small OS/toolchain allowlist is inherited; project profiles do not supply environment variables.
const allowed = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TMP|TEMP|TMPDIR|LANG|LC_[A-Z_]+|NUMBER_OF_PROCESSORS|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|HOMEDRIVE|HOMEPATH|HOME|USERPROFILE|LOCALAPPDATA|APPDATA)$/i;
const environment = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)));
const windowsArgs = args => args.map(arg => '"' + arg.replace(/(\\*)"/g, (_, slashes) => slashes + slashes + '\\"')
  .replace(/\\+$/, slashes => slashes + slashes) + '"').join(' ');
let ptyModule;
const loadPty = () => ptyModule ??= import('node-pty').catch(() => null);
export const supportsWorkspacePty = async () => process.platform !== 'win32' && !!(await loadPty())?.spawn;

export async function launchWorkspaceTask({ exe, args, cwd, io, onData }) {
  const env = environment();
  if (io === 'pty') {
    if (process.platform === 'win32') throw Error('Windows supports pipe input and output only.');
    const ptySpawn = (await loadPty())?.spawn;
    if (!ptySpawn) throw Error('This build has no loadable PTY module.');
    const terminal = ptySpawn(exe, args, { cwd, env: { ...env, TERM: 'xterm-256color' }, name: 'xterm-256color', cols: 100, rows: 28 });
    terminal.onData(data => onData('stdout', Buffer.from(data)));
    const done = new Promise(resolve => terminal.onExit(({ exitCode, signal }) => {
      stop();
      resolve({ exitCode, signal });
    }));
    function stop() {
      try { process.kill(-terminal.pid, 'SIGKILL'); } catch { try { terminal.kill('SIGKILL'); } catch { /* exited */ } }
    }
    return { input: text => terminal.write(text), stop, done };
  }
  let child;
  const windows = process.platform === 'win32';
  const stdio = [io === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'];
  if (windows) {
    const script = await readFile(new URL('./windows-task-worker.ps1', import.meta.url), 'utf8');
    const payload = Buffer.from(JSON.stringify({ exe, cwd, arguments: windowsArgs(args) })).toString('base64');
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    child = spawn(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { cwd, env: { ...env, GEMRELAY_TASK_SPEC: payload }, stdio, windowsHide: true, shell: false });
  } else child = spawn(exe, args, { cwd, env, stdio, detached: true, shell: false });
  child.stdout.on('data', bytes => onData('stdout', bytes));
  child.stderr.on('data', bytes => onData('stderr', bytes));
  child.stdin?.on('error', () => {});
  let error = false;
  child.on('error', () => { error = true; });
  function stop() {
    if (!windows && child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already exited */ }
    } else child.kill();
  }
  const done = new Promise(resolve => child.once('close', (exitCode, signal) => resolve({ exitCode, signal, error })));
  if (!windows) child.once('exit', stop); // Release descendants that hold inherited pipes open.
  return { input: text => !!child.stdin?.writable && child.stdin.write(text), stop, done };
}
