import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import git from 'isomorphic-git';
import { workspaceTools } from '../src/main/bridge/workspace-tools.mjs';

const projectId = 'p-abcdef012345';
const author = { name: 'Fixture', email: 'fixture@example.invalid' };

test('Git tools inspect staged and saved changes without modifying Git or exposing excluded files', async t => {
  const tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'gemrelay-git-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'repo'), registry = path.join(tmp, 'projects.json');
  await mkdir(root);
  await writeFile(registry, JSON.stringify({ version: 1, projects: [{ id: projectId, name: 'demo', path: root, access: 'read' }] }));
  const tools = new Map();
  workspaceTools(registry).register({ registerTool: (name, options, handler) => tools.set(name, { options, handler }) });
  const call = (name, args = {}) => {
    const tool = tools.get(name);
    assert.ok(tool, name);
    return tool.handler(tool.options.inputSchema.parse({ projectId, ...args }));
  };
  const repo = { fs, dir: root };
  assert.equal((await call('workspace_git_status')).structuredContent.available, false);
  await git.init({ ...repo, defaultBranch: 'main' });
  await writeFile(path.join(root, 'demo.txt'), 'base\n');
  await writeFile(path.join(root, '.env'), 'fixture-secret-before\n');
  await writeFile(path.join(root, '.gitignore'), 'ignore.txt\n');
  for (const filepath of ['demo.txt', '.env', '.gitignore']) await git.add({ ...repo, filepath });
  const head = await git.commit({ ...repo, message: 'fixture', author });
  await writeFile(path.join(root, '.env'), 'fixture-secret-after\n');
  await writeFile(path.join(root, 'demo.txt'), 'staged\n');
  await git.add({ ...repo, filepath: 'demo.txt' });
  await writeFile(path.join(root, 'demo.txt'), 'saved locally\n');
  await writeFile(path.join(root, 'new.ts'), 'new\n');
  await writeFile(path.join(root, 'ignore.txt'), 'ignored\n');
  await mkdir(path.join(root, 'dist'));
  await writeFile(path.join(root, 'dist', 'bundle.js'), '');
  await writeFile(path.join(tmp, 'outside.txt'), 'external\n');
  await symlink(tmp, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const indexPath = path.join(root, '.git', 'index'), index = await readFile(indexPath);
  const status = (await call('workspace_git_status')).structuredContent;
  assert.equal(status.head, head);
  assert.deepEqual(status.files, [
    { path: 'demo.txt', staged: 'modified', workingTree: 'modified' },
    { path: 'new.ts', staged: 'unchanged', workingTree: 'untracked' },
  ]);
  const diff = (await call('workspace_git_diff', { path: 'demo.txt' })).structuredContent;
  assert.match(diff.diff, /-base\n\+saved locally/);
  assert.doesNotMatch(diff.diff, /staged|example\.invalid/);
  assert.match((await call('workspace_git_diff', { path: 'new.ts' })).structuredContent.diff, /\+new/);
  await unlink(path.join(root, 'demo.txt'));
  assert.match((await call('workspace_git_diff', { path: 'demo.txt' })).structuredContent.diff, /-base/);
  for (const filepath of ['.env', '../outside.txt', 'linked/outside.txt'])
    assert.equal((await call('workspace_git_diff', { path: filepath })).isError, true);
  assert.deepEqual(await readFile(indexPath), index);
});
