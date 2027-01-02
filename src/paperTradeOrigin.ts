const paperTradeOrigins = new Set(['papertrade.metanet.app', 'staging-papertrade.metanet.app'])

export function isPaperTradeOrigin(originator: string | undefined) {
  const host = originator?.toLowerCase()
  return host !== undefined && paperTradeOrigins.has(host)
}
