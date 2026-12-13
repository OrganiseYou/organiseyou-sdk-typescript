import { OrganiseYouError } from './error.js';
import type { AuthorizedRequest } from './session.js';
import type { Transport } from './transport.js';

export type RestScope = 'rest:read' | 'rest:write';
/** `graphql:read` or `graphql:write`: either one lets a token reach `/graphql`. */
export type GraphQLScope = 'graphql:read' | 'graphql:write';
export type ApiScope = RestScope | GraphQLScope;

export type RestCredentials =
  | { kind: 'apiKey'; apiKey: string }
  | { kind: 'bearer'; accessToken: string }
  | {
      kind: 'clientCredentials';
      clientId: string;
      clientSecret: string;
      scopes?: readonly ApiScope[];
    };

export interface OAuthOptions {
  clientId: string;
  redirectUri: string;
  /** Defaults to read-only REST access. */
  scopes?: readonly ApiScope[];
}

/** Keep this transaction in the app until the redirect returns. The verifier belongs only to that transaction. */
export interface OAuthAuthorization {
  readonly url: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly codeVerifier: string;
}

export async function startOAuth(
  baseUrl: string,
  options: OAuthOptions,
): Promise<OAuthAuthorization> {
  const { clientId, redirectUri, scopes = ['rest:read'] } = options;
  const redirect = new URL(redirectUri);
  if (
    redirect.hash ||
    redirect.username ||
    redirect.password ||
    ['code', 'state', 'error'].some((key) => redirect.searchParams.has(key))
  ) {
    throw new TypeError(
      'The OAuth redirect URI contains a reserved parameter, fragment or credentials.',
    );
  }
  const webCrypto = globalThis.crypto;
  if (webCrypto?.subtle === undefined) throw new TypeError('OAuth sign-in requires Web Crypto.');
  const codeVerifier = base64Url(webCrypto.getRandomValues(new Uint8Array(32)));
  const state = base64Url(webCrypto.getRandomValues(new Uint8Array(32)));
  const digest = await webCrypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
  const url = new URL('/oauth/authorize', baseUrl);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    resource: `${baseUrl}/rest`,
    state,
    code_challenge: base64Url(new Uint8Array(digest)),
    code_challenge_method: 'S256',
  }).toString();
  return { url: url.href, clientId, redirectUri, state, codeVerifier };
}

export function callbackCode(callbackUrl: string, authorization: OAuthAuthorization): string {
  const callback = new URL(callbackUrl);
  const expected = new URL(authorization.redirectUri);
  if (
    callback.protocol !== expected.protocol ||
    callback.host !== expected.host ||
    callback.pathname !== expected.pathname ||
    callback.username ||
    callback.password ||
    callback.hash ||
    callback.searchParams.getAll('state').length !== 1 ||
    callback.searchParams.get('state') !== authorization.state
  ) {
    throw new TypeError('The OAuth callback does not match the authorization request.');
  }
  expected.searchParams.forEach((value, key) => {
    if (!callback.searchParams.getAll(key).includes(value)) {
      throw new TypeError('The OAuth callback does not match the redirect URI.');
    }
  });
  const error = callback.searchParams.get('error');
  if (error !== null)
    throw new OrganiseYouError({
      kind: 'http',
      code: error,
      message: 'OAuth authorization was refused.',
    });
  const codes = callback.searchParams.getAll('code');
  if (codes.length !== 1 || !codes[0])
    throw new TypeError('The OAuth callback has no authorization code.');
  return codes[0];
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function oauthToken(
  transport: Transport,
  parameters: Record<string, string>,
  signal?: AbortSignal,
): Promise<unknown> {
  return transport.send({
    method: 'POST',
    path: '/oauth/token',
    atOrigin: true,
    body: new URLSearchParams(parameters),
    signal,
  });
}

export function readAccessToken(
  answer: unknown,
  startedAt: number,
): { accessToken: string; expiresAt: Date } {
  const { access_token, expires_in } = (answer ?? {}) as Record<string, unknown>;
  if (
    typeof access_token !== 'string' ||
    access_token === '' ||
    typeof expires_in !== 'number' ||
    !Number.isFinite(expires_in) ||
    expires_in < 0
  ) {
    throw new OrganiseYouError({
      kind: 'decoding',
      message: 'The token answer is not in the expected shape.',
    });
  }
  const expiresAt = new Date(startedAt + expires_in * 1000);
  if (!Number.isFinite(expiresAt.getTime())) {
    throw new OrganiseYouError({
      kind: 'decoding',
      message: 'The token answer has an invalid expiry.',
    });
  }
  return { accessToken: access_token, expiresAt };
}

export function isUnauthenticated(error: unknown): boolean {
  return (
    error instanceof OrganiseYouError &&
    error.kind === 'http' &&
    error.status === 401 &&
    error.code === 'unauthenticated'
  );
}

/** Authorizes requests made with a supplied key or token, or a token obtained for a machine. */
export class RestAuthorization {
  readonly #transport: Transport;
  readonly #resource: string;
  readonly #credentials: RestCredentials;
  #cached: ReturnType<typeof readAccessToken> | undefined;
  #pending: Promise<ReturnType<typeof readAccessToken>> | undefined;

  constructor(transport: Transport, baseUrl: string, credentials: RestCredentials) {
    this.#transport = transport;
    this.#resource = `${baseUrl}/rest`;
    this.#credentials = { ...credentials };
  }

  async send(request: AuthorizedRequest): Promise<unknown> {
    const credentials = this.#credentials;
    if (credentials.kind !== 'clientCredentials') {
      const accessToken =
        credentials.kind === 'apiKey' ? credentials.apiKey : credentials.accessToken;
      return this.#transport.send({ ...request, accessToken });
    }

    request.signal?.throwIfAborted();
    const token = await this.#token(credentials);
    try {
      return await this.#transport.send({ ...request, accessToken: token.accessToken });
    } catch (error) {
      if (!isUnauthenticated(error)) throw error;
    }
    request.signal?.throwIfAborted();
    if (this.#cached === token) this.#cached = undefined;
    const retry = await this.#token(credentials);
    return this.#transport.send({ ...request, accessToken: retry.accessToken });
  }

  async #token(
    credentials: Extract<RestCredentials, { kind: 'clientCredentials' }>,
  ): Promise<ReturnType<typeof readAccessToken>> {
    if (this.#pending !== undefined) return this.#pending;
    if (this.#cached !== undefined && this.#cached.expiresAt.getTime() > Date.now() + 60_000) {
      return this.#cached;
    }
    const startedAt = Date.now();
    this.#pending = oauthToken(this.#transport, {
      grant_type: 'client_credentials',
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      resource: this.#resource,
      ...(credentials.scopes === undefined ? {} : { scope: credentials.scopes.join(' ') }),
    })
      .then((answer) => {
        const token = readAccessToken(answer, startedAt);
        this.#cached = token;
        return token;
      })
      .finally(() => {
        this.#pending = undefined;
      });
    return this.#pending;
  }
}
