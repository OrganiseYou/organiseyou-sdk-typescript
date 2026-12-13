import type { RequestOptions } from './auth.js';
import { OrganiseYouError, type GraphQLErrorDetail, type RateLimit } from './error.js';
import type { DailyLimitNotice } from './records.js';
import type { SessionEngine } from './session.js';

/** The variables of a GraphQL call: sent as given, as JSON. */
export type GraphQLVariables = Readonly<Record<string, unknown>>;

export interface GraphQLOptions extends RequestOptions {
  /** The operation to run, when the query holds more than one. */
  operationName?: string;
}

/** A daily-limit notice of a list that stopped at the person's limit, with the endpoint it is about. */
export interface GraphQLDailyLimitNotice extends DailyLimitNotice {
  endpoint: string;
}

/** The `extensions` of a GraphQL answer. */
export interface GraphQLExtensions {
  /** One notice per list that stopped at the person's daily limit. */
  daily_limit?: GraphQLDailyLimitNotice[];
  [key: string]: unknown;
}

/** The answer of a GraphQL call that had no errors. */
export interface GraphQLResult<T> {
  data: T;
  /** Present when the answer had `extensions`, such as a daily-limit notice. */
  extensions?: GraphQLExtensions;
}

/** The path of the GraphQL address, after the organization's API address. */
export const GRAPHQL_PATH = '/graphql';

/**
 * Posts one GraphQL query through the session engine: the token, the refresh after a `401` and the abort signal
 * are the REST calls'. An answer with errors, also a `200` with partial `data`, throws an `OrganiseYouError`.
 */
export async function sendGraphQL<T>(
  engine: SessionEngine,
  query: string,
  variables: GraphQLVariables | undefined,
  options: GraphQLOptions,
): Promise<GraphQLResult<T>> {
  if (typeof query !== 'string' || query.trim() === '') {
    throw new TypeError('The GraphQL query must be a non-empty string.');
  }
  if (variables !== undefined && !isObject(variables)) {
    throw new TypeError('The GraphQL variables must be an object.');
  }
  const { operationName } = options;
  if (operationName !== undefined && (typeof operationName !== 'string' || operationName === '')) {
    throw new TypeError('operationName must be a non-empty string.');
  }

  const answer = await engine.authorized({
    method: 'POST',
    path: GRAPHQL_PATH,
    body: {
      query,
      ...(variables === undefined ? {} : { variables }),
      ...(operationName === undefined ? {} : { operationName }),
    },
    signal: options.signal,
  });

  if (!isObject(answer)) throw notShaped();
  const extensions = isObject(answer['extensions'])
    ? (answer['extensions'] as GraphQLExtensions)
    : undefined;
  const errors = readGraphQLErrors(answer['errors']);
  if (errors !== undefined && errors.length > 0) {
    throw graphqlError({ status: 200, errors, data: answer['data'], extensions });
  }
  const data = answer['data'];
  if (!isObject(data)) throw notShaped();
  return { data: data as T, ...(extensions === undefined ? {} : { extensions }) };
}

/**
 * The entries of a GraphQL `errors` array, or `undefined` when the value is not one (a REST error's `errors` is an
 * object per field).
 */
export function readGraphQLErrors(value: unknown): GraphQLErrorDetail[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const details: GraphQLErrorDetail[] = [];
  for (const entry of value) {
    if (!isObject(entry) || typeof entry['message'] !== 'string') return undefined;
    const detail: GraphQLErrorDetail = { message: entry['message'] };
    const path = entry['path'];
    if (
      Array.isArray(path) &&
      path.every((part) => typeof part === 'string' || typeof part === 'number')
    ) {
      detail.path = path;
    }
    const extensions = entry['extensions'];
    if (isObject(extensions)) {
      if (typeof extensions['code'] === 'string') detail.code = extensions['code'];
      if (typeof extensions['parameter'] === 'string') detail.parameter = extensions['parameter'];
      detail.extensions = extensions;
    }
    details.push(detail);
  }
  return details;
}

export interface GraphQLErrorInit {
  status: number;
  errors: GraphQLErrorDetail[];
  data?: unknown;
  extensions?: Readonly<Record<string, unknown>> | undefined;
  retryAfterSeconds?: number | undefined;
  rateLimit?: RateLimit | undefined;
}

/**
 * The error of a GraphQL answer with errors: kind `http`, the answer's status, the first code as `code`, every
 * error in `graphqlErrors` and the messages of each `parameter` in `fieldErrors`. The message is the server's; the
 * query and the variables are never in it.
 */
export function graphqlError(init: GraphQLErrorInit): OrganiseYouError {
  const { errors } = init;
  const [first] = errors;
  const more = errors.length - 1;
  const message =
    first === undefined
      ? `The server answered ${init.status}.`
      : more > 0
        ? `${first.message} (and ${more} more ${more === 1 ? 'error' : 'errors'})`
        : first.message;
  const fieldErrors: Record<string, string[]> = {};
  for (const error of errors) {
    if (error.parameter === undefined) continue;
    (fieldErrors[error.parameter] ??= []).push(error.message);
  }
  return new OrganiseYouError({
    kind: 'http',
    status: init.status,
    code: errors.find((error) => error.code !== undefined)?.code,
    message,
    fieldErrors,
    graphqlErrors: errors,
    data: init.data ?? undefined,
    extensions: init.extensions,
    retryAfterSeconds: init.retryAfterSeconds,
    rateLimit: init.rateLimit,
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function notShaped(): OrganiseYouError {
  return new OrganiseYouError({
    kind: 'decoding',
    message: 'The GraphQL answer is not in the expected shape.',
  });
}
