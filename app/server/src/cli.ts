// The operator's command line. It works on the data directory itself, so it
// needs no token and runs whether or not the server is up.

import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { config } from './config'
import { ControlError } from './platform/control-db'
import { importDatabase } from './platform/import'
import { isRole, PLATFORM_ROLES, ROLES } from './platform/permissions'
import { Platform } from './platform/platform'

const USAGE = `observe-ai admin <command>

  tenant list
  tenant create <id> [--name <text>]
  tenant suspend <id>
  tenant resume <id>
  tenant delete <id> --yes            moves its data to <data dir>/deleted

  token list [--tenant <id>]          without --tenant: operator and monitor tokens
  token create --role <role> --name <text> [--tenant <id>] [--expires-days <n>]
  token revoke <token id> [--tenant <id>]
                                      roles: ${ROLES.join(', ')}

  import <file> --tenant <id>         copy in an Agents Observe database
  backup <directory>                  consistent copy of every database

Data directory: OBSERVE_AI_DATA_DIR (now ${config.dataDir})`

export async function main(argv: string[], print: (line: string) => void): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      name: { type: 'string' },
      tenant: { type: 'string' },
      role: { type: 'string' },
      'expires-days': { type: 'string' },
      yes: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  const [area, verb, arg] = positionals
  if (!area || values.help) {
    print(USAGE)
    return area || values.help ? 0 : 2
  }
  const need = (value: string | undefined, what: string): string => {
    if (!value) throw new ControlError(`${what} is missing`)
    return value
  }

  const platform = new Platform({ dataDir: config.dataDir })
  const { control, stores } = platform
  const record = (action: string, tenantId: string | null, target: string | null = null) =>
    control.audit({ actor: 'admin CLI', role: 'operator', tenantId, action, target, ip: null })
  const when = (ms: number | null) => (ms ? new Date(ms).toISOString().slice(0, 16) + 'Z' : '-')

  try {
    switch (`${area} ${area === 'import' || area === 'backup' ? '' : (verb ?? '')}`.trim()) {
      case 'tenant list':
        for (const t of control.listTenants()) {
          print([t.id, t.status, `${stores.sizeBytes(t.id)} bytes`, t.name].join('\t'))
        }
        return 0
      case 'tenant create': {
        const t = control.createTenant({ id: need(arg, 'the tenant id'), name: values.name })
        record('tenant.create', t.id)
        print(`Created tenant ${t.id}`)
        return 0
      }
      case 'tenant suspend':
      case 'tenant resume': {
        const status = verb === 'suspend' ? 'suspended' : 'active'
        const t = control.updateTenant(need(arg, 'the tenant id'), { status })
        record(`tenant.${verb}`, t.id)
        print(`Tenant ${t.id} is ${t.status}`)
        return 0
      }
      case 'tenant delete': {
        const id = need(arg, 'the tenant id')
        if (!control.getTenant(id)) throw new ControlError(`no tenant ${id}`)
        if (!values.yes)
          throw new ControlError(`add --yes to delete tenant ${id} and all its tokens`)
        control.deleteTenant(id)
        const movedTo = stores.retire(id)
        record('tenant.delete', id)
        print(
          movedTo ? `Deleted ${id}. Its data is in ${movedTo}` : `Deleted ${id}. It held no data`,
        )
        return 0
      }
      case 'token list':
        for (const t of control.listTokens(values.tenant ?? null)) {
          const state = t.revokedAt
            ? 'revoked'
            : t.expiresAt && t.expiresAt <= Date.now()
              ? 'expired'
              : 'active'
          print([t.id, t.role, state, `last used ${when(t.lastUsedAt)}`, t.name].join('\t'))
        }
        return 0
      case 'token create': {
        if (!isRole(values.role))
          throw new ControlError(`--role must be one of ${ROLES.join(', ')}`)
        const tenantId = PLATFORM_ROLES.includes(values.role)
          ? null
          : need(values.tenant, '--tenant')
        const days = values['expires-days'] === undefined ? null : Number(values['expires-days'])
        if (days !== null && !(days > 0)) throw new ControlError('--expires-days must be over 0')
        const { token, info } = control.createToken({
          tenantId,
          role: values.role,
          name: need(values.name, '--name'),
          expiresAt: days === null ? null : Date.now() + days * 86_400_000,
        })
        record('token.create', tenantId, info.id)
        print(token)
        return 0
      }
      case 'token revoke': {
        const id = need(arg, 'the token id')
        if (!control.revokeToken(id, values.tenant ?? null)) {
          throw new ControlError(
            `no active token ${id}${values.tenant ? ` in ${values.tenant}` : ''}`,
          )
        }
        record('token.revoke', values.tenant ?? null, id)
        print(`Revoked ${id}. Open dashboards lose access within 15 seconds`)
        return 0
      }
      case 'import': {
        const tenant = need(values.tenant, '--tenant')
        const done = await importDatabase(platform, tenant, resolve(need(verb, 'the file')))
        record('import', tenant)
        print(
          `Imported ${done.sessions} sessions and ${done.events} events into ${tenant}, masking ${done.redactions} values`,
        )
        return 0
      }
      case 'backup': {
        const to = resolve(need(verb, 'the directory'))
        if (existsSync(join(to, 'control.db')))
          throw new ControlError(`${to} already holds a backup`)
        mkdirSync(join(to, 'tenants'), { recursive: true, mode: 0o700 })
        await control.backup(join(to, 'control.db'))
        chmodSync(join(to, 'control.db'), 0o600)
        let count = 0
        for (const t of control.listTenants()) {
          if (!stores.exists(t.id)) continue
          const dir = join(to, 'tenants', t.id)
          mkdirSync(dir, { recursive: true, mode: 0o700 })
          const lease = stores.acquire(t.id)
          await lease.store.backup(join(dir, 'observe.db'))
          lease.release()
          chmodSync(join(dir, 'observe.db'), 0o600)
          count++
        }
        print(`Backed up the control database and ${count} tenants to ${to}`)
        return 0
      }
      default:
        print(USAGE)
        return 2
    }
  } finally {
    platform.close()
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
  process.umask(0o077) // the same files as the server, the same privacy
  main(process.argv.slice(2), console.log).then(
    (code) => process.exit(code),
    (err: Error & { code?: string }) => {
      const expected = err instanceof ControlError || err.code?.startsWith('ERR_PARSE_ARGS')
      console.error(expected ? `observe-ai admin: ${err.message}` : err)
      process.exit(1)
    },
  )
}
