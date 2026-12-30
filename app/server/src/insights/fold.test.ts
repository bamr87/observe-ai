// The rules on events that no store has to hold.

import { describe, expect, test, vi } from 'vitest'
import { ASK, ASKING, BUSY, folded, NOW, post, pre, type Told } from './fixtures'
import { doingIn, laneOf, noticeOf, split, stateOf, stateSince, type Mark } from './fold'
import { agentClassOf, branchOf, linkOf, repoOf, runtimeOf, titleOf, worktreeOf } from './session'
import { Days, digestOf, fanout, promptModel } from './spend'
import { ACTION_CLIP, causeOf, given, line, outcome, ownWords, withoutEditor } from './text'
import { cellsOf, iso, parseSince, parseWindow } from './when'
import { promptRow, stats } from './fixtures'

vi.hoisted(() => {
  process.env.OBSERVE_AI_TIMEZONE = 'America/Denver'
})

const session = { stoppedAt: null, lastActivity: NOW }
const stateAfter = (...told: Told[]) => stateOf(session, folded(ASKING, told), NOW)

describe('text', () => {
  test('a line is one line, cut by characters and not in the middle of one', () => {
    expect(line('  a\n\tb  ')).toBe('a b')
    expect(line('x'.repeat(400))).toBe('x'.repeat(299) + '…')
    expect(line('🙂'.repeat(400), 10)).toBe('🙂'.repeat(9) + '…')
    expect(line('🙂'.repeat(10), 10)).toBe('🙂'.repeat(10))
    expect(line(' '.repeat(100_000) + 'late')).toBe('late')
    expect(line({ a: [1, 'b'], c: null })).toBe('{"a": [1, "b"], "c": null}')
    expect(line(null)).toBe('')
  })

  test('a large value costs what is shown of it', () => {
    const large = { rows: Array.from({ length: 200_000 }, (_, i) => ({ i, text: 'x'.repeat(50) })) }
    const started = performance.now()
    for (let i = 0; i < 100; i++) line(large)
    expect(performance.now() - started).toBeLessThan(500)
  })

  test('a call says its key argument, an answer what came back', () => {
    expect(given({ pattern: 'x', path: '/a' })).toBe('x in /a')
    expect(given({ description: 'look', subagent_type: 'Explore' })).toBe('Explore: look')
    expect(given({ command: '', other: 1 })).toBe('{"command": "", "other": 1}')
    expect(outcome({ stdout: '', stderr: 'bad' })).toBe('bad')
    expect(outcome({ type: 'text', file: { filePath: '/a', content: 'body' } })).toBe('body')
    expect(outcome([{ type: 'text', text: 'a' }, 'b'])).toBe('a b')
  })

  test("the first prompt is the person's words", () => {
    for (const [prompt, want] of [
      ['<ide_opened_file>/x is open</ide_opened_file>\nfix  the adapter', 'fix the adapter'],
      ['<ide_selection>a</ide_selection>\n<ide_opened_file>b</ide_opened_file> go on', 'go on'],
      ['<ide_opened_file>/x is open</ide_opened_file>', ''],
      ['a < b', 'a < b'],
      [null, ''],
      ['<task-notification>done</task-notification>', ''],
    ]) {
      expect(ownWords(prompt), String(prompt)).toBe(want)
    }
    const opened = '<ide_opened_file>a.py\nis open.</ide_opened_file>'
    expect(withoutEditor(`${opened}\n<ide_selection>x</ide_selection> fix it`)).toBe('fix it')
    expect(withoutEditor(opened)).toBe(opened) // nothing else was said
    expect(withoutEditor('why <ide_x>a</ide_x>?')).toBe('why <ide_x>a</ide_x>?')
  })

  test("a cause can be counted and is never a command's output", () => {
    const unknown = 'command failed, cause not recognised'
    const noise = Array.from({ length: 9 }, (_, i) => `line ${i}: connection timed out`).join('\n')
    for (const [error, cause] of [
      ['Exit code 127\n/bin/bash: line 1: gh: command not found', 'command not found: gh'],
      ['Exit code 127\nzsh:1: command not found: docker', 'command not found: docker'],
      ["Exit code 1\nModuleNotFoundError: No module named 'yaml'", 'Python module missing: yaml'],
      [`Exit code 1\nfirst\nsecond\n${noise}\na\nb\nc`, unknown],
      ['Exit code 2\nmy password is hunter2', unknown],
      ['Command timed out after 2m 0s', 'timed out'],
      ['refused\nmore', 'refused'],
      ['', 'no reason recorded'],
      [null, 'no reason recorded'],
    ]) {
      expect(causeOf(error)).toBe(cause)
    }
  })

  test('the now line is a short action and not the payload', () => {
    const todos = [
      { content: 'Write tests', activeForm: 'Writing tests', status: 'in_progress' },
      { content: 'Ship', status: 'completed' },
      { content: 'Wait', status: 'pending' },
    ]
    const doing = (payload: Record<string, any>, hook = 'PreToolUse') =>
      doingIn(hook, payload.tool_name, payload)
    expect(doing(pre('TodoWrite', 't', { todos }))).toBe('TodoWrite: 1 of 3 done · Writing tests')
    expect(doing(pre('todo_write', 't', { todos: todos.slice(1) }))).toBe('todo_write: 1 of 2 done')
    expect(doing(pre('run_terminal_cmd', 't', { cmd: 'make' }))).toBe('run_terminal_cmd: make')
    expect(doing(pre('Mystery', 't', { blob: { a: 1 } }))).toBe('Mystery')
    const long = doing(pre('Bash', 't', { command: `ls ${'x'.repeat(400)}` }))
    expect(long.length).toBe('Bash: '.length + ACTION_CLIP)
    // A shell call reads as its own description, but an ask shows the command.
    const clear = pre('Bash', 't', { command: 'rm -r build', description: 'Clear the build' })
    expect(doing(clear)).toBe('Bash: Clear the build')
    expect(doing(clear, 'PermissionRequest')).toBe('Bash: rm -r build')
  })
})

describe('time', () => {
  test('cells start on the clock and cover the window', () => {
    for (const [window, start] of [
      ['1h', '12:36'],
      ['24h', '13:30'],
      ['7d', '12:00'],
      ['30d', '00:00'],
    ]) {
      const ms = parseWindow(window)
      const cells = cellsOf(window, ms, NOW)
      expect(cells.start, window).toContain(`T${start}:00-07:00`)
      expect(cells.start_ms).toBeLessThanOrEqual(NOW - ms)
      expect(cells.start_ms + cells.bucket_s * 1000 * cells.buckets).toBeGreaterThanOrEqual(NOW)
    }
  })

  test('since is an event, a time or a duration', () => {
    expect(parseSince('', NOW)).toEqual({ time: 0, id: 0 })
    expect(parseSince('4021', NOW)).toEqual({ time: 0, id: 4021 })
    expect(parseSince('1766692800', NOW).time).toBe(1766692800000)
    expect(parseSince('1766692800000', NOW).time).toBe(1766692800000)
    expect(parseSince('1h', NOW).time).toBe(NOW - 3_600_000)
    for (const at of ['2026-12-25T20:37:00Z', '2026-12-25T13:37:00-0700', '2026-12-25 20:37']) {
      expect(parseSince(at, NOW).time, at).toBe(NOW)
    }
    for (const bad of ['soon', '2026-13-01', '31d', '-5']) {
      expect(() => parseSince(bad, NOW), bad).toThrow()
    }
  })

  test('times follow the clock change', () => {
    expect(iso(Date.UTC(2026, 6, 1, 12))).toBe('2026-07-01T06:00:00-06:00')
    expect(iso(0)).toBeNull()
    expect(iso(1e18)).toBeNull()
  })
})

describe('what a session is', () => {
  const places = { hosts: {}, repositories: { hub: ['hub-review'] } }

  test('the repository is read from the directory', () => {
    for (const [cwd, want] of [
      ['/home/u/hub', 'hub'],
      ['/home/u/hub/tools/console', 'hub'],
      ['/home/u/hub/.fleet/wt/phase1', 'hub'],
      ['/Users/u/hub/.claude/worktrees/w1', 'hub'],
      ['/home/u/hub/projects/search', 'search'],
      ['/home/u/github/books', 'books'],
      ['/Users/u/work/hub-review', 'hub'], // checked out under another name
      ['/home/u', ''],
      ['/home/u/.cache/tmp/notes/work', ''],
      ['', 'its-project'],
    ]) {
      expect(repoOf({ cwd, projectSlug: 'its-project' }, places), cwd).toBe(want)
    }
    expect(
      repoOf({ cwd: '/home/u/hub/tools', projectSlug: '' }, { hosts: {}, repositories: {} }),
    ).toBe('tools')
  })

  test('the program and the worktree', () => {
    const grok = {
      agentClasses: ['claude-code'],
      transcriptPath: '/home/u/.grok/agent-host/s.jsonl',
    }
    expect([agentClassOf(grok), runtimeOf(grok)]).toEqual(['grok-agent-host', 'Grok agent-host'])
    const codex = { agentClasses: ['codex'], transcriptPath: '' }
    expect([agentClassOf(codex), runtimeOf(codex)]).toEqual(['codex', 'codex'])
    expect(agentClassOf({ agentClasses: [], transcriptPath: '' })).toBe('')
    expect(worktreeOf('/home/u/hub/.fleet/wt/a-fix/tools')).toBe('a-fix')
    expect(worktreeOf('/home/u/hub')).toBe('')
  })

  test('the branch, the link and the title', () => {
    expect(branchOf({ git: { branch: 'c' }, gitBranch: 'a' })).toBe('c')
    expect(branchOf({ git: null, branch: 'b' })).toBe('b')
    expect(branchOf({})).toBe('')
    expect(linkOf({ id: 'a/b', projectSlug: 'my app' })).toBe('#/my%20app/a%2Fb')
    expect(linkOf({ id: 'x', projectSlug: '' })).toBe('#/_/x')
    const named = (slug: string) => ({
      ...{ id: ASKING, slug, projectId: null, projectSlug: '', projectName: '', cwd: '' },
      ...{ transcriptPath: '', metadata: {}, startedAt: 0, stoppedAt: null, lastActivity: 0 },
      agentClasses: [],
    })
    // Tools name a session after its prompt. Only the hook's own name has none.
    expect(titleOf(named('mail the client'), '', places, true)).toBe('mail the client')
    expect(titleOf(named('mail the client'), 'secret', places, false)).toBe('656b9c79')
    expect(titleOf(named('fix/x:656b9c79:claude'), '', places, false)).toBe('fix/x:656b9c79:claude')
  })
})

describe('asks', () => {
  test('what each notice means', () => {
    for (const [message, kind, want] of [
      ['Waiting for your next prompt', undefined, 'idle'],
      ['Claude is waiting for your input', undefined, 'idle'],
      ['anything', 'idle_prompt', 'idle'],
      ['local-exec connected', undefined, 'info'],
      ['local-exec disconnected', undefined, 'info'],
      ['Background task completed: 9', 'task_complete', 'info'],
      ['Claude needs your permission to use Bash', 'permission_prompt', 'ask'],
      ['deploy the connected node?', undefined, 'ask'],
      ['something new', 'a_new_type', 'ask'],
    ]) {
      expect(noticeOf('Notification', { message, notification_type: kind }), message).toBe(want)
    }
    expect(noticeOf('PermissionRequest', { message: 'local-exec connected' })).toBe('ask')
  })

  test('a subagent that goes on does not answer the main agent', () => {
    const told: Told[] = [
      [9000, 'PermissionRequest', ASK],
      [5000, 'PreToolUse', pre('Bash', 's', { command: 'x' }), 'sub'],
      [4000, 'PostToolUse', post('Bash', 's', 1, { command: 'x' }), 'sub'],
    ]
    expect(stateAfter(...told)).toBe('needs_you')
    expect(folded(ASKING, told).asking).toBe('AskUserQuestion')
  })

  test('a tool that ran beside it does not answer a permission', () => {
    const ask = { tool_name: 'Bash', tool_input: { command: 'rm x' } }
    const told: Told[] = [
      [9000, 'PreToolUse', pre('Bash', 'p1', { command: 'ls' })],
      [8900, 'PreToolUse', pre('Bash', 'p2', { command: 'rm x' })],
      [8800, 'PermissionRequest', ask],
      [8000, 'PostToolUse', post('Bash', 'p1', 1, { command: 'ls' })],
    ]
    expect(stateAfter(...told)).toBe('needs_you')
    expect(
      stateAfter(...told, [7000, 'PostToolUse', post('Bash', 'p2', 1, { command: 'rm x' })]),
    ).toBe('working')
    expect(stateAfter(...told, [7000, 'PermissionDenied', { ...ask, tool_use_id: 'p2' }])).toBe(
      'working',
    )
  })

  test('a call whose turn ended is not running, and a late outcome still finds it', () => {
    const lost = folded(ASKING, [
      [900_000, 'PreToolUse', pre('Bash', 'lost', { command: 'x' })],
      [800_000, 'Stop', {}],
    ])
    expect(lost.open(session, NOW)).toEqual({ running: 0, orphaned: 1 })
    expect(stateOf(session, lost, NOW)).toBe('idle')
    const late = folded(ASKING, [
      [9000, 'PreToolUse', pre('Bash', 'l', { command: 'x' })],
      [8000, 'UserPromptSubmit', { prompt: 'also' }],
      [7000, 'PostToolUse', post('Bash', 'l', 1, { command: 'x' })],
    ])
    expect([late.open(session, NOW).orphaned, late.rows[0].status]).toEqual([0, 'ok'])
  })
})

describe('what a session did', () => {
  test('files and commits come only from what the payload says', () => {
    const done = (tool: string, input: object, out = '', hook = 'PostToolUse'): Told => [
      1000,
      hook,
      { tool_name: tool, tool_input: input, tool_response: { stdout: out } },
    ]
    const fold = folded(ASKING, [
      done('Edit', { file_path: '/a' }),
      done('Write', { file_path: '/a' }),
      done('Write', { file_path: '/b' }),
      done('Edit', { file_path: '/failed' }, '', 'PostToolUseFailure'),
      done('Bash', { command: 'git commit -m x' }, '[feat/x 1a2b3c4] x\n 1 file changed'),
      done('Bash', { command: 'git commit -m y' }, '[main (root-commit) 5d6e7f8] y'),
      done('Bash', { command: 'git commit -q -m z' }),
      done('Bash', { command: 'cat log' }, '[main 9999999] not mine'),
    ])
    expect([...fold.files]).toEqual(['/a', '/b'])
    expect([...fold.commits]).toEqual(['1a2b3c4', '5d6e7f8'])
  })

  test('only a subagent that did something is counted', () => {
    const started = (agentId: string) => ({ ...post('Agent', 'g', 5), tool_response: { agentId } })
    const fold = folded('f0', [
      [9, 'UserPromptSubmit', { prompt: 'go' }],
      [8, 'PostToolUse', started('quiet')],
      [7, 'PreToolUse', pre('Read', 'r1'), 'busy'],
      [6, 'SubagentStop', {}, 'busy'],
      [5, 'SubagentStop', {}, 'quiet'],
      [4, 'SubagentStop', {}, 'ghost'],
    ])
    expect(fold.subagents).toBe(2)
    expect([...fold.byAgent.keys()].sort()).toEqual(['busy', 'ghost', 'quiet'])
  })

  test('the state began with the last unbroken run', () => {
    const marks: Mark[] = [
      [1, 'working'],
      [2, 'idle'],
      [3, 'working'],
      [4, 'working'],
    ]
    const none = { stoppedAt: null, lastActivity: 0 }
    const fold = (more = {}) => ({ marks, active: 9, askedAt: 0, ...more })
    expect(stateSince('working', none, fold())).toBe(3)
    expect(stateSince('idle', none, fold())).toBe(9) // it went quiet in the middle of a turn
    expect(stateSince('waiting', none, fold({ marks: marks.slice(0, 2) }))).toBe(2)
    expect(stateSince('needs_you', none, fold({ askedAt: 5 }))).toBe(5)
    expect(stateSince('ended', { ...none, stoppedAt: 7 }, fold())).toBe(7)
    expect(stateSince('idle', none, fold({ marks: [], active: 0 }))).toBeNull()
  })

  test('marks that say nothing are dropped, and the times stay the same', () => {
    const told: Told[] = Array.from({ length: 600 }, (_, i) => [
      (600 - i) * 60_000,
      'PostToolUse',
      post('Bash', `${i}`, 1),
    ])
    const fold = folded(ASKING, told)
    expect(fold.marks.length).toBeLessThan(30)
    expect(split(session, fold, NOW).spent).toEqual({ working: 36_000_000, waiting: 0, idle: 0 })
    expect(stateSince('working', session, fold)).toBe(NOW - 36_000_000)
  })

  test('one session cannot make the server remember without end', () => {
    const fold = folded(
      ASKING,
      Array.from({ length: 12_000 }, (_, i) => [i, 'PreToolUse', pre(`T${i}`, `c${i}`), `a${i}`]),
    )
    expect(fold.tools).toBe(12_000)
    expect(fold.byAgent.size).toBe(10_000)
    expect(fold.byTool.size).toBeLessThanOrEqual(10_001)
    expect(fold.open(session, NOW)).toEqual({ running: 10_000, orphaned: 2000 })
  })

  test('a lane marks where an ask was open', () => {
    const cells = { start: null, start_ms: 0, bucket_s: 60, buckets: 3 }
    const marks: Mark[] = [
      [60_000.5, 'waiting'],
      [120_000.5, 'working'],
    ]
    expect(laneOf({ steps: [30_000.5, 119_999.9], marks }, cells, 180_000)).toEqual({
      steps: [1, 1, 0],
      asked: [1, 2],
    })
  })

  test('a failure whose cause is unknown leaves it to the result', () => {
    const [failure] = folded(BUSY, [
      [9, 'PreToolUse', pre('Bash', 'x', { command: 'make' })],
      [8, 'PostToolUseFailure', { ...pre('Bash', 'x'), error: 'Exit code 1\n3 tests failed' }],
    ]).failureRows
    expect(failure.row).toMatchObject({ cause: '', result: 'Exit code 1 3 tests failed' })
  })
})

describe('what it cost', () => {
  test('a prompt counts on its own day, in the configured zone', () => {
    const at = (when: string) => Date.parse(`2026-12-${when}-07:00`)
    const { prompts } = digestOf(
      stats(
        0,
        [],
        [
          promptRow({ timestamp: at('24T23:59'), costCents: 100, models: ['opus'] }),
          promptRow({ timestamp: at('25T00:01'), costCents: 50, models: ['opus', 'haiku'] }),
          promptRow({ timestamp: at('25T09:00'), costCents: null }),
          promptRow({ timestamp: at('20T00:00'), costCents: 900, models: ['opus'] }),
        ],
      ),
      'redacted',
    )
    const days = new Days()
    days.add(prompts, at('23T00:00'), promptModel)
    expect(days.rows()).toEqual([
      { day: '2026-12-24', prompts: 1, unpriced_prompts: 0, cost_usd: 1, groups: { opus: 1 } },
      {
        day: '2026-12-25',
        prompts: 2,
        unpriced_prompts: 1,
        cost_usd: 0.5,
        groups: { 'several models': 0.5 },
      },
    ])
  })

  test('a session without a price is left out of the sum, and the answer says so', () => {
    const rows = [1, null, 3].map((cost_usd, id) => ({ id, subagents: 2, cost_usd }))
    const fan = fanout(rows, 16)
    expect(fan).toMatchObject({ sessions: 3, subagents: 6, cost_usd: 4, unpriced_sessions: 1 })
    expect(fan.share_of_cost).toBe(0.25)
    expect(fan.top.map((r) => r.id)).toEqual([2, 0, 1])
    expect(fanout([], 0).share_of_cost).toBeNull()
  })
})
