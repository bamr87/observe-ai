// How one tenant's data is named in each store. The collector and Logstash file
// everything under these names, and a query for a tenant is built from them here
// and nowhere else.

import { TENANT_ID_RX } from '../platform/control-db'

/**
 * The kinds of log a tenant may read. A machine's journal and its triage are left
 * out: they hold sshd, sudo and kernel lines, which are the operator's.
 * telemetry.test.ts fails when stack/ has a kind that is on neither list.
 */
export const LOG_DATASETS = ['actions', 'app', 'claude', 'container']
export const OPERATOR_DATASETS = ['journal', 'triage']

/** The id becomes part of a query, so it is checked here too and not only on create. */
function checked(tenant: string): string {
  if (!TENANT_ID_RX.test(tenant)) throw new Error('invalid tenant id')
  return tenant
}

export const tenantMatcher = (tenant: string) => `tenant="${checked(tenant)}"`

/**
 * Whole names, never `logs-observe.*-acme`: an id may hold a hyphen, so that
 * pattern also finds the logs of a tenant called `other-acme`.
 */
export const logStreams = (tenant: string, datasets = LOG_DATASETS) =>
  datasets.map((d) => `logs-observe.${d}-${checked(tenant)}`).join(',')

/** Phoenix projects are named <tenant>/<service>. No id holds a slash. */
export const projectPrefix = (tenant: string) => `${checked(tenant)}/`
