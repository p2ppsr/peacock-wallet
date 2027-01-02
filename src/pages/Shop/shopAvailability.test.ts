import { describe, expect, it, vi } from 'vitest'
import { resolveWalletEnvironment } from '../../config'
import { canUseShop } from './shopAvailability'

const main = resolveWalletEnvironment('main')
const ttn = resolveWalletEnvironment('ttn')
const shop = 'https://shop.example.com/checkout'

describe('Peacock card funding and purchase status', () => {
  it.each([
    [ttn, shop],
    [{ ...main, chain: 'ttn' }, shop],
    [main, ''],
    [main, 'https://satoshi-shop.babbage.systems'],
    [main, 'https://SATOSHI-SHOP.babbage.systems.:443/checkout'],
    [main, 'https://staging-satoshi-shop.babbage.systems'],
    [main, 'http://shop.example.com/checkout'],
    [main, 'https://name@shop.example.com/checkout']
  ] as const)(
    'refuses unavailable combinations before touching the wallet (%#)',
    async (environment, endpoint) => {
      const getNetwork = vi.fn()
      expect(await canUseShop(environment, { getNetwork }, endpoint)).toBe(false)
      expect(getNetwork).not.toHaveBeenCalled()
    }
  )

  it('requires the connected wallet to agree with the selected network', async () => {
    const getNetwork = vi
      .fn()
      .mockResolvedValueOnce({ network: 'testnet' })
      .mockRejectedValueOnce(Error('wallet disconnected'))
      .mockResolvedValueOnce({ network: 'mainnet' })
    expect(await canUseShop(main, { getNetwork }, shop)).toBe(false)
    expect(await canUseShop(main, { getNetwork }, shop)).toBe(false)
    expect(await canUseShop(main, { getNetwork }, shop)).toBe(true)
  })
})
