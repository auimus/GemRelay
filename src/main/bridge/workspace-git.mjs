import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import git from 'isomorphic-git';
import { createTwoFilesPatch } from 'diff';

const maxText = 128 * 1024;
const maxGitRead = 64 * 1024 * 1024;
const maxDiff = 24 * 1024;
const component = value => process.platform === 'win32' ? value.toLowerCase() : value;
const missing = () => Object.assign(new Error('Path not available to Git inspection.'), { code: 'ENOENT' });
const budgetError = () => Object.assign(new Error('Repository exceeds the inspection budget.'), { code: 'GIT_BUDGET' });

function scopedFs(root, allowedPath) {
  let bytes = 0, operations = 0;
  const until = Date.now() + 5000;
  function allowed(parts) {
    if (!parts.length) return true;
    if (component(parts[0]) === '.git') {
      // Read only local metadata and object storage. Never follow alternates, lock files or hooks.
      return parts.length === 1 || (parts.length === 2 && /^(HEAD|index|packed-refs|config|shallow)$/.test(parts[1])) ||
        (parts[1] === 'refs' && parts.slice(2).every(p => /^[\w.-]+$/.test(p))) ||
        (parts[1] === 'objects' && (parts.length === 2 ||
          (parts[2] === 'pack' && (parts.length === 3 || parts.length === 4 && /^pack-[a-f0-9]+\.(?:idx|pack)$/.test(parts[3]))) ||
          (/^[a-f0-9]{2}$/.test(parts[2]) && (parts.length === 3 || parts.length === 4 && /^[a-f0-9]{38}$/.test(parts[3])))));
    }
    // Ignore files are consulted for Git semantics but never included in remote results.
    return parts.at(-1) === '.gitignore'
      ? allowedPath([...parts.slice(0, -1), 'ignore-probe'].join('/'))
      : allowedPath(parts.join('/'));
  }
  async function checked(input) {
    if (++operations > 25000 || Date.now() > until) throw budgetError();
    const target = path.resolve(input), relative = path.relative(root, target);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw missing();
    const parts = relative ? relative.split(path.sep) : [];
    if (!allowed(parts)) throw missing();
    const info = await lstat(target);
    if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1)) ||
        component(await realpath(target)) !== component(target)) throw missing();
    return { target, info, parts };
  }
  const stat = async filepath => (await checked(filepath)).info;
  const noWrite = async () => { throw Error('Git inspection is read-only.'); };
  return { promises: {
    lstat: stat, stat,
    writeFile: noWrite, mkdir: noWrite, rmdir: noWrite, unlink: noWrite, symlink: noWrite,
    async readdir(filepath) {
      const { target, parts } = await checked(filepath);
      const entries = await readdir(target, { withFileTypes: true });
      if (entries.length + operations > 25000) throw budgetError();
      return entries.filter(entry => !entry.isSymbolicLink() && allowed([...parts, entry.name])).map(entry => entry.name);
    },
    async readFile(filepath, options) {
      const { target, info, parts } = await checked(filepath);
      if (!info.isFile()) throw missing();
      if (bytes + info.size > maxGitRead || (parts[0] !== '.git' && info.size > 2 * 1024 * 1024)) throw budgetError();
      bytes += info.size;
      return readFile(target, options);
    },
    async readlink() { throw missing(); },
  } };
}

async function gitRoot(root, allowedPath) {
  const gitdir = path.join(root, '.git');
  const meta = await lstat(gitdir).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!meta || !meta.isDirectory() || meta.isSymbolicLink() || component(await realpath(gitdir)) !== component(gitdir))
    return null;
  const options = { dir: root, gitdir, fs: scopedFs(root, allowedPath) };
  const head = await git.resolveRef({ ...options, ref: 'HEAD' }).catch(error => {
    if (error.code !== 'NotFoundError') throw error;
    return null;
  });
  return { options, head };
}

export async function inspectGitStatus(root, allowedPath, visibleFile, limit) {
  let repo;
  try {
    repo = await gitRoot(root, allowedPath);
    if (!repo) return { available: false, reason: 'no_local_git_directory' };
    const { options, head } = repo;
    const matrix = await git.statusMatrix({ ...options, refresh: false, filter: visibleFile });
    const files = [];
    let truncated = false;
    for (const [name, base, work, index] of matrix) {
      if (!visibleFile(name) || (base === work && work === index)) continue;
      if (files.length === limit) { truncated = true; break; }
      files.push({
        path: name,
        staged: index === base ? 'unchanged' : index === 0 ? 'deleted' : base === 0 ? 'added' : 'modified',
        workingTree: work === index ? 'unchanged' : index === 0 ? 'untracked' : work === 0 ? 'deleted' : 'modified',
      });
    }
    return { available: true, head, files, truncated };
  } catch (error) {
    if (error.code === 'GIT_BUDGET') return { available: true, head: repo?.head ?? null, files: [], truncated: true, reason: 'inspection_budget' };
    throw error;
  }
}

async function headText({ options, head }, name) {
  if (!head) return null;
  let oid = head;
  const parts = name.split('/');
  for (let i = 0; i < parts.length; i++) {
    const tree = await git.readTree({ ...options, oid });
    const entry = tree.tree.find(item => item.path === parts[i]);
    if (!entry) return null;
    if (i === parts.length - 1) {
      if (!/^100(?:644|755)$/.test(entry.mode)) return undefined;
      const { blob } = await git.readBlob({ ...options, oid: entry.oid });
      if (blob.length > maxText || blob.includes(0)) return undefined;
      try { return new TextDecoder('utf-8', { fatal: true }).decode(blob); }
      catch { return undefined; }
    }
    if (entry.type !== 'tree') return undefined;
    oid = entry.oid;
  }
  return null;
}

export async function inspectGitDiff(root, allowedPath, name, work, context) {
  try {
    const repo = await gitRoot(root, allowedPath);
    if (!repo) return { available: false, reason: 'no_local_git_directory' };
    const comparison = 'HEAD_to_saved_file';
    const before = await headText(repo, name);
    if (before === undefined) return { available: true, comparison, status: 'unsupported_baseline' };
    if (before === null && work === null) return { available: true, comparison, status: 'file_not_found' };
    if (before === work) return { available: true, comparison, status: 'unchanged', diff: '', truncated: false };
    const delta = createTwoFilesPatch(before === null ? '/dev/null' : 'a/' + name, work === null ? '/dev/null' : 'b/' + name,
      before ?? '', work ?? '', undefined, undefined, { context, maxEditLength: 2000, timeout: 100 });
    if (!delta || Buffer.byteLength(delta) > maxDiff)
      return { available: true, comparison, status: 'changed', diff: '', truncated: true, reason: 'diff_budget' };
    return { available: true, comparison, status: 'changed', diff: delta, truncated: false };
  } catch (error) {
    if (error.code === 'GIT_BUDGET') return { available: true, truncated: true, reason: 'inspection_budget' };
    throw error;
  }
}
