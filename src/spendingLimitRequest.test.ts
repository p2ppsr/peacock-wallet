import type { WalletPermissionsManager } from '@bsv/wallet-toolbox-client'
import { describe, expect, it, vi } from 'vitest'
import { requestSpendingLimit, spendingLimitAction } from './spendingLimitRequest'

const paperTrade = ['papertrade.metanet.app', 'staging-papertrade.metanet.app']

describe('PaperTrade spending limits', () => {
  it.each(paperTrade)('rejects both editor actions for %s before prompting the wallet', async originator => {
    const ensureSpendingAuthorization = vi.fn()
    const manager = { ensureSpendingAuthorization } as unknown as WalletPermissionsManager
    for (const action of ['create', 'increase'] as const) {
      await expect(requestSpendingLimit(manager, originator, 32, action)).rejects.toThrow('Approve each PaperTrade payment separately.')
    }
    expect(ensureSpendingAuthorization).not.toHaveBeenCalled()
  })

  it('keeps other editors working without treating PaperTrade as a limit edit', async () => {
    const originator = 'papertrade.metanet.app.example'
    const manager = {
      async ensureSpendingAuthorization({ lineItems, satoshis }: Parameters<WalletPermissionsManager['ensureSpendingAuthorization']>[0]) {
        const request = { lineItems, authorizationAmount: satoshis, originator }
        expect(spendingLimitAction(manager, request)).toBe('increase')
        for (const host of paperTrade) {
          expect(spendingLimitAction(manager, { ...request, originator: host })).toBeUndefined()
        }
        return true
      }
    } as WalletPermissionsManager
    await expect(requestSpendingLimit(manager, originator, 32, 'increase')).resolves.toBe(true)
  })
})
