import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import git from 'isomorphic-git';
import { createTwoFilesPatch, diffArrays } from 'diff';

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

function patchResult(name, before, work, context, comparison) {
  if (before === undefined || work === undefined) return { available: true, comparison, status: 'unsupported_baseline' };
  if (before === null && work === null) return { available: true, comparison, status: 'file_not_found' };
  if (before === work) return { available: true, comparison, status: 'unchanged', diff: '', truncated: false };
  const delta = createTwoFilesPatch(before === null ? '/dev/null' : 'a/' + name, work === null ? '/dev/null' : 'b/' + name,
    before ?? '', work ?? '', undefined, undefined, { context, maxEditLength: 2000, timeout: 100 });
  return !delta || Buffer.byteLength(delta) > maxDiff
    ? { available: true, comparison, status: 'changed', diff: '', truncated: true, reason: 'diff_budget' }
    : { available: true, comparison, status: 'changed', diff: delta, truncated: false };
}

async function indexText({ options }, name) {
  let before = null;
  await git.walk({ ...options, trees: [git.STAGE()], async map(filename, [entry]) {
    if (filename !== name) return filename === '.' || name.startsWith(filename + '/') ? undefined : null;
    const mode = await entry?.mode();
    if (mode !== 0o100644 && mode !== 0o100755) { if (entry) before = undefined; return null; }
    const { blob } = await git.readBlob({ ...options, oid: await entry.oid() });
    try { before = blob.length > maxText || blob.includes(0) ? undefined : new TextDecoder('utf-8', { fatal: true }).decode(blob); }
    catch { before = undefined; }
    return null;
  } });
  return before;
}

export async function inspectGitDiff(root, allowedPath, name, work, context, view = 'saved') {
  try {
    const repo = await gitRoot(root, allowedPath);
    if (!repo) return { available: false, reason: 'no_local_git_directory' };
    if (view === 'staged') return patchResult(name, await headText(repo, name), await indexText(repo, name), context, 'HEAD_to_index');
    if (view === 'unstaged') return patchResult(name, await indexText(repo, name), work, context, 'index_to_saved_file');
    return patchResult(name, await headText(repo, name), work, context, 'HEAD_to_saved_file');
  } catch (error) {
    if (error.code === 'GIT_BUDGET') return { available: true, truncated: true, reason: 'inspection_budget' };
    throw error;
  }
}

const commitSummary = ({ oid, commit }) => ({ revision: oid, parents: commit.parent.slice(0, 8), parentCount: commit.parent.length,
  subject: commit.message.split('\n')[0].slice(0, 300),
  author: commit.author.name.slice(0, 120), timestamp: commit.author.timestamp });

async function boundedGit(root, allowedPath, operation) {
  try {
    const repo = await gitRoot(root, allowedPath);
    if (!repo) return { available: false, reason: 'no_local_git_directory' };
    return { available: true, ...await operation(repo) };
  } catch (error) {
    if (error.code === 'GIT_BUDGET') return { available: true, truncated: true, reason: 'inspection_budget' };
    throw error;
  }
}

export async function inspectGitLog(root, allowedPath, { file, limit }) {
  return boundedGit(root, allowedPath, async ({ head, options }) => {
    const commits = head ? await git.log({ ...options, depth: limit + 1, ...(file && { filepath: file, force: true }) }) : [];
    return { head, commits: commits.slice(0, limit).map(commitSummary), truncated: commits.length > limit };
  });
}

export async function inspectGitShow(root, allowedPath, visibleFile, { revision, file, context }) {
  return boundedGit(root, allowedPath, async repo => {
    if (!repo.head) return { status: 'no_commits' };
    const entries = await git.log({ ...repo.options, depth: revision === 'HEAD' ? 1 : 100 });
    const selected = revision === 'HEAD' ? entries[0] : entries.find(commit => commit.oid === revision);
    if (!selected) return { status: 'revision_not_in_recent_history' };
    const { parent } = selected.commit;
    const commit = commitSummary(selected);
    if (file) return { commit, ...patchResult(file, await headText({ ...repo, head: parent[0] }, file),
      await headText({ ...repo, head: selected.oid }, file), context, 'first_parent_to_commit') };
    const files = [];
    let truncated = false;
    await git.walk({ ...repo.options, trees: [git.TREE({ ref: selected.oid }), ...(parent[0] ? [git.TREE({ ref: parent[0] })] : [])],
      async iterate(walk, children) {
        const result = [];
        for (const child of children) { if (truncated) break; result.push(await walk(child)); }
        return result;
      },
      async map(name, [after, before]) {
        if (name === '.') return;
        if (!allowedPath(name) || files.length >= 75) { if (files.length >= 75) truncated = true; return null; }
        const a = await after?.type(), b = await before?.type();
        if (a === 'tree' || b === 'tree') return;
        const regular = mode => mode === 0o100644 || mode === 0o100755;
        if (visibleFile(name) && (!after || regular(await after.mode())) && (!before || regular(await before.mode())) &&
            await after?.oid() !== await before?.oid()) files.push({ path: name, status: !after ? 'deleted' : !before ? 'added' : 'modified' });
        return null;
      } });
    return { commit, files, truncated };
  });
}

export async function inspectGitBlame(root, allowedPath, name, startLine, lineCount) {
  return boundedGit(root, allowedPath, async repo => {
    const text = await headText(repo, name);
    if (text == null) return { status: 'file_not_found_or_unsupported', lines: [] };
    const linesOf = value => value.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
    let current = linesOf(text), oid = repo.head;
    const lines = current.slice(startLine - 1, startLine - 1 + lineCount).map((line, index) =>
      ({ line: startLine + index, text: line.replace(/[\r\n]+$/, '').slice(0, 256), commit: null }));
    let unresolved = lines.map((_, index) => ({ index, at: startLine - 1 + index }));
    let reason = current.length > 10_000 ? 'inspection_budget' : undefined;
    for (let depth = 0; unresolved.length && !reason && depth < 60; depth++) {
      try {
        const revision = await git.readCommit({ ...repo.options, oid });
        const parent = revision.commit.parent;
        if (!parent.length) {
          for (const item of unresolved) lines[item.index].commit = commitSummary(revision);
          unresolved = [];
          break;
        }
        if (parent.length > 1) { reason = 'merge_boundary'; break; }
        const previousText = await headText({ ...repo, head: parent[0] }, name);
        if (previousText == null) { reason = 'path_history_boundary'; break; }
        const previous = linesOf(previousText);
        if (previous.length > 10_000) { reason = 'inspection_budget'; break; }
        const blocks = diffArrays(previous, current, { timeout: 80, maxEditLength: 1000 });
        if (!blocks) { reason = 'diff_budget'; break; }
        const ancestry = [];
        let old = 0;
        for (const block of blocks) {
          if (block.removed) old += block.count;
          else for (let i = 0; i < block.count; i++) ancestry.push(block.added ? -1 : old++);
        }
        const kept = [];
        for (const { index, at } of unresolved) {
          if (ancestry[at] === -1) lines[index].commit = commitSummary(revision);
          else kept.push({ index, at: ancestry[at] });
        }
        unresolved = kept; current = previous; oid = parent[0];
      } catch (error) {
        if (error.code !== 'GIT_BUDGET' && error.code !== 'NotFoundError') throw error;
        reason = error.code === 'GIT_BUDGET' ? 'inspection_budget' : 'history_unavailable';
      }
    }
    return { revision: repo.head, status: unresolved.length ? 'partial' : 'complete', lines,
      ...(unresolved.length && { reason: reason ?? 'history_budget' }) };
  });
}
