// Text out of payloads: one line, cut short, and never a reference to the whole.

export type Json = Record<string, unknown>

/** What a prompt, a command or an answer may take in a reply. */
export const CLIP = 300
export const TITLE_CLIP = 80
/** The "now" line of a card: a call's key argument, never its whole input. */
export const ACTION_CLIP = 120

const SPACES = /[\s\x1c-\x1f\x85]+/g
const LINE_ENDS = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/
/** An error can hold a command's whole output. Its cause is at one of the ends. */
const EDGE = 64 * 1024

export const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** False for an empty list or object too: they say nothing. */
export const says = (value: unknown): boolean =>
  Array.isArray(value) ? value.length > 0 : isObject(value) ? !isEmpty(value) : !!value

function isEmpty(value: Json): boolean {
  for (const _ in value) return false
  return true
}

/** Rows of a list that are objects. A payload may hold anything. */
export const objects = (value: unknown): Json[] =>
  Array.isArray(value) ? value.filter(isObject) : []

/**
 * A copy that does not keep its source alive. V8 makes a slice point into the
 * string it came from, so 80 characters of a title could hold on to megabytes.
 */
const own = (s: string): string =>
  s.length < 13 ? s : Buffer.from(s, 'utf16le').toString('utf16le')

/** Cut to `max` characters. Counts code points, so an emoji is never cut in half. */
function clip(s: string, max: number): string {
  if (s.length > max) {
    const points = Array.from(s.slice(0, 2 * max))
    if (s.length > 2 * max || points.length > max) return points.slice(0, max - 1).join('') + '…'
  }
  return own(s)
}

/** A value as JSON with spaces, for people. Stops soon after `max` characters. */
function dump(value: unknown, max: number): string {
  let out = ''
  const write = (v: unknown): void => {
    if (Array.isArray(v)) {
      out += '['
      for (let i = 0; i < v.length && out.length <= max; i++) {
        if (i) out += ', '
        write(v[i])
      }
      out += ']'
    } else if (isObject(v)) {
      out += '{'
      let first = true
      for (const key in v) {
        if (out.length > max) break
        out += (first ? '' : ', ') + JSON.stringify(key) + ': '
        first = false
        write(v[key])
      }
      out += '}'
    } else {
      out += JSON.stringify(typeof v === 'string' ? v.slice(0, max) : v) ?? 'null'
    }
  }
  write(value)
  return out
}

export const asText = (value: unknown, max = 16 * CLIP): string =>
  typeof value === 'string' ? value : dump(value, max)

/** One line of at most `max` characters from whatever a payload holds. */
export function line(value: unknown, max = CLIP): string {
  if (value === null || value === undefined) return ''
  const text = asText(value, 16 * max)
  // The first part is nearly always enough. More is read when it was mostly spaces.
  for (let size = 16 * max; ; size *= 16) {
    const flat = text.slice(0, size).replace(SPACES, ' ').trim()
    if (size >= text.length || flat.length > 2 * max) return clip(flat, max)
  }
}

export const splitLines = (text: string): string[] => text.split(LINE_ENDS)

const GIVEN = [
  'command',
  'file_path',
  'notebook_path',
  'url',
  'query',
  'pattern',
  'description',
  'skill',
  'subject',
  'prompt',
]

/** The argument of a tool call that says the most, or null when it has none we know. */
function keyArgument(input: Json): string | null {
  const key = GIVEN.find((k) => says(input[k]))
  if (!key) return null
  let text = asText(input[key])
  if (key === 'pattern' && says(input.path)) text += `  in ${asText(input.path)}`
  if (key === 'description' && says(input.subagent_type)) {
    text = `${asText(input.subagent_type)}: ${text}`
  }
  return line(text)
}

/** What a tool call was given. */
export const given = (input: unknown): string =>
  (isObject(input) ? keyArgument(input) : null) ?? line(input)

/** What came back from a tool call. */
export function outcome(response: unknown): string {
  if (Array.isArray(response)) {
    let text = ''
    for (const part of response) {
      if (text.length > 16 * CLIP) break
      text += (text && ' ') + (isObject(part) ? asText(part.text ?? '') : asText(part))
    }
    return line(text)
  }
  if (!isObject(response)) return line(response)
  if (says(response.stderr) && !says(response.stdout)) return line(response.stderr)
  const keys = ['stdout', 'error', 'content', 'result', 'output', 'message', 'filePath', 'file']
  const key = [...keys, 'type'].find((k) => says(response[k]))
  if (!key) return line(response)
  const value = response[key]
  if (!isObject(value)) return line(value)
  // A Read answers {file: {filePath, content}}: show what it read, not where.
  return line(says(value.content) ? value.content : says(value.filePath) ? value.filePath : value)
}

/** Tools with names in snake_case, which keyArgument() does not know. */
const ACTION_KEYS = ['cmd', 'path', 'target_file', 'file', 'name']
const TODO_TOOLS = new Set(['TodoWrite', 'todo_write', 'update_todo_list'])

/**
 * A tool call as a short action, or nothing. Never the JSON of its input.
 *
 * A shell call often says in its own words what it does, and that reads better
 * than the command. `ownWords: false` keeps the command, for an ask, where the
 * command is what a person approves.
 */
export function actionOf(payload: Json, ownWords = true): string {
  const input = payload.tool_input
  if (typeof input === 'string') return line(input, ACTION_CLIP)
  if (!isObject(input)) return ''
  if (ownWords && typeof input.command === 'string' && input.command) {
    if (typeof input.description === 'string' && input.description.trim()) {
      return line(input.description, ACTION_CLIP)
    }
  }
  if (TODO_TOOLS.has(String(payload.tool_name)) || Array.isArray(input.todos)) {
    const todos = objects(input.todos)
    const doing = todos.find((t) => t.status === 'in_progress')
    const done = todos.filter((t) => t.status === 'completed').length
    const what = doing?.activeForm || doing?.content
    const head = `${done} of ${todos.length} done`
    return line(typeof what === 'string' ? `${head} · ${what}` : head, ACTION_CLIP)
  }
  const key = ACTION_KEYS.find((k) => typeof input[k] === 'string' && input[k])
  return line(keyArgument(input) ?? (key ? input[key] : ''), ACTION_CLIP)
}

/** What an editor puts in front of a prompt: which file is open, what is selected. */
const EDITOR = /^(?:\s*<(ide_\w+)>[\s\S]*?<\/\1>)+\s*/

/** A prompt without the editor's part, or the whole when the person added nothing. */
export const withoutEditor = (prompt: string): string => prompt.replace(EDITOR, '') || prompt

/** What the person wrote. Nothing for a prompt the harness sent: those start with a tag. */
export function ownWords(prompt: unknown): string {
  const words = line(says(prompt) ? asText(prompt).replace(EDITOR, '') : '')
  return words.startsWith('<') ? '' : words
}

// The errors that a shell or a tool words the same way every time. The rest of a
// shell's error is its command's whole output: no cause, and not safe to repeat.
const CAUSES: Array<[RegExp, (found: string) => string]> = [
  [/command not found: ([\w.+-]{1,40})/, (cmd) => `command not found: ${cmd}`], // zsh
  [/(?:^|[\s:])([\w.+-]{1,40}): (?:command )?not found\b/m, (cmd) => `command not found: ${cmd}`],
  [/No module named ['"]([\w.]{1,60})/, (name) => `Python module missing: ${name}`],
  [/\btimed? ?out\b/i, () => 'timed out'],
  [/\bpermission denied\b/i, () => 'permission denied'],
  [/No such file or directory|\bENOENT\b|does not exist/, () => 'file or directory not found'],
  [/File has not been read yet/, () => 'edited a file it had not read'],
  [/String to replace not found/, () => 'edit text not found in the file'],
]
export const UNKNOWN_CAUSE = 'command failed, cause not recognised'

/**
 * Why a call failed, short enough to count by: a cause we know, or the first
 * line of what the tool said. A shell command that failed for an unknown cause
 * says only that. Its exit code alone names no cause.
 */
export function causeOf(error: unknown): string {
  const all = says(error) ? asText(error) : ''
  const text = all.length > 2 * EDGE ? `${all.slice(0, EDGE)}\n${all.slice(-EDGE)}` : all
  const lines = splitLines(text).filter((l) => l.trim())
  const fromShell = /^\s*Exit code \d+/.test(text)
  const ends = fromShell ? [...lines.slice(0, 3), ...lines.slice(3).slice(-3)].join('\n') : text
  for (const [pattern, label] of CAUSES) {
    const found = pattern.exec(ends)
    if (found) return line(label(found[1] ?? ''))
  }
  if (fromShell) return UNKNOWN_CAUSE
  return lines.length ? line(lines[0], TITLE_CLIP) : 'no reason recorded'
}

export const round = (value: number, digits: number): number => Number(value.toFixed(digits))
