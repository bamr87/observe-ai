#!/usr/bin/env node
// Checks that the two hook files register the same events with the same command,
// and that they cover what Claude Code documents.
//
//   node scripts/check-hooks.mjs [--offline]
import { readFileSync } from 'node:fs'

const DOC = 'https://code.claude.com/docs/en/hooks.md'
const FILES = ['.claude/settings.json', 'hooks/hooks.json']

// Events an observer leaves alone, and why.
const LEFT_OUT = {
  WorktreeCreate: 'the hook has to create the worktree itself',
  MessageDisplay: 'the hook replaces what is shown',
  PreModelSwitch: 'a hook that times out stops the switch',
  PreSkillShellCommand: 'a hook that fails can stop the command, and PreToolUse shows the rest',
}

const problems = []
const [first, second] = FILES.map((file) => {
  const { hooks } = JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'))
  return new Map(
    Object.entries(hooks).map(([event, groups]) => [
      event,
      groups
        .flatMap((g) => g.hooks.map((h) => h.command.replace(/\$\{?CLAUDE_\w+\}?/, '<root>')))
        .join('\n'),
    ]),
  )
})
for (const event of new Set([...first.keys(), ...second.keys()])) {
  if (first.get(event) !== second.get(event))
    problems.push(`${event} differs between ${FILES.join(' and ')}`)
  if (LEFT_OUT[event]) problems.push(`${event} must not be registered: ${LEFT_OUT[event]}`)
}

if (!process.argv.includes('--offline')) {
  const text = await (await fetch(DOC)).text()
  const documented = [...text.matchAll(/^\|\s*`([A-Z][A-Za-z]+)`\s*\|/gm)].map((m) => m[1])
  if (!documented.includes('PreToolUse')) problems.push(`no events found in ${DOC}`)
  for (const event of new Set(documented)) {
    if (!first.has(event) && !LEFT_OUT[event])
      problems.push(`${event} is documented and not registered`)
  }
}

for (const problem of problems) console.error(`✗ ${problem}`)
if (!problems.length) console.log(`✓ ${first.size} hook events, the same in both files`)
process.exitCode = problems.length ? 1 : 0
