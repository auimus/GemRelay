import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { workspaceTools } from '../src/main/bridge/workspace-tools.mjs';

const projectId = 'p-0123456789ab';
const revisionOf = text => createHash('sha256').update(text).digest('hex');

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gemrelay-editing-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'sample'), file = path.join(root, 'registry.json');
  await mkdir(path.join(project, 'src'), { recursive: true });
  const save = (access = 'write') => writeFile(file, JSON.stringify({ version: 1,
    projects: access ? [{ id: projectId, name: 'sample', path: project, access }] : [] }));
  await save();
  const setup = (backend) => {
    const tools = new Map(), calls = [];
    workspaceTools(file, event => calls.push(event), backend).register({
      registerTool(name, options, handler) { tools.set(name, { options, handler }); },
    });
    return { calls, run: async (name, args) => {
      const tool = tools.get('workspace_' + name);
      assert.ok(tool, 'workspace_' + name + ' is registered');
      return tool.handler(tool.options.inputSchema.parse({ projectId, ...args }));
    } };
  };
  return { root, project, save, setup };
}

test('search locates literal text in the selected project without following links or logging the query', async t => {
  const { root, project, setup, save } = await fixture(t);
  const { run, calls } = setup();
  await mkdir(path.join(project, 'node_modules'));
  await writeFile(path.join(root, 'outside.txt'), 'Needle[x]');
  await writeFile(path.join(project, '.env'), 'Needle[x]');
  await writeFile(path.join(project, 'src', 'private-notes.txt'), 'Needle[x]');
  await writeFile(path.join(project, 'node_modules', 'dep.js'), 'Needle[x]');
  await writeFile(path.join(project, 'src', 'a.js'), '\ufeffTitle\r\nNeedle[x]\r\nneedle[x]');
  await writeFile(path.join(project, 'src', 'b.js'), Buffer.from([0xff, 0, 0x41]));
  await symlink(root, path.join(project, 'junction'), process.platform === 'win32' ? 'junction' : 'dir');
  await save('read');
  const found = (await run('search', { query: 'needle[x]' })).structuredContent;
  assert.deepEqual(found.matches.map(({ path, line, column }) => [path, line, column]),
    [['src/a.js', 2, 1], ['src/a.js', 3, 1]]);
  assert.equal(found.truncated, false);
  assert.equal((await run('search', { query: 'needle[x]', caseSensitive: true })).structuredContent.matches.length, 1);
  assert.equal((await run('search', { query: 'needle[x]', limit: 1 })).structuredContent.truncated, true);
  const files = (await run('files', { pattern: '**/*.js', limit: 1 })).structuredContent;
  assert.match(files.files[0], /^src\/[ab]\.js$/);
  assert.equal(files.truncated, true);
  assert.deepEqual((await run('files', { directory: 'src', pattern: 'a.*' })).structuredContent.files, ['src/a.js']);
  assert.equal((await run('files', { pattern: '../*' })).isError, true);
  for (const directory of ['junction', '..', '.git', 'node_modules'])
    assert.equal((await run('search', { directory, query: 'needle[x]' })).isError, true);
  assert.ok(!JSON.stringify(calls).includes('needle[x]'));
  await save(null);
  assert.equal((await run('search', { query: 'needle[x]' })).isError, true);
});

test('range read and line patch share one exact revision and preserve UTF-8, BOM and line endings', async t => {
  const { project, setup, save } = await fixture(t);
  const relative = 'src/a.txt', file = path.join(project, relative);
  const original = '\ufeff首行\r\nold\r\nend\r\n';
  await writeFile(file, original);
  const staged = [];
  const { run } = setup({ read: file => readFile(file), async writeStage(file, marker, content) {
    assert.match(await readFile(file, 'utf8'), new RegExp(marker));
    staged.push(content);
    await writeFile(file, content);
  } });
  const args = { path: relative };
  assert.equal((await run('read', args)).structuredContent.content, original);
  const part = (await run('read', { ...args, startLine: 2, lineCount: 1 })).structuredContent;
  assert.equal(part.content, 'old\r\n');
  assert.equal(part.revision, revisionOf(original));
  assert.equal(part.nextLine, 3);
  assert.equal(part.totalLines, 3);
  const request = { ...args, revision: part.revision, edits: [{ startLine: 2, endLine: 2, lines: ['新行', 'added'] }] };
  const preview = (await run('patch', request)).structuredContent;
  assert.equal(preview.dryRun, true);
  assert.equal(preview.wouldChange, true);
  assert.deepEqual(preview.changes[0].before, ['old']);
  assert.deepEqual(preview.changes[0].after, ['新行', 'added']);
  assert.equal(await readFile(file, 'utf8'), original);
  assert.equal(staged.length, 0);
  assert.equal((await run('patch', { ...request, edits: [...request.edits, ...request.edits] })).isError, true);
  await save('read');
  assert.equal((await run('patch', request)).isError, true);
  await save('write');
  await writeFile(file, original.replace('end', 'externally edited'));
  assert.equal((await run('patch', { ...request, dryRun: false })).isError, true);
  await writeFile(file, original);
  const result = (await run('patch', { ...request, dryRun: false })).structuredContent;
  const expected = original.replace('old', '新行\r\nadded');
  assert.equal(await readFile(file, 'utf8'), expected);
  assert.equal(result.revision, revisionOf(expected));
  assert.equal(staged.length, 1);
});

test('standalone workspace edits work without FastCtx, including dry runs and unsorted ranges', async t => {
  const { project, setup } = await fixture(t);
  const file = path.join(project, 'sample.txt');
  const original = 'first\nsecond\nthird';
  await writeFile(file, original);
  const { run } = setup();
  assert.ok((await run('read', { path: 'sample.txt', startLine: 4 })).isError);
  assert.deepEqual((await run('search', { query: 'THIRD' })).structuredContent.matches[0],
    { path: 'sample.txt', line: 3, column: 1, snippet: 'third' });
  const request = { path: 'sample.txt', revision: revisionOf(original), edits: [
    { startLine: 3, endLine: 3, lines: ['tail'] }, { startLine: 1, endLine: 1, lines: [] },
  ] };
  assert.equal((await run('patch', request)).structuredContent.wouldChange, true);
  assert.equal(await readFile(file, 'utf8'), original);
  const applied = (await run('patch', { ...request, dryRun: false })).structuredContent;
  assert.equal(applied.changed, true);
  assert.equal(await readFile(file, 'utf8'), 'second\ntail');
  assert.equal(applied.revision, revisionOf('second\ntail'));
  assert.ok((await run('patch', { ...request, dryRun: false })).isError);
});
