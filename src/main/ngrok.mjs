import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { lstat, readFile, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { setTimeout as wait } from 'node:timers/promises';
import { createWorkspaceApp } from './bridge/workspace-http.mjs';

const maxBytes = 96 * 1024 * 1024;
const isWindows = process.platform === 'win32';
const binaryName = isWindows ? 'ngrok.exe' : 'ngrok';

export function ngrokOrigin(input) {
  if (typeof input !== 'string' || input.length > 180) throw Error('请输入 ngrok 免费域名。');
  const value = input.trim().toLowerCase().replace(/\/(?:mcp\/?)?$/, '');
  const origin = value.startsWith('https://') ? value : 'https://' + value;
  if (!/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ngrok-free\.(?:dev|app)$/.test(origin))
    throw Error('请使用 ngrok Dashboard 分配的 .ngrok-free.app 或 .ngrok-free.dev 域名。');
  return origin;
}

export function artifact(platform = process.platform, arch = process.arch) {
  const name = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[platform];
  const cpu = { x64: 'amd64', arm64: 'arm64' }[arch];
  if (!name || !cpu) throw Error('此平台暂未提供内置 ngrok。');
  const ext = name === 'linux' ? 'tgz' : 'zip';
  return { ext, url: 'https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-' + name + '-' + cpu + '.' + ext };
}

// Extract just the single known binary into memory. Archive paths never become filesystem paths.
export function unpackAgent(bytes, ext, name = binaryName) {
  if (ext === 'tgz') {
    const tar = gunzipSync(bytes, { maxOutputLength: maxBytes });
    for (let offset = 0; offset + 512 <= tar.length;) {
      const rawName = tar.subarray(offset, offset + 100).toString().split('\0', 1)[0];
      if (!rawName) break;
      const rawSize = tar.subarray(offset + 124, offset + 136).toString().replace(/\0/g, '').trim();
      if (!/^[0-7]+$/.test(rawSize)) break;
      const size = Number.parseInt(rawSize, 8), type = tar[offset + 156];
      if (!Number.isSafeInteger(size) || size + offset + 512 > tar.length) break;
      if ((rawName === name || rawName === './' + name) && (type === 0 || type === 48) && size > 0)
        return tar.subarray(offset + 512, offset + 512 + size);
      offset += 512 + Math.ceil(size / 512) * 512;
    }
  } else {
    for (let pointer = bytes.length - 22; pointer >= Math.max(0, bytes.length - 65557); pointer--) {
      if (bytes.readUInt32LE(pointer) !== 0x06054b50) continue;
      let at = bytes.readUInt32LE(pointer + 16);
      const count = bytes.readUInt16LE(pointer + 10);
      for (let i = 0; i < count && i < 128 && at + 46 <= bytes.length; i++) {
        if (bytes.readUInt32LE(at) !== 0x02014b50) break;
        const method = bytes.readUInt16LE(at + 10), packed = bytes.readUInt32LE(at + 20), size = bytes.readUInt32LE(at + 24);
        const nameSize = bytes.readUInt16LE(at + 28), extra = bytes.readUInt16LE(at + 30), comment = bytes.readUInt16LE(at + 32);
        const location = bytes.readUInt32LE(at + 42);
        if (bytes.subarray(at + 46, at + 46 + nameSize).toString() === name && size > 0 && size <= maxBytes &&
          location + 30 <= bytes.length && bytes.readUInt32LE(location) === 0x04034b50) {
          const data = location + 30 + bytes.readUInt16LE(location + 26) + bytes.readUInt16LE(location + 28);
          if (data + packed > bytes.length) break;
          const zipped = bytes.subarray(data, data + packed);
          const result = method === 0 ? zipped : method === 8 ? inflateRawSync(zipped, { maxOutputLength: maxBytes }) : null;
          if (result?.length === size) return result;
        }
        at += 46 + nameSize + extra + comment;
      }
      break;
    }
  }
  throw Error('官方 ngrok 下载包格式不符合预期。');
}

export function agentDigest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// A locally recorded digest detects accidental or binary-only cache changes.
// It is not an independent vendor signature or protection against a local attacker
// capable of changing both the binary and the digest.
export async function verifyAgentCache(target) {
  try {
    const info = await lstat(target);
    const digestInfo = await lstat(target + '.sha256');
    if (!info.isFile() || info.size < 4 || info.size > maxBytes ||
        !digestInfo.isFile() || digestInfo.size !== 65) return false;
    const expected = (await readFile(target + '.sha256', 'utf8')).trim();
    return /^[a-f0-9]{64}$/.test(expected) &&
      agentDigest(await readFile(target)) === expected;
  } catch { return false; }
}

export async function getAgent(folder, signal) {
  const target = path.join(folder, binaryName);
  if (await verifyAgentCache(target)) return target;
  const { url, ext } = artifact();
  let response, exe;
  try {
    response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]), redirect: 'error' });
    if (!response.ok || Number(response.headers.get('content-length')) > maxBytes) throw Error();
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      if ((size += chunk.length) > maxBytes) throw Error();
      chunks.push(chunk);
    }
    exe = unpackAgent(Buffer.concat(chunks), ext);
    const magic = exe.readUInt32BE(0);
    if (isWindows ? (magic >>> 16) !== 0x4d5a : process.platform === 'linux' ? magic !== 0x7f454c46 :
      ![0xcffaedfe, 0xcafebabe, 0xfeedfacf].includes(magic)) throw Error();
  } catch { throw Error('下载或验证 ngrok 失败，请检查网络后重试。'); }
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const tmp = target + '.' + randomBytes(8).toString('hex') + '.tmp';
  const digestTmp = tmp + '.sha256';
  try {
    await writeFile(tmp, exe, { flag: 'wx', mode: 0o700 });
    await writeFile(digestTmp, agentDigest(exe) + '\n', { flag: 'wx', mode: 0o600 });
    signal.throwIfAborted();
    await rename(tmp, target);
    await rename(digestTmp, target + '.sha256');
    if (!await verifyAgentCache(target)) throw Error('ngrok 缓存完整性校验失败。');
  } finally {
    await unlink(tmp).catch(() => {});
    await unlink(digestTmp).catch(() => {});
  }
  return target;
}

const errorText = code => code === 'ERR_NGROK_105' || code === 'ERR_NGROK_4018'
  ? 'ngrok 认证未通过，请核对账户和 Authtoken。'
  : code ? 'ngrok 返回 ' + code + '，请检查免费域名、账户和是否已有同名隧道。'
  : '隧道未连通，请核对 Authtoken、域名和网络后重试。';

export function tunnelController({ folder, registry, change, vault, onToolCall, createExtensions, getBinary = getAgent, spawnAgent = spawn, probe = fetch }) {
  let active, state = { phase: 'offline', message: '桥接已停止' };
  const update = next => { state = next; change(next); };
  function close(run) {
    if (!run || active !== run) return;
    active = undefined;
    run.abort.abort();
    run.child?.kill();
    run.server?.close();
    run.server?.closeAllConnections();
    void run.extensions?.close().catch(() => {});
  }
  const getManualClient = () => {
    if (state.phase !== 'online' || !active?.manualClient) throw Error('请先启动连接。');
    return active.manualClient;
  };
  function activeDiagnostics() {
    if (state.phase !== 'online' || !active) throw Error('请先启动连接。');
    return active;
  }
  return {
    snapshot: () => state,
    manualClientStatus: () => state.phase === 'online' ? active?.manualClient?.status() : undefined,
    setupManualClient: redirect => getManualClient().setup(redirect),
    manualCredential: field => getManualClient().credential(field),
    diagnosticStatus: () => state.phase === 'online' && !!active?.diagnostics,
    startDiagnostics() { activeDiagnostics().diagnostics = []; },
    diagnosticText() {
      const events = activeDiagnostics().diagnostics;
      if (!events) throw Error('请先开始关联诊断。');
      return ['GemRelay 关联诊断（仅请求阶段和结果）',
        ...(events.length ? events.map(({ stage, method, status, reason }) =>
          `${stage} · ${method} · ${status || '连接提前关闭'}${reason ? ' · ' + reason : ''}`) : ['尚未收到关联请求。'])].join('\n');
    },
    async start(origin, token) {
      if (active) throw Error('已有连接任务。');
      if (!token) throw Error('请先保存 ngrok Authtoken。');
      const endpoint = ngrokOrigin(origin);
      const run = { abort: new AbortController() };
      active = run;
      try {
        update({ phase: 'starting', message: '检查或下载 ngrok' });
        const agent = await getBinary(path.join(folder, 'ngrok'), run.abort.signal);
        run.abort.signal.throwIfAborted();
        const marker = randomBytes(16).toString('hex');
        const storage = vault ? await vault(endpoint) : undefined;
        run.extensions = createExtensions ? await createExtensions() : undefined;
        if (run.abort.signal.aborted) await run.extensions?.close();
        run.abort.signal.throwIfAborted();
        const app = createWorkspaceApp({ origin: endpoint, registry, health: marker, storage, onToolCall, extensions: run.extensions,
          onManualClient: controls => { run.manualClient = controls; },
          traceOAuth: event => {
            if (!run.diagnostics) return;
            if (run.diagnostics.length === 24) run.diagnostics.shift();
            run.diagnostics.push(event);
          } });
        const server = createServer({ requestTimeout: 25000, headersTimeout: 8000, maxHeaderSize: 16384 }, app);
        run.server = server;
        server.listen(0, '127.0.0.1');
        await once(server, 'listening', { signal: run.abort.signal });
        const config = path.join(folder, 'ngrok-agent.yml');
        await writeFile(config, 'version: "3"\nagent:\n  web_addr: false\n  update_check: false\n', { mode: 0o600 });
        run.abort.signal.throwIfAborted();
        update({ phase: 'starting', message: '正在连接 ngrok 边缘节点' });
        const childEnv = { ...process.env };
        for (const name of Object.keys(childEnv)) if (/^NGROK_/i.test(name)) delete childEnv[name];
        const child = spawnAgent(agent, ['http', 'http://127.0.0.1:' + server.address().port, '--url', endpoint,
          '--config', config, '--inspect=false', '--log=stdout', '--log-format=json'],
        { env: { ...childEnv, NGROK_AUTHTOKEN: token }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        run.child = child;
        let code;
        const collect = b => { code = b.toString().match(/ERR_NGROK_\d{2,6}/)?.[0] ?? code; };
        child.stdout.on('data', collect);
        child.stderr.on('data', collect);
        const died = () => {
          if (active === run) { close(run); update({ phase: 'error', message: errorText(code) }); }
        };
        child.once('error', died);
        child.once('close', died);
        const until = Date.now() + 30000;
        while (Date.now() < until && active === run) {
          try {
            const res = await probe(endpoint + '/healthz', { redirect: 'error',
              signal: AbortSignal.any([run.abort.signal, AbortSignal.timeout(3500)]) });
            if (res.ok && (await res.json()).instance === marker) {
              if (active === run) update({ phase: 'online', message: '公网入口已通过验证', url: endpoint + '/mcp' });
              return state;
            }
          } catch { /* registration or DNS propagation still in progress */ }
          await wait(700, undefined, { signal: run.abort.signal });
        }
        throw Error(errorText(code));
      } catch (e) {
        if (active === run) { close(run); update({ phase: 'error', message: e.message }); }
        return state;
      }
    },
    stop() { close(active); update({ phase: 'offline', message: '桥接已停止' }); return state; },
  };
}
