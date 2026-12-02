import type { RequestOptions } from './auth.js';
import { OrganiseYouError } from './error.js';
import { encodeSegment } from './path.js';
import type { SessionEngine } from './session.js';

export interface DashboardColumn {
  id: string;
  restName: string;
  name: string;
  label: string;
  type: string;
}

export interface Dashboard {
  settings: { id: string; name: string };
  entities: { id: string; name: string; label: string; columns: DashboardColumn[] }[];
  grids: {
    id: string;
    type: 'grid';
    name: string;
    formNew: string | null;
    formEdit: string | null;
    entity: string;
    columns: { id: string; label: string; column: string }[];
    rest: { list?: string; create?: string } | [];
  }[];
  forms: {
    id: string;
    label: string;
    entity: string;
    fields: (DashboardColumn & { isRequired: boolean })[];
  }[];
}

export class Dashboards {
  readonly #engine: SessionEngine;

  /** Made by `OrganiseYou`. */
  constructor(engine: SessionEngine) {
    this.#engine = engine;
  }

  async list(options: RequestOptions = {}): Promise<Dashboard[]> {
    const answer = await this.#engine.authorized({
      method: 'GET',
      path: '/rest/dashboards',
      signal: options.signal,
    });
    if (!Array.isArray(answer)) throw invalidDashboard();
    return answer.map(toDashboard);
  }

  async get(id: string, options: RequestOptions = {}): Promise<Dashboard> {
    return toDashboard(
      await this.#engine.authorized({
        method: 'GET',
        path: `/rest/dashboard/${encodeSegment(id, 'The dashboard id')}`,
        signal: options.signal,
      }),
    );
  }
}

function toDashboard(answer: unknown): Dashboard {
  const dashboard = answer as Partial<Dashboard> | null;
  if (
    typeof dashboard?.settings?.id !== 'string' ||
    typeof dashboard.settings.name !== 'string' ||
    !Array.isArray(dashboard.entities) ||
    !Array.isArray(dashboard.grids) ||
    !Array.isArray(dashboard.forms)
  ) {
    throw invalidDashboard();
  }
  return dashboard as Dashboard;
}

function invalidDashboard(): OrganiseYouError {
  return new OrganiseYouError({
    kind: 'decoding',
    message: 'The dashboard answer is not in the expected shape.',
  });
}
