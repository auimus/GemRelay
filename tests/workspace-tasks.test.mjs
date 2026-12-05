import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { workspaceTaskSession, workspaceTaskStore } from '../src/main/bridge/workspace-tasks.mjs';
import { launchWorkspaceTask, windowsStartupTimeoutMs } from '../src/main/bridge/task-process.mjs';
import { findTaskToolchain } from '../src/main/bridge/task-toolchain.mjs';

const projectId = 'p-aa2211bb9900';
const nativeWait = process.platform === 'win32' ? windowsStartupTimeoutMs + 10_000 : 8_000;
async function until(fn, timeout = 8_000, message = () => 'Task condition timed out.') {
  const deadline = performance.now() + timeout;
  do { const value = await fn(); if (value) return value; await wait(50); } while (performance.now() < deadline);
  assert.fail(message());
}

async function fixture(t, { findToolchain, ...options } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gemrelay-tasks-')));
  const project = path.join(root, 'demo'), registry = path.join(root, 'projects.json');
  await mkdir(project);
  const permit = access => writeFile(registry, JSON.stringify({ version: 1, projects: [{ id: projectId, name: 'demo', path: project, access }] }));
  await permit('write');
  const store = workspaceTaskStore({ file: path.join(root, 'tasks.json'), registry, save: writeFile, findToolchain });
  const controller = new AbortController();
  const grant = new Set(['first', 'second']);
  const session = workspaceTaskSession({ store, registry, signal: controller.signal, isAuthorized: key => grant.has(key), ...options });
  t.after(async () => { controller.abort(); await session.close(); await rm(root, { recursive: true, force: true }); });
  const handlers = new Map();
  session.register({ registerTool(name, spec, run) { handlers.set(name, args => [spec, run, args]); } });
  const invoke = async (tool, args, owner = 'first') => {
    const [spec, run] = handlers.get(tool)(args);
    return run(spec.inputSchema.parse({ projectId, ...args }), { authInfo: { extra: { workspaceGrant: owner } } });
  };
  return { project, root, grant, permit, store, session, invoke, call: (tool, args, owner) => invoke('workspace_task_' + tool, args, owner) };
}

test('local toolchain lookup ignores project-local entries and never needs an npm shell shim', async t => {
  const f = await fixture(t);
  const executable = process.platform === 'win32' ? 'node.exe' : 'node';
  const local = path.join(f.project, 'bin'), installed = path.join(f.root, 'installed');
  for (const directory of [local, installed]) {
    const npm = path.join(directory, 'node_modules', 'npm', 'bin');
    await mkdir(npm, { recursive: true });
    await writeFile(path.join(directory, executable), 'not executed');
    await chmod(path.join(directory, executable), 0o700);
    await writeFile(path.join(npm, 'npm-cli.js'), 'not executed');
  }
  const found = await findTaskToolchain(f.project, { PATH: [local, installed].join(path.delimiter) });
  assert.equal(found.exe, await realpath(path.join(installed, executable)));
  assert.equal(found.npm, await realpath(path.join(installed, 'node_modules', 'npm', 'bin', 'npm-cli.js')));
});

test('quick commands require no saved task and still require local approval', async t => {
  let npm, launches = 0;
  const f = await fixture(t, { findToolchain: () => ({ exe: process.execPath, npm }), launch: async ({ args, onData }) => {
    launches++;
    assert.deepEqual(args.slice(1), ['run', 'test']);
    onData('stdout', Buffer.from('unique stdout'));
    onData('stderr', Buffer.from('unique stderr'));
    return { done: Promise.resolve({ exitCode: 7 }), stop() {} };
  } });
  npm = path.join(f.root, 'npm-cli.js');
  await writeFile(npm, 'fixture');
  const packagePath = path.join(f.project, 'package.json');
  await writeFile(packagePath, '{"scripts":{"test":"fixture"}}');
  assert.equal((await f.invoke('exec_command', { cmd: 'npm test' })).isError, true);
  await f.store.enable(projectId, true);
  await assert.rejects(f.invoke('exec_command', { cmd: 'npm run test && echo fixture' }));
  assert.match((await f.invoke('exec_command', { cmd: 'npm run build' })).content[0].text, /build 脚本/);
  let job = (await f.invoke('exec_command', { cmd: 'npm test' })).structuredContent;
  assert.equal(job.status, 'awaiting_approval');
  assert.equal(launches, 0);
  assert.equal((await f.invoke('exec_command', { cmd: 'npm run test' })).structuredContent.command_id, job.command_id);
  assert.equal((await f.invoke('read_output', { command_id: job.command_id }, 'second')).isError, true);
  assert.equal((await f.invoke('kill_command', { command_id: job.command_id })).structuredContent.status, 'cancelled');
  job = (await f.invoke('exec_command', { cmd: 'npm test' })).structuredContent;
  await writeFile(packagePath, '{"scripts":{"test":"fixture changed"}}');
  await f.session.decision(job.command_id, true);
  await until(() => f.session.localJobs().at(-1).status === 'configuration_changed');
  assert.equal(launches, 0);
  job = (await f.invoke('exec_command', { cmd: 'npm test' })).structuredContent;
  await f.session.decision(job.command_id, true);
  const output = await until(async () => {
    const data = (await f.invoke('read_output', { command_id: job.command_id })).structuredContent;
    return data?.status === 'exited' && data;
  });
  assert.equal(output.exit_code, 7);
  assert.equal(output.stdout.text, 'unique stdout');
  assert.equal(output.stderr.text, 'unique stderr');
  assert.equal((await f.call('list', {})).structuredContent.tasks.length, 0);
  assert.equal(launches, 1);
});

test('preset and temporary tasks enforce project scope, local consent, and grant ownership', async t => {
  const started = [];
  const f = await fixture(t, { launch: async spec => {
    const done = Promise.withResolvers();
    const process = { input: text => spec.onData('stdout', Buffer.from(text)), stop: () => done.resolve({ signal: 'SIGKILL' }), done: done.promise };
    started.push(process);
    spec.onData('stdout', Buffer.from('ready'));
    return process;
  } });
  await writeFile(path.join(f.project, 'interactive.mjs'), 'console.log("fixture")');
  const profile = await f.store.add({ projectId, name: 'Prompt fixture', exe: process.execPath,
    args: ['interactive.mjs'], kind: 'program', io: 'pipe' });
  assert.equal((await f.call('list', {})).structuredContent.enabled, false);
  assert.equal((await f.call('run', { taskId: profile.id })).isError, true);
  await f.store.enable(projectId, true);
  const { jobId, status } = (await f.call('run', { taskId: profile.id })).structuredContent;
  assert.equal(status, 'awaiting_approval');
  assert.equal(started.length, 0);
  assert.equal((await f.call('output', { jobId }, 'second')).isError, true);
  assert.equal((await f.call('output', { jobId, projectId: 'p-000000000000' })).isError, true);
  await f.session.decision(jobId, true);
  await until(async () => (await f.call('output', { jobId })).structuredContent.status === 'running');
  assert.equal((await f.invoke('write_stdin', { command_id: jobId, chars: 'ping\n' })).isError, undefined);
  const data = (await f.call('output', { jobId, offset: 5, limit: 2 })).structuredContent;
  assert.equal(data.text, 'pi'); assert.equal(data.nextOffset, 7); assert.equal(data.hasMore, true);
  assert.equal((await f.call('list', {})).structuredContent.tasks.length, 0);
  assert.equal((await f.call('run', { taskId: profile.id })).isError, true);
  f.grant.delete('first');
  await until(() => f.session.localJobs()[0].status === 'revoked');
  assert.equal((await f.call('output', { jobId })).isError, true);
  await f.permit('read');
  assert.equal((await f.call('list', {}, 'second')).structuredContent.enabled, false);
});

test('reviewed fixed npm tasks may start automatically, but changed manifests invalidate the registration', async t => {
  let launches = 0;
  const f = await fixture(t, { launch: async ({ args, onData }) => {
    launches++;
    assert.deepEqual(args.slice(1), ['run', 'build']);
    onData('stderr', Buffer.from('fixture diagnostic'));
    return { done: Promise.resolve({ exitCode: 2 }), stop() {} };
  } });
  const manifest = path.join(f.project, 'package.json'), npm = path.join(f.root, 'npm-cli.js');
  await writeFile(manifest, '{"scripts":{"build":"fixture"}}');
  await writeFile(npm, 'fixture');
  await f.store.enable(projectId, true);
  const profile = await f.store.add({ projectId, name: 'Build', exe: process.execPath, npm, kind: 'build', recurring: true, autoApprove: true });
  const { jobId } = (await f.call('run', { taskId: profile.id })).structuredContent;
  await until(async () => (await f.call('output', { jobId })).structuredContent.exitCode === 2);
  assert.equal((await f.call('output', { jobId, stream: 'stderr' })).structuredContent.text, 'fixture diagnostic');
  await writeFile(manifest, '{"scripts":{"build":"fixture changed"}}');
  assert.equal((await f.call('run', { taskId: profile.id })).isError, true);
  assert.equal(launches, 1);
  await assert.rejects(f.store.add({ projectId, name: 'Inline', exe: process.execPath, kind: 'program', args: ['-e', '1+1'] }), /解释器/);
  await assert.rejects(f.store.add({ projectId, name: 'Escape', exe: process.execPath, kind: 'program', cwd: '..', args: ['a.mjs'] }));
});

test('timeouts stop an active task and old output is bounded independently of exit status', { timeout: 15_000 }, async t => {
  let stopped = false;
  const f = await fixture(t, { launch: async ({ onData }) => {
    const done = Promise.withResolvers();
    onData('stdout', Buffer.from('x'.repeat(270 * 1024) + '终'));
    return { done: done.promise, stop() { stopped = true; done.resolve({ signal: 'SIGKILL' }); } };
  } });
  await writeFile(path.join(f.project, 'job.mjs'), 'console.log("fixture")');
  await f.store.enable(projectId, true);
  const profile = await f.store.add({ projectId, exe: process.execPath, args: ['job.mjs'], name: 'Timed job', kind: 'program', timeout: 5 });
  const { jobId } = (await f.call('run', { taskId: profile.id })).structuredContent;
  await f.session.decision(jobId, true);
  await until(() => f.session.localJobs()[0].status === 'running');
  const head = (await f.call('output', { jobId })).structuredContent;
  assert.ok(head.truncated && head.hasMore && head.availableFrom > 0);
  const tail = (await f.call('output', { jobId, offset: 270 * 1024, limit: 1 })).structuredContent;
  assert.equal(tail.text, '终');
  await until(() => f.session.localJobs()[0].status === 'timeout');
  assert.equal(stopped, true);
});

test('a task remains starting until the process supervisor confirms launch', async t => {
  const ready = Promise.withResolvers(), done = Promise.withResolvers(), spawned = Promise.withResolvers();
  const f = await fixture(t, { launch: async () => {
    spawned.resolve();
    return { ready: ready.promise, done: done.promise, stop: () => done.resolve({ signal: 'SIGKILL' }) };
  } });
  await writeFile(path.join(f.project, 'job.mjs'), 'console.log("fixture")');
  await f.store.enable(projectId, true);
  const profile = await f.store.add({ projectId, exe: process.execPath, args: ['job.mjs'], name: 'Delayed launch', kind: 'program' });
  const { jobId } = (await f.call('run', { taskId: profile.id })).structuredContent;
  await f.session.decision(jobId, true);
  try {
    await spawned.promise;
    await wait(30);
    assert.equal((await f.call('output', { jobId })).structuredContent.status, 'starting');
    ready.resolve(true);
    await until(() => f.session.localJobs()[0].status === 'running');
  } finally {
    ready.resolve(false);
    done.resolve({ exitCode: 0 });
  }
});

test('native task process sends pipe input and captures the output and exit code', { timeout: nativeWait + 5_000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gemrelay-process-')));
  const program = path.join(root, 'pipe fixture.mjs');
  await writeFile(program, `console.log('ready'); process.stdin.once('data', b => { console.log(JSON.stringify(b.toString())); process.exit(7); });`);
  let output = '', errors = '';
  const child = await launchWorkspaceTask({ exe: process.execPath, args: [program], cwd: root, io: 'pipe',
    onData: (stream, bytes) => { if (stream === 'stdout') output += bytes; else errors += bytes; } });
  t.after(async () => { child.stop(); await child.done; await rm(root, { recursive: true, force: true }); });
  if (child.ready && !await child.ready) assert.fail(`Native startup failed: ${JSON.stringify(await child.done)} ${errors.slice(-600)}`);
  await until(() => output.includes('ready') || errors, nativeWait, () => `Native program did not announce readiness: ${errors.slice(-600)}`);
  assert.equal(errors, '');
  child.input('verified input\n');
  assert.equal((await child.done).exitCode, 7);
  assert.match(output, /verified input/);
});

test('the Windows supervisor reports a failed program launch with diagnostics',
  { skip: process.platform !== 'win32', timeout: nativeWait + 5_000 }, async t => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gemrelay-missing-program-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    let errors = '';
    const child = await launchWorkspaceTask({ exe: path.join(root, 'missing.exe'), args: [], cwd: root, io: 'none',
      onData: (stream, bytes) => { if (stream === 'stderr') errors += bytes; } });
    assert.equal(await child.ready, false);
    const result = await child.done;
    assert.equal(result.error, true);
    assert.equal(result.reason, 'supervisor_startup_failed', errors.slice(-600));
    assert.match(errors, /Could not start the registered program/);
  });

test('cancelling a native task releases descendants that inherit its process group', { timeout: nativeWait + 5_000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gemrelay-tree-')));
  const program = path.join(root, 'parent.mjs');
  const marker = path.join(root, 'heartbeat.txt');
  await writeFile(path.join(root, 'child.mjs'), `import fs from 'node:fs'; setInterval(() => fs.appendFileSync('heartbeat.txt', 'tick\\n'), 30);`);
  await writeFile(program, `import { spawn } from 'node:child_process'; spawn(process.execPath, ['child.mjs'], { stdio: 'inherit' }); setInterval(() => {}, 500);`);
  let errors = '';
  const child = await launchWorkspaceTask({ exe: process.execPath, args: [program], cwd: root, io: 'none',
    onData: (stream, bytes) => { if (stream === 'stderr') errors += bytes; } });
  t.after(async () => { child.stop(); await child.done; await rm(root, { recursive: true, force: true }); });
  if (child.ready && !await child.ready) assert.fail(`Native startup failed: ${JSON.stringify(await child.done)} ${errors.slice(-600)}`);
  await until(() => readFile(marker).catch(() => null), nativeWait, () => `Descendant did not start: ${errors.slice(-600)}`);
  child.stop();
  await child.done;
  const final = await readFile(marker, 'utf8');
  await wait(220);
  assert.equal(await readFile(marker, 'utf8'), final);
});

test('a desktop-registered npm build reads current project files and returns actual output',
  { skip: !process.env.npm_execpath?.endsWith('npm-cli.js'), timeout: nativeWait + 5_000 }, async t => {
    const f = await fixture(t);
    await writeFile(path.join(f.project, 'package.json'), JSON.stringify({ scripts: { build: 'node build-fixture.mjs' } }));
    const source = path.join(f.project, 'build-fixture.mjs');
    await writeFile(source, 'console.log("old source")');
    await f.store.enable(projectId, true);
    const profile = await f.store.add({ projectId, name: 'Actual npm build', kind: 'build', exe: process.execPath,
      npm: process.env.npm_execpath, recurring: true, autoApprove: true });
    await writeFile(source, 'console.log("updated source on disk")');
    const result = await f.call('run', { taskId: profile.id });
    assert.ok(result.structuredContent?.jobId, JSON.stringify(result));
    const jobId = result.structuredContent.jobId;
    const end = await until(async () => {
      const { structuredContent: data } = await f.call('output', { jobId });
      return data && !['awaiting_approval', 'starting', 'running', 'stopping'].includes(data.status) && data;
    }, nativeWait);
    const diagnostic = (await f.call('output', { jobId, stream: 'stderr' })).structuredContent?.text;
    assert.equal(end.status, 'exited', `${end.reason ?? end.status}: ${diagnostic?.slice(-600)}`);
    assert.equal(end.exitCode, 0);
    assert.match(end.text, /updated source on disk/);
  });

test('POSIX PTY opens an interactive program and forwards text in packaged Electron ABI',
  { skip: process.platform === 'win32' || process.env.GEMRELAY_TEST_PTY !== '1', timeout: 15_000 }, async t => {
    let output = '';
    const child = await launchWorkspaceTask({ exe: '/bin/cat', args: [], cwd: await realpath(tmpdir()), io: 'pty',
      onData: (_, chunk) => { output += chunk; } });
    t.after(async () => { child.stop(); await child.done; });
    child.input('pty-fixture\n');
    await until(() => output.split('pty-fixture').length >= 3);
    child.stop();
    await child.done;
  });
