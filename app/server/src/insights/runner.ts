// How an analysis runs in the one process that all tenants share.
//
// - It reads events a page at a time and lets other requests in between.
// - A tenant has one analysis at a time. The others wait, and only so many.
// - An answer is kept for a few seconds, so ten open dashboards cost as much as one.
// - What a session's events came to is kept too. A question about a session that
//   was read before reads only the events that came since.

import type { EventCursor, EventStore } from '../storage/types'
import { Fold, type FoldEvent, type FoldOptions } from './fold'
import { isObject } from './text'

const KEEP_ANSWER_MS = 5000
const MAX_WAITING = 20
/** Folds kept, of all tenants together. One takes a few kilobytes to a few hundred. */
const MAX_FOLDS = 400
/** How long to work before letting others in. */
const TURN_MS = 15
/** Rows a page. The store ends one earlier when it has enough bytes. */
const PAGE_ROWS = 500

/** Too many questions of this tenant are waiting already. The route answers 429. */
export class Busy extends Error {}

const pause = () => new Promise<void>((done) => setImmediate(done))

/** Counts the time worked since others were last let in. */
export class Turn {
  private since = performance.now()

  get over(): boolean {
    return performance.now() - this.since > TURN_MS
  }

  async rest(): Promise<void> {
    await pause()
    this.since = performance.now()
  }
}

/** Keeps the entries that were used last. */
export class Recent<T> {
  private entries = new Map<string, T>()

  constructor(private most: number) {}

  get(key: string): T | undefined {
    const value = this.entries.get(key)
    if (value === undefined) return undefined
    this.entries.delete(key)
    this.entries.set(key, value)
    return value
  }

  set(key: string, value: T): void {
    this.entries.delete(key)
    this.entries.set(key, value)
    if (this.entries.size > this.most) this.entries.delete(this.entries.keys().next().value!)
  }
}

interface Desk {
  /** Names the store in keys that outlive it. A tenant's store is its own object. */
  id: number
  last: Promise<unknown>
  waiting: number
  answers: Map<string, Promise<unknown>>
}
const desks = new WeakMap<EventStore, Desk>()
let opened = 0

export function deskOf(store: EventStore): Desk {
  let desk = desks.get(store)
  if (!desk) {
    desk = { id: ++opened, last: Promise.resolve(), waiting: 0, answers: new Map() }
    desks.set(store, desk)
  }
  return desk
}

/** The answer to a question: a recent one, the one being worked out, or a new one. */
export function answer<T>(store: EventStore, question: string, work: () => Promise<T>): Promise<T> {
  const desk = deskOf(store)
  const known = desk.answers.get(question) as Promise<T> | undefined
  if (known) return known
  if (desk.waiting >= MAX_WAITING) return Promise.reject(new Busy())
  desk.waiting++
  const forget = () => desk.answers.delete(question)
  const result = desk.last.then(work).finally(() => desk.waiting--)
  desk.last = result.catch(() => {})
  desk.answers.set(question, result)
  result.then(() => setTimeout(forget, KEEP_ANSWER_MS).unref(), forget)
  return result
}

/** Hand a session's events, in order, to `take`. The payload is gone when it returns. */
export async function readEvents(
  store: EventStore,
  sessionId: string,
  from: { since?: number; after?: EventCursor | null },
  take: (event: FoldEvent, stored: string) => void,
): Promise<EventCursor | null> {
  const turn = new Turn()
  let after = from.after ?? undefined
  let more = true
  while (more) {
    await turn.rest()
    const page = await store.getEventsForSession(sessionId, {
      since: from.since,
      after,
      limit: PAGE_ROWS,
    })
    for (const row of page.rows) {
      if (turn.over) await turn.rest()
      const payload: unknown = JSON.parse(row.payload)
      const event = {
        id: row.id,
        timestamp: row.timestamp,
        agent: row.agent_id,
        hook: row.hook_name,
        payload: isObject(payload) ? payload : {},
      }
      take(event, row.payload)
      after = { timestamp: row.timestamp, id: row.id }
    }
    more = page.next !== null
    after = page.next ?? after
  }
  return after ?? null
}

/** A session's events after a time, folded. */
export async function foldSince(
  store: EventStore,
  sessionId: string,
  since: number,
  options: FoldOptions = {},
): Promise<Fold> {
  const fold = new Fold(sessionId, options)
  await readEvents(store, sessionId, { since }, (event) => fold.push(event))
  return fold
}

const folds = new Recent<{ fold: Fold; at: EventCursor | null }>(MAX_FOLDS)

/** All of a session's events, folded. Only the new ones are read when it was here before. */
export async function foldWhole(store: EventStore, sessionId: string): Promise<Fold> {
  const key = `${deskOf(store).id} ${sessionId}`
  const known = folds.get(key)
  if (known) {
    known.at = await readEvents(store, sessionId, { after: known.at }, (e) => known.fold.push(e))
    void known.fold.doing // lets go of the last payload
    // An event that came late, or a deleted one, shows as another number of them.
    if ((await store.countEvents(sessionId)) === known.fold.events) return known.fold
  }
  const fold = new Fold(sessionId, { details: true })
  const at = await readEvents(store, sessionId, {}, (e) => fold.push(e))
  void fold.doing
  folds.set(key, { fold, at })
  return fold
}
