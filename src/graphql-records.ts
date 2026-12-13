import type { RequestOptions } from './auth.js';
import { OrganiseYouError } from './error.js';
import {
  sendGraphQL,
  type GraphQLDailyLimitNotice,
  type GraphQLExtensions,
  type GraphQLVariables,
} from './graphql.js';
import type {
  FilterOperators,
  FilterValue,
  ListFilter,
  RecordData,
  RecordValues,
} from './records.js';
import type { SessionEngine } from './session.js';

/** The fields to read. Without them every field the session may read is read; `id` is always read. */
export interface GraphQLFieldsOptions extends RequestOptions {
  /** Field aliases, as the endpoint names them. */
  fields?: readonly string[];
}

/** The filter and sort of a GraphQL list: the same shape as the REST list's, so `records()` and `graphqlRecords()` agree. */
export interface GraphQLQueryOptions extends GraphQLFieldsOptions {
  /** Conditions on endpoint field aliases. Use a scalar for equality or name one or more operators. */
  filter?: ListFilter;
  /** Field aliases in priority order, prefixed with `-` for descending: `'-starts_on,name'` or a list. At most 3. */
  sort?: string | readonly string[];
}

export interface GraphQLListOptions extends GraphQLQueryOptions {
  /** The page to read, from 1. Defaults to the server's, which is 1. */
  page?: number;
  /** The page size. Defaults to the server's, which is 50; the server reads at most 200. */
  perPage?: number;
}

export interface GraphQLAllOptions extends GraphQLQueryOptions {
  /** The page size of each request. Defaults to the server's, which is 50; the server reads at most 200. */
  perPage?: number;
  /** Stop after this many records. */
  limit?: number;
}

/** One page of a GraphQL list, from `<name>_page`. */
export interface GraphQLPage<T> {
  items: T[];
  /** Every matching record the session may see. */
  total: number;
  page: number;
  perPage: number;
  /** Whether another page follows. */
  hasMore: boolean;
  /** Present when the page stopped at the person's daily limit. */
  dailyLimit?: GraphQLDailyLimitNotice;
}

export interface AggregateOptions extends RequestOptions {
  /** A field alias to count per value. Without it only `total` is counted. */
  groupBy?: string;
  /** Count only the matching records. The same shape as a list's filter. */
  filter?: ListFilter;
}

export interface AggregateGroup {
  /** The value of the `groupBy` field, as text, or `null` for records without one. */
  value: string | null;
  count: number;
}

/** Counts of `<name>_aggregate`. */
export interface AggregateResult {
  /** The matching records the session may see. */
  total: number;
  /** One entry per value of `groupBy`; empty without `groupBy`. */
  groups: AggregateGroup[];
}

/** One entry of the server's `filter: [RecordFilter!]`. */
interface RecordFilter {
  field: string;
  op: string;
  value?: string;
  values?: string[];
}

/** The fields of an endpoint's type, by endpoint name, shared by the helpers of one client. */
export type FieldCache = Map<string, Promise<readonly string[]>>;

/** A GraphQL name: no space, quote, brace or other character that could change the query text. */
const PLAIN_NAME = /^[_A-Za-z][_0-9A-Za-z]*$/;

/** The operators of `FilterOp`, by their REST name. REST's `null` is `is_null` on GraphQL. */
const OPERATORS: Readonly<Record<keyof FilterOperators, string>> = {
  eq: 'eq',
  ne: 'ne',
  gt: 'gt',
  gte: 'gte',
  lt: 'lt',
  lte: 'lte',
  contains: 'contains',
  in: 'in',
  not_in: 'not_in',
  null: 'is_null',
  not_null: 'not_null',
};
const LIST_OPERATORS = new Set(['in', 'not_in']);
const VALUELESS_OPERATORS = new Set(['null', 'not_null']);

const FIELDS_QUERY =
  'query ($type: String!) { __type(name: $type) { fields { name type { kind ofType { kind ofType { kind } } } } } }';

/**
 * The records of one endpoint over GraphQL, by its name: `oy.graphqlRecords('holiday_requests')`. The query text is
 * built from the endpoint name and field names, which must be plain names; every value is sent as a variable.
 */
export class GraphQLRecords {
  readonly #engine: SessionEngine;
  readonly #name: string;
  readonly #fieldCache: FieldCache;

  /** Made by `OrganiseYou.graphqlRecords()`; not for apps. */
  constructor(engine: SessionEngine, name: string, fieldCache: FieldCache = new Map()) {
    this.#name = plainName(name, 'The endpoint name');
    this.#engine = engine;
    this.#fieldCache = fieldCache;
  }

  /** Reads one page of rows with `<name>_list`. */
  async list(options: GraphQLListOptions = {}): Promise<RecordData[]> {
    const field = `${this.#name}_list`;
    const { declarations, arguments_, variables } = listArguments(options);
    const selection = await this.#selection(options);
    const { data } = await this.#send(
      `query${declarations} { ${field}${arguments_} { ${selection} } }`,
      variables,
      options,
    );
    const rows = data[field];
    if (!Array.isArray(rows))
      throw notShaped(`The list of ${this.#name} is not in the expected shape.`);
    return rows.map(toRecord);
  }

  /** Reads one page with `<name>_page`: the rows, the total, and whether another page follows. */
  async page(options: GraphQLListOptions = {}): Promise<GraphQLPage<RecordData>> {
    const field = `${this.#name}_page`;
    const { declarations, arguments_, variables } = listArguments(options);
    const selection = await this.#selection(options);
    const { data, extensions } = await this.#send(
      `query${declarations} { ${field}${arguments_} { items { ${selection} } total page per_page has_more } }`,
      variables,
      options,
    );
    const answer = data[field];
    if (
      !isObject(answer) ||
      !Array.isArray(answer['items']) ||
      !isCount(answer['total']) ||
      !isPositive(answer['page']) ||
      !isPositive(answer['per_page']) ||
      typeof answer['has_more'] !== 'boolean'
    ) {
      throw notShaped(`The page of ${this.#name} is not in the expected shape.`);
    }
    const dailyLimit = extensions?.daily_limit?.find((notice) => notice.endpoint === this.#name);
    return {
      items: answer['items'].map(toRecord),
      total: answer['total'],
      page: answer['page'],
      perPage: answer['per_page'],
      hasMore: answer['has_more'],
      ...(dailyLimit === undefined ? {} : { dailyLimit }),
    };
  }

  /**
   * Reads every matching record, page after page with `<name>_page`, as the caller asks for them. It stops when a
   * page says no other follows, when a page comes back empty, or after `limit` records. A list that changes while it
   * is read may skip or repeat a record.
   */
  async *all(options: GraphQLAllOptions = {}): AsyncGenerator<RecordData, void, undefined> {
    const { limit, ...rest } = options;
    if (limit !== undefined) wholeNumberFrom1(limit, 'limit');
    // Checked once, before the first request
    listArguments(rest);
    let seen = 0;
    for (let number = 1; ; number++) {
      const page = await this.page({ ...rest, page: number });
      for (const item of page.items) {
        yield item;
        seen++;
        if (limit !== undefined && seen >= limit) return;
      }
      if (!page.hasMore || page.items.length === 0) return;
    }
  }

  /** Reads one record by its id with `<name>(id)`: `null` when the server answers none. */
  async get(id: string, options: GraphQLFieldsOptions = {}): Promise<RecordData | null> {
    recordId(id);
    const selection = await this.#selection(options);
    const { data } = await this.#send(
      `query ($id: String!) { ${this.#name}(id: $id) { ${selection} } }`,
      { id },
      options,
    );
    const row = data[this.#name];
    return row === null || row === undefined ? null : toRecord(row);
  }

  /** Creates a record with `create_<name>(data)`, and answers the fields asked for. */
  async create(values: RecordValues, options: GraphQLFieldsOptions = {}): Promise<RecordData> {
    const field = `create_${this.#name}`;
    const selection = await this.#selection(options);
    const { data } = await this.#send(
      `mutation ($data: ${this.#inputType()}!) { ${field}(data: $data) { ${selection} } }`,
      { data: toValues(values) },
      options,
    );
    return toRecord(data[field]);
  }

  /** Changes a record with `update_<name>(id, data)`: only the keys of `values` are sent, and `null` clears a value. */
  async update(
    id: string,
    values: RecordValues,
    options: GraphQLFieldsOptions = {},
  ): Promise<RecordData> {
    recordId(id);
    const field = `update_${this.#name}`;
    const selection = await this.#selection(options);
    const { data } = await this.#send(
      `mutation ($id: String!, $data: ${this.#inputType()}!) { ${field}(id: $id, data: $data) { ${selection} } }`,
      { id, data: toValues(values) },
      options,
    );
    return toRecord(data[field]);
  }

  /** Deletes a record with `delete_<name>(id)`. */
  async delete(id: string, options: RequestOptions = {}): Promise<void> {
    recordId(id);
    const field = `delete_${this.#name}`;
    const { data } = await this.#send(
      `mutation ($id: String!) { ${field}(id: $id) }`,
      { id },
      options,
    );
    if (data[field] !== true)
      throw notShaped(`The delete of ${this.#name} is not in the expected shape.`);
  }

  /** Counts the matching records with `<name>_aggregate`, in all and per value of `groupBy`. */
  async aggregate(options: AggregateOptions = {}): Promise<AggregateResult> {
    const field = `${this.#name}_aggregate`;
    const { groupBy } = options;
    if (groupBy !== undefined) plainName(groupBy, 'groupBy');
    const filter = options.filter === undefined ? undefined : recordFilters(options.filter);
    const declarations: string[] = [];
    const arguments_: string[] = [];
    const variables: Record<string, unknown> = {};
    if (groupBy !== undefined) {
      declarations.push('$group_by: String');
      arguments_.push('group_by: $group_by');
      variables['group_by'] = groupBy;
    }
    if (filter !== undefined) {
      declarations.push('$filter: [RecordFilter!]');
      arguments_.push('filter: $filter');
      variables['filter'] = filter;
    }
    const selection = groupBy === undefined ? 'total' : 'total groups { value count }';
    const { data } = await this.#send(
      `query${declare(declarations)} { ${field}${wrap(arguments_)} { ${selection} } }`,
      variables,
      options,
    );
    const answer = data[field];
    const groups = isObject(answer) ? (answer['groups'] ?? []) : undefined;
    if (
      !isObject(answer) ||
      !isCount(answer['total']) ||
      !Array.isArray(groups) ||
      !groups.every(
        (group) =>
          isObject(group) &&
          (group['value'] === null || typeof group['value'] === 'string') &&
          isCount(group['count']),
      )
    ) {
      throw notShaped(`The counts of ${this.#name} are not in the expected shape.`);
    }
    return {
      total: answer['total'],
      groups: (groups as Record<string, unknown>[]).map((group) => ({
        value: group['value'] as string | null,
        count: group['count'] as number,
      })),
    };
  }

  #send(
    query: string,
    variables: GraphQLVariables,
    options: RequestOptions,
  ): Promise<{ data: Record<string, unknown>; extensions?: GraphQLExtensions }> {
    return sendGraphQL<Record<string, unknown>>(
      this.#engine,
      query,
      Object.keys(variables).length === 0 ? undefined : variables,
      signalOnly(options),
    );
  }

  /** The selection of a record: `id` and the fields asked for, or every field of the type when none are named. */
  async #selection(options: GraphQLFieldsOptions): Promise<string> {
    const named = options.fields;
    if (named !== undefined) {
      if (!Array.isArray(named)) throw new TypeError('fields must be a list of field names.');
      const fields: readonly string[] = named;
      for (const field of fields) plainName(field, 'A field name');
      return ['id', ...new Set(fields.filter((field) => field !== 'id'))].join(' ');
    }
    const fields = await this.#typeFields(options);
    return ['id', ...fields.filter((field) => field !== 'id')].join(' ');
  }

  /** The value fields of the endpoint's type, read once per session through introspection. */
  #typeFields(options: RequestOptions): Promise<readonly string[]> {
    const cached = this.#fieldCache.get(this.#name);
    if (cached !== undefined) return cached;
    const reading = sendGraphQL<{ __type?: unknown }>(
      this.#engine,
      FIELDS_QUERY,
      { type: studly(this.#name) },
      signalOnly(options),
    ).then(({ data }) => readTypeFields(data.__type));
    this.#fieldCache.set(this.#name, reading);
    // A failed read is not kept: the next call asks again
    reading.catch(() => {
      if (this.#fieldCache.get(this.#name) === reading) this.#fieldCache.delete(this.#name);
    });
    return reading;
  }

  /** The type of `create_<name>`'s and `update_<name>`'s `data`: the endpoint name in StudlyCase and `Input`. */
  #inputType(): string {
    return `${studly(this.#name)}Input`;
  }
}

/**
 * The server's `filter: [RecordFilter!]` for a REST-shaped filter. Values are text, as on REST: `12.5`, `true`,
 * `2026-12-01`. `in` and `not_in` take a list or values separated by commas; `null: true` is `is_null`.
 */
export function recordFilters(filter: ListFilter): RecordFilter[] {
  if (!isObject(filter)) throw new TypeError('filter must be an object of field names.');
  const filters: RecordFilter[] = [];
  for (const [field, condition] of Object.entries(filter)) {
    if (condition === undefined) continue;
    if (!isObject(condition)) {
      filters.push({ field, op: 'eq', value: text(condition as FilterValue) });
      continue;
    }
    for (const [operator, value] of Object.entries(condition)) {
      if (value === undefined) continue;
      if (!Object.hasOwn(OPERATORS, operator)) {
        throw new RangeError(`filter.${field} has no operator ${operator}.`);
      }
      const op = OPERATORS[operator as keyof FilterOperators];
      if (LIST_OPERATORS.has(operator)) {
        const values = Array.isArray(value)
          ? (value as readonly FilterValue[]).map(text)
          : text(value as FilterValue).split(',');
        if (Array.isArray(value) && values.length === 0) {
          throw new RangeError(`filter.${field}.${operator} needs at least one value.`);
        }
        filters.push({ field, op, values });
      } else if (VALUELESS_OPERATORS.has(operator) && value === true) {
        filters.push({ field, op });
      } else {
        // Any other value of null or not_null is sent, so the server refuses it as it does on REST
        filters.push({ field, op, value: text(value as FilterValue) });
      }
    }
  }
  return filters;
}

/** The server's `sort: [String!]` for a REST-shaped sort: a list, or field names separated by commas. */
export function sortList(sort: string | readonly string[]): string[] {
  const joined = typeof sort === 'string' ? sort : Array.isArray(sort) ? sort.join(',') : undefined;
  if (joined === undefined) throw new TypeError('sort must be a string or a list of strings.');
  return joined === '' ? [] : joined.split(',');
}

/** The variables, their declarations and the arguments of a list, with only the options that were given. */
function listArguments(options: GraphQLListOptions): {
  declarations: string;
  arguments_: string;
  variables: Record<string, unknown>;
} {
  const declarations: string[] = [];
  const arguments_: string[] = [];
  const variables: Record<string, unknown> = {};
  const add = (name: string, type: string, value: unknown): void => {
    declarations.push(`$${name}: ${type}`);
    arguments_.push(`${name}: $${name}`);
    variables[name] = value;
  };
  if (options.page !== undefined) wholeNumberFrom1(options.page, 'page');
  if (options.perPage !== undefined) wholeNumberFrom1(options.perPage, 'perPage');
  if (options.page !== undefined) add('page', 'Int', options.page);
  if (options.perPage !== undefined) add('per_page', 'Int', options.perPage);
  if (options.filter !== undefined) add('filter', '[RecordFilter!]', recordFilters(options.filter));
  if (options.sort !== undefined) {
    const sort = sortList(options.sort);
    if (sort.length > 0) add('sort', '[String!]', sort);
  }
  return { declarations: declare(declarations), arguments_: wrap(arguments_), variables };
}

/** `(a: $a, b: $b)` after a field, or nothing. */
function wrap(parts: string[]): string {
  return parts.length === 0 ? '' : `(${parts.join(', ')})`;
}

/** ` ($a: Int, $b: String)` after `query`, or nothing. */
function declare(parts: string[]): string {
  return parts.length === 0 ? '' : ` (${parts.join(', ')})`;
}

/** The value fields of an introspected type: scalars and enums, also when they are non-null. */
function readTypeFields(type: unknown): readonly string[] {
  // No such type: the endpoint has no GraphQL for this session; the query itself then gets the server's refusal
  if (type === null || type === undefined) return [];
  if (!isObject(type) || !Array.isArray(type['fields'])) {
    throw notShaped('The GraphQL type is not in the expected shape.');
  }
  const fields: string[] = [];
  for (const field of type['fields']) {
    if (!isObject(field) || typeof field['name'] !== 'string' || !PLAIN_NAME.test(field['name']))
      continue;
    let kind: unknown = field['type'];
    while (isObject(kind) && kind['kind'] === 'NON_NULL') kind = kind['ofType'];
    if (isObject(kind) && (kind['kind'] === 'SCALAR' || kind['kind'] === 'ENUM'))
      fields.push(field['name']);
  }
  return fields;
}

/** The endpoint name in StudlyCase, as the server names its types: `holiday_requests` is `HolidayRequests`. */
export function studly(name: string): string {
  return name
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function plainName(value: string, what: string): string {
  if (typeof value !== 'string' || !PLAIN_NAME.test(value)) {
    throw new TypeError(`${what} must be a plain name of letters, digits and underscores.`);
  }
  return value;
}

function signalOnly(options: RequestOptions): RequestOptions {
  return options.signal === undefined ? {} : { signal: options.signal };
}

function recordId(id: string): void {
  if (typeof id !== 'string' || id === '')
    throw new TypeError('The record id must be a non-empty string.');
}

function wholeNumberFrom1(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a whole number of 1 or more.`);
  }
}

function text(value: FilterValue): string {
  return String(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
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

function toValues(values: RecordValues): RecordValues {
  if (!isObject(values)) throw new TypeError('The values must be an object.');
  return values;
}
