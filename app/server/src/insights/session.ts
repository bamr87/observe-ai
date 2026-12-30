// What a session is: whose, where it ran, and what to call it. All of it is read
// from the session's own columns, none of it from its events.

import { config } from '../config'
import type { TenantSettings } from '../platform/settings'
import { isObject, line, type Json } from './text'

export interface Session {
  id: string
  slug: string
  projectId: number | null
  projectSlug: string
  projectName: string
  transcriptPath: string
  cwd: string
  metadata: Json
  startedAt: number
  stoppedAt: number | null
  lastActivity: number
  /** As the store files them: the hooks that sent the events. */
  agentClasses: string[]
}

export function sessionOf(row: any, agentClasses: string[]): Session {
  let metadata: unknown
  try {
    metadata = JSON.parse(row.metadata ?? 'null')
  } catch {
    // written by a client; a session without metadata is still a session
  }
  return {
    id: row.id,
    slug: row.slug ?? '',
    projectId: row.project_id,
    projectSlug: row.project_slug ?? '',
    projectName: row.project_name ?? '',
    transcriptPath: row.transcript_path ?? '',
    cwd: row.start_cwd ?? '',
    metadata: isObject(metadata) ? metadata : {},
    startedAt: row.started_at ?? 0,
    stoppedAt: row.stopped_at ?? null,
    lastActivity: row.last_activity ?? 0,
    agentClasses,
  }
}

export type Places = Pick<TenantSettings, 'hosts' | 'repositories'>

export const hostNames = ({ hosts }: Places): string[] => [config.hostName, ...Object.keys(hosts)]

/** The machine a session ran on, told from its paths. */
export function hostOf(session: Pick<Session, 'transcriptPath' | 'cwd'>, { hosts }: Places) {
  const path = session.transcriptPath || session.cwd
  const known = Object.entries(hosts).find(([, prefix]) => path.startsWith(prefix))
  return known ? known[0] : config.hostName
}

/**
 * The program that ran the session. Grok's agent host loads the Claude Code
 * hooks, so its sessions are filed as claude-code; their transcripts, under
 * ~/.grok/, tell them apart.
 */
export const agentClassOf = (s: Pick<Session, 'transcriptPath' | 'agentClasses'>): string =>
  s.transcriptPath.includes('/.grok/') ? 'grok-agent-host' : (s.agentClasses[0] ?? '')

const RUNTIMES = new Map([
  ['claude-code', 'Claude Code'],
  ['grok-agent-host', 'Grok agent-host'],
  ['grok-bot', 'Grok Bot'],
])
export function runtimeOf(session: Pick<Session, 'transcriptPath' | 'agentClasses'>): string {
  const agentClass = agentClassOf(session)
  return RUNTIMES.get(agentClass) ?? agentClass
}

/** Git worktrees that agents make inside a checkout: they count as that checkout. */
const WORKTREE = /\/(?:\.fleet\/wt|\.claude\/worktrees)\/([^/]+)/

export const worktreeOf = (cwd: string): string => WORKTREE.exec(cwd)?.[1] ?? ''

export function branchOf(metadata: Json): string {
  const git = isObject(metadata.git) ? metadata.git : {}
  return String(git.branch || metadata.gitBranch || metadata.branch || '')
}

/**
 * The repository a session worked in, read from its directory. A worktree counts
 * as its parent and `projects/<name>` as that project. A repository the tenant
 * has named takes all of its subdirectories, under its other names too. Nothing
 * for a home or a temporary directory.
 */
export function repoOf(session: Pick<Session, 'cwd' | 'projectSlug'>, { repositories }: Places) {
  const cwd = session.cwd.replace(/\/+$/, '')
  if (!cwd) return session.projectSlug
  if (`${cwd}/`.includes('/tmp/')) return ''
  let parts = cwd
    .split(/\/\.fleet\/wt\/|\/\.claude\/worktrees\//)[0]
    .split('/')
    .filter(Boolean)
  if (parts[0] === 'home' || parts[0] === 'Users') parts = parts.slice(2)
  if (!parts.length) return ''
  const projects = parts.indexOf('projects')
  if (projects >= 0 && projects < parts.length - 1) return parts[projects + 1]
  const last = parts[parts.length - 1]
  const named = Object.entries(repositories).find(
    ([name, others]) => name === parts[0] || others.includes(last),
  )
  return named ? named[0] : last
}

/** The session in this server's own dashboard, as the part of the address after `#`. */
export const linkOf = (session: Pick<Session, 'id' | 'projectSlug'>): string =>
  `#/${encodeURIComponent(session.projectSlug) || '_'}/${encodeURIComponent(session.id)}`

/**
 * The store's name for a session. People and tools put words of a prompt in it,
 * so without text only a name the hook made, `<branch>:<id>:claude`, is shown.
 */
export const slugOf = (session: Pick<Session, 'slug'>, text: boolean): string =>
  text || /:[0-9a-f]{8}(:\w+)?$/.test(session.slug) ? session.slug : ''

/** The first prompt, or repository@branch when there is none or text is off. */
export function titleOf(session: Session, firstPrompt: string, places: Places, text: boolean) {
  const where = [repoOf(session, places), branchOf(session.metadata)].filter(Boolean).join('@')
  return (text && line(firstPrompt, 80)) || where || slugOf(session, text) || session.id.slice(0, 8)
}
