// One request to one store. The stores are optional and may be down: whatever goes
// wrong here becomes a sentence in the answer, never a failure of the dashboard.

import { readFileSync } from 'node:fs'
import { config } from '../config'
import { BadQuery, TIMEOUT_S } from './bounds'
import { cleanText } from './clean'

export type StoreName = 'prometheus' | 'elasticsearch' | 'phoenix'

/** The store is not there, or did not answer usefully. */
export class StoreError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

/** More than this is not read, however much a store sends. */
export const MAX_ANSWER_BYTES = 8 * 1024 * 1024

function phoenixKey(): string {
  const { phoenixKey: key, phoenixKeyFile: file } = config.telemetry
  if (key || !file) return key
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    return '' // Not made yet. Phoenix then answers 401, and that is the reason given.
  }
}

function credentials(store: StoreName): Record<string, string> {
  const { elasticsearchUser: user, elasticsearchPassword: password } = config.telemetry
  if (store === 'elasticsearch' && password) {
    return { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` }
  }
  const key = store === 'phoenix' ? phoenixKey() : ''
  return key ? { authorization: `Bearer ${key}` } : {}
}

async function readCapped(res: Response): Promise<string> {
  const parts: Uint8Array[] = []
  let bytes = 0
  for await (const part of res.body ?? []) {
    bytes += part.byteLength
    if (bytes > MAX_ANSWER_BYTES) {
      throw new BadQuery(`the answer is over ${MAX_ANSWER_BYTES / 1024 ** 2} MB; ask for less`)
    }
    parts.push(part)
  }
  return Buffer.concat(parts).toString('utf8')
}

/** What the store says is wrong. */
function complaint(store: StoreName, text: string): string {
  let said: any
  try {
    said = JSON.parse(text)
  } catch {
    said = text.startsWith('<') ? null : text
  }
  const error = said?.error?.reason ?? said?.error?.type ?? said?.error ?? said?.detail ?? said
  const line = typeof error === 'string' ? error : 'no reason given'
  // Prometheus quotes whole series in some errors, and the labels name people.
  return cleanText(store === 'prometheus' ? line.replace(/\{[\s\S]*\}/, '{…}') : line)
}

export async function ask(store: StoreName, path: string, body?: object): Promise<any> {
  const base = config.telemetry[`${store}Url`]
  if (!base) throw new StoreError(`${store} is not part of this installation`)
  let status: number
  let text: string
  try {
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        accept: 'application/json',
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...credentials(store),
      },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_S * 1000),
    })
    status = res.status
    text = await readCapped(res)
  } catch (err: any) {
    if (err instanceof BadQuery) throw err
    const why = err?.name === 'TimeoutError' ? `nothing for ${TIMEOUT_S} s` : err?.cause?.code
    throw new StoreError(`${store} does not answer (${why ?? 'connection failed'})`)
  }
  if (status === 400 || status === 422) {
    throw new BadQuery(`${store} refused the query: ${complaint(store, text)}`)
  }
  if (status < 200 || status > 299) {
    throw new StoreError(`${store} answered ${status}: ${complaint(store, text)}`, status)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new StoreError(`${store} answered something other than JSON`)
  }
}
