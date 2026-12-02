import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, realpath, writeFile, rm } from 'node:fs/promises';
import { localStore } from '../src/main/storage.mjs';
import { artifact, ngrokOrigin, unpackAgent } from '../src/main/ngrok.mjs';

test('accept only assigned free domains; recognize local artifact platforms', () => {
  assert.equal(ngrokOrigin('Example.ngrok-free.app/mcp'), 'https://example.ngrok-free.app');
  for (const value of ['a.com', 'https://example.ngrok-free.app@evil.test', 'example.ngrok-free.app:81', 'example.ngrok-free.app/foo']) {
    assert.throws(() => ngrokOrigin(value));
  }
  for (const p of ['win32', 'darwin', 'linux']) for (const a of ['x64', 'arm64']) {
    assert.match(artifact(p, a).url, /^https:\/\/bin\.equinox\.io\//);
  }
  assert.throws(() => unpackAgent(Buffer.from('not an archive'), 'zip'));
});

test('projects persist, nested grants are rejected, migration preserves IDs but demotes writes', async t => {
  const tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'agy-studio-')));
  t.after(() => rm(tmp, { recursive: true }));
  const local = path.join(tmp, 'local'), scope = path.join(tmp, 'project'), outside = path.join(tmp, 'separate');
  const child = path.join(scope, 'nested');
  await mkdir(child, { recursive: true });
  await mkdir(outside);
  const model = await localStore(local);
  const item = await model.add(scope);
  assert.equal(item.access, 'read');
  await assert.rejects(model.add(child));
  await model.permission(item.id, 'write');
  const migration = path.join(tmp, 'old.json');
  await writeFile(migration, JSON.stringify({ version: 1, projects: [
    { id: 'p-bbbbbbbbbbbb', path: outside, name: 'Separate', access: 'write' },
    { id: 'p-cccccccccccc', path: child, name: 'Nested project', access: 'write' }
  ] }));
  assert.deepEqual(await model.import(migration), { count: 1, skipped: 1 });
  const other = await localStore(local);
  assert.deepEqual((await other.projects()).map(({ id, access }) => [id, access]), [
    [item.id, 'write'], ['p-bbbbbbbbbbbb', 'read'],
  ]);
  await other.remove(item.id);
  assert.equal((await other.projects()).length, 1);
  await realpath(scope);
});
