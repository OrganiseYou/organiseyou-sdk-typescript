/**
 * What went wrong:
 * - `http`: the server answered an error;
 * - `network`: no answer arrived;
 * - `timeout`: the call took longer than `timeoutMs`;
 * - `decoding`: an answer that is not the expected JSON, such as a proxy's HTML page;
 * - `signedOut`: there is no session, or the session has ended;
 * - `storage`: the token store failed.
 */
export type ErrorKind = 'http' | 'network' | 'timeout' | 'decoding' | 'signedOut' | 'storage';

/** The limit of the tightest rate limit that applied to an answer. */
export interface RateLimit {
  /** The most calls the limit allows in its window. */
  limit: number;
  /** The calls left in the window. */
  remaining: number;
  /** The seconds until the window resets. */
  resetSeconds: number;
}

export interface OrganiseYouErrorInit {
  kind: ErrorKind;
  message: string;
  status?: number | undefined;
  code?: string | undefined;
  fieldErrors?: Record<string, string[]> | undefined;
  retryAfterSeconds?: number | undefined;
  rateLimit?: RateLimit | undefined;
  graphqlErrors?: readonly GraphQLErrorDetail[] | undefined;
  data?: unknown;
  extensions?: Readonly<Record<string, unknown>> | undefined;
}

/** One entry of a GraphQL answer's `errors`. */
export interface GraphQLErrorDetail {
  message: string;
  /** `extensions.code`, such as `unknown_field` or `daily_limit_reached`. */
  code?: string;
  /** `extensions.parameter`, the argument the error is about, such as `filter.status`. */
  parameter?: string;
  /** The path of the field in `data` that failed. */
  path?: readonly (string | number)[];
  /** Every other entry of the error's `extensions`, such as `retry_after` and `limit` of the daily limit. */
  extensions?: Readonly<Record<string, unknown>>;
}

/**
 * The one error of this package. It never holds a token, a password, a request body or a header, so it is safe to
 * log.
 */
export class OrganiseYouError extends Error {
  override readonly name = 'OrganiseYouError';
  readonly kind: ErrorKind;
  /** The HTTP status, when the server answered. */
  readonly status?: number;
  /** The server's `error` code, such as `validation_failed`. Absent when the body is not in the server's shape. */
  readonly code?: string;
  /** The server's messages keyed by field alias or query parameter. */
  readonly fieldErrors: Readonly<Record<string, string[]>>;
  /** The seconds to wait, from the `Retry-After` header. */
  readonly retryAfterSeconds?: number;
  /** The rate limit headers of the answer, when it carried them. */
  readonly rateLimit?: RateLimit;
  /** Every error of a GraphQL answer, with its message, code and parameter. Empty for other calls. */
  readonly graphqlErrors: readonly GraphQLErrorDetail[];
  /**
   * The `data` of a GraphQL answer that also held errors, when it had any. It holds records, so it is not printed
   * when the error is logged or turned into JSON.
   */
  declare readonly data?: unknown;
  /** The `extensions` of a GraphQL answer, such as `daily_limit` notices. Not printed either. */
  declare readonly extensions?: Readonly<Record<string, unknown>>;

  constructor(init: OrganiseYouErrorInit) {
    super(init.message);
    this.kind = init.kind;
    if (init.status !== undefined) this.status = init.status;
    if (init.code !== undefined) this.code = init.code;
    this.fieldErrors = init.fieldErrors ?? {};
    if (init.retryAfterSeconds !== undefined) this.retryAfterSeconds = init.retryAfterSeconds;
    if (init.rateLimit !== undefined) this.rateLimit = init.rateLimit;
    this.graphqlErrors = init.graphqlErrors ?? [];
    // Not enumerable: an app that logs the error does not log the records with it
    for (const key of ['data', 'extensions'] as const) {
      if (init[key] !== undefined) {
        Object.defineProperty(this, key, { value: init[key], enumerable: false });
      }
    }
  }
}

/** The error of a call that needs a session when there is none, or the session has ended. */
export function signedOutError(message = 'Not signed in.'): OrganiseYouError {
  return new OrganiseYouError({ kind: 'signedOut', message });
}
