const paperTradeOrigins = new Set(['papertrade.metanet.app', 'staging-papertrade.metanet.app'])

export function isPaperTradeOrigin(originator: string | undefined) {
  const host = originator?.toLowerCase()
  return host !== undefined && paperTradeOrigins.has(host)
}

export const SOCIALCERT_STAGE = 'staging.socialcert.net'
export const todoHosts = ['todo.metanet.app', 'staging-todo.metanet.app'] as const

export function todoNetwork(originator?: string) {
  switch (originator?.toLowerCase()) {
    case todoHosts[0]: return 'main'
    case todoHosts[1]: return 'ttn'
    default: return undefined
  }
}

/** These apps have free visits, with every payment reviewed separately. */
export function visitAppName(originator?: string) {
  if (isPaperTradeOrigin(originator)) return 'PaperTrade'
  if (todoNetwork(originator)) return 'ToDo'
  if (originator === SOCIALCERT_STAGE) return 'SocialCert'
  return undefined
}
