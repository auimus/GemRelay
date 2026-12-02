import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { InvalidGrantError, InvalidRequestError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

const callbackHosts = new Set(['oauth-redirect.googleusercontent.com', 'oauth-redirect-sandbox.googleusercontent.com',
  'oauth-redirect-test.googleusercontent.com']);
const random = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest();
const equal = (a, b) => typeof a === 'string' && timingSafeEqual(hash(a), hash(b));

export function workspaceOAuth({ origin, pairing, testRedirect, storage }) {
  const prior = storage?.load() ?? {};
  const clients = new Map(prior.clients), approvals = new Map(), codes = new Map(),
    sessions = new Map(prior.sessions), tokens = new Map(prior.tokens);
  const save = () => storage?.save({ clients: [...clients], sessions: [...sessions], tokens: [...tokens] });
  const resource = new URL('/mcp', origin);
  const accessLifetime = 30 * 60;
  const now = () => Date.now();
  const prune = set => { for (const [key, value] of set) if (value.expires < now()) set.delete(key); };
  const issue = async session => {
    prune(tokens);
    if (tokens.size >= 256) throw new InvalidGrantError('Too many active tokens');
    const token = random();
    tokens.set(token, { session: session.id, expires: now() + accessLifetime * 1000 });
    try { await save(); } catch (e) { tokens.delete(token); throw e; }
    return { token_type: 'Bearer', access_token: token, refresh_token: session.id, expires_in: accessLifetime, scope: 'mcp' };
  };
  const getCode = (client, code) => {
    prune(codes);
    const found = codes.get(code);
    if (!found || found.client !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
    return found;
  };
  const consentHost = testRedirect ? '' : ' https://oauth-redirect.googleusercontent.com https://oauth-redirect-sandbox.googleusercontent.com https://oauth-redirect-test.googleusercontent.com';
  const provider = {
    clientsStore: {
      async getClient(id) { return clients.get(id); },
      async registerClient(client) {
        if (clients.size >= 40) throw new InvalidRequestError('Temporary registration capacity reached');
        if (!client.redirect_uris?.length || client.redirect_uris.length > 8 || client.redirect_uris.some(uri => {
          if (testRedirect && uri === testRedirect) return false;
          const u = new URL(uri);
          return u.protocol !== 'https:' || !callbackHosts.has(u.hostname) || !!(u.port || u.username || u.password || u.hash || u.search)
            || !/^\/[ra]\/[a-zA-Z0-9._-]+$/.test(u.pathname);
        })) throw new InvalidRequestError('Use a registered Gemini callback URI');
        const saved = { ...client };
        clients.set(saved.client_id, saved);
        try { await save(); } catch (e) { clients.delete(saved.client_id); throw e; }
        return saved;
      },
    },
    async authorize(client, params, res) {
      if (params.resource && params.resource.href !== resource.href) throw new InvalidRequestError('Unexpected resource');
      if (!/^[\w-]{43}$/.test(params.codeChallenge) || (params.state?.length ?? 0) > 512) throw new InvalidRequestError('Invalid OAuth request');
      prune(approvals);
      if (approvals.size >= 40) throw new InvalidRequestError('Too many pending approvals');
      const ticket = random();
      approvals.set(ticket, { client: client.client_id, params, expires: now() + 5 * 60000 });
      res.set('Cache-Control', 'no-store');
      res.set('Content-Security-Policy', "default-src 'none'; form-action 'self'" + consentHost + "; frame-ancestors 'none'; base-uri 'none'");
      res.set('Referrer-Policy', 'no-referrer');
      res.type('html').send('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>授权 Gemini 工作区</title>' +
        '<h1>授权 Gemini 工作区</h1><p>输入本机连接信息中的配对码。授权后，Gemini 仍只可访问你在面板中添加的项目。</p>' +
        '<form method="post" action="/confirm"><input type="hidden" name="ticket" value="' + ticket +
        '"><label>配对码 <input name="pairing" type="password" maxlength="80" required></label><button>授权连接</button></form></html>');
    },
    async challengeForAuthorizationCode(client, code) { return getCode(client, code).params.codeChallenge; },
    async exchangeAuthorizationCode(client, code, _verifier, redirect, requestedResource) {
      const grant = getCode(client, code);
      if (redirect !== grant.params.redirectUri || (requestedResource && requestedResource.href !== resource.href))
        throw new InvalidGrantError('The authorization request changed');
      codes.delete(code);
      prune(sessions);
      if (sessions.size >= 32) throw new InvalidGrantError('Too many sessions');
      const session = { id: random(), client: client.client_id, expires: now() + (storage ? 30 * 24 : 12) * 60 * 60000 };
      sessions.set(session.id, session);
      return issue(session);
    },
    async exchangeRefreshToken(client, token, _scopes, requestedResource) {
      prune(sessions);
      const session = sessions.get(token);
      if (!session || session.client !== client.client_id || (requestedResource && requestedResource.href !== resource.href))
        throw new InvalidGrantError('Invalid refresh token');
      session.expires = now() + (storage ? 30 * 24 : 12) * 60 * 60000;
      return issue(session);
    },
    async verifyAccessToken(token) {
      prune(tokens);
      prune(sessions);
      const grant = tokens.get(token), session = sessions.get(grant?.session);
      if (!session) throw new InvalidTokenError('Invalid or expired token');
      return { token, clientId: session.client, scopes: ['mcp'], expiresAt: Math.floor(grant.expires / 1000), resource };
    },
    async revokeToken(client, { token }) {
      const id = sessions.has(token) ? token : tokens.get(token)?.session;
      if (sessions.get(id)?.client === client.client_id) { sessions.delete(id); await save(); }
    },
  };
  let count = 0, window = 0;
  const confirm = (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    if (now() - window >= 60000) { window = now(); count = 0; }
    if (++count > 20) return res.status(429).send('Please wait before trying again.');
    if (req.get('origin') !== new URL(origin).origin) return res.status(403).send('Invalid origin.');
    prune(approvals);
    prune(codes);
    const ticket = req.body?.ticket;
    const flow = approvals.get(ticket);
    if (!flow || !equal(req.body?.pairing, pairing)) return res.status(403).send('配对码不正确或请求已过期。返回 Gemini 重试。');
    approvals.delete(ticket);
    if (codes.size >= 40) return res.status(429).send('Please wait before trying again.');
    const code = random();
    codes.set(code, { ...flow, expires: now() + 60 * 1000 });
    const end = new URL(flow.params.redirectUri);
    end.searchParams.set('code', code);
    if (flow.params.state) end.searchParams.set('state', flow.params.state);
    res.redirect(303, end.href);
  };
  return { provider, confirm, resource };
}
