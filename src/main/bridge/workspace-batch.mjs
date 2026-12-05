import { randomBytes } from 'node:crypto';
import { link, lstat, mkdir, open, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';

const lifetime = 10 * 60 * 1000;
const maxPreviews = 12;
const maxReceipts = 48;
const id = () => randomBytes(16).toString('hex');
const mode = info => info.mode & 0o777;
const sameEntry = (a, b) => a.dev === b.dev && a.ino === b.ino;
const sameFile = (a, b) => sameEntry(a.info, b.info) && a.revision === b.revision &&
  mode(a.info) === mode(b.info) && a.info.size === b.info.size && a.info.mtimeMs === b.info.mtimeMs;
const sameSnapshot = (a, b) => sameEntry(a.parent, b.parent) && (a.file && b.file ?
  sameFile(a.file, b.file) && a.file.info.ctimeMs === b.file.info.ctimeMs : a.file === b.file);
const pathKey = value => value.normalize('NFC').toLowerCase();
const missing = error => error.code === 'ENOENT';

export class WorkspaceBatchConflict extends Error {}
const Conflict = WorkspaceBatchConflict;

async function writeDurably(file, bytes, permissions) {
  const handle = await open(file, 'wx', permissions);
  try {
    const created = await handle.stat();
    try {
      await handle.writeFile(bytes);
      if (mode(created) !== permissions) await handle.chmod(permissions);
      await handle.sync();
      return await handle.stat();
    } catch (error) {
      await handle.close();
      const current = await lstat(file).catch(() => null);
      if (current && sameEntry(created, current)) await unlink(file).catch(() => {});
      throw error;
    }
  } finally { await handle.close(); }
}

function within(parent, child) {
  const relative = path.relative(pathKey(parent), pathKey(child));
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

export function workspaceBatch({ get, inspect, prepare, recoveryDir, signal, now = Date.now, beforeStep }) {
  const previews = new Map(), receipts = new Map();
  function drop(key) {
    clearTimeout(previews.get(key)?.timer);
    previews.delete(key);
  }
  function prune() {
    const time = now();
    for (const [key, entry] of previews) if (entry.expires <= time) drop(key);
    for (const [key, entry] of receipts) if (entry.expires <= time) receipts.delete(key);
  }
  signal?.addEventListener('abort', () => {
    for (const key of previews.keys()) drop(key);
    receipts.clear();
  }, { once: true });

  async function context(projectId, authorize, expected) {
    try {
      signal?.throwIfAborted();
      await authorize();
      const { root } = await get(projectId, true);
      const info = await lstat(root);
      if (info.isSymbolicLink() || !info.isDirectory() ||
          (expected && (root !== expected.root || !sameEntry(info, expected.info)))) throw new Conflict();
      if (!recoveryDir || within(root, recoveryDir) || within(recoveryDir, root)) throw new Conflict();
      return { root, info };
    } catch (error) {
      if (!expected && !(error instanceof Conflict)) throw error;
      throw new Conflict('The project directory or authorization changed, or overlaps local recovery storage.');
    }
  }

  async function preview(projectId, changes, owner, authorize) {
    prune();
    if (!owner) throw new Conflict('An active OAuth authorization is required.');
    if (previews.size >= maxPreviews) throw new Conflict('Too many pending previews. Apply an existing preview or wait for it to expire.');
    const project = await context(projectId, authorize);
    const names = changes.flatMap(change => change.to !== undefined ? [change.path, change.to] : [change.path]);
    if (new Set(names.map(pathKey)).size !== names.length) throw new Conflict('Each source and destination path may appear only once per batch.');
    const planned = [];
    for (const change of changes) planned.push(await prepare(project.root, change));
    await context(projectId, authorize, project);
    const previewId = id(), expires = now() + lifetime;
    const timer = setTimeout(() => drop(previewId), lifetime).unref();
    previews.set(previewId, { owner, projectId, project, planned, expires, timer });
    return { status: 'preview', projectId, previewId, expiresAt: new Date(expires).toISOString(),
      changes: planned.map(item => item.summary) };
  }

  async function apply(projectId, previewId, owner, authorize) {
    prune();
    const previous = receipts.get(previewId);
    if (owner && previous?.owner === owner && previous.projectId === projectId) return previous.result;
    const entry = previews.get(previewId);
    if (!owner || !entry || entry.owner !== owner || entry.projectId !== projectId) return {
      status: 'invalid_preview', projectId, message: 'Preview is unavailable or expired. Request a new preview.' };
    drop(previewId);
    const result = { projectId, previewId, ...await transact(entry, authorize) };
    if (!signal?.aborted) {
      if (receipts.size >= maxReceipts) receipts.delete(receipts.keys().next().value);
      receipts.set(previewId, { owner, projectId, result, expires: now() + lifetime });
    }
    return result;
  }

  async function transact({ project, projectId, planned, expires }, authorize) {
    const { root } = project;
    const stages = [], journal = [];
    let backup;
    const steps = planned.flatMap(item => item.steps);
    const check = () => context(projectId, authorize, project);
    const verify = async step => {
      const current = await inspect(root, step.path).catch(() => null);
      if (!current || !sameSnapshot(current, step.before)) throw new Conflict('Files changed after preview.');
    };

    async function assertParent(snapshot) {
      // Resolve the directory again rather than trusting a saved absolute path for cleanup or rollback.
      const parent = path.dirname(snapshot.target);
      const canonical = await realpath(parent);
      const info = await lstat(parent);
      if (path.relative(parent, canonical) || info.isSymbolicLink() || !sameEntry(snapshot.parent, info)) throw new Conflict();
      const rootInfo = await lstat(root);
      if (rootInfo.isSymbolicLink() || !sameEntry(project.info, rootInfo)) throw new Conflict();
    }

    async function stage(snapshot, bytes, permissions) {
      await assertParent(snapshot);
      const target = path.join(path.dirname(snapshot.target), '.gemrelay-stage-' + id());
      const info = await writeDurably(target, bytes, permissions);
      const item = { target, info, snapshot };
      stages.push(item);
      return item;
    }

    async function clearStage(item) {
      try {
        await assertParent(item.snapshot);
        const info = await lstat(item.target);
        if (!info.isFile() || !sameEntry(info, item.info)) return false;
        await unlink(item.target);
        return true;
      } catch (error) { return missing(error); }
    }

    async function backupOriginals() {
      await mkdir(recoveryDir, { recursive: true, mode: 0o700 });
      const info = await lstat(recoveryDir);
      if (!info.isDirectory() || info.isSymbolicLink() || path.relative(recoveryDir, await realpath(recoveryDir))) throw new Conflict();
      const recoveryId = 'GR-' + id();
      const directory = path.join(recoveryDir, recoveryId);
      await mkdir(directory, { mode: 0o700 });
      backup = { recoveryId, directory, rootInfo: info, info: await lstat(directory), files: [] };
      const manifest = [];
      for (const [index, step] of steps.entries()) {
        const name = step.before.file ? `${index}.original` : null;
        const original = step.before.file;
        if (name) {
          backup.files.push(name);
          await writeDurably(path.join(directory, name), original.bytes, 0o600);
        }
        manifest.push({ path: step.path, original: name, mode: original && mode(original.info),
          originalRevision: original?.revision ?? null, proposedRevision: step.after?.revision ?? null });
      }
      backup.files.push('manifest.recovery');
      await writeDurably(path.join(directory, 'manifest.recovery'), JSON.stringify({ projectId, root, files: manifest }, null, 2), 0o600);
    }

    async function discardBackup() {
      if (!backup) return true;
      try {
        const dir = await lstat(backup.directory);
        const parent = await lstat(recoveryDir);
        if (!dir.isDirectory() || !parent.isDirectory() || !sameEntry(dir, backup.info) || !sameEntry(parent, backup.rootInfo) ||
            path.relative(recoveryDir, await realpath(recoveryDir))) return false;
      } catch (error) { return missing(error); }
      let clean = true;
      for (const file of backup.files) try { await unlink(path.join(backup.directory, file)); }
      catch (error) { if (!missing(error)) clean = false; }
      try { await rmdir(backup.directory); } catch (error) { if (!missing(error)) clean = false; }
      return clean;
    }

    async function verifyApplied({ step, applied }) {
      await assertParent(step.before);
      const current = await inspect(root, step.path);
      if (!sameEntry(current.parent, step.before.parent) || (applied ? !current.file || !sameFile(current.file, applied) : !!current.file))
        throw new Conflict('A changed file was modified by another process.');
    }

    let result;
    try {
      await check();
      if (now() >= expires) throw new Conflict('Preview expired before applying.');
      for (const item of planned) for (const step of item.checks) await verify(step);
      if (steps.length) await backupOriginals();
      const staged = [];
      for (const step of steps) staged.push(step.after && await stage(step.before, step.after.bytes, step.after.mode));
      await check();
      for (const item of planned) for (const step of item.checks) await verify(step);
      if (now() >= expires) throw new Conflict('Preview expired before applying.');
      for (const [index, step] of steps.entries()) {
        const temp = staged[index];
        await beforeStep?.({ phase: 'apply', index, path: step.path });
        await check();
        await verify(step);
        if (step.guard) await verify(step.guard);
        if (!journal.length && now() >= expires) throw new Conflict('Preview expired before applying.');
        if (temp) {
          const info = await lstat(temp.target);
          if (!info.isFile() || info.nlink !== 1 || !sameEntry(info, temp.info) || info.ctimeMs !== temp.info.ctimeMs)
            throw new Conflict('A temporary file changed before installation.');
          if (step.before.file) await rename(temp.target, step.before.target);
          else await link(temp.target, step.before.target); // Never overwrite an unexpected destination.
          journal.push({ step, applied: { info: temp.info, revision: step.after.revision } });
          if (!step.before.file && !await clearStage(temp)) throw Error('Could not release temporary file.');
        } else {
          await unlink(step.before.target);
          journal.push({ step, applied: null });
        }
      }
      await check();
      for (const record of journal) await verifyApplied(record);
      result = { status: 'applied', changes: planned.map(({ summary: { op, path, to, changed, resultingRevision } }) =>
        ({ op, path, ...(to && { to }), changed, resultingRevision })) };
    } catch (error) {
      if (!journal.length) result = { status: error instanceof Conflict || error.code === 'EEXIST' ? 'conflict' : 'failed',
        message: error instanceof Conflict ? error.message : 'The batch could not start. No project files were changed.' };
      else {
        for (const item of stages) await clearStage(item);
        const affectedPaths = [];
        for (const record of journal.reverse()) {
          const { step, applied } = record;
          try {
            const old = step.before.file;
            await beforeStep?.({ phase: 'rollback', path: step.path });
            const restore = old && await stage(step.before, old.bytes, mode(old.info));
            await verifyApplied(record); // Do not overwrite changes made by an outside editor.
            if (!old) await unlink(step.before.target);
            else if (applied) await rename(restore.target, step.before.target);
            else await link(restore.target, step.before.target);
            if (old && !applied) await clearStage(restore);
          } catch { affectedPaths.push(step.path); }
        }
        for (const { step: { path: name, before } } of journal) {
          const current = await inspect(root, name).catch(() => null);
          if (!current || !sameEntry(before.parent, current.parent) || (before.file ?
              !current.file || before.file.revision !== current.file.revision || mode(before.file.info) !== mode(current.file.info) : current.file)) {
            if (!affectedPaths.includes(name)) affectedPaths.push(name);
          }
        }
        result = affectedPaths.length ? { status: 'recovery_required', affectedPaths, recoveryId: backup.recoveryId }
          : { status: 'rolled_back', message: 'The batch failed. All changed project files were restored.' };
      }
    }
    let cleanupPending = false;
    for (const item of stages) if (!await clearStage(item)) cleanupPending = true;
    const backupCleanupFailed = result.status !== 'recovery_required' && !await discardBackup();
    return cleanupPending || backupCleanupFailed ? { ...result, cleanupPending: true,
      ...(backupCleanupFailed && { recoveryId: backup.recoveryId }) } : result;
  }

  return { preview, apply };
}
