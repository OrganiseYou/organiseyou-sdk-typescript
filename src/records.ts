import type { RequestOptions } from './auth.js';
import { OrganiseYouError } from './error.js';
import { encodeSegment } from './path.js';
import type { SessionEngine } from './session.js';

/** A record as the server sends it: the fields of the endpoint, and its `id`. */
export interface RecordData {
  id: string;
  /**
   * Whether the signed-in person may change this record. Sent on every row of a REST list or get answer to a token
   * with `rest:write`; not on GraphQL rows nor on linked records in `meta.included`, and absent from an OrganiseYou
   * release without it.
   */
  _can_change?: boolean;
  [field: string]: unknown;
}

/** The values to create or change a record with. */
export type RecordValues = Record<string, unknown>;

/** One page of a list. */
export interface Page<T> {
  items: T[];
  /** How many records the list has in all. */
  total: number;
  page: number;
  perPage: number;
  /** Whether another page follows. A sync may have more pages of deleted IDs after the last record. */
  hasNext: boolean;
  links?: PageLinks;
  meta?: ListMeta;
  /** The continuation of a list with `updatedSince`. */
  nextCursor?: string;
}

export interface PageLinks {
  first?: string;
  last?: string;
  previous?: string | null;
  next?: string | null;
}

export interface DailyLimitNotice {
  message: string;
  limit: number;
  returned: number;
  retry_after: number;
}

export interface ListMeta {
  changes_until?: string;
  deleted?: string[];
  deleted_total?: number;
  daily_limit?: DailyLimitNotice;
  included?: Record<string, { daily_limit?: DailyLimitNotice }>;
}

export type FilterValue = string | number | boolean;

export interface FilterOperators {
  eq?: FilterValue;
  ne?: FilterValue;
  gt?: FilterValue;
  gte?: FilterValue;
  lt?: FilterValue;
  lte?: FilterValue;
  contains?: string;
  in?: string | readonly FilterValue[];
  not_in?: string | readonly FilterValue[];
  null?: true;
  not_null?: true;
}

export type ListFilter = Readonly<Record<string, FilterValue | FilterOperators>>;

export interface ListOptions extends AllOptions {
  /** The page to read, from 1. Defaults to 1. */
  page?: number;
  /** Send back the previous page's `nextCursor` when paging a sync manually. */
  cursor?: string;
}

export interface AllOptions extends RequestOptions {
  /** The page size of each request. Defaults to the server's, which is 50. */
  perPage?: number;
  /** Conditions on endpoint field aliases. Use a scalar for equality or name one or more operators. */
  filter?: ListFilter;
  /** Field aliases in priority order, prefixed with `-` for descending. */
  sort?: string | readonly string[];
  /** Link aliases, optionally written `alias:endpoint` to choose a linked endpoint. */
  include?: string | readonly string[];
  /** An ISO 8601 instant with an offset, normally the last sync's `meta.changes_until`. */
  updatedSince?: string;
}

/** The page size the server uses when a call does not name one. */
const DEFAULT_PER_PAGE = 50;

/** The records of one endpoint, by its name: `oy.records('todos')`. */
export class Records {
  readonly #engine: SessionEngine;
  readonly #name: string;
  readonly #base: string;

  /** Made by `OrganiseYou.records()`; not for apps. */
  constructor(engine: SessionEngine, name: string) {
    this.#engine = engine;
    this.#name = name;
    this.#base = `/rest/${encodeSegment(name, 'The endpoint name')}`;
  }

  /** Reads one page. */
  async list(options: ListOptions = {}): Promise<Page<RecordData>> {
    return (await this.#page(options)).page;
  }

  /**
   * Reads every record, page after page, as the caller asks for them. It stops when it has `total` records, when a
   * page comes back empty, or one page after the last page the latest `total` allows. A list that changes while it
   * is read may skip or repeat a record.
   */
  async *all(options: AllOptions = {}): AsyncGenerator<RecordData, void, undefined> {
    for await (const page of this.pages(options)) yield* page.items;
  }

  /** Reads each page in order. With `updatedSince`, includes pages that hold only deleted IDs. */
  async *pages(options: AllOptions = {}): AsyncGenerator<Page<RecordData>, void, undefined> {
    const request = { ...options };
    const { perPage, updatedSince } = request;
    const parameters = listParameters(request);
    let pageSize: number | undefined = perPage;
    let seen = 0;
    for (let number = 1; ; number++) {
      const { page, reportedPerPage } = await this.#page({ ...request, page: number }, parameters);

      if (updatedSince !== undefined) {
        const { nextCursor } = page;
        yield page;
        if (nextCursor === undefined) return;
        parameters.set('cursor', nextCursor);
        continue;
      }

      seen += page.items.length;
      // Without a page size of its own, the call holds the one the server used for the first page
      pageSize ??= reportedPerPage ?? page.items.length;
      const lastPage = Math.ceil(page.total / Math.max(pageSize, 1));
      const done = page.items.length === 0 || seen >= page.total || number >= lastPage + 1;
      yield page;
      if (done) return;
    }
  }

  async get(id: string, options: RequestOptions = {}): Promise<RecordData> {
    const answer = await this.#engine.authorized({
      method: 'GET',
      path: `${this.#base}/record/${encodeSegment(id, 'The record id')}`,
      signal: options.signal,
    });
    return toRecord(answer);
  }

  /** Creates a record. The answer holds the `id` and the values sent, not every field the server sets. */
  async create(values: RecordValues, options: RequestOptions = {}): Promise<RecordData> {
    const answer = await this.#engine.authorized({
      method: 'POST',
      path: `${this.#base}/record`,
      body: toBody(values),
      signal: options.signal,
    });
    return toRecord(answer);
  }

  /** Changes a record: only the keys of `values` are sent, and `null` clears a value. */
  async update(
    id: string,
    values: RecordValues,
    options: RequestOptions = {},
  ): Promise<RecordData> {
    const answer = await this.#engine.authorized({
      method: 'PUT',
      path: `${this.#base}/record/${encodeSegment(id, 'The record id')}`,
      body: toBody(values),
      signal: options.signal,
    });
    return toRecord(answer);
  }

  async delete(id: string, options: RequestOptions = {}): Promise<void> {
    await this.#engine.authorized({
      method: 'DELETE',
      path: `${this.#base}/record/${encodeSegment(id, 'The record id')}`,
      signal: options.signal,
    });
  }

  async #page(
    options: ListOptions,
    parameters = listParameters(options),
  ): Promise<{ page: Page<RecordData>; reportedPerPage?: number }> {
    const { page, perPage, updatedSince } = options;
    if (page !== undefined) wholeNumberFrom1(page, 'page');
    if (perPage !== undefined) wholeNumberFrom1(perPage, 'perPage');

    const answer = await this.#engine.authorized({
      method: 'GET',
      path: `${this.#base}/records`,
      query: { page, perPage, parameters },
      signal: options.signal,
    });

    if (!isObject(answer) || !Array.isArray(answer['data']) || !isObject(answer['pagination'])) {
      throw notShaped(`The list of ${this.#name} is not in the expected shape.`);
    }
    const pagination = answer['pagination'];
    const total = pagination['total'];
    if (typeof total !== 'number' || !Number.isInteger(total) || total < 0) {
      throw notShaped(`The list of ${this.#name} has no total.`);
    }
    const items = answer['data'].map((item) => toRecord(item));
    const reported = positiveInteger(pagination['perPage']);
    const perPageUsed = reported ?? perPage ?? DEFAULT_PER_PAGE;
    const pageNumber = positiveInteger(pagination['page']) ?? page ?? 1;
    const links = readLinks(pagination['links']);
    const nextCursor = updatedSince === undefined ? undefined : syncCursor(links, page ?? 1);
    const meta = isObject(answer['meta']) ? (answer['meta'] as ListMeta) : undefined;
    if (
      updatedSince !== undefined &&
      (typeof meta?.changes_until !== 'string' ||
        !Array.isArray(meta.deleted) ||
        meta.deleted.some((id) => typeof id !== 'string') ||
        typeof meta.deleted_total !== 'number' ||
        !Number.isInteger(meta.deleted_total) ||
        meta.deleted_total < meta.deleted.length)
    ) {
      throw notShaped('The sync page has no valid change metadata.');
    }
    const result: { page: Page<RecordData>; reportedPerPage?: number } = {
      page: {
        items,
        total,
        page: pageNumber,
        perPage: perPageUsed,
        hasNext:
          updatedSince === undefined ? pageNumber * perPageUsed < total : nextCursor !== undefined,
        ...(links === undefined ? {} : { links }),
        ...(meta === undefined ? {} : { meta }),
        ...(nextCursor === undefined ? {} : { nextCursor }),
      },
    };
    if (reported !== undefined) result.reportedPerPage = reported;
    return result;
  }
}

function listParameters(options: ListOptions): URLSearchParams {
  const parameters = new URLSearchParams();
  for (const [field, condition] of Object.entries(options.filter ?? {})) {
    const key = `filter[${field}]`;
    if (typeof condition !== 'object') {
      parameters.append(key, String(condition));
      continue;
    }
    for (const [operator, value] of Object.entries(condition)) {
      if (value === undefined) continue;
      const operatorKey = `${key}[${operator}]`;
      if (Array.isArray(value)) {
        if (value.length === 0) throw new RangeError(`${operatorKey} needs at least one value.`);
        for (const item of value) parameters.append(`${operatorKey}[]`, String(item));
      } else {
        parameters.append(operatorKey, String(value));
      }
    }
  }
  for (const name of ['sort', 'include'] as const) {
    const value = options[name];
    if (value !== undefined) {
      const joined = typeof value === 'string' ? value : value.join(',');
      if (joined !== '') parameters.set(name, joined);
    }
  }
  if (options.updatedSince !== undefined) parameters.set('updated_since', options.updatedSince);
  if (options.cursor !== undefined) parameters.set('cursor', options.cursor);
  return parameters;
}

function readLinks(value: unknown): PageLinks | undefined {
  if (!isObject(value)) return undefined;
  const links: PageLinks = {};
  for (const name of ['first', 'last'] as const) {
    if (typeof value[name] === 'string') links[name] = value[name];
  }
  for (const name of ['previous', 'next'] as const) {
    if (value[name] === null || typeof value[name] === 'string') links[name] = value[name];
  }
  return links;
}

function syncCursor(links: PageLinks | undefined, page: number): string | undefined {
  if (links?.next === null) return undefined;
  const invalid = 'The sync page has no valid continuation.';
  if (links?.next === undefined) throw notShaped(invalid);
  // Use only the cursor from the link. The next request is built against the same configured endpoint.
  let next: URL;
  try {
    next = new URL(links.next, 'https://example.test');
  } catch {
    throw notShaped(invalid);
  }
  const cursors = next.searchParams.getAll('cursor');
  if (next.searchParams.get('page') !== String(page + 1) || cursors.length !== 1 || !cursors[0]) {
    throw notShaped(invalid);
  }
  return cursors[0];
}

function wholeNumberFrom1(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a whole number of 1 or more.`);
  }
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function notShaped(message: string): OrganiseYouError {
  return new OrganiseYouError({ kind: 'decoding', message });
}

function toRecord(value: unknown): RecordData {
  if (!isObject(value) || typeof value['id'] !== 'string') {
    throw notShaped('The answer is not a record with an id.');
  }
  return value as RecordData;
}

function toBody(values: RecordValues): RecordValues {
  if (!isObject(values)) throw new TypeError('The values must be an object.');
  return values;
}
