import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

// Only a small OS/toolchain allowlist is inherited; project profiles do not supply environment variables.
const allowed = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TMP|TEMP|TMPDIR|LANG|LC_[A-Z_]+|NUMBER_OF_PROCESSORS|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|HOMEDRIVE|HOMEPATH|HOME|USERPROFILE|LOCALAPPDATA|APPDATA)$/i;
const environment = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)));
const windowsArgs = args => args.map(arg => '"' + arg.replace(/(\\*)"/g, (_, slashes) => slashes + slashes + '\\"')
  .replace(/\\+$/, slashes => slashes + slashes) + '"').join(' ');
let ptyModule;
// Windows CI has exceeded 30 seconds before the supervisor acknowledged launch.
export const windowsStartupTimeoutMs = 60_000;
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
  let child, startup;
  const windows = process.platform === 'win32';
  const stdio = [io === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'];
  if (windows) {
    const script = await readFile(new URL('./windows-task-worker.ps1', import.meta.url), 'utf8');
    const marker = `GEMRELAY_READY_${randomBytes(16).toString('hex')}\n`;
    startup = { marker: Buffer.from(marker), ...Promise.withResolvers(), confirmed: false, pending: Buffer.alloc(0) };
    const payload = Buffer.from(JSON.stringify({ exe, cwd, arguments: windowsArgs(args), marker })).toString('base64');
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    child = spawn(ps, ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { cwd, env: { ...env, GEMRELAY_TASK_SPEC: payload }, stdio, windowsHide: true, shell: false });
  } else child = spawn(exe, args, { cwd, env, stdio, detached: true, shell: false });
  let error = false, reason;
  const startupTimer = startup && setTimeout(() => {
    error = true;
    reason = 'supervisor_startup_timeout';
    stop();
  }, windowsStartupTimeoutMs).unref();
  const stderr = bytes => { if (bytes.length) onData('stderr', bytes); };
  child.stdout.on('data', bytes => onData('stdout', bytes));
  child.stderr.on('data', bytes => {
    if (!startup || startup.confirmed) { stderr(bytes); return; }
    const combined = Buffer.concat([startup.pending, bytes]);
    const offset = combined.indexOf(startup.marker);
    if (offset >= 0) {
      clearTimeout(startupTimer);
      startup.pending = Buffer.alloc(0);
      startup.confirmed = true;
      stderr(combined.subarray(0, offset));
      stderr(combined.subarray(offset + startup.marker.length));
      startup.resolve(true);
    } else {
      // Keep just enough to match a control marker split across reads.
      const keepFrom = Math.max(0, combined.length - startup.marker.length + 1);
      stderr(combined.subarray(0, keepFrom));
      startup.pending = combined.subarray(keepFrom);
    }
  });
  child.stdin?.on('error', () => {});
  child.on('error', () => { error = true; reason ??= 'spawn_failed'; });
  function stop() {
    if (!windows && child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already exited */ }
    } else child.kill();
  }
  const done = new Promise(resolve => child.once('close', (exitCode, signal) => {
    clearTimeout(startupTimer);
    if (startup && !startup.confirmed) {
      stderr(startup.pending);
      error = true;
      reason ??= 'supervisor_startup_failed';
      startup.resolve(false);
    }
    resolve({ exitCode, signal, error, reason });
  }));
  if (!windows) child.once('exit', stop); // Release descendants that hold inherited pipes open.
  return { input: text => !!child.stdin?.writable && child.stdin.write(text), stop, done, ready: startup?.promise };
}
