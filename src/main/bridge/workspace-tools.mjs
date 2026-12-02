import { createHash, randomBytes } from 'node:crypto';
import { lstat, open, readFile, realpath, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';

const maxBytes = 128 * 1024;
const idSchema = z.string().regex(/^p-[a-f0-9]{12}$/);
const pathSchema = z.string().min(1).max(1024);
const configSchema = z.object({
  version: z.literal(1),
  projects: z.array(z.object({ id: idSchema, name: z.string().min(1).max(100),
    path: z.string().min(1).max(2048), access: z.enum(['read', 'write']) })).max(100)
    .refine(p => new Set(p.map(x => x.id)).size === p.length),
});
const blockedName = /^(?:\.|node_modules$|vendor$|bin$|obj$|dist$|build$|keys?$|credentials?$|secrets?$|desktop\.ini$|thumbs\.db$|antigravity-(?:projects|access-plan|workspace-connection)\.)|(?:^|[._-])(?:secret|secrets|credential|credentials|private|password|token|access|service[._-]?account)(?:[._-]|$)/i;
const reserved = /^(?:con|nul|prn|aux|clock\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const extensions = new Set('md txt js mjs cjs jsx ts mts cts tsx cs java kt kts py rb go rs c h cpp hpp html css scss less json jsonc yaml yml toml xml svg vue svelte sh ps1 sql ini cfg csv tsv csproj props targets xaml'.split(' '));
const textNames = /^(?:license|readme|makefile|dockerfile|justfile|changelog|authors|copying|gemfile)$/i;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const message = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
const readonly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const windows = process.platform === 'win32';
const comparable = value => windows ? value.toLowerCase() : value;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
class WorkspaceError extends Error {}
const halt = text => { throw new WorkspaceError(text); };

function validSegment(part) {
  return part && part.length <= 255 && !/[\x00-\x1f\x7f\\:*?"<>|]/.test(part) &&
    !/[. ]$/.test(part) && !reserved.test(part) && !blockedName.test(part);
}

function segments(custom) {
  if (custom === '.') return [];
  const parts = custom.split('/');
  if (parts.length > 40 || parts.some(p => !validSegment(p))) halt('Use a project-relative path. Hidden, credential and system paths are excluded.');
  return parts;
}

function textFile(name) {
  return textNames.test(name) || extensions.has(path.extname(name).slice(1).toLowerCase());
}

async function registry(file) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 256 * 1024) halt('The project registry is invalid.');
    return configSchema.parse(JSON.parse(await readFile(file, 'utf8'))).projects;
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    halt('The project registry could not be read.');
  }
}

async function projectRoot(project) {
  if (!path.isAbsolute(project.path) || (windows && !/^[a-z]:\\/i.test(project.path))) halt('The project root is not a local directory.');
  const normalized = path.resolve(project.path);
  if ([path.parse(normalized).root, homedir()].some(p => comparable(p) === comparable(normalized)))
    halt('Choose a specific project directory.');
  const canonical = await realpath(normalized);
  if (comparable(canonical) !== comparable(normalized)) halt('The project root resolves through a link.');
  for (let dir = canonical; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const info = await lstat(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) halt('The project root resolves through a link.');
  }
  return canonical;
}

async function resolveProjectPath(root, parts, forNew = false) {
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    let info;
    try { info = await lstat(current); } catch (e) {
      if (e.code === 'ENOENT' && forNew && i === parts.length - 1) return { target: current, info: null };
      throw e;
    }
    const canonical = await realpath(current);
    if (info.isSymbolicLink() || comparable(canonical) !== comparable(current) ||
        (!info.isDirectory() && (!info.isFile() || info.nlink !== 1)))
      halt('Links and special files are excluded.');
    if (i < parts.length - 1 && !info.isDirectory()) halt('An intermediate path is not a directory.');
    if (i === parts.length - 1) return { target: current, info };
  }
  return { target: current, info: await lstat(current) };
}

async function readText(target) {
  const handle = await open(target, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) halt('This is not an eligible text file (128 KiB maximum).');
    const result = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < result.length) {
      const { bytesRead } = await handle.read(result, length, result.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== info.size) halt('File changed during read. Retry.');
    const bytes = result.subarray(0, length);
    if (bytes.includes(0)) halt('Binary files are excluded.');
    let text;
    try { text = decoder.decode(bytes); } catch { halt('Only UTF-8 text files are supported.'); }
    return { content: text, revision: sha(bytes) };
  } finally { await handle.close(); }
}

export const workspaceToolNames = ['workspace_projects', 'workspace_list', 'workspace_read', 'workspace_write'];

export async function authorizeWorkspaceFile(registryFile, projectId, relative, forWrite = false) {
  const project = (await registry(registryFile)).find(item => item.id === projectId);
  if (!project) halt('The project is unavailable. Use workspace_projects to get a project ID.');
  if (forWrite && project.access !== 'write') halt('The project is read-only.');
  const root = await projectRoot(project), parts = segments(relative);
  if (!parts.length || !textFile(parts.at(-1))) halt('Use a project-relative path to a supported text file.');
  const { target } = await resolveProjectPath(root, parts);
  await readText(target); // Verify an eligible UTF-8 file before giving FastCtx a path.
  return target;
}

export function workspaceTools(registryFile, onCall, backend) {
  let writes = Promise.resolve();
  async function get(id, write = false) {
    const match = (await registry(registryFile)).find(p => p.id === id);
    if (!match) halt('Project not available. Use workspace_projects to get active IDs.');
    if (write && match.access !== 'write') halt('This project is read-only. Set read/write in the local panel first.');
    return { project: match, root: await projectRoot(match) };
  }
  const safe = fn => async args => {
    try { return message(await fn(args)); }
    catch (error) {
      return { isError: true, content: [{ type: 'text', text: error instanceof WorkspaceError ? error.message
        : error.code === 'ENOENT' ? 'Project file or directory not found.'
        : 'Project operation failed; verify the local directory and permissions.' }] };
    }
  };
  return {
    register(mcp) {
      const register = (name, options, run) => mcp.registerTool(name, options, async args => {
        const started = performance.now();
        const result = await run(args);
        if (onCall) {
          try { await onCall({ tool: name, success: !result.isError, durationMs: Math.round(performance.now() - started) }); }
          catch { /* Local statistics must not affect workspace operations. */ }
        }
        return result;
      });
      register('workspace_projects', {
        description: 'List locally shared projects with IDs and current permissions. Use a project ID on each file operation.',
        inputSchema: z.strictObject({}), annotations: readonly,
      }, safe(async () => ({ projects: (await registry(registryFile)).map(({ id, name, access }) => ({ id, name, access })) })));
      register('workspace_list', {
        description: 'List one directory within a shared project. Relative paths use forward slashes; "." is the project root.',
        inputSchema: z.strictObject({ projectId: idSchema, directory: pathSchema.default('.'),
          offset: z.number().int().min(0).max(10000).default(0) }), annotations: readonly,
      }, safe(async ({ projectId, directory, offset }) => {
        const { root } = await get(projectId);
        const { target, info } = await resolveProjectPath(root, segments(directory));
        if (!info.isDirectory()) halt('Expected a directory.');
        const all = (await readdir(target, { withFileTypes: true }))
          .filter(x => validSegment(x.name) && (x.isDirectory() || (x.isFile() && textFile(x.name))))
          .sort((a, b) => a.name.localeCompare(b.name));
        const entries = [];
        for (const item of all.slice(offset, offset + 100)) {
          const itemPath = path.join(target, item.name);
          try {
            const details = await lstat(itemPath);
            if (details.isSymbolicLink() || (!details.isDirectory() && (!details.isFile() || details.nlink !== 1))) continue;
            entries.push({ name: item.name, type: details.isDirectory() ? 'directory' : 'file' });
          } catch (e) { if (e.code !== 'ENOENT') throw e; }
        }
        return { projectId, directory, entries, nextOffset: offset + 100 < all.length ? offset + 100 : null };
      }));
      register('workspace_read', {
        description: 'Read a UTF-8 project file up to 128 KiB. The revision is required to replace an existing file.',
        inputSchema: z.strictObject({ projectId: idSchema, path: pathSchema }), annotations: readonly,
      }, safe(async ({ projectId, path: name }) => {
        const { root } = await get(projectId);
        const parts = segments(name);
        if (!parts.length || !textFile(parts.at(-1))) halt('Only supported text files may be read.');
        const { target } = await resolveProjectPath(root, parts);
        const verified = await readText(target);
        if (!backend) return { projectId, path: name, ...verified };
        const bytes = await backend.read(target, Buffer.byteLength(verified.content));
        if (sha(bytes) !== verified.revision) halt('File changed during FastCtx read. Retry.');
        return { projectId, path: name, content: decoder.decode(bytes), revision: verified.revision };
      }));
      register('workspace_write', {
        description: 'Create or replace a UTF-8 text file in a read/write project. Use the exact revision from workspace_read, or null for a new file. Parent directories must exist.',
        inputSchema: z.strictObject({ projectId: idSchema, path: pathSchema, content: z.string().max(maxBytes),
          revision: z.string().regex(/^[a-f0-9]{64}$/).nullable() }),
        annotations: { ...readonly, readOnlyHint: false, destructiveHint: true },
      }, safe(async args => {
        const pending = writes.then(() => edit(args));
        writes = pending.catch(() => undefined);
        return pending;
      }));
    },
  };

  async function edit({ projectId, path: name, content, revision }) {
    const { root } = await get(projectId, true);
    const parts = segments(name);
    if (!parts.length || !textFile(parts.at(-1))) halt('Only supported text files may be written.');
    const bytes = Buffer.from(content, 'utf8');
    if (bytes.length > maxBytes || bytes.includes(0)) halt('Use UTF-8 text up to 128 KiB.');
    const { target, info } = await resolveProjectPath(root, parts, true);
    if ((info ? (await readText(target)).revision : null) !== revision) halt('File revision changed. Read it again before writing.');
    const marker = 'gemrelay-stage-' + randomBytes(12).toString('hex');
    const tmp = path.join(path.dirname(target), '.' + marker + '.txt');
    try {
      const mode = info ? (info.mode & 0o777) : 0o600;
      if (backend) {
        const eol = content.includes('\r\n') ? '\r\n' : '\n';
        await writeFile(tmp, marker + eol + (content.endsWith('\n') ? '' : 'end-' + marker), { flag: 'wx', mode });
        await backend.writeStage(tmp, marker, content);
        if ((await readText(tmp)).revision !== sha(bytes)) halt('FastCtx did not preserve the requested bytes. No workspace file was changed.');
      } else await writeFile(tmp, bytes, { flag: 'wx', mode });
      const currentRoot = (await get(projectId, true)).root;
      if (currentRoot !== root) halt('The project directory changed before saving.');
      const current = await resolveProjectPath(root, parts, true);
      if ((current.info ? (await readText(current.target)).revision : null) !== revision) halt('File revision changed. Read it again before writing.');
      if (revision === null) {
        // A hard-link create is atomic and fails if an outside editor just created the target.
        const { link } = await import('node:fs/promises');
        await link(tmp, target);
      } else await rename(tmp, target);
    } finally { await unlink(tmp).catch(() => {}); }
    return { projectId, path: name, revision: sha(bytes), reference: 'AGY-' + randomBytes(6).toString('hex').toUpperCase() };
  }
}
