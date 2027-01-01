// Roles, permissions, and which permission each request needs.
//
// The route table is an allowlist: a path that no rule names is refused, so a
// route added later (or brought over from upstream) stays closed until someone
// decides who may call it. platform.test.ts walks every registered route and
// fails when one has no rule.

export const ROLES = [
  'operator',
  'monitor',
  'admin',
  'member',
  'viewer',
  'ingest',
  'machine',
] as const
export type Role = (typeof ROLES)[number]

/** Roles that belong to the platform and carry no tenant. */
export const PLATFORM_ROLES: readonly Role[] = ['operator', 'monitor']
export const TENANT_ROLES: readonly Role[] = ['admin', 'member', 'viewer', 'ingest', 'machine']

export type Permission =
  | 'ingest' // send events
  | 'report' // speak for one machine
  | 'read' // read this tenant's sessions, events and stats
  | 'write' // rename, label, move and filter; never deletes
  | 'delete' // delete sessions, events and projects
  | 'manage' // this tenant's tokens, settings and audit log
  | 'operate' // tenants themselves
  | 'metrics' // scrape /metrics
  | 'self' // any valid credential, no tenant needed

const GRANTS: Record<Role, readonly Permission[]> = {
  operator: ['ingest', 'read', 'write', 'delete', 'manage', 'operate', 'metrics', 'self'],
  // What Prometheus holds. It reads counters and nothing else.
  monitor: ['metrics', 'self'],
  admin: ['ingest', 'read', 'write', 'delete', 'manage', 'self'],
  member: ['read', 'write', 'self'],
  viewer: ['read', 'self'],
  // Send-only on purpose: this token sits on every machine that runs an agent.
  ingest: ['ingest', 'self'],
  // Reports on one machine and hears what is asked of it. Apart from `ingest`,
  // which every agent on the machine can read.
  machine: ['report', 'self'],
}

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value)
}

export function can(role: Role, permission: Permission): boolean {
  return GRANTS[role].includes(permission)
}

interface Rule {
  method: string
  path: RegExp
  permission: Permission
  /** False when the route is about the platform, not one tenant's data. */
  tenant: boolean
}

const rule = (method: string, path: RegExp, permission: Permission, tenant = true): Rule => ({
  method,
  path,
  permission,
  tenant,
})

const RULES: Rule[] = [
  // Session of the caller itself
  // Login and its same-origin desktop approval challenge run before this gate.
  rule('GET', /^\/api\/auth\/me$/, 'self', false),
  rule('POST', /^\/api\/auth\/logout$/, 'self', false),
  rule('POST', /^\/api\/auth\/code$/, 'self', false),
  rule('GET', /^\/metrics$/, 'metrics', false),

  // Platform
  rule('GET', /^\/api\/platform\/tenants$/, 'operate', false),
  rule('POST', /^\/api\/platform\/tenants$/, 'operate', false),
  rule('GET', /^\/api\/platform\/tenants\/[^/]+$/, 'operate', false),
  rule('PATCH', /^\/api\/platform\/tenants\/[^/]+$/, 'operate', false),
  rule('DELETE', /^\/api\/platform\/tenants\/[^/]+$/, 'operate', false),
  rule('GET', /^\/api\/platform\/audit$/, 'operate', false),

  // Tenant administration
  rule('GET', /^\/api\/tenant$/, 'read'),
  rule('PATCH', /^\/api\/tenant\/settings$/, 'manage'),
  rule('GET', /^\/api\/tenant\/tokens$/, 'manage'),
  rule('POST', /^\/api\/tenant\/tokens$/, 'manage'),
  rule('DELETE', /^\/api\/tenant\/tokens\/[^/]+$/, 'manage'),
  rule('GET', /^\/api\/tenant\/audit$/, 'manage'),

  // Ingest
  rule('GET', /^\/api\/review$/, 'read'),
  rule('POST', /^\/api\/review\/(end|decision|download)$/, 'read'),
  rule('POST', /^\/api\/events$/, 'ingest'),
  rule('POST', /^\/api\/callbacks\/session-info\/[^/]+$/, 'ingest'),
  rule('POST', /^\/api\/consumer\/(heartbeat|deregister)$/, 'self', false),

  // Machines. Starting and stopping things is for admins; an alert is for whoever
  // works here.
  rule('POST', /^\/api\/machines\/report$/, 'report'),
  rule('POST', /^\/api\/machines\/[^/]+\/jobs\/[^/]+$/, 'manage'),
  rule('POST', /^\/api\/machines\/[^/]+\/alerts\/ack$/, 'write'),
  rule('POST', /^\/api\/machines\/[^/]+\/patterns\/[^/]+\/[^/]+$/, 'write'),
  rule('GET', /^\/api\/machines(\/[^/]+(\/alerts)?)?$/, 'read'),
  rule('DELETE', /^\/api\/machines\/[^/]+$/, 'delete'),

  // Deletes, before the broader write rules
  rule('POST', /^\/api\/sessions\/bulk-delete$/, 'delete'),
  rule('DELETE', /^\/api\/sessions\/[^/]+$/, 'delete'),
  rule('DELETE', /^\/api\/sessions\/[^/]+\/events$/, 'delete'),
  rule('DELETE', /^\/api\/projects\/[^/]+$/, 'delete'),
  rule('DELETE', /^\/api\/data$/, 'delete'),

  // Edits
  rule('PATCH', /^\/api\/sessions\/[^/]+$/, 'write'),
  rule('PATCH', /^\/api\/sessions\/[^/]+\/metadata$/, 'write'),
  rule('PATCH', /^\/api\/agents\/[^/]+$/, 'write'),
  rule('POST', /^\/api\/projects$/, 'write'),
  rule('PATCH', /^\/api\/projects\/[^/]+$/, 'write'),
  rule('POST', /^\/api\/filters$/, 'write'),
  rule('PATCH', /^\/api\/filters\/[^/]+$/, 'write'),
  rule('DELETE', /^\/api\/filters\/[^/]+$/, 'write'),
  rule('POST', /^\/api\/filters\/[^/]+\/duplicate$/, 'write'),
  rule('POST', /^\/api\/filters\/defaults\/reset$/, 'write'),

  // Reads
  rule('GET', /^\/api\/projects$/, 'read'),
  rule('GET', /^\/api\/projects\/[^/]+\/sessions$/, 'read'),
  rule('GET', /^\/api\/sessions\/[^/]+$/, 'read'),
  rule('GET', /^\/api\/sessions\/[^/]+\/(agents|events|transcript-stats)$/, 'read'),
  rule('GET', /^\/api\/agents\/[^/]+$/, 'read'),
  rule('GET', /^\/api\/notifications$/, 'read'),
  rule('GET', /^\/api\/filters$/, 'read'),
  rule('GET', /^\/api\/filters\/[^/]+$/, 'read'),
  rule('GET', /^\/api\/db\/stats$/, 'read'),
  rule('GET', /^\/api\/telemetry\/(usage|metrics|logs|traces)$/, 'read'),
  rule(
    'GET',
    /^\/api\/insights\/(activity|status|sessions|session|events|waiting|summary|flow)$/,
    'read',
  ),
  rule('GET', /^\/api\/changelog$/, 'self', false),
  rule('GET', /^\/api\/models\/pricing$/, 'self', false),
]

export interface Requirement {
  permission: Permission
  tenant: boolean
}

export function requirementFor(method: string, path: string): Requirement | null {
  const wanted = method === 'HEAD' ? 'GET' : method
  const hit = RULES.find((r) => r.method === wanted && r.path.test(path))
  return hit ? { permission: hit.permission, tenant: hit.tenant } : null
}
