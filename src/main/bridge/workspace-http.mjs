import { readFileSync } from 'node:fs';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { workspaceTools } from './workspace-tools.mjs';
import { workspaceOAuth } from './workspace-oauth.mjs';
import { workspaceTaskSession } from './workspace-tasks.mjs';
import { registerUpstream } from './upstream.mjs';
import { fastctxWorkspace } from './fastctx-workspace.mjs';
import { iconPath } from '../icons.mjs';

const iconRoute = '/gemrelay-icon.png';
const relayIcon = readFileSync(iconPath('gemrelay.png'));
const workspaceInstructions = 'GemRelay provides scoped access to shared projects on this computer, including directory listing, recursive file discovery, text search, line-range reads, single-file patches, previewable batch edits, and read-only Git review. Workspace operations use a registered project ID and enforce its current read/write permissions. For multi-file changes, always first call workspace_preview_changes, show the planned changes, then wait for explicit user confirmation before calling workspace_apply_changes with that preview ID. Do not use separate writes or FastCtx to skip the preview and confirmation.';
const extensionInstructions = ' It also supports discovery and invocation of supported Antigravity tools, including DBX database connections and queries when configured, and reading local Skill instructions. Previously discovered tool names and schemas can be reused within the conversation; GemRelay validates available tools and upstream permissions still apply.';
const metadataRoot = '/.well-known/oauth-protected-resource';
const traceStages = new Map([
  ['/mcp', 'MCP'], [metadataRoot, '资源发现（根路径）'], [metadataRoot + '/mcp', '资源发现（MCP 路径）'],
  ['/.well-known/oauth-authorization-server', '授权服务发现'], ['/register', '客户端注册'],
  ['/authorize', '请求授权码'], ['/token', '交换令牌'],
]);
const traceMethods = new Set(['GET', 'HEAD', 'POST', 'OPTIONS', 'DELETE']);
const authorizationReasons = new Map([
  ['Unexpected resource', 'MCP 资源地址不匹配'],
  ['OAuth state is too long', 'OAuth state 超长'],
  ['Invalid PKCE challenge', 'PKCE 校验参数无效'],
  ['Use the client ID and secret generated in GemRelay', '客户端未在 GemRelay 本机登记'],
  ['Too many pending authorization codes', '待兑换授权码过多'],
]);
function authorizationFailure(res) {
  try {
    const params = new URL(res.get('Location')).searchParams;
    const description = params.get('error_description');
    if (authorizationReasons.has(description)) return authorizationReasons.get(description);
    if (params.get('error') === 'server_error') return '授权服务内部错误';
    if (description?.startsWith('[')) {
      const issues = JSON.parse(description);
      if (issues.some(issue => ['code_challenge', 'code_challenge_method'].includes(issue.path?.[0])))
        return '缺少或未使用 S256 PKCE';
    }
  } catch { /* Only emit fixed labels, never the redirected URL or its contents. */ }
  return 'OAuth 请求被拒绝';
}

export function createWorkspaceApp({ origin, registry, health, storage, onManualClient, traceOAuth, onToolCall, extensions,
  recoveryDir, signal, writeQueue, encodeImage, tasks, onTaskSession, onTaskPending, launchTask }) {
  const base = new URL(origin);
  if (base.protocol !== 'https:' ||
     base.pathname !== '/' || base.search || base.hash || base.username || base.password) throw Error('Invalid HTTPS origin');
  const app = express();
  app.disable('x-powered-by');
  const { provider, resource, manualClient, hasWorkspaceGrant } = workspaceOAuth({ origin: base, storage });
  onManualClient?.(manualClient);
  const metadata = new URL(getOAuthProtectedResourceMetadataUrl(resource));
  const opts = { rateLimit: { validate: { xForwardedForHeader: false, forwardedHeader: false } } };
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    const stage = traceStages.get(req.path), method = req.method;
    if (traceOAuth && stage && traceMethods.has(method)) {
      const authorization = req.path === '/authorize';
      res.once('finish', () => {
        const status = res.statusCode;
        traceOAuth(authorization && status === 302
          ? { stage, method, status, reason: authorizationFailure(res) } : { stage, method, status });
      });
      res.once('close', () => { if (!res.writableFinished) traceOAuth({ stage, method, status: 0 }); });
    }
    // Support clients that look for discovery at the origin as well as at the MCP path.
    if (req.path === metadataRoot || req.path === metadataRoot + '/') req.url = metadata.pathname;
    next();
  });
  if (health) app.get('/healthz', (_req, res) => res.json({ instance: health }));
  app.get(iconRoute, (_req, res) => res.set('Cache-Control', 'public, max-age=86400').type('image/png').send(relayIcon));
  app.use(mcpAuthRouter({ provider, issuerUrl: base, resourceServerUrl: resource,
    resourceName: 'GemRelay', scopesSupported: ['mcp'], tokenOptions: opts,
    authorizationOptions: opts, revocationOptions: opts }));
  const tools = workspaceTools(registry, onToolCall, fastctxWorkspace(extensions),
    { recoveryDir, signal, writeQueue, encodeImage, verifyToken: token => provider.verifyAccessToken(token) });
  const taskSession = tasks && workspaceTaskSession({ store: tasks, registry, isAuthorized: hasWorkspaceGrant, signal,
    onPending: onTaskPending, onCall: onToolCall, launch: launchTask, schedule: tools.serializeWrite });
  if (taskSession) onTaskSession?.(taskSession);
  const origins = new Set([base.origin, 'https://gemini.google.com', 'https://gemini.google']);
  const requireToken = requireBearerAuth({ verifier: provider, requiredScopes: ['mcp'], expectedResource: resource,
    resourceMetadataUrl: metadata.href });
  const serverInfo = { name: 'antigravity-workspaces', title: 'GemRelay', version: '0.5.0',
    icons: [{ src: new URL(iconRoute, base).href, mimeType: 'image/png', sizes: ['256x256'] }] };
  let inFlight = 0;
  app.all('/mcp', (req, res, next) => {
    const origin = req.get('origin');
    if (origin && !origins.has(origin)) return res.sendStatus(403);
    if (!req.get('authorization')) {
      return res.set('WWW-Authenticate', `Bearer scope="mcp", resource_metadata="${metadata.href}"`).status(401).end();
    }
    next();
  }, requireToken, (req, res, next) => {
    if (req.method !== 'POST') return res.set('Allow', 'POST').sendStatus(405);
    if (!req.is('application/json')) return res.sendStatus(415);
    if (inFlight >= 12) return res.sendStatus(429);
    inFlight++;
    res.once('close', () => inFlight--);
    next();
  }, express.json({ limit: '256kb', strict: true }), async (req, res) => {
    if (!req.body || Array.isArray(req.body)) return res.sendStatus(400);
    const mcp = new McpServer(serverInfo, {
      instructions: workspaceInstructions + (taskSession ? ' For npm builds and tests use exec_command with the project ID and command. Then use read_output with command_id to read the status and both output streams; do not launch again when awaiting desktop approval. Named advanced tasks may be discovered with workspace_task_list.' : '') +
        (extensions ? extensionInstructions : ''),
    });
    res.once('close', () => { void mcp.close().catch(() => {}); });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    tools.register(mcp);
    taskSession?.register(mcp);
    if (extensions) registerUpstream(mcp, extensions, onToolCall, tools.serializeWrite);
    await mcp.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.use((_req, res) => res.sendStatus(404));
  app.use((err, _req, res, next) => {
    if (res.headersSent) return next(err);
    res.status(err.status === 413 ? 413 : err.status === 400 ? 400 : 500).json({ error: 'Request failed' });
  });
  return app;
}
