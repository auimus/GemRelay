import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { workspaceTools } from '../src/main/bridge/workspace-tools.mjs';
import { createRegexSearch } from '../src/main/bridge/workspace-text.mjs';

const projectId = 'p-102030abcdef';
const revision = value => createHash('sha256').update(value).digest('hex');

async function fixture(t, encodeImage) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gemrelay-extra-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'demo'), registry = path.join(root, 'projects.json');
  await mkdir(project);
  await writeFile(registry, JSON.stringify({ version: 1, projects: [{ id: projectId, name: 'demo', path: project, access: 'write' }] }));
  const tools = new Map(), authInfo = { token: 'fixture', extra: { workspaceGrant: 'alpha' } };
  workspaceTools(registry, undefined, undefined, { verifyToken: () => authInfo, encodeImage })
    .register({ registerTool: (name, spec, handler) => tools.set(name, { spec, handler }) });
  const run = async (name, args) => {
    const { spec, handler } = tools.get('workspace_' + name);
    return handler(spec.inputSchema.parse({ projectId, ...args }), { authInfo });
  };
  return { project, run };
}

test('recursive listing and bounded regex respect scoped ignore rules when requested', async t => {
  const { project, run } = await fixture(t);
  await mkdir(path.join(project, 'src'));
  await mkdir(path.join(project, 'ignored'));
  await writeFile(path.join(project, '.gitignore'), 'ignored/\n*.log\n');
  await writeFile(path.join(project, 'src', '.gitignore'), '*.txt\n!kept.txt\n');
  await writeFile(path.join(project, 'src', 'a.txt'), 'cat alpha');
  await writeFile(path.join(project, 'src', 'kept.txt'), 'start\ncat beta\n');
  await writeFile(path.join(project, 'ignored', 'a.txt'), 'cat gamma');
  const scan = async (tool, args) => (await run(tool, args)).structuredContent;
  const listing = await scan('list', { recursive: true, respectGitignore: true });
  assert.deepEqual(listing.entries.map(x => x.name), ['src', 'src/kept.txt']);
  assert.deepEqual((await scan('files', { directory: 'ignored', respectGitignore: true })).files, []);
  assert.equal((await scan('search', { query: '^cat.*', mode: 'regex', respectGitignore: true })).matches[0].path, 'src/kept.txt');
  assert.deepEqual((await scan('search', { query: '^cat.*' })).matches, []);
  assert.equal((await run('search', { query: '(', mode: 'regex' })).isError, true);
});

test('regex worker enforces a search deadline before accepting the next file', async () => {
  let now = 0;
  const regex = await createRegexSearch('demo', false, () => now);
  try {
    assert.deepEqual(await regex.match([{ text: 'one DEMO' }], 5), [[0, 4]]);
    now = 4700;
    await assert.rejects(regex.match([{ text: 'another demo' }], 5), { code: 'REGEX_TIMEOUT' });
  } finally { await regex.close(); }
});

test('streamed ranges preserve delimiters and require valid text throughout the file', async t => {
  const { project, run } = await fixture(t);
  const file = path.join(project, 'big.txt');
  const content = '\uFEFF' + 'x\r\n'.repeat(65_000) + '选中\r\n' + '下一行\r' + '尾行';
  await writeFile(file, content);
  const read = await run('read', { path: 'big.txt', startLine: 65001, lineCount: 2 });
  assert.equal(read.structuredContent?.content, '选中\r\n下一行\r', JSON.stringify(read));
  assert.equal(read.structuredContent.revision, revision(content));
  assert.equal(read.structuredContent.totalLines, 65003);
  assert.equal((await run('read', { path: 'big.txt' })).isError, true);
  await writeFile(file, content + '\x00');
  assert.equal((await run('read', { path: 'big.txt', startLine: 1 })).isError, true);
});

test('anchored, copy and replace patches remain preview-only until confirmed', async t => {
  const { project, run } = await fixture(t);
  const original = '\uFEFFalpha\r\nmatch\r\nomega';
  await writeFile(path.join(project, 'from.txt'), original);
  await writeFile(path.join(project, 'replace.txt'), 'old');
  const patchText = ['*** Begin Patch', '*** Update File: from.txt', '*** Move to: moved.txt', '@@ alpha', '-match', '+updated',
    '*** Add File: new.txt', '+created', '*** End Patch'].join('\n');
  const { structuredContent: preview } = await run('preview_changes', { patchText });
  assert.equal(preview.status, 'preview');
  assert.equal(await readFile(path.join(project, 'from.txt'), 'utf8'), original);
  assert.equal((await run('apply_changes', { previewId: preview.previewId })).structuredContent.status, 'applied');
  const updated = '\uFEFFalpha\r\nupdated\r\nomega';
  assert.equal(await readFile(path.join(project, 'moved.txt'), 'utf8'), updated);
  assert.equal(await readFile(path.join(project, 'new.txt'), 'utf8'), 'created\n');
  const mixed = (await run('preview_changes', { changes: [
    { op: 'copy', path: 'moved.txt', to: 'copy.txt', revision: revision(updated) },
    { op: 'replace', path: 'replace.txt', revision: revision('old'), content: 'new' },
  ] })).structuredContent;
  assert.equal((await run('apply_changes', { previewId: mixed.previewId })).structuredContent.status, 'applied');
  assert.equal(await readFile(path.join(project, 'copy.txt'), 'utf8'), updated);
  assert.equal(await readFile(path.join(project, 'replace.txt'), 'utf8'), 'new');
  await writeFile(path.join(project, 'same.txt'), 'same\nsame\n');
  const ambiguous = ['*** Begin Patch', '*** Update File: same.txt', '@@', '-same', '+different', '*** End Patch'].join('\n');
  assert.match((await run('preview_changes', { patchText: ambiguous })).content[0].text, /ambiguous/);
});

test('images use a scoped path and return one MCP image without binary metadata duplication', async t => {
  const png = await readFile(new URL('../assets/icons/gemrelay.png', import.meta.url));
  const { project, run } = await fixture(t, (bytes, maxSize) => {
    assert.deepEqual(bytes, png); assert.equal(maxSize, 300);
    return { bytes: png, width: 256, height: 256, mimeType: 'image/png' };
  });
  await writeFile(path.join(project, 'fixture.png'), png);
  await writeFile(path.join(project, 'broken.png'), 'not a PNG');
  const result = await run('view_image', { path: 'fixture.png', maxSize: 300 });
  assert.equal(result.content[0].type, 'image');
  assert.equal(result.structuredContent.data, undefined);
  assert.equal((await run('view_image', { path: '../fixture.png' })).isError, true);
  assert.equal((await run('view_image', { path: 'broken.png' })).isError, true);
});
