import { parse } from 'hono/utils/cookie'

/** Read one cookie from a raw header, as Hono does for ordinary requests. */
export function parseCookie(header: string | undefined, name: string): string | null {
  return header ? (parse(header, name)[name] ?? null) : null
}
