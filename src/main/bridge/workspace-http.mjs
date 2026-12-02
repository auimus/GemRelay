import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { workspaceTools } from './workspace-tools.mjs';
import { workspaceOAuth } from './workspace-oauth.mjs';

export function createWorkspaceApp({ origin, pairing, registry, testRedirect, health, storage }) {
  const base = new URL(origin);
  if ((base.protocol !== 'https:' && !(testRedirect && base.hostname === '127.0.0.1')) ||
     base.pathname !== '/' || base.search || base.hash || base.username || base.password) throw Error('Invalid HTTPS origin');
  const app = express();
  app.disable('x-powered-by');
  const { provider, confirm, resource } = workspaceOAuth({ origin: base, pairing, testRedirect, storage });
  const opts = { rateLimit: { validate: { xForwardedForHeader: false, forwardedHeader: false } } };
  app.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.post('/confirm', express.urlencoded({ limit: '2kb', extended: false }), confirm);
  if (health) app.get('/healthz', (_req, res) => res.json({ instance: health }));
  app.use(mcpAuthRouter({ provider, issuerUrl: base, resourceServerUrl: resource,
    resourceName: 'GemRelay', scopesSupported: ['mcp'], tokenOptions: opts,
    authorizationOptions: opts, clientRegistrationOptions: opts, revocationOptions: opts }));
  const tools = workspaceTools(registry);
  const origins = new Set([base.origin, 'https://gemini.google.com', 'https://gemini.google']);
  const requireToken = requireBearerAuth({ verifier: provider, requiredScopes: ['mcp'], expectedResource: resource,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource) });
  let inFlight = 0;
  app.all('/mcp', (req, res, next) => {
    const origin = req.get('origin');
    if (origin && !origins.has(origin)) return res.sendStatus(403);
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
    const mcp = new McpServer({ name: 'antigravity-workspaces', title: 'GemRelay', version: '0.4.0' }, {
      instructions: 'First call workspace_projects to get a project ID, then include that ID on each workspace call. Ask before changing files when the request only asks to inspect.',
    });
    res.once('close', () => { void mcp.close().catch(() => {}); });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    tools.register(mcp);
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
