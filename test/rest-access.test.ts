import { createHash, randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { OrganiseYou, SessionStorageTokenStore, type RequestInfo } from '../src/index.js';
import { BASE_URL, FakeStorage, USER, fakeFetch, json, makeToken } from './helpers.js';

it.each(['apiKey', 'bearer'] as const)(
  'uses a supplied %s for dashboards and OpenAPI',
  async (kind) => {
    const token = randomBytes(32).toString('base64url');
    const spec = { openapi: '3.0.3', paths: {} };
    const dashboard = {
      settings: { id: 'my/dashboard', name: 'My dashboard' },
      entities: [],
      grids: [],
      forms: [],
    };
    const { fetch, calls } = fakeFetch(({ url, headers }) => {
      expect(headers['authorization']).toBe(`Bearer ${token}`);
      const path = new URL(url).pathname;
      if (path.endsWith('.json')) return json(spec);
      return json(path.endsWith('/dashboards') ? [dashboard] : dashboard);
    });
    const oy = new OrganiseYou({
      baseUrl: BASE_URL,
      fetch,
      credentials: kind === 'apiKey' ? { kind, apiKey: token } : { kind, accessToken: token },
    });
    expect(await oy.dashboards.list()).toEqual([dashboard]);
    expect(await oy.dashboards.get('my/dashboard')).toEqual(dashboard);
    expect(await oy.openApi()).toEqual(spec);
    expect(await oy.openApi('my todos')).toEqual(spec);
    expect(calls.map(({ path }) => path)).toEqual([
      '/rest/dashboards',
      '/rest/dashboard/my%2Fdashboard',
      '/rest/openapi.json',
      '/rest/my%20todos/openapi.json',
    ]);
  },
);

it('shares a machine token and replaces it once when concurrent requests receive a 401', async () => {
  const old = randomBytes(32).toString('base64url');
  const fresh = randomBytes(32).toString('base64url');
  const clientSecret = randomBytes(32).toString('base64url');
  const logs: RequestInfo[] = [];
  let tokenRequests = 0;
  const authorizations: (string | undefined)[] = [];
  const { fetch } = fakeFetch(({ url, headers, body }) => {
    if (new URL(url).pathname === '/oauth/token') {
      expect(headers['content-type']).toBe('application/x-www-form-urlencoded');
      expect(body).toEqual({
        grant_type: 'client_credentials',
        client_id: 'client',
        client_secret: clientSecret,
        resource: `${BASE_URL}/rest`,
        scope: 'rest:read',
      });
      tokenRequests++;
      return json({ access_token: tokenRequests === 1 ? old : fresh, expires_in: 1800 });
    }
    const authorization = headers['authorization'];
    authorizations.push(authorization);
    return authorization === `Bearer ${old}`
      ? json({ error: 'unauthenticated' }, 401)
      : json({ id: 'one' });
  });
  const oy = new OrganiseYou({
    baseUrl: BASE_URL,
    fetch,
    onRequest: (info) => logs.push(info),
    credentials: {
      kind: 'clientCredentials',
      clientId: 'client',
      clientSecret,
      scopes: ['rest:read'],
    },
  });
  const todos = oy.records('todos');
  await expect(Promise.all([todos.get('one'), todos.get('one')])).resolves.toEqual([
    { id: 'one' },
    { id: 'one' },
  ]);
  expect(tokenRequests).toBe(2);
  expect(authorizations).toEqual([
    `Bearer ${old}`,
    `Bearer ${old}`,
    `Bearer ${fresh}`,
    `Bearer ${fresh}`,
  ]);
  expect(JSON.stringify(logs)).not.toContain(clientSecret);
  expect(JSON.stringify(logs)).not.toContain(fresh);
});

it('validates OAuth state, exchanges PKCE, restores and refreshes the session, and revokes it on sign-out', async () => {
  const accessToken = makeToken('oyo');
  const initialRefresh = makeToken('oyr');
  const nextRefresh = makeToken('oyr');
  const storage = new FakeStorage();
  const { fetch, calls } = fakeFetch(({ url, rawBody }) => {
    const path = new URL(url).pathname;
    if (path === '/oauth/token') {
      const refresh_token = new URLSearchParams(rawBody).has('refresh_token')
        ? nextRefresh
        : initialRefresh;
      return json({
        access_token: accessToken,
        refresh_token,
        scope: 'rest:read',
        expires_in: 1800,
      });
    }
    if (path === '/api/acme/rest/me') return json({ user: USER });
    if (path === '/oauth/revoke') return json({});
    return json({ id: 'one' });
  });
  const client = () =>
    new OrganiseYou({
      baseUrl: BASE_URL,
      fetch,
      tokenStore: new SessionStorageTokenStore({ storage }),
    });
  const oy = client();
  const callback = 'https://app.example.test/oauth/callback?theme=light';
  const flow = await oy.auth.startOAuth({ clientId: 'public-client', redirectUri: callback });
  const authorize = new URL(flow.url);
  expect(authorize.pathname).toBe('/oauth/authorize');
  expect(authorize.searchParams.get('resource')).toBe(`${BASE_URL}/rest`);
  expect(authorize.searchParams.get('code_challenge')).toBe(
    createHash('sha256').update(flow.codeVerifier).digest('base64url'),
  );
  expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');

  await expect(
    oy.auth.completeOAuth(`${callback}&code=test-code&state=wrong`, flow),
  ).rejects.toThrow('callback');
  expect(calls).toHaveLength(0);
  await oy.auth.completeOAuth(`${callback}&code=test-code&state=${flow.state}`, flow);
  expect(oy.session.state).toMatchObject({ status: 'signedIn', user: USER });
  expect(calls[0]?.body).toEqual({
    grant_type: 'authorization_code',
    client_id: 'public-client',
    redirect_uri: callback,
    code: 'test-code',
    code_verifier: flow.codeVerifier,
  });
  expect(calls[1]?.headers['authorization']).toBe(`Bearer ${accessToken}`);
  expect([...storage.data.values()].join('')).not.toContain(accessToken);

  const restored = client();
  await restored.session.restore();
  await expect(restored.records('todos').get('one')).resolves.toEqual({ id: 'one' });
  expect(calls[2]?.url).toBe(new URL('/oauth/token', BASE_URL).href);
  expect(calls[2]?.body).toEqual({
    grant_type: 'refresh_token',
    client_id: 'public-client',
    refresh_token: initialRefresh,
  });
  await restored.auth.signOut();
  expect(calls[4]?.url).toBe(new URL('/oauth/revoke', BASE_URL).href);
  expect(calls[4]?.body).toEqual({
    client_id: 'public-client',
    token: nextRefresh,
  });
  expect(restored.session.state).toEqual({ status: 'signedOut', reason: 'signedOut' });
  expect(storage.data.size).toBe(0);
});
