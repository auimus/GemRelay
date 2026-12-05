import { randomBytes } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { authorizeWorkspaceDirectory, authorizeWorkspaceFile } from './workspace-tools.mjs';
import { launchWorkspaceTask, supportsWorkspacePty } from './task-process.mjs';

const projectKey = z.string().regex(/^p-[a-f0-9]{12}$/);
const key = z.string().regex(/^[a-f0-9]{32}$/);
const fresh = () => randomBytes(16).toString('hex');
const filePath = z.string().min(1).max(2048).regex(/^[^\0\r\n]+$/);
const profileInput = z.strictObject({ projectId: projectKey, name: z.string().trim().min(1).max(80),
  kind: z.enum(['build', 'test', 'program']), exe: filePath, npm: filePath.optional(), cwd: filePath.default('.'),
  args: z.array(z.string().max(512).regex(/^[^\0\r\n]*$/)).max(24).default([]),
  io: z.enum(['none', 'pipe', 'pty']).default('none'), recurring: z.boolean().default(false),
  autoApprove: z.boolean().default(false), timeout: z.number().int().min(5).max(600).default(300) });
const fingerprint = z.string().max(1000);
const profileSchema = profileInput.extend({ id: key, signature: fingerprint });
const storeSchema = z.strictObject({ enabled: z.array(projectKey).max(100), profiles: z.array(profileSchema).max(100) });
const windows = process.platform === 'win32';
const active = new Set(['awaiting_approval', 'starting', 'running', 'stopping']);
const keep = 10 * 60 * 1000;
const outputCap = 256 * 1024;
const shellName = /^(?:cmd|command|powershell(?:_ise)?|pwsh|bash|zsh|fish|sh|dash|ksh|csh|tcsh|wsl|busybox|env|sudo|doas|mshta|wscript|cscript|rundll32|regsvr32|ssh|telnet)(?:\.exe)?$/i;
const scriptInput = /^(?:node(?:js)?|deno|bun|python(?:\d+(?:\.\d+)*)?|ruby|perl|php|lua|js|osascript)(?:\.exe)?$/i;
class TaskError extends Error {}
const fail = detail => { throw new TaskError(detail); };

async function regular(value, executable = false) {
  if (!path.isAbsolute(value) || (windows && !/^[a-z]:\\/i.test(path.normalize(value)))) fail('请选择绝对路径下的本机程序。');
  const canonical = await realpath(value);
  const info = await lstat(canonical);
  if (!info.isFile() || (executable && windows && path.extname(canonical).toLowerCase() !== '.exe') ||
      (executable && !windows && !(info.mode & 0o111))) fail('请选择实际的本机可执行程序。');
  return { canonical, signature: `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}` };
}

async function prepared(registry, profile) {
  const directory = await authorizeWorkspaceDirectory(registry, profile.projectId, profile.cwd);
  const executable = await regular(profile.exe, true);
  const name = path.basename(executable.canonical);
  if (shellName.test(name) || shellName.test(path.basename(profile.exe))) fail('任务登记只接受开发程序，不开放通用命令解释器。');
  let args = profile.args, signature = `${directory.identity}|${executable.signature}`;
  if (profile.kind !== 'program') {
    if (!/^node(?:\.exe)?$/i.test(name) || !profile.npm || !/^npm-cli\.js$/i.test(path.basename(profile.npm)) ||
        profile.io !== 'none' || args.length) fail('构建和测试预设需要 Node、npm-cli.js，且使用固定参数。');
    const npm = await regular(profile.npm);
    if (path.basename(npm.canonical).toLowerCase() !== 'npm-cli.js') fail('请选择 npm-cli.js。');
    const manifest = await lstat(path.join(directory.cwd, 'package.json'));
    if (!manifest.isFile() || manifest.isSymbolicLink() || manifest.nlink !== 1 || manifest.size > 128 * 1024)
      fail('构建目录必须有普通的 package.json。');
    signature += `|${npm.signature}|${manifest.ino}:${manifest.size}:${manifest.mtimeMs}:${manifest.ctimeMs}`;
    args = [npm.canonical, 'run', profile.kind];
  } else {
    if (profile.npm || profile.autoApprove) fail('自定义任务需要桌面确认。');
    if (scriptInput.test(name)) {
      const script = args[0];
      if (!script || script.startsWith('-') || !/\.(?:js|mjs|cjs|ts|py|rb|pl|php)$/i.test(script))
        fail('解释器只用于已登记的项目脚本，不开放 REPL 或内联指令。');
      const relative = profile.cwd === '.' ? script : profile.cwd + '/' + script;
      const approvedScript = await authorizeWorkspaceFile(registry, profile.projectId, relative);
      const info = await lstat(approvedScript);
      signature += `|${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
      args = [approvedScript, ...args.slice(1)];
    }
  }
  if (profile.io === 'pty' && windows) fail('Windows 只支持管道交互，请选择管道。');
  if (profile.io === 'pty' && !await supportsWorkspacePty()) fail('当前构建未加载 PTY 模块，请选择管道或使用已打包版本。');
  return { exe: executable.canonical, args, cwd: directory.cwd, signature, projectName: directory.name, identity: directory.identity };
}

export function workspaceTaskStore({ file, registry, save }) {
  const temporary = new Map();
  let serial = Promise.resolve();
  const load = async () => {
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 * 1024) fail('任务配置不可读取。');
      return storeSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    } catch (error) { if (error.code === 'ENOENT') return { enabled: [], profiles: [] }; throw error; }
  };
  const change = fn => {
    const next = serial.then(async () => {
      const config = await load();
      const result = await fn(config);
      await save(file, JSON.stringify(storeSchema.parse(config), null, 2) + '\n');
      return result;
    });
    serial = next.catch(() => {});
    return next;
  };
  function prune() { for (const [id, value] of temporary) if (value.expires <= Date.now()) temporary.delete(id); }
  return {
    async list(projectId) {
      projectKey.parse(projectId);
      prune();
      const config = await load();
      return { enabled: config.enabled.includes(projectId), profiles: [...config.profiles, ...temporary.values()].filter(p => p.projectId === projectId) };
    },
    async enable(projectId, value) {
      projectKey.parse(projectId); z.boolean().parse(value);
      if (value) await authorizeWorkspaceDirectory(registry, projectId);
      await change(cfg => { cfg.enabled = cfg.enabled.filter(id => id !== projectId); if (value) cfg.enabled.push(projectId); });
    },
    async add(input) {
      const profile = profileInput.parse(input);
      if ((!profile.recurring || profile.io !== 'none') && profile.autoApprove) fail('自动执行只适用于长期登记的非交互预设。');
      const launch = await prepared(registry, profile);
      const record = { ...profile, id: fresh(), signature: launch.signature };
      if (profile.recurring) return change(config => { config.profiles.push(record); return record; });
      prune();
      if (temporary.size >= 20) fail('临时任务过多，请先移除旧任务。');
      temporary.set(record.id, { ...record, expires: Date.now() + keep });
      return record;
    },
    async remove(projectId, id = undefined) {
      projectKey.parse(projectId);
      if (id !== undefined) key.parse(id);
      for (const [k, profile] of temporary) if (profile.projectId === projectId && (!id || k === id)) temporary.delete(k);
      await change(cfg => {
        if (!id) cfg.enabled = cfg.enabled.filter(key => key !== projectId);
        cfg.profiles = cfg.profiles.filter(profile => profile.projectId !== projectId || (id && profile.id !== id));
      });
    },
    consume(id) { return temporary.delete(id); },
    prepare: profile => prepared(registry, profile),
  };
}

function buffer() {
  let bytes = Buffer.alloc(0), offset = 0;
  return {
    push(chunk) {
      const full = Buffer.concat([bytes, chunk]);
      const removed = Math.max(0, full.length - outputCap);
      bytes = full.subarray(removed); offset += removed;
    },
    page(from, limit) {
      let start = Math.min(bytes.length, Math.max(0, from - offset));
      const continuation = i => i < bytes.length && (bytes[i] & 0xc0) === 0x80;
      while (continuation(start)) start++;
      let end = Math.min(bytes.length, start + limit);
      const boundary = end;
      while (end > start && continuation(end)) end--;
      if (end === start && boundary > start) { end = boundary; while (continuation(end)) end++; }
      return { text: bytes.subarray(start, end).toString('utf8'), nextOffset: offset + end, truncated: from < offset,
        availableFrom: offset, hasMore: end < bytes.length };
    },
  };
}

export function workspaceTaskSession({ store, registry, isAuthorized, signal, onPending, onCall, launch = launchWorkspaceTask, schedule = fn => fn() }) {
  const jobs = new Map();
  let closed = false, checking = false;
  const summary = job => ({ jobId: job.id, projectId: job.profile.projectId, name: job.profile.name, status: job.status,
    exitCode: job.exitCode ?? null, ...(job.reason && { reason: job.reason }) });
  function stop(job, reason = 'cancelled') {
    if (!active.has(job.status)) return;
    if (job.status === 'awaiting_approval') { finish(job, reason); return; }
    job.reason ??= reason;
    job.status = 'stopping';
    job.process?.stop();
  }
  function finish(job, status, exitCode) {
    if (!active.has(job.status)) return;
    clearTimeout(job.timer);
    job.status = status;
    job.exitCode = exitCode;
    job.ended = Date.now();
    job.process = undefined;
    job.done();
    void Promise.resolve().then(() => onCall?.({ tool: 'workspace_task_run', success: status === 'exited' && exitCode === 0,
      durationMs: Math.max(0, Date.now() - (job.started ?? job.created)) })).catch(() => {});
  }
  const owns = (job, owner, projectId) => !!job && job.owner === owner && job.profile.projectId === projectId;
  async function permitted(job) {
    if (closed || !isAuthorized(job.owner)) return false;
    try {
      const location = await authorizeWorkspaceDirectory(registry, job.profile.projectId, job.profile.cwd);
      if (job.identity && job.identity !== location.identity) return false;
      const config = await store.list(job.profile.projectId);
      return config.enabled && (!job.profile.recurring || config.profiles.some(profile => profile.id === job.profile.id));
    } catch { return false; }
  }
  async function begin(job) {
    if (job.status !== 'awaiting_approval') return;
    job.status = 'starting';
    clearTimeout(job.timer);
    try {
      const process = await schedule(async () => {
        if (!await permitted(job)) { finish(job, 'revoked'); return; }
        const target = await store.prepare(job.profile);
        if (target.signature !== job.profile.signature) { finish(job, 'configuration_changed'); return; }
        if (closed || job.reason || !isAuthorized(job.owner)) { finish(job, job.reason || 'revoked'); return; }
        if (!job.profile.recurring && !store.consume(job.profile.id)) { finish(job, 'expired'); return; }
        job.started = Date.now();
        job.identity = target.identity;
        job.timer = setTimeout(() => stop(job, 'timeout'), job.profile.timeout * 1000).unref();
        return launch({ ...target, io: job.profile.io, onData: (stream, chunk) => job[stream].push(chunk) });
      });
      if (!process) return;
      job.process = process;
      if (closed || job.reason) process.stop();
      else job.status = 'running';
      const { exitCode, error, signal } = await process.done;
      finish(job, job.reason || (error || signal ? 'failed' : 'exited'), exitCode);
    } catch { finish(job, job.reason || 'failed'); }
  }
  const watchdog = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      for (const [id, job] of jobs) {
        if (job.ended && Date.now() - job.ended >= keep) jobs.delete(id);
        else if (active.has(job.status) && !await permitted(job)) stop(job, 'revoked');
      }
    } finally { checking = false; }
  }, 1000).unref();
  function close() {
    closed = true;
    clearInterval(watchdog);
    for (const job of jobs.values()) stop(job, 'cancelled');
    return Promise.all([...jobs.values()].map(job => job.finished));
  }
  if (signal?.aborted) void close();
  else signal?.addEventListener('abort', close, { once: true });

  function register(mcp) {
    const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
    const mutate = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
    const tool = (name, description, fields, annotations, run) => mcp.registerTool(name,
      { description, inputSchema: z.strictObject({ projectId: projectKey, ...fields }), annotations }, async (args, extra) => {
        try {
          const owner = extra?.authInfo?.extra?.workspaceGrant;
          if (closed || !owner || !isAuthorized(owner)) fail('Task authorization is unavailable.');
          const data = await run(args, owner);
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
        } catch (error) {
          return { isError: true, content: [{ type: 'text', text: error instanceof TaskError ? error.message : 'The project task is unavailable.' }] };
        }
      });
    tool('workspace_task_list', 'List locally registered project tasks and interactive transport. Does not execute anything.', {}, readOnly,
      async ({ projectId }) => {
        const cfg = await store.list(projectId);
        const canRun = cfg.enabled && await authorizeWorkspaceDirectory(registry, projectId).then(() => true, () => false);
        return { projectId, enabled: canRun, transport: await supportsWorkspacePty() ? 'pipe_or_pty' : 'pipe', tasks: canRun ? cfg.profiles.map(p =>
          ({ taskId: p.id, name: p.name, kind: p.kind, interactive: p.io !== 'none', approvalRequired: !p.autoApprove })) : [] };
      });
    tool('workspace_task_run', 'Run one desktop-registered task by ID; returns a job ID, possibly waiting for desktop approval.',
      { taskId: key }, mutate, async ({ projectId, taskId }, owner) => {
        const cfg = await store.list(projectId);
        if (!cfg.enabled) fail('Enable execution for this read/write project in the desktop panel.');
        const profile = cfg.profiles.find(p => p.id === taskId);
        if (!profile) fail('The task is unavailable. List the locally registered project tasks.');
        const target = await store.prepare(profile);
        if (closed || !isAuthorized(owner)) fail('Task authorization is unavailable.');
        if (target.signature !== profile.signature) fail('The executable, working directory or build manifest changed. Review and register the task again.');
        const busy = [...jobs.values()].filter(job => active.has(job.status));
        if (busy.some(job => job.profile.projectId === projectId) || busy.length >= 4) fail('A project task is already active or the runtime is at capacity.');
        if (jobs.size >= 16) {
          const completed = [...jobs.values()].find(job => !active.has(job.status));
          if (completed) jobs.delete(completed.id);
        }
        const { promise: finished, resolve: done } = Promise.withResolvers();
        const job = { id: fresh(), profile, owner, status: 'awaiting_approval', created: Date.now(), stdout: buffer(), stderr: buffer(), done, finished };
        jobs.set(job.id, job);
        job.timer = setTimeout(() => stop(job, 'expired'), 120_000).unref();
        if (profile.autoApprove) void begin(job);
        else try { onPending?.(); } catch { /* An unavailable notification does not change the approval state. */ }
        return summary(job);
      });
    async function getJob({ projectId, jobId }, owner) {
      const job = jobs.get(jobId);
      if (!owns(job, owner, projectId)) fail('The task session is unavailable.');
      const location = await authorizeWorkspaceDirectory(registry, projectId, job.profile.cwd);
      if (job.identity && job.identity !== location.identity) fail('The project directory has changed.');
      const config = await store.list(projectId);
      if (!config.enabled || closed || !isAuthorized(owner) || (job.profile.recurring && !config.profiles.some(profile => profile.id === job.profile.id)))
        fail('Task authorization is unavailable.');
      return job;
    }
    tool('workspace_task_output', 'Poll task status and read retained stdout or stderr using the returned byte offset.',
      { jobId: key, stream: z.enum(['stdout', 'stderr']).default('stdout'), offset: z.number().int().nonnegative().max(0xffffffff).default(0),
        limit: z.number().int().min(1).max(24 * 1024).default(8 * 1024) }, readOnly, async (args, owner) => {
      const job = await getJob(args, owner);
      return { ...summary(job), stream: args.stream, ...job[args.stream].page(args.offset, args.limit) };
    });
    tool('workspace_task_input', 'Send text or a newline to an approved running interactive task.',
      { jobId: key, text: z.string().min(1).max(256).regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+$/) }, mutate, async (args, owner) => {
      const job = await getJob(args, owner);
      if (job.status !== 'running' || job.profile.io === 'none' || !await permitted(job)) fail('This task is not accepting input.');
      if (job.lastInput && Date.now() - job.lastInput < 100) fail('Input requests are arriving too quickly.');
      job.lastInput = Date.now();
      job.process.input(args.text);
      return summary(job);
    });
    tool('workspace_task_cancel', 'Cancel your task or pending approval and release its process tree.',
      { jobId: key }, mutate, async (args, owner) => {
      const job = await getJob(args, owner);
      stop(job);
      return summary(job);
    });
  }
  return { register, close,
    localJobs: () => [...jobs.values()].map(job => ({ ...summary(job), profile: job.profile,
      stdout: job.stdout.page(0, 8192), stderr: job.stderr.page(0, 4096) })),
    async decision(id, approve) {
      const job = jobs.get(key.parse(id));
      if (typeof approve !== 'boolean' || job?.status !== 'awaiting_approval') fail('审批已失效。');
      if (approve) void begin(job); else stop(job, 'denied');
    },
    cancel: id => { const job = jobs.get(key.parse(id)); if (job) stop(job); },
    revokeProject: id => { for (const job of jobs.values()) if (job.profile.projectId === id) stop(job, 'revoked'); },
  };
}
