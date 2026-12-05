import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { workspaceTools } from '../src/main/bridge/workspace-tools.mjs';

const projectId = 'p-123456789abc';
const revision = text => createHash('sha256').update(text).digest('hex');
const originals = { 'note.txt': '\uFEFFfirst\r\nsecond\r\n', 'old.txt': 'to delete\n', 'move.txt': '\uFEFFmove me\r\n' };
const changes = [
  { op: 'edit', path: 'note.txt', revision: revision(originals['note.txt']), edits: [{ startLine: 2, endLine: 2, lines: ['edited'] }] },
  { op: 'move', path: 'move.txt', to: 'folder/moved.txt', revision: revision(originals['move.txt']) },
  { op: 'delete', path: 'old.txt', revision: revision(originals['old.txt']) },
  { op: 'create', path: 'new.txt', content: 'new content' },
];

async function fixture(t, options = {}) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'gemrelay-batch-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'project'), registry = path.join(base, 'projects.json'), recoveryDir = path.join(base, '.recovery');
  await mkdir(path.join(root, 'folder'), { recursive: true });
  const save = (access, folder = root) => writeFile(registry, JSON.stringify({ version: 1, projects: [{ id: projectId, name: 'Test', path: folder, access }] }));
  await save('write');
  for (const [name, text] of Object.entries(originals)) await writeFile(path.join(root, name), text, { mode: 0o640 });
  const tools = new Map();
  const auth = { token: 'mock-token', extra: { workspaceGrant: 'session' } };
  workspaceTools(registry, undefined, options.backend, { recoveryDir, verifyToken: async () => auth, ...options })
    .register({ registerTool: (name, spec, fn) => tools.set(name, { spec, fn }) });
  const call = (name, args) => {
    const { spec, fn } = tools.get(name);
    return fn(spec.inputSchema.parse(args), { authInfo: auth });
  };
  const read = name => readFile(path.join(root, name), 'utf8');
  const preview = (requested = changes) => call('workspace_preview_changes', { projectId, changes: requested });
  const apply = previewId => call('workspace_apply_changes', { projectId, previewId });
  const checkOriginals = async () => {
    for (const [name, content] of Object.entries(originals)) assert.deepEqual(await readFile(path.join(root, name)), Buffer.from(content));
    assert.deepEqual((await readdir(root)).sort(), ['folder', ...Object.keys(originals).sort()]);
    assert.deepEqual(await readdir(path.join(root, 'folder')), []);
  };
  return { root, base, recoveryDir, read, save, preview, apply, checkOriginals, call };
}

test('native batch preserves bytes and mode, independently of the legacy FastCtx backend', async t => {
  let backendCalls = 0, now = 100_000;
  const backend = { read() { backendCalls++; throw Error('not available'); }, writeStage() { backendCalls++; throw Error('not available'); } };
  const f = await fixture(t, { backend, now: () => now });
  const beforeMode = (await lstat(path.join(f.root, 'move.txt'))).mode;
  const { structuredContent: preview } = await f.preview();
  await f.checkOriginals();
  await assert.rejects(readdir(f.recoveryDir), { code: 'ENOENT' });
  const first = (await f.apply(preview.previewId)).structuredContent;
  assert.equal(first.status, 'applied');
  assert.equal(await f.read('note.txt'), '\uFEFFfirst\r\nedited\r\n');
  assert.equal(await f.read('folder/moved.txt'), originals['move.txt']);
  assert.equal((await lstat(path.join(f.root, 'folder/moved.txt'))).mode, beforeMode);
  assert.deepEqual(await readdir(f.recoveryDir), []);
  await writeFile(path.join(f.root, 'new.txt'), 'later edit');
  assert.deepEqual((await f.apply(preview.previewId)).structuredContent, first);
  now += 600_000;
  assert.equal((await f.apply(preview.previewId)).structuredContent.status, 'invalid_preview');
  assert.equal(await f.read('new.txt'), 'later edit');
  assert.equal(backendCalls, 0);
});

test('preview rejects unsafe paths, duplicate operations, occupied targets and invalid permissions', async t => {
  const f = await fixture(t);
  await mkdir(path.join(f.base, 'outside'));
  await writeFile(path.join(f.base, 'outside', 'public.txt'), 'outside');
  await link(path.join(f.base, 'outside', 'public.txt'), path.join(f.root, 'hard.txt'));
  await symlink(path.join(f.base, 'outside'), path.join(f.root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const name of ['../outside/public.txt', '.env', 'note.txt:stream', 'CON.txt', 'folder/NUL.txt', 'alias/public.txt',
    'hard.txt', 'folder/missing/file.txt', path.join(f.base, 'outside', 'public.txt')]) {
    const result = await f.preview([{ op: 'create', path: name, content: 'never' }]);
    assert.equal(result.isError, true, name);
  }
  for (const requested of [[changes[0], { op: 'create', path: 'NOTE.txt', content: '' }],
    [{ ...changes[1], to: 'note.txt' }], [{ ...changes[1], to: 'Move.txt' }],
    [changes[1], { ...changes[1], path: changes[1].to, to: 'other.txt' }],
    [{ ...changes[3], revision: '0'.repeat(64) }], [{ op: 'delete', path: 'old.txt' }],
    [{ ...changes[0], revision: '0'.repeat(64) }], [{ ...changes[3], content: 'é'.repeat(65537) }]])
    assert.equal((await f.preview(requested)).isError, true);
  await f.save('read');
  assert.equal((await f.preview()).isError, true);
  assert.equal(await readFile(path.join(f.base, 'outside', 'public.txt'), 'utf8'), 'outside');
});

test('expired previews, changed revisions, new destinations and changed project roots do not write', async t => {
  let now = 100_000;
  const f = await fixture(t, { now: () => now });
  const previewId = async () => (await f.preview()).structuredContent.previewId;
  assert.equal((await f.apply('0'.repeat(32))).structuredContent.status, 'invalid_preview');
  let id = await previewId();
  now += 600_000;
  assert.equal((await f.apply(id)).structuredContent.status, 'invalid_preview');
  id = await previewId();
  await f.save('read');
  assert.equal((await f.apply(id)).structuredContent.status, 'conflict');
  await f.save('write');
  assert.equal((await f.apply(id)).structuredContent.status, 'conflict');
  id = await previewId();
  const movedRoot = path.join(f.base, 'renamed');
  await rename(f.root, movedRoot);
  await f.save('write', movedRoot);
  assert.equal((await f.apply(id)).structuredContent.status, 'conflict');
  await rename(movedRoot, f.root);
  await f.save('write');
  await f.checkOriginals();
  id = await previewId();
  await writeFile(path.join(f.root, 'old.txt'), 'external edit');
  assert.equal((await f.apply(id)).structuredContent.status, 'conflict');
  assert.equal(await f.read('old.txt'), 'external edit');
  await writeFile(path.join(f.root, 'old.txt'), originals['old.txt']);
  id = await previewId();
  await writeFile(path.join(f.root, 'new.txt'), 'external create');
  assert.equal((await f.apply(id)).structuredContent.status, 'conflict');
  assert.equal(await f.read('note.txt'), originals['note.txt']);
  assert.equal(await f.read('new.txt'), 'external create');
});

test('failure before each step, including between the two move steps, restores the batch', async t => {
  for (let failIndex = 0; failIndex < 5; failIndex++) await t.test(`step ${failIndex}`, async t => {
    const f = await fixture(t, { beforeStep({ phase, index }) {
      if (phase === 'apply' && index === failIndex) throw Error('simulate filesystem failure');
    } });
    const { previewId } = (await f.preview()).structuredContent;
    const first = await f.apply(previewId);
    assert.equal(first.isError, true);
    assert.equal(first.structuredContent.status, failIndex ? 'rolled_back' : 'failed');
    await f.checkOriginals();
    assert.deepEqual(await readdir(f.recoveryDir), []);
    assert.deepEqual(await f.apply(previewId), first);
  });
});

test('partial rollback preserves an outside edit and leaves private recovery copies', async t => {
  let f;
  f = await fixture(t, { async beforeStep({ phase, index }) {
    if (phase === 'apply' && index === 4) {
      await writeFile(path.join(f.root, 'note.txt'), 'outside editor saved here');
      throw Error('simulate filesystem failure');
    }
  } });
  const { previewId } = (await f.preview()).structuredContent;
  const response = await f.apply(previewId);
  assert.equal(response.isError, true);
  const { status, affectedPaths, recoveryId } = response.structuredContent;
  assert.equal(status, 'recovery_required');
  assert.deepEqual(affectedPaths, ['note.txt']);
  assert.match(recoveryId, /^GR-[a-f0-9]{32}$/);
  assert.ok(!JSON.stringify(response).includes(f.base));
  assert.equal(await f.read('note.txt'), 'outside editor saved here');
  assert.equal(await f.read('old.txt'), originals['old.txt']);
  assert.equal(await f.read('move.txt'), originals['move.txt']);
  await assert.rejects(f.read('folder/moved.txt'), { code: 'ENOENT' });
  assert.deepEqual(await readdir(f.recoveryDir), [recoveryId]);
  const recovery = path.join(f.recoveryDir, recoveryId);
  const manifest = JSON.parse(await readFile(path.join(recovery, 'manifest.recovery'), 'utf8'));
  const note = manifest.files.find(file => file.path === 'note.txt');
  assert.equal(await readFile(path.join(recovery, note.original), 'utf8'), originals['note.txt']);
  assert.equal(note.originalRevision, revision(originals['note.txt']));
});

test('rollback removes an already-created file and releases queued single-file writes afterward', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const f = await fixture(t, { async beforeStep({ phase, index }) {
    if (phase === 'apply' && index === 1) {
      entered.resolve();
      await release.promise;
      throw Error('fail after creating the first file');
    }
  } });
  const { previewId } = (await f.preview([changes[3], changes[0]])).structuredContent;
  const batch = f.apply(previewId);
  t.after(() => release.resolve());
  await Promise.race([entered.promise, batch.then(() => assert.fail('batch finished before the failure point'))]);
  const legacy = f.call('workspace_write', { projectId, path: 'new.txt', revision: null, content: 'legacy next write' });
  try { assert.equal(await f.read('new.txt'), 'new content'); }
  finally { release.resolve(); }
  assert.equal((await batch).structuredContent.status, 'rolled_back');
  assert.ok((await legacy).structuredContent.reference);
  assert.equal(await f.read('new.txt'), 'legacy next write');
  assert.equal(await f.read('note.txt'), originals['note.txt']);
});

test('stopping the tunnel rolls back started work and invalidates pending previews', async t => {
  const controller = new AbortController();
  const f = await fixture(t, { signal: controller.signal, beforeStep({ phase, index }) {
    if (phase === 'apply' && index === 2) controller.abort();
  } });
  const active = (await f.preview()).structuredContent;
  const pending = (await f.preview()).structuredContent;
  assert.equal((await f.apply(active.previewId)).structuredContent.status, 'rolled_back');
  assert.equal((await f.apply(pending.previewId)).structuredContent.status, 'invalid_preview');
  await f.checkOriginals();
});
