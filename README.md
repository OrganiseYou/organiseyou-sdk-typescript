# OrganiseYou SDK for TypeScript

A small client for the REST API of one OrganiseYou organization: sign people in, keep their session, and read and write
the records of an endpoint by its name. It runs in browsers and in Node.js, uses the platform's `fetch`, and has no
runtime dependency.

## Install

Node.js 22 or later, or a browser with `fetch` and `AbortController`. The package is ESM only.

```bash
npm install @organiseyou/sdk
```

## Quick start

An organization's API address is `https://<host>/api/<slug>`. Make one client from it, or from the host and the slug:

```ts
import { OrganiseYou, OrganiseYouError } from '@organiseyou/sdk';

const oy = new OrganiseYou({ baseUrl: 'https://api.example.test/api/acme' });
// the same: OrganiseYou.forOrganization('api.example.test', 'acme')

oy.session.onChange((state) => {
  if (state.status === 'signedOut') showLogin(state.reason);
});

await oy.auth.signIn({ identifier: 'user@example.test', password });

const todos = oy.records('todos');
const first = await todos.list({ page: 1, perPage: 50 });
for await (const todo of todos.all()) render(todo);

try {
  const created = await todos.create({ title: 'Buy milk' });
  await todos.update(created.id, { done: true });
  await todos.delete(created.id);
} catch (error) {
  if (error instanceof OrganiseYouError && error.code === 'validation_failed') {
    show(error.fieldErrors['title']);
  } else {
    throw error;
  }
}
```

The address must use `https`. Plain `http` is accepted only for `localhost`, `127.0.0.1`, `::1` and `10.0.2.2` (the
Android emulator's address for the host machine), so a token never travels unencrypted. The client never follows a
redirect.

Other options of `new OrganiseYou({ ... })`:

| Option        | What it does                                                                                                                             |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `fetch`       | A replacement for the platform's `fetch`, for tests or a proxy.                                                                          |
| `timeoutMs`   | The longest a call may take. Defaults to 30 000.                                                                                         |
| `onRequest`   | Called after every request with `{ method, path, status, durationMs }`. The path includes only page number and page size from the query. |
| `tokenStore`  | Where the session is kept. Defaults to memory.                                                                                           |
| `credentials` | Authorizes REST requests with an API key, bearer token, or OAuth client credentials.                                                     |

## Sign in, sign out, register, reset a password

```ts
await oy.auth.signIn({ identifier, password }); // keeps the session
await oy.auth.signOut(); // revokes it on the server, then forgets it here
await oy.auth.register({ name, identifier, password }); // { status: 'verification_sent' }; signs nobody in
await oy.auth.forgotPassword({ identifier, redirectUrl: 'https://app.example.test/reset' });
await oy.auth.resetPassword({ token, password }); // signs nobody in
const me = await oy.auth.me(); // user, organization, roles, permissions, scopes
me.rights?.RIDE?.change; // per list, when the server sends workspaces, rights and record access
```

A reset link ends in `#token=<key>`. Read the key on your reset page, then take it out of the address bar:

```ts
const token = oy.auth.resetTokenFrom(window.location.href); // undefined when the link has no token
history.replaceState(null, '', window.location.pathname);
```

### OAuth sign-in

Use the client ID and redirect URI of a registered public client. The SDK generates the PKCE challenge and verifies the callback state.

```ts
// Before redirecting
const flow = await oy.auth.startOAuth({
  clientId,
  redirectUri: 'https://app.example.test/oauth/callback',
  scopes: ['rest:read', 'rest:write'],
});
sessionStorage.setItem('oy.oauth', JSON.stringify(flow));
window.location.assign(flow.url);

// On the callback page, using the same organization's SDK client
const saved = sessionStorage.getItem('oy.oauth');
if (saved !== null) {
  sessionStorage.removeItem('oy.oauth');
  await oy.auth.completeOAuth(window.location.href, JSON.parse(saved));
  history.replaceState(null, '', window.location.pathname);
}
```

The resulting user session uses the normal token store, automatic refresh, and `auth.signOut()`.

### API keys and machine credentials

```ts
const oy = new OrganiseYou({
  baseUrl,
  credentials: { kind: 'apiKey', apiKey },
});

const machine = new OrganiseYou({
  baseUrl,
  credentials: { kind: 'clientCredentials', clientId, clientSecret },
});
```

Use API keys and client secrets in server-side code. The machine client exchanges its credentials for a bearer token
and replaces it when needed. To use a supplied token, pass `{ kind: 'bearer', accessToken }`. These clients authorize
requests independently of `oy.session`.

## The session

`oy.session.state` is `{ status: 'signedIn', user }` or `{ status: 'signedOut', reason }`. The reason is:

- `none`: nobody has signed in yet;
- `signedOut`: the app called `signOut()`;
- `sessionEnded`: the server ended the session (the refresh token was spent, revoked or expired, the password was
  reset, or the person was removed).

`oy.session.onChange(listener)` returns the function that stops listening. Each listener hears every change once.

Every call to the records renews the access token a minute before it ends, and once more after a `401`. However many
calls need it at the same time, one refresh is sent, and the new tokens are saved before any waiting call goes on. A
refresh token whose refresh has been answered is never sent again. When the server refuses a refresh, the store is cleared, the state
becomes `signedOut` with the reason `sessionEnded`, and every waiting call fails with the error kind `signedOut`.

A refresh whose answer is lost on the network may have spent the token on the server. The next call then finds the
session ended. Two clients that share one store (two processes, a widget extension) are not supported.

## Token stores

| Store                      | Keeps                                                                                   |
| -------------------------- | --------------------------------------------------------------------------------------- |
| `MemoryTokenStore`         | Everything, in memory. The default. A reload or a restart signs out.                    |
| `SessionStorageTokenStore` | The refresh token (with the scope and the user's name and address) in `sessionStorage`. |

```ts
import { OrganiseYou, SessionStorageTokenStore } from '@organiseyou/sdk';

const oy = new OrganiseYou({
  baseUrl: 'https://api.example.test/api/acme',
  tokenStore: new SessionStorageTokenStore(),
});
await oy.session.restore(); // read the store once, at start
```

With `SessionStorageTokenStore` the access token stays in memory, so after a reload the first call refreshes first. No
store writes to `localStorage`, and none is shipped: keep tokens out of it on a shared device. In Node.js, pass your
own store if the session must survive a restart.

To write your own, implement `TokenStore` (`load()`, `save(session)`, `clear()`, all async). A `StoredSession` hides
its tokens when printed or turned into JSON; read `session.accessToken`, `session.refreshToken`, `session.expiresAt`,
`session.scope`, `session.user`, and the optional `session.oauthClientId` to persist it, and build one again with
`new StoredSession({ ... })`. A store that
throws becomes an `OrganiseYouError` of kind `storage`.

## Errors

Every failure is an `OrganiseYouError`:

| Field               | Meaning                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------- |
| `kind`              | `http`, `network`, `timeout`, `decoding`, `signedOut` or `storage`.                               |
| `status`            | The HTTP status, when the server answered.                                                        |
| `code`              | The server's error code, such as `validation_failed`. Absent when the body is not the server's.   |
| `message`           | The server's text, or the SDK's for the other kinds.                                              |
| `fieldErrors`       | The messages of a `422`, per field. Empty otherwise.                                              |
| `retryAfterSeconds` | From the `Retry-After` header.                                                                    |
| `rateLimit`         | `{ limit, remaining, resetSeconds }` from the `RateLimit-*` headers.                              |
| `graphqlErrors`     | Every error of a GraphQL answer, with `message`, `code`, `parameter` and `path`. Empty otherwise. |

`decoding` means the answer was not the expected JSON, such as a proxy's HTML page. A `429` is returned as an error
with `retryAfterSeconds`; the app decides whether to wait. Nothing is retried by itself, apart from the one retry after
a refresh, and a write is never repeated after a network failure, since the server may have done it.

`oy.lastRateLimit` holds the rate limit headers of the latest answer that carried them. An error and the debug output
of a session never hold a token, a password, a request body or a header.

Passing a bad value (an address that is not allowed, a page of 0) throws a `TypeError` or `RangeError` at once.

## Records and paging

```ts
const todos = oy.records('todos'); // by endpoint name; any name is encoded as one path segment

await todos.list({ page: 2, perPage: 20 }); // Page: { items, total, page, perPage, hasNext }
for await (const todo of todos.all({ perPage: 100 })) {
  // every page in turn
}
await todos.get(id);
await todos.create({ title: 'Buy milk' }); // the answer holds the id and the values sent
await todos.update(id, { done: true }); // PUT: only the keys you send change; null clears a value
await todos.delete(id);
```

A record is a `RecordData` with the fields of the answer and its `id`. For an ordinary list, `hasNext` is
`page * perPage < total`. `all()` reads until it has `total` records, receives an empty page, or reads one page
past the last page the latest `total` allows. A list that changes during page-number pagination may skip or repeat
a record. Use `pages()` to read whole pages with their metadata.

### Filter, sort, and include linked records

```ts
const page = await todos.list({
  filter: {
    done: false,
    title: { contains: 'milk' },
    'due date': { gte: '2026-03-01', lt: '2026-04-01' },
    status: { in: ['ready, now', 'queued'] },
  },
  sort: ['-due date', 'title'],
  include: ['project:app-projects'],
  perPage: 25,
});
```

Use aliases from the endpoint. Filters combine with AND. A scalar is shorthand for `eq`, and `null` and
`not_null` take `true`. Arrays for `in` and `not_in` preserve commas inside a value. The server allows up to 10
conditions, three sort fields, and five one-level includes. Sort and include accept a comma-separated string or
an array. Included records appear on each item under `_included`. Use the same options with `all()` or `pages()`.

### Incremental sync

Load the full list and save the last page's `meta.changes_until` as your checkpoint. On later syncs, iterate
`pages({ updatedSince: checkpoint })` and apply both updated records and deleted IDs.

```ts
let nextCheckpoint = checkpoint;
for await (const page of todos.pages({ updatedSince: checkpoint })) {
  for (const todo of page.items) await saveTodo(todo);
  for (const id of page.meta?.deleted ?? []) await removeTodo(id);
  nextCheckpoint = page.meta?.changes_until ?? nextCheckpoint;
}
await saveCheckpoint(nextCheckpoint);
```

The iterator continues through pages that contain only deletions. For manual paging, request the next page number
with the same options and `cursor: page.nextCursor` while `page.hasNext` is true. The cursor is sent to the configured
endpoint. For a full local copy, sync without filters or custom sorting. The server retains deleted IDs for 30 days.

### Dashboards and OpenAPI

```ts
const dashboards = await oy.dashboards.list();
const dashboard = await oy.dashboards.get(dashboardId);
const organizationDocument = await oy.openApi();
const endpointDocument = await oy.openApi('todos');
```

## GraphQL

The organization's GraphQL address takes the same session or credentials as REST: the same refresh after a `401`, the
same errors and the same `signal`. A token needs the scope `graphql:read` (and `graphql:write` to write); an app user's
sign-in already has them, and `clientCredentials` and OAuth sign-in accept them in `scopes`.

### Lists, filter, sort and paging

`oy.graphqlRecords(name)` reads and writes one endpoint. `filter` and `sort` take the same shape as `oy.records(name)`,
so moving a list from REST to GraphQL is a change of helper:

```ts
const requests = oy.graphqlRecords('holiday_requests');

const open = await requests.list({
  filter: { status: 'Open', starts_on: { gte: '2026-12-01' } },
  sort: ['-starts_on', 'name'],
  fields: ['name', 'status', 'starts_on'],
}); // the rows, each with its id

const page = await requests.page({
  page: 2,
  perPage: 20,
  filter: { status: { in: ['Open', 'Approved'] } },
});
// { items, total, page, perPage, hasMore }; total counts every matching record you may see

for await (const request of requests.all({
  filter: { who: { null: true } },
  perPage: 100,
  limit: 500,
})) {
  // page after page, until hasMore is false or 500 records were read
}

await requests.get(id, { fields: ['name'] }); // null when the server answers none
await requests.create({ name: 'Ann', status: 'Open' }, { fields: ['name'] });
await requests.update(id, { status: 'Approved' });
await requests.delete(id);
```

- **Filter:** a scalar is short for `eq`; the operators are `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `contains`, `in`,
  `not_in`, `null` and `not_null`, as on REST. Values are sent as text and read by the field's type: dates
  `2026-12-01`, numbers `12.5`, `true`/`false`. `in` and `not_in` take a list or values separated by commas. Filters
  combine with AND.
- **Sort:** field names in priority order, `-` for descending, as a list or separated by commas.
- **Paging:** `page` from 1 and `perPage` up to 200 (the server's default is 50). `page()` answers `total` and
  `hasMore`; `dailyLimit` is there when the page stopped at the person's daily limit. `all()` stops when `hasMore` is
  false, at an empty page, or at `limit` records.
- **Fields:** `fields` picks the fields to read; the `id` is always read. Without it every field the session may read
  is read: the SDK asks the server once for the fields of the endpoint and keeps the answer until the session changes.
- The server allows at most 10 filters, 100 values in a list and 3 sort fields. A refused filter or sort throws an
  `OrganiseYouError` with status `400`, the server's `code` (such as `unknown_field` or `operator_not_allowed`) and
  the message under its parameter in `fieldErrors`, such as `fieldErrors['filter.status']` or `fieldErrors.sort`.

The endpoint name and every name in `fields` and `groupBy` must be plain names (letters, digits and underscores, not
starting with a digit), or the call throws a `TypeError` before anything is sent. Every value, id and filter is sent
as a GraphQL variable, never written into the query.

### Counts and totals

```ts
const { total, groups } = await requests.aggregate({
  groupBy: 'status',
  filter: { starts_on: { gte: '2026-12-01' } },
});
// total: 4, groups: [{ value: 'Approved', count: 1 }, { value: 'Open', count: 2 }, { value: 'Rejected', count: 1 }]
```

`aggregate()` counts the matching records the session may see, without reading them. Without `groupBy` only `total`
is counted and `groups` is empty. It needs GraphQL's "other" access on the endpoint.

### Your own queries

```ts
const { data, extensions } = await oy.graphql<{ holiday_requests_aggregate: { total: number } }>(
  'query ($f: [RecordFilter!]) { holiday_requests_aggregate(filter: $f) { total } }',
  { f: [{ field: 'status', op: 'eq', value: 'Open' }] },
);
```

`oy.graphql(query, variables, { operationName, signal })` sends one query or mutation and answers `data` and, when
the server sends them, `extensions` (such as `daily_limit` notices). Put values in `variables`, not in the query. On
GraphQL, REST's `null` operator is called `is_null`. An answer with `errors` throws an `OrganiseYouError`, also a
`200` with partial `data`: every error is in `graphqlErrors` with its `message`, `code`, `parameter` and `path`, and
the partial `data` and the `extensions` are on the error but not printed when it is logged. A `429` keeps
`retryAfterSeconds` and the daily-limit refusal.

## Cancel and time out

Every call takes an optional `signal`. An aborted call rejects with the signal's reason, as `fetch` does, and no request
is sent after the abort. A call that takes longer than `timeoutMs` fails with kind `timeout`.

```ts
const controller = new AbortController();
const page = todos.list({ signal: controller.signal });
controller.abort();
```

## Typed records: the generator

`organiseyou generate` turns the OpenAPI document of your organization into TypeScript, so a wrong field name, or a call
the endpoint does not have, fails to compile. It is part of the package (a `bin` named `organiseyou`), runs on Node.js 22
or later, and the code it writes needs nothing but this package: it has only type imports from it.

```bash
# Once: read the document with the login of one of your app's users, and keep it beside your code
npx organiseyou generate --url https://api.example.test/api/acme --login --save openapi.json --out src/organiseyou

# Whenever the endpoints change, and in your own CI to see that the code is current (--check writes nothing)
npx organiseyou generate --input openapi.json --out src/organiseyou
npx organiseyou generate --input openapi.json --out src/organiseyou --check
```

```ts
import { OrganiseYou } from '@organiseyou/sdk';
import { createApi, type Todos } from './organiseyou/index.js';

const oy = new OrganiseYou({ baseUrl: 'https://api.example.test/api/acme' });
const api = createApi(oy);

const todo: Todos = await api.todos.create({ title: 'Buy milk' }); // Promise<Todos>
await api.todos.update(todo.id, { done: true }); // only the fields an update may set
for await (const each of api.todos.all()) render(each);

await api.todos.create({ titel: 'x' }); // does not compile: no field `titel`
await api.todos.create({}); // does not compile: `title` is required
await api.reports.create({ title: 'x' }); // does not compile: `reports` has no create
await api.todos.update(todo.id, { number: '9' }); // does not compile: `number` is read only
```

Each generated method calls the client you made (`oy.records('todos')`), so the session, the refresh, the paging and
the errors are the core's. With current OpenAPI documents, generated list methods check filter fields, operators,
sortable fields, and include targets. Use an array to sort or include more than one field with generated methods.

| Option               | What it does                                                                                                           |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `--input <file>`     | A saved `openapi.json`. The recommended way.                                                                           |
| `--url <address>`    | Reads `<address>/rest/openapi.json`, the API address of your organization. `https`, or `http` for this machine only.   |
| `--token-env <NAME>` | With `--url`: the environment variable that holds an access token. Defaults to `ORGANISEYOU_TOKEN`.                    |
| `--login`            | With `--url`: asks for an e-mail address and a password on the terminal (not shown), signs in, reads, signs out.       |
| `--save <file>`      | With `--url`: writes the document to a file. It holds no credential.                                                   |
| `--out <folder>`     | Where to write. Required.                                                                                              |
| `--check`            | Writes nothing and exits with 1 when the code in `--out` is not what a run would write, and with 0 when it is current. |

There is no option for a token or a password, because arguments end up in shell history and process lists. The document
is per person: it holds the operations and fields the login may use. Generate with the login of a person of the same
kind as your app's users, not an owner's, so the code has the operations your users have; never type an owner's
password for this.

**What it writes.** In `--out`: `models.ts` (an `interface` for each record, input and update schema), `endpoints.ts` (a
class for each endpoint, with only the operations that are switched on), `index.ts` (`createApi(oy)` and the `Api`
type) and `.organiseyou-generated.json` (the generator's version, the SHA-256 of the document and its revision when it
has one, and the files). The files are the same on every run for the same document: sorted, and with no date.

- A field keeps its alias as its key, quoted when it is not a plain name (`'due date'`), also for a reserved word. A name
  that starts with a digit gets a `_` in front (`_2024Goals`), and a name that is taken gets a number.
- Every field of a record is optional and may be `null`, except `id`. A field the app cannot write is `readonly` in the
  record and is not in the input or the update. In an update, a missing property keeps the value and `null` clears it.
- `create` answers with the record the server sends: the id, the values you sent, and `assigned_to`. Read the record
  with `get` when you need what the server sets.

| Schema                                                                                                      | TypeScript                  |
| ----------------------------------------------------------------------------------------------------------- | --------------------------- |
| text, e-mail, address, phone, time, date, date and time, decimal, currency, percent, id of a related record | `string`                    |
| integer                                                                                                     | `number` (exact up to 2^53) |
| boolean                                                                                                     | `boolean`                   |
| list of ids (related records, assigned to)                                                                  | `string[]`                  |
| anything else, or a shape the generator does not know (it prints a warning)                                 | `JsonValue`                 |

Decimals and dates stay strings: a decimal is exact that way, and the SDK does not check an e-mail address or a time
(the server does, and answers `422`).

**Safe to run again.** Every generated file starts with a line that says it is generated. The generator writes only into
`--out`, and refuses to touch a folder that holds anything it did not write (so it never overwrites your code, and a
folder with your own files in it is an error). It builds the whole result before it replaces a file, leaves a file alone
when its text did not change, and deletes the generated files of an earlier run that the new output no longer has.

**What it never writes.** No token, password, `Authorization` header or e-mail address: not in the code, not in the
manifest, not in `--save`, and no cache. The descriptions of the document are not copied into the code either, since
they are free text. With `--login` the password is read without echo, goes only to the sign-in of this package, and the
generator signs out when it is done.

## Not there yet

- Typed GraphQL.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md). The changes of each version are in [CHANGELOG.md](CHANGELOG.md).
