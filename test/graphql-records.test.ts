import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrganiseYou, OrganiseYouError, type RecordData } from '../src/index.js';
import { BASE_URL, FakeServer, USER, json, type RecordedCall } from './helpers.js';

/*
 * SDK-G2: the GraphQL helpers per list. The recorded examples follow the OrganiseYou server's own GraphQL list tests
 * (tests/Feature/GraphQL/ListFilterTest.php and AggregateFilterTest.php): an endpoint `holiday_requests` with the
 * fields name, status, starts_on and who, and the rows below.
 */

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2030-01-01T10:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

const ROWS = {
  ann: { id: 'rec-ann', name: 'Ann', status: 'Open', starts_on: '2026-11-20' },
  bob: { id: 'rec-bob', name: 'Bob', status: 'Approved', starts_on: '2026-12-01' },
  cy: { id: 'rec-cy', name: 'Cy', status: 'Open', starts_on: '2026-12-10' },
  dee: { id: 'rec-dee', name: 'Dee', status: 'Rejected', starts_on: '2026-12-10' },
  eve: { id: 'rec-eve', name: 'Eve', status: 'Open', starts_on: '2027-01-05' },
} satisfies Record<string, RecordData>;

/** One expected GraphQL request and the server's answer to it. */
interface Exchange {
  query: string;
  variables?: Record<string, unknown>;
  answer: Response | (() => Response);
}

/**
 * Answers `/graphql` from a script, in order: a request that is not the next one expected gets a 500, so the test
 * fails on the answer and on the comparison of the bodies. A token that is not current gets a 401, as on the server.
 */
function script(fake: FakeServer, exchanges: Exchange[]): void {
  let next = 0;
  fake.restOverride = (call) => {
    if (call.path !== '/graphql') return undefined;
    if (call.headers['authorization'] !== `Bearer ${fake.currentAccess}`) {
      return json({ error: 'unauthenticated', message: 'Authentication is required.' }, 401);
    }
    const expected = exchanges[next];
    if (expected === undefined || JSON.stringify(call.body) !== JSON.stringify(bodyOf(expected))) {
      return json({ error: 'unexpected', message: 'Not the request the script expected.' }, 500);
    }
    next++;
    return typeof expected.answer === 'function' ? expected.answer() : expected.answer;
  };
}

function bodyOf(exchange: Exchange): Record<string, unknown> {
  return {
    query: exchange.query,
    ...(exchange.variables === undefined ? {} : { variables: exchange.variables }),
  };
}

function graphqlCalls(fake: FakeServer): RecordedCall[] {
  return fake.calls.filter((call) => call.path === '/graphql');
}

function bodies(fake: FakeServer): unknown[] {
  return graphqlCalls(fake).map((call) => call.body);
}

async function signedIn(fake: FakeServer): Promise<OrganiseYou> {
  const oy = new OrganiseYou({ baseUrl: BASE_URL, fetch: fake.fetch });
  await oy.auth.signIn({ identifier: USER.email, password: fake.password });
  return oy;
}

async function collect(iterable: AsyncIterable<RecordData>): Promise<RecordData[]> {
  const all: RecordData[] = [];
  for await (const item of iterable) all.push(item);
  return all;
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

const FIELDS = ['name', 'status', 'starts_on'] as const;
const SELECTION = 'id name status starts_on';

describe('SDK-G2 list and page', () => {
  it('list sends the filter, sort and page as variables and answers the rows', async () => {
    const fake = new FakeServer();
    const exchanges: Exchange[] = [
      {
        query: `query ($page: Int, $per_page: Int, $filter: [RecordFilter!], $sort: [String!]) { holiday_requests_list(page: $page, per_page: $per_page, filter: $filter, sort: $sort) { ${SELECTION} } }`,
        variables: {
          page: 1,
          per_page: 20,
          filter: [
            { field: 'status', op: 'eq', value: 'Open' },
            { field: 'starts_on', op: 'gte', value: '2026-12-01' },
            { field: 'starts_on', op: 'lt', value: '2027-01-01' },
          ],
          sort: ['-starts_on', 'name'],
        },
        answer: json({ data: { holiday_requests_list: [ROWS.cy] } }),
      },
    ];
    script(fake, exchanges);
    const oy = await signedIn(fake);

    const rows = await oy.graphqlRecords('holiday_requests').list({
      filter: { status: 'Open', starts_on: { gte: '2026-12-01', lt: '2027-01-01' } },
      sort: ['-starts_on', 'name'],
      page: 1,
      perPage: 20,
      fields: FIELDS,
    });

    expect(rows).toEqual([ROWS.cy]);
    expect(bodies(fake)).toEqual(exchanges.map(bodyOf));
  });

  it('maps every operator of the REST filter: values as text, in and not_in as values, null as is_null', async () => {
    const fake = new FakeServer();
    const filter = [
      { field: 'status', op: 'in', values: ['Approved', 'Rejected'] },
      { field: 'name', op: 'not_in', values: ['Ann', 'Use soon'] },
      { field: 'name', op: 'contains', value: 'e' },
      { field: 'days', op: 'gt', value: '12.5' },
      { field: 'days', op: 'lte', value: '20' },
      { field: 'paid', op: 'eq', value: 'true' },
      { field: 'paid', op: 'ne', value: 'false' },
      { field: 'who', op: 'is_null' },
      { field: 'starts_on', op: 'not_null' },
    ];
    script(fake, [
      {
        query: `query ($filter: [RecordFilter!]) { holiday_requests_list(filter: $filter) { id name } }`,
        variables: { filter },
        answer: json({ data: { holiday_requests_list: [] } }),
      },
    ]);
    const oy = await signedIn(fake);

    await oy.graphqlRecords('holiday_requests').list({
      filter: {
        status: { in: ['Approved', 'Rejected'] },
        // Values separated by commas, as REST reads them
        name: { not_in: 'Ann,Use soon', contains: 'e' },
        days: { gt: 12.5, lte: 20 },
        paid: { eq: true, ne: false },
        who: { null: true },
        starts_on: { not_null: true },
      },
      fields: ['name'],
    });

    // One filter per field and operator, in the order of the object
    expect(graphqlCalls(fake)).toHaveLength(1);
  });

  it('sends another value of null or not_null as given, so the server refuses it as on REST', async () => {
    const fake = new FakeServer();
    script(fake, [
      {
        query: `query ($filter: [RecordFilter!]) { holiday_requests_aggregate(filter: $filter) { total } }`,
        variables: { filter: [{ field: 'who', op: 'is_null', value: 'false' }] },
        answer: json(
          {
            errors: [
              {
                message: 'is_null takes true or no value.',
                extensions: { code: 'invalid_filter_value', parameter: 'filter.who' },
              },
            ],
            data: null,
          },
          400,
        ),
      },
    ]);
    const oy = await signedIn(fake);

    const error = await failure(
      oy
        .graphqlRecords('holiday_requests')
        .aggregate({ filter: { who: { null: false as never } } }),
    );

    expect(error.code).toBe('invalid_filter_value');
    expect(graphqlCalls(fake)).toHaveLength(1);
  });

  it('without options sends no arguments and no variables; a sort string is split as REST splits it', async () => {
    const fake = new FakeServer();
    const exchanges: Exchange[] = [
      {
        query: `query { holiday_requests_list { id name } }`,
        answer: json({ data: { holiday_requests_list: [ROWS.ann] } }),
      },
      {
        query: `query ($sort: [String!]) { holiday_requests_list(sort: $sort) { id name } }`,
        variables: { sort: ['-starts_on', 'name'] },
        answer: json({ data: { holiday_requests_list: [ROWS.eve] } }),
      },
      {
        // An empty sort is no sort, as on REST
        query: `query { holiday_requests_list { id name } }`,
        answer: json({ data: { holiday_requests_list: [] } }),
      },
    ];
    script(fake, exchanges);
    const oy = await signedIn(fake);
    const requests = oy.graphqlRecords('holiday_requests');

    await requests.list({ fields: ['name'] });
    await requests.list({ fields: ['name', 'id', 'name'], sort: '-starts_on,name' });
    await requests.list({ fields: ['name'], sort: '' });

    expect(bodies(fake)).toEqual(exchanges.map(bodyOf));
  });

  it('page answers the rows, total, page, perPage and hasMore, and the daily-limit notice of its list', async () => {
    const fake = new FakeServer();
    const notice = {
      endpoint: 'holiday_requests',
      message: 'The daily limit stopped this list.',
      limit: 2,
      returned: 2,
      retry_after: 3600,
    };
    const exchanges: Exchange[] = [
      {
        query: `query ($per_page: Int, $filter: [RecordFilter!]) { holiday_requests_page(per_page: $per_page, filter: $filter) { items { id name } total page per_page has_more } }`,
        variables: { per_page: 2, filter: [{ field: 'status', op: 'eq', value: 'Open' }] },
        answer: json({
          data: {
            holiday_requests_page: {
              items: [ROWS.ann, ROWS.cy],
              total: 3,
              page: 1,
              per_page: 2,
              has_more: true,
            },
          },
          extensions: {
            daily_limit: [{ ...notice, endpoint: 'other_list' }, notice],
          },
        }),
      },
    ];
    script(fake, exchanges);
    const oy = await signedIn(fake);

    const page = await oy
      .graphqlRecords('holiday_requests')
      .page({ perPage: 2, filter: { status: 'Open' }, fields: ['name'] });

    expect(page).toEqual({
      items: [ROWS.ann, ROWS.cy],
      total: 3,
      page: 1,
      perPage: 2,
      hasMore: true,
      dailyLimit: notice,
    });
    expect(bodies(fake)).toEqual(exchanges.map(bodyOf));
  });

  it('an answer that is not in the expected shape is a decoding error', async () => {
    const fake = new FakeServer();
    script(fake, [
      {
        query: `query { holiday_requests_page { items { id name } total page per_page has_more } }`,
        answer: json({ data: { holiday_requests_page: { items: [], total: 0, page: 1 } } }),
      },
      {
        query: `query { holiday_requests_list { id name } }`,
        answer: json({ data: { holiday_requests_list: [{ name: 'No id' }] } }),
      },
    ]);
    const oy = await signedIn(fake);
    const requests = oy.graphqlRecords('holiday_requests');

    expect((await failure(requests.page({ fields: ['name'] }))).kind).toBe('decoding');
    expect((await failure(requests.list({ fields: ['name'] }))).kind).toBe('decoding');
  });
});

describe('SDK-G2 all', () => {
  function pageAnswer(items: RecordData[], page: number, hasMore: boolean): Response {
    return json({
      data: { holiday_requests_page: { items, total: 5, page, per_page: 2, has_more: hasMore } },
    });
  }

  const PAGE_QUERY = `query ($page: Int, $per_page: Int, $sort: [String!]) { holiday_requests_page(page: $page, per_page: $per_page, sort: $sort) { items { id name } total page per_page has_more } }`;

  it('walks page and per_page through every row once and stops at hasMore: false', async () => {
    const fake = new FakeServer();
    const exchanges: Exchange[] = [
      {
        query: PAGE_QUERY,
        variables: { page: 1, per_page: 2, sort: ['name'] },
        answer: pageAnswer([ROWS.ann, ROWS.bob], 1, true),
      },
      {
        query: PAGE_QUERY,
        variables: { page: 2, per_page: 2, sort: ['name'] },
        answer: pageAnswer([ROWS.cy, ROWS.dee], 2, true),
      },
      {
        query: PAGE_QUERY,
        variables: { page: 3, per_page: 2, sort: ['name'] },
        answer: pageAnswer([ROWS.eve], 3, false),
      },
    ];
    script(fake, exchanges);
    const oy = await signedIn(fake);

    const rows = await collect(
      oy.graphqlRecords('holiday_requests').all({ perPage: 2, sort: 'name', fields: ['name'] }),
    );

    expect(rows.map((row) => row['name'])).toEqual(['Ann', 'Bob', 'Cy', 'Dee', 'Eve']);
    expect(bodies(fake)).toEqual(exchanges.map(bodyOf));
  });

  it('stops at limit without asking for another page', async () => {
    const fake = new FakeServer();
    script(fake, [
      {
        query: PAGE_QUERY,
        variables: { page: 1, per_page: 2, sort: ['name'] },
        answer: pageAnswer([ROWS.ann, ROWS.bob], 1, true),
      },
      {
        query: PAGE_QUERY,
        variables: { page: 2, per_page: 2, sort: ['name'] },
        answer: pageAnswer([ROWS.cy, ROWS.dee], 2, true),
      },
    ]);
    const oy = await signedIn(fake);

    const rows = await collect(
      oy
        .graphqlRecords('holiday_requests')
        .all({ perPage: 2, sort: ['name'], fields: ['name'], limit: 3 }),
    );

    expect(rows.map((row) => row['name'])).toEqual(['Ann', 'Bob', 'Cy']);
    expect(graphqlCalls(fake)).toHaveLength(2);

    // A limit at the end of a page asks for no further page either
    fake.calls.length = 0;
    script(fake, [
      {
        query: PAGE_QUERY,
        variables: { page: 1, per_page: 2, sort: ['name'] },
        answer: pageAnswer([ROWS.ann, ROWS.bob], 1, true),
      },
    ]);
    const two = await collect(
      oy
        .graphqlRecords('holiday_requests')
        .all({ perPage: 2, sort: ['name'], fields: ['name'], limit: 2 }),
    );
    expect(two).toHaveLength(2);
    expect(graphqlCalls(fake)).toHaveLength(1);
  });

  it('stops at an empty page even when it says more follow', async () => {
    const fake = new FakeServer();
    script(fake, [
      {
        query: PAGE_QUERY,
        variables: { page: 1, per_page: 2, sort: ['name'] },
        answer: pageAnswer([], 1, true),
      },
    ]);
    const oy = await signedIn(fake);

    const rows = await collect(
      oy.graphqlRecords('holiday_requests').all({ perPage: 2, sort: 'name', fields: ['name'] }),
    );

    expect(rows).toEqual([]);
    expect(graphqlCalls(fake)).toHaveLength(1);
  });
});

describe('SDK-G2 one record and writes', () => {
  it('get, create, update and delete send the id and values as variables', async () => {
    const fake = new FakeServer();
    const values = { name: 'Fay', status: 'Open', starts_on: '2027-02-01' };
    const exchanges: Exchange[] = [
      {
        query: `query ($id: String!) { holiday_requests(id: $id) { ${SELECTION} } }`,
        variables: { id: 'rec-bob' },
        answer: json({ data: { holiday_requests: ROWS.bob } }),
      },
      {
        query: `query ($id: String!) { holiday_requests(id: $id) { ${SELECTION} } }`,
        variables: { id: 'rec-none' },
        answer: json({ data: { holiday_requests: null } }),
      },
      {
        query: `mutation ($data: HolidayRequestsInput!) { create_holiday_requests(data: $data) { ${SELECTION} } }`,
        variables: { data: values },
        answer: json({ data: { create_holiday_requests: { id: 'rec-fay', ...values } } }),
      },
      {
        query: `mutation ($id: String!, $data: HolidayRequestsInput!) { update_holiday_requests(id: $id, data: $data) { ${SELECTION} } }`,
        variables: { id: 'rec-fay', data: { status: 'Approved', starts_on: null } },
        answer: json({
          data: {
            update_holiday_requests: {
              id: 'rec-fay',
              name: 'Fay',
              status: 'Approved',
              starts_on: null,
            },
          },
        }),
      },
      {
        query: `mutation ($id: String!) { delete_holiday_requests(id: $id) }`,
        variables: { id: 'rec-fay' },
        answer: json({ data: { delete_holiday_requests: true } }),
      },
    ];
    script(fake, exchanges);
    const oy = await signedIn(fake);
    const requests = oy.graphqlRecords('holiday_requests');

    expect(await requests.get('rec-bob', { fields: FIELDS })).toEqual(ROWS.bob);
    expect(await requests.get('rec-none', { fields: FIELDS })).toBeNull();
    expect(await requests.create(values, { fields: FIELDS })).toEqual({ id: 'rec-fay', ...values });
    expect(
      await requests.update('rec-fay', { status: 'Approved', starts_on: null }, { fields: FIELDS }),
    ).toMatchObject({ status: 'Approved', starts_on: null });
    await expect(requests.delete('rec-fay')).resolves.toBeUndefined();
    expect(bodies(fake)).toEqual(exchanges.map(bodyOf));
  });

  it('a refused write throws with the server message', async () => {
    const fake = new FakeServer();
    script(fake, [
      {
        query: `mutation ($data: HolidayRequestsInput!) { create_holiday_requests(data: $data) { id name } }`,
        variables: { data: { status: 'Open' } },
        answer: json({
          errors: [{ message: 'The name field is required.', path: ['create_holiday_requests'] }],
          data: { create_holiday_requests: null },
        }),
      },
    ]);
    const oy = await signedIn(fake);

    const error = await failure(
      oy.graphqlRecords('holiday_requests').create({ status: 'Open' }, { fields: ['name'] }),
    );

    expect(error.message).toBe('The name field is required.');
    expect(error.graphqlErrors[0]?.path).toEqual(['create_holiday_requests']);
  });
});

describe('SDK-G2 aggregate', () => {
  it('counts per value with a filter, as the server records it', async () => {
    const fake = new FakeServer();
    const exchanges: Exchange[] = [
      {
        query: `query ($group_by: String, $filter: [RecordFilter!]) { holiday_requests_aggregate(group_by: $group_by, filter: $filter) { total groups { value count } } }`,
        variables: {
          group_by: 'status',
          filter: [{ field: 'starts_on', op: 'gte', value: '2026-12-01' }],
        },
        answer: json({
          data: {
            holiday_requests_aggregate: {
              total: 4,
              groups: [
                { value: 'Approved', count: 1 },
                { value: 'Open', count: 2 },
                { value: 'Rejected', count: 1 },
                { value: null, count: 0 },
              ],
            },
          },
        }),
      },
      {
        query: `query ($filter: [RecordFilter!]) { holiday_requests_aggregate(filter: $filter) { total } }`,
        variables: {
          filter: [
            { field: 'status', op: 'eq', value: 'Open' },
            { field: 'starts_on', op: 'lt', value: '2026-12-31' },
          ],
        },
        answer: json({ data: { holiday_requests_aggregate: { total: 3, groups: null } } }),
      },
      {
        query: `query { holiday_requests_aggregate { total } }`,
        answer: json({ data: { holiday_requests_aggregate: { total: 6 } } }),
      },
    ];
    script(fake, exchanges);
    const oy = await signedIn(fake);
    const requests = oy.graphqlRecords('holiday_requests');

    expect(
      await requests.aggregate({ groupBy: 'status', filter: { starts_on: { gte: '2026-12-01' } } }),
    ).toEqual({
      total: 4,
      groups: [
        { value: 'Approved', count: 1 },
        { value: 'Open', count: 2 },
        { value: 'Rejected', count: 1 },
        { value: null, count: 0 },
      ],
    });
    expect(
      await requests.aggregate({ filter: { status: 'Open', starts_on: { lt: '2026-12-31' } } }),
    ).toEqual({ total: 3, groups: [] });
    expect(await requests.aggregate()).toEqual({ total: 6, groups: [] });
    expect(bodies(fake)).toEqual(exchanges.map(bodyOf));
  });

  it('a refused filter gives the server code and parameter, as on REST', async () => {
    const fake = new FakeServer();
    script(fake, [
      {
        query: `query ($filter: [RecordFilter!]) { holiday_requests_aggregate(filter: $filter) { total } }`,
        variables: { filter: [{ field: 'memo', op: 'eq', value: 'x' }] },
        answer: json(
          {
            errors: [
              {
                message: 'This endpoint has no field memo. Its fields are: status, starts_on, who.',
                extensions: { code: 'unknown_field', parameter: 'filter.memo' },
              },
            ],
            data: null,
          },
          400,
        ),
      },
    ]);
    const oy = await signedIn(fake);

    const error = await failure(
      oy.graphqlRecords('holiday_requests').aggregate({ filter: { memo: 'x' } }),
    );

    expect(error.kind).toBe('http');
    expect(error.status).toBe(400);
    expect(error.code).toBe('unknown_field');
    expect(error.fieldErrors).toEqual({
      'filter.memo': ['This endpoint has no field memo. Its fields are: status, starts_on, who.'],
    });
  });
});

describe('SDK-G2 the same rows over REST and GraphQL', () => {
  it('the same filter and sort give the same rows through records() and graphqlRecords()', async () => {
    const fake = new FakeServer();
    const filter = {
      status: { in: ['Approved', 'Rejected', 'Open'] },
      starts_on: { gte: '2026-12-01' },
    };
    const sort = '-starts_on,name';
    // Recorded: sort=-starts_on,name gives Eve, Cy, Dee, Bob (Ann starts before December)
    const expected = [ROWS.eve, ROWS.cy, ROWS.dee, ROWS.bob];
    script(fake, [
      {
        query: `query ($filter: [RecordFilter!], $sort: [String!]) { holiday_requests_list(filter: $filter, sort: $sort) { ${SELECTION} } }`,
        variables: {
          filter: [
            { field: 'status', op: 'in', values: ['Approved', 'Rejected', 'Open'] },
            { field: 'starts_on', op: 'gte', value: '2026-12-01' },
          ],
          sort: ['-starts_on', 'name'],
        },
        answer: json({ data: { holiday_requests_list: expected } }),
      },
    ]);
    const graphqlOverride = fake.restOverride;
    fake.restOverride = (call) => {
      if (!call.path.startsWith('/rest/holiday_requests/records')) return graphqlOverride?.(call);
      const url = new URL(call.url);
      const recorded = new URLSearchParams();
      for (const value of ['Approved', 'Rejected', 'Open']) {
        recorded.append('filter[status][in][]', value);
      }
      recorded.append('filter[starts_on][gte]', '2026-12-01');
      recorded.append('sort', '-starts_on,name');
      if (url.searchParams.toString() !== recorded.toString()) {
        return json({ error: 'unexpected', message: 'Not the recorded request.' }, 500);
      }
      return json({
        data: expected,
        pagination: { total: 4, page: 1, perPage: 50, links: { previous: null, next: null } },
      });
    };
    const oy = await signedIn(fake);

    const rest = await oy.records('holiday_requests').list({ filter, sort });
    const graphql = await oy
      .graphqlRecords('holiday_requests')
      .list({ filter, sort, fields: FIELDS });

    expect(graphql).toEqual(rest.items);
    expect(graphql.map((row) => row.name)).toEqual(['Eve', 'Cy', 'Dee', 'Bob']);
  });
});

describe('SDK-G2 every field by default', () => {
  const FIELDS_QUERY =
    'query ($type: String!) { __type(name: $type) { fields { name type { kind ofType { kind ofType { kind } } } } } }';
  const TYPE = {
    __type: {
      fields: [
        { name: 'id', type: { kind: 'NON_NULL', ofType: { kind: 'SCALAR', ofType: null } } },
        { name: 'name', type: { kind: 'SCALAR', ofType: null } },
        { name: 'status', type: { kind: 'SCALAR', ofType: null } },
        { name: 'starts_on', type: { kind: 'SCALAR', ofType: null } },
        { name: 'who', type: { kind: 'SCALAR', ofType: null } },
        // Not a value: never selected
        { name: 'links', type: { kind: 'LIST', ofType: { kind: 'OBJECT', ofType: null } } },
      ],
    },
  };
  const LIST = `query { holiday_requests_list { id name status starts_on who } }`;

  it('reads the fields of the type once per session, and again after the session changes', async () => {
    const fake = new FakeServer();
    const exchanges: Exchange[] = [
      {
        query: FIELDS_QUERY,
        variables: { type: 'HolidayRequests' },
        answer: () => json({ data: TYPE }),
      },
      { query: LIST, answer: () => json({ data: { holiday_requests_list: [ROWS.ann] } }) },
      { query: LIST, answer: () => json({ data: { holiday_requests_list: [ROWS.ann] } }) },
    ];
    script(fake, [
      ...exchanges,
      // After signing in again
      ...exchanges.slice(0, 2),
    ]);
    const oy = await signedIn(fake);

    await oy.graphqlRecords('holiday_requests').list();
    await oy.graphqlRecords('holiday_requests').list();
    await oy.auth.signOut();
    await oy.auth.signIn({ identifier: USER.email, password: fake.password });
    await oy.graphqlRecords('holiday_requests').list();

    expect(bodies(fake)).toEqual([...exchanges, ...exchanges.slice(0, 2)].map(bodyOf));
  });

  it('a failed read of the fields is not kept', async () => {
    const fake = new FakeServer();
    script(fake, [
      {
        query: FIELDS_QUERY,
        variables: { type: 'HolidayRequests' },
        answer: () => json({ errors: [{ message: 'Try again.' }] }, 503),
      },
      {
        query: FIELDS_QUERY,
        variables: { type: 'HolidayRequests' },
        answer: () => json({ data: TYPE }),
      },
      { query: LIST, answer: () => json({ data: { holiday_requests_list: [] } }) },
    ]);
    const oy = await signedIn(fake);
    const requests = oy.graphqlRecords('holiday_requests');

    expect((await failure(requests.list())).status).toBe(503);
    expect(await requests.list()).toEqual([]);
    expect(graphqlCalls(fake)).toHaveLength(3);
  });
});

describe('SDK-G2 refusals before any request', () => {
  it('refuses an endpoint name, a field or a groupBy that is not a plain name', async () => {
    const fake = new FakeServer();
    script(fake, []);
    const oy = await signedIn(fake);

    for (const name of ['', 'holiday requests', 'holiday-requests', 'x{ secret }', '1st', 'a"b']) {
      expect(() => oy.graphqlRecords(name)).toThrow(TypeError);
    }
    const requests = oy.graphqlRecords('holiday_requests');
    for (const field of ['name } secret {', 'a b', '', 'starts-on', 'x(id: 1)']) {
      await expect(requests.list({ fields: [field] })).rejects.toThrow(TypeError);
      await expect(requests.get('rec-ann', { fields: [field] })).rejects.toThrow(TypeError);
      await expect(requests.create({}, { fields: [field] })).rejects.toThrow(TypeError);
    }
    await expect(requests.aggregate({ groupBy: 'status } x {' })).rejects.toThrow(TypeError);
    expect(graphqlCalls(fake)).toHaveLength(0);
  });

  it('refuses a wrong page, perPage, limit, operator, empty value list or id', async () => {
    const fake = new FakeServer();
    script(fake, []);
    const oy = await signedIn(fake);
    const requests = oy.graphqlRecords('holiday_requests');
    const fields = ['name'];

    await expect(requests.list({ fields, page: 0 })).rejects.toThrow(RangeError);
    await expect(requests.page({ fields, perPage: 1.5 })).rejects.toThrow(RangeError);
    await expect(collect(requests.all({ fields, limit: 0 }))).rejects.toThrow(RangeError);
    await expect(collect(requests.all({ fields, perPage: -1 }))).rejects.toThrow(RangeError);
    await expect(
      requests.list({ fields, filter: { status: { like: 'O' } as never } }),
    ).rejects.toThrow(RangeError);
    await expect(requests.list({ fields, filter: { status: { in: [] } } })).rejects.toThrow(
      RangeError,
    );
    await expect(requests.aggregate({ filter: { status: { not_in: [] } } })).rejects.toThrow(
      RangeError,
    );
    await expect(requests.get('', { fields })).rejects.toThrow(TypeError);
    await expect(requests.delete('')).rejects.toThrow(TypeError);
    await expect(requests.create(null as never, { fields })).rejects.toThrow(TypeError);
    expect(graphqlCalls(fake)).toHaveLength(0);
  });

  it('puts a value only in the variables, never in the query text', async () => {
    const fake = new FakeServer();
    const evil = '"}) { secret } x: holiday_requests_list(filter: [{field: "a';
    script(fake, [
      {
        query: `query ($filter: [RecordFilter!], $sort: [String!]) { holiday_requests_list(filter: $filter, sort: $sort) { id name } }`,
        variables: {
          filter: [{ field: 'name', op: 'eq', value: evil }],
          sort: [evil],
        },
        answer: json({ data: { holiday_requests_list: [] } }),
      },
      {
        query: `query ($id: String!) { holiday_requests(id: $id) { id name } }`,
        variables: { id: evil },
        answer: json({ data: { holiday_requests: null } }),
      },
    ]);
    const oy = await signedIn(fake);
    const requests = oy.graphqlRecords('holiday_requests');

    await requests.list({ filter: { name: evil }, sort: [evil], fields: ['name'] });
    await requests.get(evil, { fields: ['name'] });

    expect(graphqlCalls(fake)).toHaveLength(2);
    for (const call of graphqlCalls(fake)) {
      expect((call.body as { query: string }).query).not.toContain('secret');
    }
  });

  it('an aborted call sends nothing', async () => {
    const fake = new FakeServer();
    script(fake, []);
    const oy = await signedIn(fake);
    const controller = new AbortController();
    controller.abort(new Error('stopped'));

    await expect(
      oy.graphqlRecords('holiday_requests').page({ fields: ['name'], signal: controller.signal }),
    ).rejects.toThrow('stopped');
    expect(graphqlCalls(fake)).toHaveLength(0);
  });
});
