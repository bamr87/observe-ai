// How long the short things may be. Whoever sends them chooses them, they are
// copied into lists, logs and memory, and one tenant's must not weigh on the rest.

/** Session, agent and consumer ids, hook names and agent classes. */
export const MAX_ID_CHARS = 200
/** Names and labels that people read. */
export const MAX_NAME_CHARS = 200
export const MAX_TEXT_CHARS = 2000
/** PATH_MAX on Linux. */
export const MAX_PATH_CHARS = 4096
/** A session's metadata, as JSON. */
export const MAX_METADATA_CHARS = 64 * 1024

/** An id is one line of text: a line break in it could forge a line in a log. */
export function isId(value: unknown): value is string {
  // eslint-disable-next-line no-control-regex
  return (
    typeof value === 'string' &&
    value.length <= MAX_ID_CHARS &&
    !/[\u0000-\u001f\u007f]/.test(value)
  )
}
