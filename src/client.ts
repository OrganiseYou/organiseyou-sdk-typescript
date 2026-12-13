import { Auth, type RequestOptions } from './auth.js';
import { type ClientOptions, organizationBaseUrl, resolveConfig } from './config.js';
import { Dashboards } from './dashboards.js';
import { OrganiseYouError, type RateLimit } from './error.js';
import { RestAuthorization, type RestCredentials } from './oauth.js';
import {
  sendGraphQL,
  type GraphQLOptions,
  type GraphQLResult,
  type GraphQLVariables,
} from './graphql.js';
import { GraphQLRecords, type FieldCache } from './graphql-records.js';
import { encodeSegment } from './path.js';
import { Records } from './records.js';
import { Session, SessionEngine } from './session.js';
import { MemoryTokenStore, type TokenStore } from './store.js';
import { Transport } from './transport.js';

export interface OrganiseYouOptions extends ClientOptions {
  /** The API address of one organization: `https://<host>/api/<slug>`. */
  baseUrl: string;
  /** Where the session is kept. Defaults to a `MemoryTokenStore`. */
  tokenStore?: TokenStore;
  /** Authorize REST calls with a supplied credential instead of a user session. */
  credentials?: RestCredentials;
}

export interface OpenApiDocument {
  openapi: string;
  paths: Record<string, unknown>;
  [key: string]: unknown;
}

/** A client for one organization's API. */
export class OrganiseYou {
  readonly #transport: Transport;
  readonly #engine: SessionEngine;
  /** The fields of each endpoint's GraphQL type, read once per session. */
  readonly #graphqlFields: FieldCache = new Map();
  /** The session: its state, changes, and `restore()`. */
  readonly session: Session;
  /** Sign-in, sign-out, registration and password reset. */
  readonly auth: Auth;
  readonly dashboards: Dashboards;

  constructor(options: OrganiseYouOptions) {
    const config = resolveConfig(options.baseUrl, options);
    this.#transport = new Transport(config);
    const authorization =
      options.credentials === undefined
        ? undefined
        : new RestAuthorization(this.#transport, config.baseUrl, options.credentials);
    this.#engine = new SessionEngine(
      this.#transport,
      options.tokenStore ?? new MemoryTokenStore(),
      authorization,
    );
    this.session = new Session(this.#engine);
    this.auth = new Auth(this.#engine, this.#transport, config.baseUrl);
    this.dashboards = new Dashboards(this.#engine);
    // Another person may see other fields
    this.#engine.onChange(() => {
      this.#graphqlFields.clear();
    });
  }

  /** The records of one endpoint, by its name: `list`, `all`, `get`, `create`, `update` and `delete`. */
  records(name: string): Records {
    return new Records(this.#engine, name);
  }

  /**
   * Runs one GraphQL query or mutation at the organization's `/graphql` address, with the session or credentials of
   * this client. Values belong in `variables`, never in the query text. An answer with errors throws an
   * `OrganiseYouError` with every error in `graphqlErrors`, also a `200` with partial `data` (then on `error.data`).
   */
  graphql<T = Record<string, unknown>>(
    query: string,
    variables?: GraphQLVariables,
    options: GraphQLOptions = {},
  ): Promise<GraphQLResult<T>> {
    return sendGraphQL<T>(this.#engine, query, variables, options);
  }

  /**
   * The records of one endpoint over GraphQL, by its name: `list`, `page`, `all`, `get`, `create`, `update`,
   * `delete` and `aggregate`. `filter` and `sort` take the same shape as `records(name)`. The name and every field
   * name must be plain names (letters, digits and underscores); values are only ever sent as variables.
   */
  graphqlRecords(name: string): GraphQLRecords {
    return new GraphQLRecords(this.#engine, name, this.#graphqlFields);
  }

  /** Gets the organization-wide document, or the document of a single endpoint. */
  async openApi(endpoint?: string, options: RequestOptions = {}): Promise<OpenApiDocument> {
    const path =
      endpoint === undefined
        ? '/rest/openapi.json'
        : `/rest/${encodeSegment(endpoint, 'The endpoint name')}/openapi.json`;
    const answer = await this.#engine.authorized({ method: 'GET', path, signal: options.signal });
    const document = answer as Partial<OpenApiDocument> | null;
    if (
      typeof document?.openapi !== 'string' ||
      typeof document.paths !== 'object' ||
      document.paths === null ||
      Array.isArray(document.paths)
    ) {
      throw new OrganiseYouError({
        kind: 'decoding',
        message: 'The OpenAPI answer is not in the expected shape.',
      });
    }
    return document as OpenApiDocument;
  }

  /**
   * A client from the host and the organization's slug, for example `forOrganization('api.example.test', 'acme')`.
   * The host may carry a port and a scheme; it uses `https` when it has none.
   */
  static forOrganization(
    host: string,
    slug: string,
    options: Omit<OrganiseYouOptions, 'baseUrl'> = {},
  ): OrganiseYou {
    return new OrganiseYou({ ...options, baseUrl: organizationBaseUrl(host, slug) });
  }

  /** The rate limit headers of the latest answer that carried them, or `undefined` before the first. */
  get lastRateLimit(): RateLimit | undefined {
    return this.#transport.lastRateLimit;
  }
}
