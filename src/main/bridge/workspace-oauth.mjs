import { createHash, randomBytes } from 'node:crypto';
import { InvalidGrantError, InvalidRequestError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

const callbackHosts = new Set(['oauth-redirect.googleusercontent.com', 'oauth-redirect-sandbox.googleusercontent.com',
  'oauth-redirect-test.googleusercontent.com']);
const maxStateBytes = 4096;
const random = () => randomBytes(32).toString('base64url');
function geminiRedirect(value) {
  if (typeof value !== 'string' || value.length > 1024) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && callbackHosts.has(url.hostname) &&
      !(url.port || url.username || url.password || url.hash || url.search) && /^\/[ra]\/[a-zA-Z0-9._-]+$/.test(url.pathname);
  } catch { return false; }
}

export function workspaceOAuth({ origin, storage }) {
  const prior = storage?.load() ?? {};
  const clients = new Map(prior.clients), codes = new Map(),
    sessions = new Map(prior.sessions), tokens = new Map(prior.tokens);
  let selectedManual = prior.selectedManual, manualQueue = Promise.resolve();
  const save = () => storage?.save({ clients: [...clients], sessions: [...sessions], tokens: [...tokens], selectedManual });
  const resource = new URL('/mcp', origin);
  const accessLifetime = 30 * 60;
  const now = () => Date.now();
  const prune = set => { for (const [key, value] of set) if (value.expires < now()) set.delete(key); };
  const grantKey = id => createHash('sha256').update(id).digest('hex');
  function hasWorkspaceGrant(grant) {
    prune(sessions);
    return [...sessions.keys()].some(id => grantKey(id) === grant);
  }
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
  const provider = {
    clientsStore: {
      async getClient(id) { return clients.get(id); },
    },
    async authorize(client, params, res) {
      // Only credentials provisioned in the trusted desktop UI can start a new grant.
      if (client.gemRelayManual !== true || client.token_endpoint_auth_method !== 'client_secret_post' ||
          typeof client.client_secret !== 'string' || !client.client_secret ||
          !geminiRedirect(params.redirectUri) || !client.redirect_uris?.includes(params.redirectUri))
        throw new InvalidRequestError('Use the client ID and secret generated in GemRelay');
      if (params.resource && params.resource.href !== resource.href) throw new InvalidRequestError('Unexpected resource');
      if (!/^[\w-]{43}$/.test(params.codeChallenge)) throw new InvalidRequestError('Invalid PKCE challenge');
      if (Buffer.byteLength(params.state ?? '', 'utf8') > maxStateBytes)
        throw new InvalidRequestError('OAuth state is too long');
      prune(codes);
      if (codes.size >= 40) throw new InvalidRequestError('Too many pending authorization codes');
      const code = random();
      codes.set(code, { client: client.client_id, params, expires: now() + 60 * 1000 });
      const end = new URL(params.redirectUri);
      end.searchParams.set('code', code);
      if (params.state) end.searchParams.set('state', params.state);
      res.set('Cache-Control', 'no-store');
      res.set('Referrer-Policy', 'no-referrer');
      res.redirect(303, end.href);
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
      // Stable across access-token refresh, without passing the refresh credential to tool handlers.
      const workspaceGrant = grantKey(session.id);
      return { token, clientId: session.client, scopes: ['mcp'], expiresAt: Math.floor(grant.expires / 1000),
        resource, extra: { workspaceGrant } };
    },
    async revokeToken(client, { token }) {
      const id = sessions.has(token) ? token : tokens.get(token)?.session;
      if (sessions.get(id)?.client === client.client_id) { sessions.delete(id); await save(); }
    },
  };
  const currentManual = () => {
    const client = clients.get(selectedManual);
    return client?.gemRelayManual === true ? client : undefined;
  };
  const manualClient = {
    status() {
      const client = currentManual();
      return client && { redirectUri: client.redirect_uris[0] };
    },
    setup(value) {
      const next = manualQueue.then(async () => {
        const redirect = typeof value === 'string' ? value.trim() : '';
        if (!geminiRedirect(redirect)) throw Error('请粘贴从 Gemini 复制的完整重定向 URI。');
        const existing = [...clients.values()].find(client => client.gemRelayManual === true && client.redirect_uris[0] === redirect);
        if (existing && existing.client_id === selectedManual) return;
        if (!existing && [...clients.values()].filter(client => client.gemRelayManual === true).length >= 8)
          throw Error('已达到手动客户端上限。请撤销旧 OAuth 授权后再生成。');
        const client = existing ?? {
          client_id: random(), client_secret: random(), client_secret_expires_at: 0,
          client_name: 'GemRelay for Gemini', token_endpoint_auth_method: 'client_secret_post',
          grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: 'mcp',
          redirect_uris: [redirect], gemRelayManual: true,
        };
        const previous = selectedManual;
        if (!existing) clients.set(client.client_id, client);
        selectedManual = client.client_id;
        try { await save(); } catch (e) {
          selectedManual = previous;
          if (!existing) clients.delete(client.client_id);
          throw e;
        }
      });
      manualQueue = next.catch(() => {});
      return next;
    },
    credential(field) {
      const client = currentManual();
      if (!client) throw Error('请先生成 OAuth 客户端。');
      if (field === 'id') return client.client_id;
      if (field === 'secret') return client.client_secret;
      throw Error('未知的凭据类型。');
    },
  };
  return { provider, resource, manualClient, hasWorkspaceGrant };
}
