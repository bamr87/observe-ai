import { postJson } from './http.mjs'
import { ingestToken } from './credentials.mjs'
import { AGENT_LIBS } from './agents/index.mjs'

/* Array of all available callbacks */
export const ALL_CALLBACK_HANDLERS = ['getSessionInfo']

/**
 * Where to post a callback's answer, or null when the server's request points
 * anywhere but its own callback route. The string comes from the server, and
 * the answer carries our token: `origin + "@evil.example/"` is another host.
 */
export function callbackUrlFor(baseOrigin, callback) {
  try {
    const url = new URL(String(callback), baseOrigin)
    const ours = url.origin === new URL(baseOrigin).origin && !url.username && !url.password
    return ours && url.pathname.startsWith('/api/callbacks/') ? url.href : null
  } catch {
    return null
  }
}

/* Callbacks are functions invoked by the server via requests in API server response */
const callbackHandlers = {
  /**
   * Ask the agent-specific lib to extract session metadata (slug +
   * git info) from the transcript jsonl. The server picks an agentClass
   * and passes it in `args`; we dispatch to the matching module and
   * post the result back to the callback URL.
   *
   * Contract: each agent's getSessionInfo returns
   *   { slug: string|null, git: { branch: string|null, repository_url: string|null } }
   * or null when it can't read the transcript at all.
   */
  getSessionInfo(args, ctx) {
    const agentClass = args.agentClass
    const agent = agentClass ? AGENT_LIBS[agentClass] : null
    if (!agent || typeof agent.getSessionInfo !== 'function') {
      ctx.log.debug(
        `getSessionInfo: no agent handler for agentClass="${agentClass ?? ''}"; skipping`,
      )
      return null
    }
    return agent.getSessionInfo(args, ctx)
  },
}

/**
 * Handle callback requests from server. It may ask for a summary of this
 * session's transcript; which file that is comes from the hook, never from the
 * request, or the server could have any file on this machine read.
 *
 * @param {Array} requests
 * @param {Opts} param1
 * @returns
 */
export async function handleCallbackRequests(requests, { config, log, transcriptPath }) {
  if (!Array.isArray(requests)) {
    log.warn(`Invalid requests type '${typeof requests}', requests must be an array`)
    return
  }
  log.debug(`Processing ${requests.length} callback request(s)`)

  const allowedCallbacks = config.allowedCallbacks

  for (const req of requests) {
    // Spec uses `name`; older test fixtures used `cmd`. Accept either.
    const reqName = req.name ?? req.cmd
    log.trace(
      `Callback request: name=${reqName} callback=${req.callback || 'none'} args=${JSON.stringify(
        req.args || {},
      )}`,
    )

    if (allowedCallbacks && !allowedCallbacks.has(reqName)) {
      log.warn(`Blocked callback: ${reqName} (not in OBSERVE_AI_ALLOW_LOCAL_CALLBACKS)`)
      continue
    }

    const handler = callbackHandlers[reqName]

    if (!handler) {
      log.warn(`No handler for callback: ${reqName}`)
      continue
    }

    const result = handler({ ...req.args, transcriptPath }, { config, log })

    log.debug(`Callback ${reqName} result: ${JSON.stringify(result)}`)

    if (result && req.callback) {
      // Mirror the request's agentClass + cwd into the response so the
      // server doesn't need to re-look them up — this keeps the request
      // and its response tightly coupled (the server processes exactly
      // what this invocation reported, not whatever the db says now).
      const payload = {
        ...result,
        agentClass: req.args?.agentClass ?? null,
        cwd: req.args?.cwd ?? null,
      }
      const callbackUrl = callbackUrlFor(config.baseOrigin, req.callback)
      if (!callbackUrl) {
        log.warn(`Refused callback address from the server: ${req.callback}`)
        continue
      }
      log.debug(`Posting callback response to ${callbackUrl}`)

      const resp = await postJson(callbackUrl, payload, { token: ingestToken(config) })
      log.trace(`Callback response status: ${resp.status}`)
    }
  }
}
