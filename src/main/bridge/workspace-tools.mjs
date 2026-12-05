import { createHash, randomBytes } from 'node:crypto';
import { lstat, open, opendir, readFile, realpath, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';
import { WorkspaceBatchConflict, workspaceBatch } from './workspace-batch.mjs';
import { inspectGitDiff, inspectGitStatus } from './workspace-git.mjs';

const maxBytes = 128 * 1024;
const searchBudget = { entries: 2500, files: 256, bytes: 8 * 1024 * 1024, depth: 32 };
const idSchema = z.string().regex(/^p-[a-f0-9]{12}$/);
const pathSchema = z.string().min(1).max(1024);
const lineNumber = z.number().int().min(1).max(maxBytes);
const revisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
const patchEdit = z.strictObject({ startLine: lineNumber, endLine: lineNumber,
  lines: z.array(z.string().max(maxBytes).regex(/^[^\r\n\0]*$/)).max(200) });
const lineEdits = z.array(patchEdit).min(1).max(16);
const fileContent = z.string().max(maxBytes);
const batchChange = z.strictObject({ op: z.enum(['edit', 'create', 'delete', 'move']), path: pathSchema,
  revision: revisionSchema.optional().describe('Required for edit, delete and move; from workspace_read.'),
  edits: lineEdits.optional().describe('Required for edit only: non-overlapping 1-based inclusive ranges.'),
  content: fileContent.optional().describe('Required for create only: the new file text.'),
  to: pathSchema.optional().describe('Required for move only: the unused project-relative destination.') });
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

const allowedPath = name => {
  const parts = name.split('/');
  return name.length <= 1024 && parts.length <= 40 && parts.every(validSegment);
};
const visibleFile = name => allowedPath(name) && textFile(path.posix.basename(name));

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

async function readText(target, expected, includeBytes = false) {
  const handle = await open(target, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) halt('This is not an eligible text file (128 KiB maximum).');
    if (expected && (expected.dev !== info.dev || expected.ino !== info.ino || expected.size !== info.size ||
        expected.mtimeMs !== info.mtimeMs || expected.ctimeMs !== info.ctimeMs)) halt('File changed during read. Retry.');
    const result = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < result.length) {
      const { bytesRead } = await handle.read(result, length, result.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const checked = await handle.stat();
    if (length !== info.size || checked.mtimeMs !== info.mtimeMs || checked.ctimeMs !== info.ctimeMs)
      halt('File changed during read. Retry.');
    const bytes = result.subarray(0, length);
    if (bytes.includes(0)) halt('Binary files are excluded.');
    let text;
    try { text = decoder.decode(bytes); } catch { halt('Only UTF-8 text files are supported.'); }
    return { content: text, revision: sha(bytes), ...(includeBytes && { bytes }) };
  } finally { await handle.close(); }
}

function splitText(content) {
  const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
  const lines = [...content.slice(bom.length).matchAll(/([^\r\n]*)(\r\n|\r|\n)|([^\r\n]+)$/g)].map(match =>
    ({ text: match[1] ?? match[3], eol: match[2] ?? '' }));
  return { bom, lines };
}
const joinLines = lines => lines.map(({ text, eol }) => text + eol).join('');

function applyLineEdits(content, edits) {
  const { bom, lines } = splitText(content);
  const patched = [], changes = [], defaultEol = lines.find(line => line.eol)?.eol || '\n';
  let from = 0;
  for (const { startLine, endLine, lines: replacement } of [...edits].sort((a, b) => a.startLine - b.startLine)) {
    if (startLine <= from || endLine < startLine || endLine > lines.length) halt('Line ranges must exist and must not overlap.');
    patched.push(joinLines(lines.slice(from, startLine - 1)));
    const old = lines.slice(startLine - 1, endLine);
    const eol = old.find(line => line.eol)?.eol || defaultEol;
    if (replacement.length) patched.push(replacement.join(eol) + old.at(-1).eol);
    const excerpt = values => values.slice(0, 4).map(line => line.length > 200 ? line.slice(0, 200) + '…' : line);
    changes.push({ startLine, endLine, removedLines: old.length, addedLines: replacement.length,
      before: excerpt(old.slice(0, 4).map(line => line.text)), after: excerpt(replacement),
      previewTruncated: old.length > 4 || replacement.length > 4 ||
        old.some(line => line.text.length > 200) || replacement.some(line => line.length > 200) });
    from = endLine;
  }
  return { content: bom + patched.join('') + joinLines(lines.slice(from)), changes };
}

async function batchSnapshot(root, name) {
  const parts = segments(name);
  if (!parts.length || !textFile(parts.at(-1))) halt('Use a project-relative path to a supported text file.');
  const { info: parent } = await resolveProjectPath(root, parts.slice(0, -1));
  if (!parent.isDirectory() || parent.isSymbolicLink()) halt('Expected an existing directory.');
  const { target, info } = await resolveProjectPath(root, parts, true);
  if (info && (!info.isFile() || (info.mode & 0o7000))) halt('Expected a regular text file with standard permissions.');
  return { target, parent, file: info ? { info, ...await readText(target, info, true) } : null };
}

async function prepareChange(root, { op, path: name, to, revision, edits, content }) {
  if ((to !== undefined) !== (op === 'move') || (edits !== undefined) !== (op === 'edit') ||
      (revision !== undefined) !== (op !== 'create') || (content !== undefined) !== (op === 'create'))
    halt('Use revision and edits for edit, content for create, revision for delete, and revision and to for move.');
  const before = await batchSnapshot(root, name);
  const original = before.file;
  if (op === 'create' ? !!original : !original || original.revision !== revision)
    halt('A destination already exists or a source revision changed. Read current files before previewing.');
  const makeStep = (file, snapshot, after) => ({ path: file, before: snapshot, after });
  const excerpt = value => {
    const sample = value.slice(0, 600).split(/\r\n|\n|\r/, 5);
    return { lines: sample.slice(0, 4), previewTruncated: value.length > 600 || sample.length > 4 };
  };
  const summary = { op, path: name, changed: true, revision: original?.revision ?? null };
  if (op === 'move') {
    const destination = await batchSnapshot(root, to);
    if (destination.file) halt('The move destination already exists.');
    const steps = [makeStep(to, destination, { bytes: original.bytes, revision, mode: original.info.mode & 0o777 }),
      makeStep(name, before, null)];
    return { steps, checks: steps, summary: { ...summary, to, resultingRevision: revision } };
  }
  if (op === 'delete') {
    const steps = [makeStep(name, before, null)];
    return { steps, checks: steps, summary: { ...summary, resultingRevision: null, removed: excerpt(original.content) } };
  }
  if (op === 'edit') {
    const patch = applyLineEdits(original.content, edits);
    content = patch.content;
    summary.edits = patch.changes.slice(0, 6);
    summary.previewTruncated = patch.changes.length > 6 || summary.edits.some(edit => edit.previewTruncated);
  } else summary.added = excerpt(content);
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > maxBytes || bytes.includes(0) || decoder.decode(bytes) !== content) halt('Use UTF-8 text up to 128 KiB.');
  const resultingRevision = sha(bytes);
  const checks = [makeStep(name, before, { bytes, revision: resultingRevision, mode: original ? original.info.mode & 0o777 : 0o600 })];
  const changed = !original || original.revision !== resultingRevision;
  return { checks, steps: changed ? checks : [], summary: { ...summary, changed, resultingRevision } };
}

async function walkWorkspaceFiles(root, directory, visit) {
  const base = segments(directory);
  const start = await resolveProjectPath(root, base);
  if (!start.info.isDirectory()) halt('Expected a directory.');
  let entries = 0, skipped = 0, truncated = false;
  async function walk(target, parts) {
    const dir = await opendir(target);
    for await (const item of dir) {
      if (++entries > searchBudget.entries) return true;
      if (!validSegment(item.name) || item.isSymbolicLink() ||
          (!item.isDirectory() && (!item.isFile() || !textFile(item.name)))) continue;
      const next = [...parts, item.name];
      if (next.join('/').length > 1024) { skipped++; continue; }
      if (next.length > searchBudget.depth) { truncated = true; continue; }
      let resolved;
      try { resolved = await resolveProjectPath(root, next); }
      catch { skipped++; continue; }
      if (resolved.info.isDirectory()) {
        try { if (await walk(resolved.target, next)) return true; }
        catch (error) {
          if (!['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'].includes(error.code)) throw error;
          skipped++;
        }
        continue;
      }
      if (await visit(resolved, next, base.length)) return true;
    }
    return false;
  }
  const stopped = await walk(start.target, base);
  return { skipped, truncated: stopped || truncated };
}

async function searchWorkspace(root, { directory, query, caseSensitive, limit }) {
  const literal = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'u' : 'iu');
  const matches = [];
  let scannedFiles = 0, bytes = 0, skipped = 0;
  const walked = await walkWorkspaceFiles(root, directory, async (resolved, next) => {
    const { size } = resolved.info;
    if (size > maxBytes) { skipped++; return false; }
    if (scannedFiles >= searchBudget.files || bytes + size > searchBudget.bytes) return true;
    scannedFiles++;
    bytes += size;
    let content;
    try { ({ content } = await readText(resolved.target, resolved.info)); }
    catch { skipped++; return false; }
    const { lines } = splitText(content);
    for (let index = 0; index < lines.length; index++) {
      const text = lines[index].text;
      const hit = literal.exec(text);
      if (!hit) continue;
      if (matches.length === limit) return true;
      const from = Math.max(0, hit.index - 70);
      matches.push({ path: next.join('/'), line: index + 1, column: hit.index + 1,
        snippet: (from ? '…' : '') + text.slice(from, from + 240) + (text.length > from + 240 ? '…' : '') });
    }
    return false;
  });
  return { directory, matches, scannedFiles, skipped: walked.skipped + skipped, truncated: walked.truncated };
}

async function listWorkspaceFiles(root, directory, pattern, limit) {
  const parts = pattern.split('/');
  if (parts.length > 20 || parts.some(part => !part || part === '.' || part === '..' ||
      /[\x00-\x1f\x7f\\:<>"|{}!+@()[\]]/.test(part) ||
      (part.includes('**') && part !== '**'))) halt('Use a relative glob with only *, ? and ** wildcards.');
  const files = [];
  const { truncated } = await walkWorkspaceFiles(root, directory, async (_resolved, next, directoryDepth) => {
    const candidate = parts.length === 1 ? next.at(-1) : next.slice(directoryDepth).join('/');
    if (!path.posix.matchesGlob(candidate, pattern)) return false;
    if (files.length === limit) return true;
    files.push(next.join('/'));
    return false;
  });
  return { directory, files: files.sort(), truncated };
}

export const workspaceToolNames = ['workspace_projects', 'workspace_list', 'workspace_read', 'workspace_write',
  'workspace_search', 'workspace_patch', 'workspace_files', 'workspace_git_status', 'workspace_git_diff',
  'workspace_preview_changes', 'workspace_apply_changes'];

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

export function workspaceWriteQueue() {
  let writes = Promise.resolve();
  let waiting = 0;
  return {
    run(fn) {
      if (waiting >= 24) return Promise.reject(new WorkspaceError('Too many queued project writes. Retry shortly.'));
      waiting++;
      const pending = writes.then(fn).finally(() => waiting--);
      writes = pending.catch(() => undefined);
      return pending;
    },
    get pending() { return waiting > 0; },
    drain: () => writes,
  };
}

export function workspaceTools(registryFile, onCall, backend, { recoveryDir = registryFile && path.join(path.dirname(registryFile), '.gemrelay-patch-recovery'),
  signal, verifyToken, now, beforeStep, writeQueue = workspaceWriteQueue() } = {}) {
  let searching = false;
  let inspectingGit = false;
  async function gitInspection(operation) {
    if (inspectingGit) halt('Another Git inspection is in progress. Retry shortly.');
    inspectingGit = true;
    try { return await operation(); }
    finally { inspectingGit = false; }
  }
  const serializeWrite = fn => writeQueue.run(() => {
    if (signal?.aborted) halt('The workspace connection has stopped.');
    return fn();
  });
  async function get(id, write = false) {
    const match = (await registry(registryFile)).find(p => p.id === id);
    if (!match) halt('Project not available. Use workspace_projects to get active IDs.');
    if (write && match.access !== 'write') halt('This project is read-only. Set read/write in the local panel first.');
    return { project: match, root: await projectRoot(match) };
  }
  const asError = (error, fallback) => ({ isError: true, content: [{ type: 'text',
    text: error instanceof WorkspaceError || error instanceof WorkspaceBatchConflict ? error.message
      : error.code === 'ENOENT' ? 'Project file or directory not found.' : fallback }] });
  const safe = fn => async args => {
    try { return message(await fn(args)); }
    catch (error) {
      return asError(error, 'Project operation failed; verify the local directory and permissions.');
    }
  };
  const batch = workspaceBatch({ get, inspect: batchSnapshot, prepare: prepareChange,
    recoveryDir: recoveryDir && path.resolve(recoveryDir), signal, now, beforeStep });
  const batchCall = fn => (args, extra) => writeQueue.run(async () => {
    const auth = extra?.authInfo;
    const owner = auth?.extra?.workspaceGrant;
    const authorize = async () => {
      if (!owner || !verifyToken || (await verifyToken(auth.token)).extra?.workspaceGrant !== owner)
        halt('An active OAuth authorization is required.');
    };
    await authorize();
    const result = await fn(args, owner, authorize);
    return { ...message(result), ...(!['preview', 'applied'].includes(result.status) && { isError: true }) };
  }).catch(error => asError(error, 'Could not preview or apply project changes. Check project paths and permissions.'));
  return {
    serializeWrite,
    register(mcp) {
      const register = (name, options, run) => mcp.registerTool(name, options, async (args, extra) => {
        const started = performance.now();
        const result = await run(args, extra);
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
      register('workspace_search', {
        title: 'Search shared project text',
        description: 'Locate literal text in allowed UTF-8 project files and return relative paths, line numbers and snippets. Narrow the relative directory if results are truncated. Regular expressions are not interpreted.',
        inputSchema: z.strictObject({ projectId: idSchema, directory: pathSchema.default('.'),
          query: z.string().min(1).max(120).regex(/^[^\r\n\0]+$/), caseSensitive: z.boolean().default(false),
          limit: z.number().int().min(1).max(100).default(25) }), annotations: readonly,
      }, safe(async args => {
        if (searching) halt('A project search is already running. Retry shortly.');
        searching = true;
        try {
          const { root } = await get(args.projectId);
          return { projectId: args.projectId, ...await searchWorkspace(root, args) };
        } finally { searching = false; }
      }));
      register('workspace_files', {
        title: 'Find project files by name',
        description: 'List eligible text paths recursively by a relative glob with *, ? or **. Search in a narrower directory if truncated. Does not read file contents.',
        inputSchema: z.strictObject({ projectId: idSchema, directory: pathSchema.default('.'),
          pattern: z.string().min(1).max(120).default('**/*'), limit: z.number().int().min(1).max(200).default(75) }),
        annotations: readonly,
      }, safe(async ({ projectId, directory, pattern, limit }) => {
        const { root } = await get(projectId);
        return { projectId, ...await listWorkspaceFiles(root, directory, pattern, limit) };
      }));
      register('workspace_git_status', {
        title: 'Inspect project Git status',
        description: 'List staged and working-tree changes, including untracked text files, in a shared project with its own local .git directory. Does not modify Git, start commands or contact remotes.',
        inputSchema: z.strictObject({ projectId: idSchema, limit: z.number().int().min(1).max(200).default(75) }),
        annotations: readonly,
      }, safe(({ projectId, limit }) => gitInspection(async () => {
        const { root } = await get(projectId);
        return { projectId, ...await inspectGitStatus(root, allowedPath, visibleFile, limit) };
      })));
      register('workspace_git_diff', {
        title: 'Inspect saved file changes against Git HEAD',
        description: 'Show a bounded read-only diff for one project-relative text file against the last checked-out commit, including staged and unstaged edits together. Does not modify Git or the file.',
        inputSchema: z.strictObject({ projectId: idSchema, path: pathSchema,
          context: z.number().int().min(0).max(10).default(3) }), annotations: readonly,
      }, safe(({ projectId, path: name, context }) => gitInspection(async () => {
        const { root } = await get(projectId);
        const parts = segments(name);
        if (!visibleFile(name)) halt('Use a project-relative path to a supported text file.');
        const location = await resolveProjectPath(root, parts).catch(error => { if (error.code !== 'ENOENT') throw error; });
        const work = location ? (await readText(location.target, location.info)).content.replace(/^\uFEFF/, '') : null;
        return { projectId, path: name, ...await inspectGitDiff(root, allowedPath, name, work, context) };
      })));
      register('workspace_read', {
        description: 'Read a UTF-8 project file up to 128 KiB. Optionally supply startLine and lineCount to read part of the file. The revision always identifies the full file.',
        inputSchema: z.strictObject({ projectId: idSchema, path: pathSchema, startLine: lineNumber.optional(),
          lineCount: z.number().int().min(1).max(300).optional() }), annotations: readonly,
      }, safe(async ({ projectId, path: name, startLine, lineCount }) => {
        const verified = await projectText(projectId, name);
        if (startLine === undefined && lineCount === undefined) return { projectId, path: name, ...verified };
        const { lines } = splitText(verified.content);
        const first = startLine ?? 1;
        if (first > Math.max(1, lines.length)) halt('Requested start line is outside the file.');
        const last = Math.min(lines.length, first + (lineCount ?? 100) - 1);
        return { projectId, path: name, content: joinLines(lines.slice(first - 1, last)), revision: verified.revision,
          startLine: first, endLine: last || null, totalLines: lines.length, nextLine: last < lines.length ? last + 1 : null };
      }));
      register('workspace_write', {
        description: 'Create or replace a UTF-8 text file in a read/write project. Use the exact revision from workspace_read, or null for a new file. Parent directories must exist.',
        inputSchema: z.strictObject({ projectId: idSchema, path: pathSchema, content: fileContent,
          revision: revisionSchema.nullable() }),
        annotations: { ...readonly, readOnlyHint: false, destructiveHint: true },
      }, safe(args => serializeWrite(() => edit(args))));
      register('workspace_patch', {
        title: 'Preview or apply line edits in a shared project',
        description: 'Replace non-overlapping 1-based inclusive line ranges in one existing UTF-8 file. Use the full-file revision from workspace_read. An empty lines array deletes the selected lines. Dry run is the default; set dryRun to false only when ready to write.',
        inputSchema: z.strictObject({ projectId: idSchema, path: pathSchema, revision: revisionSchema,
          edits: lineEdits, dryRun: z.boolean().default(true) }),
        annotations: { ...readonly, readOnlyHint: false, destructiveHint: true },
      }, safe(args => args.dryRun ? patch(args) : serializeWrite(() => patch(args))));
      register('workspace_preview_changes', {
        title: 'Preview a batch of project file changes',
        description: 'Default for multi-file changes. Preview 1–10 edits, creations, deletions or moves in one read/write project without saving. Use revisions from workspace_read and existing parent directories. Show the preview, indicate truncated excerpts, and ask the user to confirm before calling workspace_apply_changes.',
        inputSchema: z.strictObject({ projectId: idSchema, changes: z.array(batchChange).min(1).max(10) }), annotations: readonly,
      }, batchCall(({ projectId, changes }, owner, authorize) => batch.preview(projectId, changes, owner, authorize)));
      register('workspace_apply_changes', {
        title: 'Apply a confirmed batch of project file changes',
        description: 'Call only after the user explicitly confirmed this exact workspace_preview_changes result. Applies that preview only after rechecking revisions and permissions. If expired or conflicting, preview again and ask again. If recovery_required, stop and report the recovery ID. Do not substitute individual writes or FastCtx to skip this workflow.',
        inputSchema: z.strictObject({ projectId: idSchema, previewId: z.string().regex(/^[a-f0-9]{32}$/) }),
        annotations: { ...readonly, readOnlyHint: false, destructiveHint: true },
      }, batchCall(({ projectId, previewId }, owner, authorize) => batch.apply(projectId, previewId, owner, authorize)));
    },
  };

  async function projectText(projectId, name, forWrite = false) {
    const { root } = await get(projectId, forWrite);
    const parts = segments(name);
    if (!parts.length || !textFile(parts.at(-1))) halt('Only supported text files may be read.');
    const { target, info } = await resolveProjectPath(root, parts);
    const verified = await readText(target, info);
    if (!backend) return verified;
    const bytes = await backend.read(target, Buffer.byteLength(verified.content));
    if (sha(bytes) !== verified.revision) halt('File changed during FastCtx read. Retry.');
    return { content: decoder.decode(bytes), revision: verified.revision };
  }

  async function patch({ projectId, path: name, revision, edits, dryRun }) {
    const current = await projectText(projectId, name, true);
    if (current.revision !== revision) halt('File revision changed. Read it again before writing.');
    const { content, changes } = applyLineEdits(current.content, edits);
    if (Buffer.byteLength(content) > maxBytes) halt('Patched file exceeds 128 KiB.');
    const preview = { projectId, path: name, dryRun, changes };
    if (dryRun) return { ...preview, revision, wouldChange: content !== current.content };
    if (content === current.content) return { ...preview, revision, changed: false };
    return { ...preview, ...await edit({ projectId, path: name, content, revision }), changed: true };
  }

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
      if (signal?.aborted) halt('The workspace connection has stopped.');
      if (revision === null) {
        // A hard-link create is atomic and fails if an outside editor just created the target.
        const { link } = await import('node:fs/promises');
        await link(tmp, target);
      } else await rename(tmp, target);
    } finally { await unlink(tmp).catch(() => {}); }
    return { projectId, path: name, revision: sha(bytes), reference: 'AGY-' + randomBytes(6).toString('hex').toUpperCase() };
  }
}
