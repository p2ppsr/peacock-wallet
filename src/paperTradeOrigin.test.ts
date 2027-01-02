import { describe, expect, it } from 'vitest'
import { normalizeBridgeHeaders, parseBridgeOrigin } from './walletBridgeOrigin'

describe.each(['papertrade.metanet.app', 'staging-papertrade.metanet.app', 'todo.metanet.app', 'staging-todo.metanet.app', 'staging.socialcert.net'])('Free visits on %s', host => {
  it('binds the free visit to the exact HTTPS origin before normalizing to the wallet host', () => {
    expect(parseBridgeOrigin({ origin: `https://${host}` })).toBe(host)
    expect(() => parseBridgeOrigin({ origin: `http://${host}` })).toThrow()
    expect(() => parseBridgeOrigin(normalizeBridgeHeaders([['Origin', 'https://other.example'], ['origin', `https://${host}`]]))).toThrow()
    expect(() => parseBridgeOrigin({ originator: host })).toThrow()
    expect(() => parseBridgeOrigin({ originator: `https://${host}` })).toThrow()
    expect(() => parseBridgeOrigin({ origin: `https://${host}:444` })).toThrow()
    expect(() => parseBridgeOrigin({ origin: `https://${host}:443` })).toThrow()
    expect(() => parseBridgeOrigin({ origin: `http://${host}:443` })).toThrow()
    expect(parseBridgeOrigin({ originator: 'other.example' })).toBe('other.example')
  })
})
