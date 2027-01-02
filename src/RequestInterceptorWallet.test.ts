import { WERR_INSUFFICIENT_FUNDS, WalletWireProcessor, WalletWireTransceiver, type WalletInterface } from '@bsv/sdk'
import { expect, it, vi } from 'vitest'
import { RequestInterceptorWallet } from './RequestInterceptorWallet'
import { WALLET_ACTIVITY_COMMITTED_EVENT } from './walletBalanceEvents'

it('queues backups only after accepted wallet activity', async () => {
  const events = new EventTarget()
  const committed = vi.fn()
  events.addEventListener(WALLET_ACTIVITY_COMMITTED_EVENT, committed)
  vi.stubGlobal('window', events)
  try {
    const txid = '11'.repeat(32)
    const wallet = {
      createAction: vi.fn()
        .mockResolvedValueOnce({ txid })
        .mockResolvedValueOnce({ sendWithResults: [{ txid, status: 'failed' }] })
        .mockResolvedValueOnce({ sendWithResults: [{ txid, status: 'unproven' }] }),
      signAction: vi.fn().mockResolvedValueOnce({ txid }).mockRejectedValueOnce(new Error('not submitted')),
      internalizeAction: vi.fn().mockResolvedValueOnce({ accepted: false }).mockResolvedValueOnce({ accepted: true })
    } as unknown as WalletInterface
    const bridge = new RequestInterceptorWallet(wallet, 'test-profile', vi.fn(), { getItem: () => null })
    await bridge.createAction({ description: 'Prepare payment', options: { noSend: true } })
    await bridge.createAction({ description: 'Submit payment', options: { sendWith: [txid] } })
    const receive = {} as Parameters<WalletInterface['internalizeAction']>[0]
    await bridge.internalizeAction(receive)
    expect(committed).not.toHaveBeenCalled()
    await bridge.createAction({ description: 'Submit payment', options: { sendWith: [txid] } })
    await bridge.signAction({ reference: 'test', spends: {} })
    await expect(bridge.signAction({ reference: 'test', spends: {} })).rejects.toThrow('not submitted')
    await bridge.internalizeAction(receive)
    expect(committed).toHaveBeenCalledTimes(3)
  } finally {
    vi.unstubAllGlobals()
  }
})

it.each(['createAction', 'signAction'] as const)(
  'protects a mixed %s shortfall at the binary wallet boundary',
  async (method) => {
    const txid = 'aa'.repeat(32)
    const refusal = Object.assign(new WERR_INSUFFICIENT_FUNDS(5, 4), { txid })
    const operation = vi
      .fn()
      .mockRejectedValueOnce(refusal)
      .mockRejectedValueOnce(new WERR_INSUFFICIENT_FUNDS(5, 4))
    const wallet = { [method]: operation } as unknown as WalletInterface
    const bridge = new RequestInterceptorWallet(wallet, 'test-profile', vi.fn(), { getItem: () => null })
    const wire = new WalletWireTransceiver(new WalletWireProcessor(bridge))
    const request = () =>
      method === 'createAction'
        ? wire.createAction(
            { description: 'Review synthetic payment', options: { signAndProcess: false } },
            'app.example'
          )
        : wire.signAction({ reference: 'cGVhY29jaw==', spends: {} }, 'app.example')
    const uncertain = await request().catch((error: unknown) => error)
    expect(operation).toHaveBeenCalledOnce()
    expect(uncertain).toBeInstanceOf(Error)
    // The SDK uses its generic unknown code for nonnumeric wallet errors.
    expect(uncertain).toMatchObject({ code: 1 })
    expect((uncertain as Error).message).not.toContain(txid)
    expect(uncertain).not.toHaveProperty('txid')
    await expect(request()).rejects.toMatchObject({ code: 7 })
  }
)

it.each(['WERR_REVIEW_ACTIONS', 'WERR_INVALID_PARAMETER'])(
  'does not reduce a named %s to an inherited shortfall over Wallet Wire',
  async (name) => {
    const get = vi.fn(() => 7)
    const error = Object.assign(new Error('Review this request'), { name, isError: true, reviewActionResults: [] })
    Object.setPrototypeOf(error, Object.create(Error.prototype, { code: { get } }))
    const wallet = { createAction: vi.fn().mockRejectedValue(error) } as unknown as WalletInterface
    const bridge = new RequestInterceptorWallet(wallet, 'test-profile', vi.fn(), { getItem: () => null })
    const wire = new WalletWireTransceiver(new WalletWireProcessor(bridge))
    await expect(wire.createAction({ description: 'Review this payment' }, 'example.com')).rejects.toMatchObject({ code: 1 })
    expect(get).not.toHaveBeenCalled()
  }
)
