import { describe, expect, test } from 'vitest'
import { Launches, lineage, Refs, withoutHeredocs, type AgentNode } from './links'

const HUB = 'https://github.com/acme/hub'
type Payload = Record<string, unknown>

const did = (command: string, stdout = ''): Payload => ({
  tool_name: 'Bash',
  tool_input: { command },
  tool_response: { stdout },
})
const mcp = (tool: string, response: unknown, input: Payload): Payload => ({
  tool_name: `mcp__github__${tool}`,
  tool_input: input,
  tool_response: response,
})
const listOf = (payloads: Payload[]) => {
  const refs = new Refs(1000)
  payloads.forEach((p, i) => refs.push(p, i))
  return refs.list()
}
const refs = (...payloads: Payload[]) =>
  listOf(payloads).refs.map((r) => `${r.how} ${r.url.replace('https://github.com/', '')}`)

describe('pull requests and issues', () => {
  test('one is opened when gh printed its address on a line of its own', () => {
    const out = `remote:   ${HUB}/pull/new/feat/x\nCloses ${HUB}/issues/3 at last\n${HUB}/pull/41\n`
    expect(refs(did('git push && gh pr create --fill', out))).toEqual(['opened acme/hub/pull/41'])
    const script = "cat > pr.sh <<'E'\ngh pr create --fill\nE\nbash pr.sh"
    expect(refs(did(script, `${HUB}/pull/42`))).toEqual(['opened acme/hub/pull/42'])
    expect(refs(did('gh issue create -t x', `${HUB}/issues/9`))).toEqual([
      'opened acme/hub/issues/9',
    ])
    expect(refs(did('cat notes.txt', `${HUB}/pull/43`))).toEqual([]) // only printed
  })

  test('a number needs its repository', () => {
    expect(refs(did('gh pr merge 7 --merge'))).toEqual([])
    expect(refs(did('gh pr merge 7 --merge -R acme/hub'))).toEqual(['merged acme/hub/pull/7'])
    expect(refs(did(`gh pr view ${HUB}/pull/8 --json state`))).toEqual(['read acme/hub/pull/8'])
    expect(refs(did('for n in 1 2; do gh pr view $n -R acme/hub; done'))).toEqual([])
  })

  test('a command that only mentions gh did nothing', () => {
    for (const said of [
      "git commit -m 'then gh pr merge 7 -R acme/hub'",
      'echo gh pr merge 7 -R acme/hub',
      "cat > notes.md <<'EOF'\ngh pr merge 7 -R acme/hub\nEOF",
      'gh pr merge 7 --auto --merge -R acme/hub', // asked for, not done
    ]) {
      expect(refs(did(said)), said).toEqual([])
    }
    expect(refs(did('cd x && GH_TOKEN=y gh pr merge 7 -R acme/hub'))).toEqual([
      'merged acme/hub/pull/7',
    ])
  })

  test('only the text of a here-document is left out', () => {
    expect(withoutHeredocs('a <<E\nin\nE\nb <<-"F"\nin\n\tF\nc')).toBe('a \n\nb \n\nc')
    expect(withoutHeredocs('a <<E\nnever closed\nb')).toBe('a <<E\nnever closed\nb')
  })

  test('commands made to be slow are not', () => {
    const started = performance.now()
    refs(did(`gh ${'<<a\n'.repeat(100_000)}`), did(`gh ${';A=x'.repeat(100_000)}`))
    expect(performance.now() - started).toBeLessThan(1000)
  })

  test("the tools of GitHub's server name the repository and the number", () => {
    const at = { owner: 'acme', repo: 'hub' }
    const says = (value: object) => [{ type: 'text', text: JSON.stringify(value) }]
    const merge = (merged: boolean) =>
      refs(mcp('merge_pull_request', says({ merged }), { pullNumber: 7, ...at }))
    expect(merge(true)).toEqual(['merged acme/hub/pull/7'])
    expect(merge(false)).toEqual([])
    const made = says({ html_url: `${HUB}/pull/12` })
    expect(refs(mcp('create_pull_request', made, { title: 'x', ...at }))).toEqual([
      'opened acme/hub/pull/12',
    ])
    expect(refs(mcp('issue_write', made, { issue_number: 5, ...at }))).toEqual([
      'changed acme/hub/issues/5',
    ])
  })

  test('the strongest link comes first, and of equals the newest', () => {
    const made = (n: number) => did('gh pr create', `${HUB}/pull/${n}`)
    expect(
      refs(
        did('gh pr view 1 -R acme/hub'),
        made(2),
        did('gh pr checks 2 -R acme/hub'),
        made(3),
        did('gh issue view 2 -R acme/hub'),
      ),
    ).toEqual(['opened acme/hub/pull/2', 'opened acme/hub/pull/3', 'read acme/hub/pull/1'])
    const [landed] = listOf([did('gh pr merge 4 -R acme/hub'), made(4)]).refs
    expect(landed).toMatchObject({ how: 'opened', did: ['opened', 'merged'], kind: 'pull' })
    const many = listOf(Array.from({ length: 45 }, (_, n) => did(`gh pr view ${n + 1} -R a/b`)))
    expect([many.refs.length, many.refs_omitted]).toEqual([40, 5])
  })

  test('an odd payload is skipped', () => {
    expect(refs({}, { tool_name: null, tool_input: 'x' }, { tool_input: [] })).toEqual([])
  })
})

const agent = (id: string, over: Partial<AgentNode> = {}): AgentNode => ({
  id,
  main: id === 'main',
  cost_usd: null,
  tool_calls: null,
  started_at: null,
  usage_available: over.cost_usd !== undefined,
  ...over,
})

describe('which agent started which', () => {
  const whole = { tool_calls: 40, cost_usd: 10, delegated_usd: 4 as number | null }

  test('a launch names the parent', () => {
    const launches = new Launches(100)
    launches.push({ tool_use_id: 't1' }, 'main')
    launches.push({ tool_response: { agentId: 'b' } }, 'a')
    launches.push({ tool_use_id: 't2' }, 'a')
    const parents = launches.parents([
      { agentId: 'a', toolUseId: 't1' },
      { agentId: 'b', toolUseId: 'gone' },
      { agentId: 'c', toolUseId: null },
    ])
    expect(Object.fromEntries(parents)).toEqual({ a: 'main', b: 'a' })
  })

  test('the tree rolls up and the main agent keeps the rest', () => {
    const rows = [
      agent('b', { cost_usd: 1, tool_calls: 3, started_at: '2' }),
      agent('main'),
      agent('late', { cost_usd: 2, tool_calls: 1, started_at: '9' }),
      agent('a', { cost_usd: 1, tool_calls: 6, started_at: '1' }),
      agent('ghost', { tool_calls: 0 }),
    ]
    const parents = new Map([
      ['a', 'main'],
      ['b', 'a'],
      ['late', 'main'],
    ])
    const tree = lineage(rows, parents, whole, 30)
    expect(tree.map((r) => [r.id, r.parent, r.depth])).toEqual([
      ['main', null, 0],
      ['a', 'main', 1],
      ['b', 'a', 2],
      ['late', 'main', 1],
      ['ghost', null, 1],
    ])
    expect(tree[1].with_children).toEqual({ subagents: 1, tool_calls: 9, cost_usd: 2 })
    expect(tree[0].with_children).toEqual({ subagents: 3, tool_calls: 40, cost_usd: 10 })
    expect([tree[0].cost_usd, tree[0].tool_calls]).toEqual([6, 30])
  })

  test('a sum with an unknown part is unknown', () => {
    const rows = [
      agent('main'),
      agent('a', { cost_usd: 1, tool_calls: 2 }),
      agent('b', { tool_calls: 1 }),
    ]
    const parents = new Map([
      ['a', 'main'],
      ['b', 'a'],
    ])
    const tree = lineage(rows, parents, { ...whole, delegated_usd: null }, 1)
    expect(tree[1].with_children).toEqual({ subagents: 1, tool_calls: 3, cost_usd: null })
    expect(tree[0].cost_usd).toBeNull()
  })

  test('a loop, or a store without the main agent, still lists everyone once', () => {
    const parents = new Map([
      ['a', 'b'],
      ['b', 'a'],
      ['c', 'c'],
    ])
    const tree = lineage([agent('a'), agent('b'), agent('c')], parents, whole, 0)
    expect(tree.map((r) => r.id).sort()).toEqual(['a', 'b', 'c'])
  })
})
