import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrganiseYou, OrganiseYouError, type RequestInfo } from '../src/index.js';
import { BASE_URL, FakeServer, USER, fakeFetch, json, type RecordedCall } from './helpers.js';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2030-01-01T10:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

const QUERY =
  'query Open($status: String) { holiday_requests_aggregate(group_by: $status) { total } }';

async function signedIn(
  fake: FakeServer,
  extra: { onRequest?: (info: RequestInfo) => void } = {},
): Promise<OrganiseYou> {
  const oy = new OrganiseYou({ baseUrl: BASE_URL, fetch: fake.fetch, ...extra });
  await oy.auth.signIn({ identifier: USER.email, password: fake.password });
  return oy;
}

/** Answers `/graphql` like the server: a 401 for a token that is not current, else `answer(call)`. */
function serveGraphQL(fake: FakeServer, answer: (call: RecordedCall) => Response): RecordedCall[] {
  fake.restOverride = (call) => {
    if (call.path !== '/graphql') return undefined;
    if (call.headers['authorization'] !== `Bearer ${fake.currentAccess}`) {
      return json({ error: 'unauthenticated', message: 'Authentication is required.' }, 401);
    }
    return answer(call);
  };
  return fake.calls;
}

function graphqlCalls(fake: FakeServer): RecordedCall[] {
  return fake.calls.filter((call) => call.path === '/graphql');
}

async function failure(promise: Promise<unknown>): Promise<OrganiseYouError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(OrganiseYouError);
    return error as OrganiseYouError;
  }
  throw new Error('The call was expected to fail.');
}

describe('SDK-G1 raw GraphQL call', () => {
  it('posts the query and the variables as given, and returns typed data and extensions', async () => {
    const fake = new FakeServer();
    const variables = { status: 'Open', nested: { list: [1, 'two', null] } };
    serveGraphQL(fake, () =>
      json({
        data: { holiday_requests_aggregate: { total: 12 } },
        extensions: { daily_limit: [] },
      }),
    );
    const oy = await signedIn(fake);

    const result = await oy.graphql<{ holiday_requests_aggregate: { total: number } }>(
      QUERY,
      variables,
      { operationName: 'Open' },
    );

    const total: number = result.data.holiday_requests_aggregate.total;
    expect(total).toBe(12);
    expect(result.extensions).toEqual({ daily_limit: [] });
    const [call] = graphqlCalls(fake);
    expect(call?.method).toBe('POST');
    expect(call?.url).toBe(`${BASE_URL}/graphql`);
    expect(call?.headers['content-type']).toBe('application/json');
    expect(call?.headers['authorization']).toBe(`Bearer ${fake.currentAccess}`);
    expect(call?.body).toEqual({ query: QUERY, variables, operationName: 'Open' });
  });

  it('sends neither variables nor operationName when none are given, and has no extensions then', async () => {
    const fake = new FakeServer();
    serveGraphQL(fake, () => json({ data: { ok: true } }));
    const oy = await signedIn(fake);

    const result = await oy.graphql('{ ok }');

    expect(result).toEqual({ data: { ok: true } });
    expect(graphqlCalls(fake)[0]?.body).toEqual({ query: '{ ok }' });
  });

  it('refreshes the token once after a 401 and repeats the call with the new token', async () => {
    const fake = new FakeServer();
    serveGraphQL(fake, () => json({ data: { ok: true } }));
    const oy = await signedIn(fake);
    const first = fake.currentAccess;
    fake.invalidateAccess();

    const result = await oy.graphql('{ ok }');

    expect(result.data).toEqual({ ok: true });
    expect(fake.refreshCalls).toHaveLength(1);
    const calls = graphqlCalls(fake);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.headers['authorization']).toBe(`Bearer ${first}`);
    expect(calls[1]?.headers['authorization']).toBe(`Bearer ${fake.currentAccess}`);
    expect(calls[1]?.body).toEqual(calls[0]?.body);
  });

  it('a second 401 after the refresh is the answer: no second refresh', async () => {
    const fake = new FakeServer();
    const oy = await signedIn(fake);
    fake.rejectAllRest = true;

    const error = await failure(oy.graphql('{ ok }'));

    expect(error.status).toBe(401);
    expect(fake.refreshCalls).toHaveLength(1);
    expect(graphqlCalls(fake)).toHaveLength(2);
  });

  it('a 400 with errors gives every message, code and parameter', async () => {
    const fake = new FakeServer();
    serveGraphQL(fake, () =>
      json(
        {
          errors: [
            {
              message: 'This endpoint has no field secret.',
              path: ['holiday_requests_list'],
              extensions: { code: 'unknown_field', parameter: 'filter.secret' },
            },
            {
              message: 'Sort on at most 3 fields.',
              extensions: { code: 'too_many_sort_fields', parameter: 'sort' },
            },
            { message: 'Cannot query field "nope" on type "Query".' },
          ],
        },
        400,
      ),
    );
    const oy = await signedIn(fake);

    const error = await failure(oy.graphql('{ nope }'));

    expect(error.kind).toBe('http');
    expect(error.status).toBe(400);
    expect(error.code).toBe('unknown_field');
    expect(error.message).toBe('This endpoint has no field secret. (and 2 more errors)');
    expect(error.graphqlErrors).toEqual([
      {
        message: 'This endpoint has no field secret.',
        code: 'unknown_field',
        parameter: 'filter.secret',
        path: ['holiday_requests_list'],
        extensions: { code: 'unknown_field', parameter: 'filter.secret' },
      },
      {
        message: 'Sort on at most 3 fields.',
        code: 'too_many_sort_fields',
        parameter: 'sort',
        extensions: { code: 'too_many_sort_fields', parameter: 'sort' },
      },
      { message: 'Cannot query field "nope" on type "Query".' },
    ]);
    expect(error.fieldErrors).toEqual({
      'filter.secret': ['This endpoint has no field secret.'],
      sort: ['Sort on at most 3 fields.'],
    });
    expect(error.data).toBeUndefined();
  });

  it('a 400 the server could not parse gives its one message', async () => {
    const fake = new FakeServer();
    serveGraphQL(fake, () => json({ errors: [{ message: 'Cannot parse the query.' }] }, 400));
    const oy = await signedIn(fake);

    const error = await failure(oy.graphql('{'));

    expect(error.message).toBe('Cannot parse the query.');
    expect(error.code).toBeUndefined();
    expect(error.graphqlErrors).toHaveLength(1);
  });

  it('a 200 with errors and partial data also throws, with the partial data on the error', async () => {
    const fake = new FakeServer();
    const data = { holiday_requests: null, people_list: [{ id: 'p-1' }] };
    serveGraphQL(fake, () =>
      json({
        data,
        errors: [{ message: 'No record with this id.', path: ['holiday_requests'] }],
      }),
    );
    const oy = await signedIn(fake);

    const error = await failure(oy.graphql('{ holiday_requests(id: "x") { id } }'));

    expect(error.kind).toBe('http');
    expect(error.status).toBe(200);
    expect(error.message).toBe('No record with this id.');
    expect(error.data).toEqual(data);
    // The records are not printed with the error
    expect(Object.keys(error)).not.toContain('data');
    expect(JSON.stringify(error)).not.toContain('p-1');
    expect(inspect(error)).not.toContain('p-1');
  });

  it('a 429 gives the rate-limit error with Retry-After, the refusal and the daily-limit notice', async () => {
    const fake = new FakeServer();
    const notice = {
      endpoint: 'people',
      message: 'You reached your daily limit.',
      limit: 100,
      returned: 3,
      retry_after: 3600,
    };
    serveGraphQL(fake, () =>
      json(
        {
          data: { holiday_requests_list: null, people_list: [{ id: 'p-1' }] },
          errors: [
            {
              message: 'You reached your daily limit of 100 records.',
              path: ['holiday_requests_list'],
              extensions: { code: 'daily_limit_reached', limit: 100, retry_after: 3600 },
            },
          ],
          extensions: { daily_limit: [notice] },
        },
        429,
        {
          'Retry-After': '3600',
          'RateLimit-Limit': '60',
          'RateLimit-Remaining': '0',
          'RateLimit-Reset': '30',
        },
      ),
    );
    const oy = await signedIn(fake);

    const error = await failure(oy.graphql('{ holiday_requests_list { id } people_list { id } }'));

    expect(error.kind).toBe('http');
    expect(error.status).toBe(429);
    expect(error.code).toBe('daily_limit_reached');
    expect(error.retryAfterSeconds).toBe(3600);
    expect(error.rateLimit).toEqual({ limit: 60, remaining: 0, resetSeconds: 30 });
    expect(error.graphqlErrors[0]?.extensions).toEqual({
      code: 'daily_limit_reached',
      limit: 100,
      retry_after: 3600,
    });
    expect(error.extensions).toEqual({ daily_limit: [notice] });
    expect(oy.lastRateLimit).toEqual({ limit: 60, remaining: 0, resetSeconds: 30 });
    // Nothing is retried by itself
    expect(graphqlCalls(fake)).toHaveLength(1);
  });

  it('a 429 of the rate limiter in the REST shape stays the error it is on REST', async () => {
    const fake = new FakeServer();
    serveGraphQL(fake, () =>
      json({ error: 'rate_limited', message: 'Too many requests.' }, 429, { 'Retry-After': '7' }),
    );
    const oy = await signedIn(fake);

    const error = await failure(oy.graphql('{ ok }'));

    expect(error).toMatchObject({ kind: 'http', status: 429, code: 'rate_limited' });
    expect(error.retryAfterSeconds).toBe(7);
    expect(error.graphqlErrors).toEqual([]);
  });

  it('a 200 without data is a decoding error', async () => {
    const fake = new FakeServer();
    serveGraphQL(fake, () => json({ data: null }));
    const oy = await signedIn(fake);

    const error = await failure(oy.graphql('{ ok }'));

    expect(error.kind).toBe('decoding');
  });

  it('never puts the token, the password, the query or a variable in an error or the request log', async () => {
    const fake = new FakeServer();
    const logs: RequestInfo[] = [];
    const secretValue = `value-${randomBytes(6).toString('hex')}`;
    const query = `query Secret${randomBytes(4).toString('hex')} { ok }`;
    serveGraphQL(fake, () =>
      json({ errors: [{ message: 'Refused.', extensions: { code: 'invalid_request' } }] }, 400),
    );
    const oy = await signedIn(fake, { onRequest: (info) => logs.push(info) });

    const error = await failure(oy.graphql(query, { value: secretValue }));

    const printed = [
      error.message,
      String(error),
      JSON.stringify(error),
      inspect(error, { depth: 10 }),
      JSON.stringify(logs),
    ].join('\n');
    for (const secret of [
      fake.currentAccess,
      fake.currentRefresh,
      fake.password,
      query,
      secretValue,
    ]) {
      expect(printed).not.toContain(secret);
    }
    expect(logs.at(-1)).toMatchObject({ method: 'POST', path: '/graphql', status: 400 });
  });

  it('an aborted call sends nothing and rejects with the reason', async () => {
    const fake = new FakeServer();
    const oy = await signedIn(fake);
    const controller = new AbortController();
    const reason = new Error('stop');
    controller.abort(reason);

    await expect(oy.graphql('{ ok }', undefined, { signal: controller.signal })).rejects.toBe(
      reason,
    );
    expect(graphqlCalls(fake)).toHaveLength(0);
  });

  it('without a session it fails signed out before any request', async () => {
    const fake = new FakeServer();
    const oy = new OrganiseYou({ baseUrl: BASE_URL, fetch: fake.fetch });

    const error = await failure(oy.graphql('{ ok }'));

    expect(error.kind).toBe('signedOut');
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses an empty query and variables that are not an object before any request', async () => {
    const fake = new FakeServer();
    const oy = await signedIn(fake);

    await expect(oy.graphql('  ')).rejects.toThrow(TypeError);
    await expect(oy.graphql('{ ok }', [] as unknown as Record<string, unknown>)).rejects.toThrow(
      TypeError,
    );
    expect(graphqlCalls(fake)).toHaveLength(0);
  });

  it('works with client credentials, and replaces the machine token once after a 401', async () => {
    const clientSecret = randomBytes(32).toString('base64url');
    const tokens = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')];
    let issued = 0;
    const { fetch, calls } = fakeFetch(({ url, headers }) => {
      if (new URL(url).pathname === '/oauth/token') {
        return json({ access_token: tokens[issued++], expires_in: 1800 });
      }
      if (headers['authorization'] !== `Bearer ${tokens[1]}`) {
        return json({ error: 'unauthenticated', message: 'Authentication is required.' }, 401);
      }
      return json({ data: { ok: true } });
    });
    const oy = new OrganiseYou({
      baseUrl: BASE_URL,
      fetch,
      credentials: {
        kind: 'clientCredentials',
        clientId: 'client',
        clientSecret,
        scopes: ['graphql:read'],
      },
    });

    expect((await oy.graphql('{ ok }')).data).toEqual({ ok: true });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      '/oauth/token',
      '/api/acme/graphql',
      '/oauth/token',
      '/api/acme/graphql',
    ]);
  });

  it('works with an API key', async () => {
    const apiKey = randomBytes(32).toString('base64url');
    const { fetch, calls } = fakeFetch(() => json({ data: { ok: true } }));
    const oy = new OrganiseYou({
      baseUrl: BASE_URL,
      fetch,
      credentials: { kind: 'apiKey', apiKey },
    });

    await oy.graphql('{ ok }');

    expect(calls[0]?.headers['authorization']).toBe(`Bearer ${apiKey}`);
    expect(calls[0]?.path).toBe('/graphql');
  });
});
