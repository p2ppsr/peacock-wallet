import { describe, expect, it, vi } from 'vitest'
import type { WalletInterface } from '@bsv/sdk'
import { RequestInterceptorWallet } from './RequestInterceptorWallet'
import { isAppPaused, setAppPaused } from './deviceAppAccess'

function deviceStorage() {
  const entries = new Map<string, string>()
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  }
}

describe('device-wide app pause', () => {
  it('follows the site across profiles, chains and reopening this wallet; other devices keep their own settings', async () => {
    const device = deviceStorage()
    const otherDevice = deviceStorage()
    const site = 'wallet.example'
    const bridge = (profile: string, network: 'mainnet' | 'testnet') => {
      const operations = { getNetwork: vi.fn(async () => ({ network })), abortAction: vi.fn(async () => ({})) }
      return new RequestInterceptorWallet(operations as unknown as WalletInterface, profile, vi.fn(), device)
    }

    setAppPaused(device, 'https://wallet.example', true)
    const reopened = bridge('savings', 'testnet')
    await expect(bridge('personal', 'mainnet').getNetwork({}, site)).rejects.toThrow('paused')
    await expect(reopened.getNetwork({}, site)).rejects.toThrow('paused')
    await expect(reopened.getNetwork({}, 'wallet.example:88')).resolves.toEqual({ network: 'testnet' })
    expect(isAppPaused(otherDevice, site)).toBe(false)
    await expect(reopened.abortAction({ reference: 'ref' }, site)).resolves.toEqual({})

    setAppPaused(device, site, false)
    await expect(reopened.getNetwork({}, site)).resolves.toEqual({ network: 'testnet' })
    await expect(bridge('personal', 'mainnet').getNetwork({}, site)).resolves.toEqual({ network: 'mainnet' })
  })

  it('requires readback before reporting that a pause or resume was saved', () => {
    const device = deviceStorage()
    const site = 'wallet.example'
    expect(() => setAppPaused({ ...device, setItem: () => {} }, site, true)).toThrow('Could not save')
    setAppPaused(device, site, true)
    expect(() => setAppPaused({ ...device, removeItem: () => {} }, site, false)).toThrow('Could not save')
    expect(isAppPaused(device, site)).toBe(true)
  })
})
