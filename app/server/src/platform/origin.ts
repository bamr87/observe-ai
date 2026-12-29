// Which hostnames this server answers to, and which pages may use a cookie.

import { isLoopbackOrigin } from '../cors'

export interface OriginConfig {
  publicUrl: string
  allowedHosts: string[]
  corsAllowedOrigins: string[]
  isDev: boolean
  devClientPort: number
}

/**
 * Refusing unknown Host values stops DNS rebinding: a website cannot point its
 * own name at 127.0.0.1 and have the browser treat this server as part of it.
 */
export function allowedHost(host: string, cfg: OriginConfig): boolean {
  let hostname: string
  try {
    hostname = new URL(`http://${host}`).hostname
  } catch {
    return false
  }
  if (isLoopbackOrigin(`http://${host}`)) return true
  // An address is not a name, so it cannot be rebound. Neither can the names
  // containers use for their host: .internal is not a public domain.
  if (/^[\d.]+$|^\[/.test(hostname)) return true
  if (hostname === 'host.docker.internal' || hostname === 'host.containers.internal') return true
  if (cfg.allowedHosts.includes('*') || cfg.allowedHosts.includes(hostname)) return true
  return cfg.publicUrl !== '' && new URL(cfg.publicUrl).hostname === hostname
}

/** True when the page that sent this request is this server's own dashboard. */
export function sameOrigin(
  origin: string | undefined,
  host: string | undefined,
  cfg: OriginConfig,
): boolean {
  if (!origin || !host) return false
  if (cfg.publicUrl && origin === new URL(cfg.publicUrl).origin) return true
  if (cfg.isDev && origin === `http://localhost:${cfg.devClientPort}`) return true
  if (cfg.corsAllowedOrigins.includes(origin)) return true
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

export function callerIp(
  forwardedFor: string | string[] | undefined,
  address: string | undefined,
  cfg: { trustProxy: boolean },
): string {
  if (cfg.trustProxy) {
    // The last hop is the one our own proxy wrote; earlier ones are claims.
    const last = String(forwardedFor ?? '')
      .split(',')
      .pop()!
      .trim()
    if (last) return last.slice(0, 64)
  }
  return address ?? 'unknown'
}
