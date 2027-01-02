import type { IncomingPayment } from '@bsv/message-box-client'
import { receivePayment } from '../pages/Dashboard/Transfer/peerPayAcceptance'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sdk as WalletToolboxSdk } from '@bsv/wallet-toolbox-client'

const harness = vi.hoisted(() => ({
  context: {} as { managers?: { wallet: { listOutputs: ReturnType<typeof vi.fn> } }, adminOriginator?: string, storageConfig: { pendingOperation?: { kind: string } }, storageOperation: { busy: boolean; kind?: string } },
  effects: [] as Array<() => void | (() => void)>,
  setters: [] as Array<ReturnType<typeof vi.fn>>
}))
vi.mock('../WalletContext', () => ({ WalletContext: {} }))
vi.mock('react', () => ({
  useCallback: (callback: unknown) => callback,
  useContext: () => harness.context,
  useEffect: (effect: () => void | (() => void)) => { harness.effects.push(effect) },
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
  useRef: (initial: unknown) => ({ current: initial }),
  useState: (initial: unknown) => {
    const setter = vi.fn()
    harness.setters.push(setter)
    return [initial, setter]
  }
}))
import { balanceStatus, useAccountBalance } from './useAccountBalance'

beforeEach(() => {
  harness.context = { storageConfig: {}, storageOperation: {busy: false}, managers: { wallet: { listOutputs: vi.fn(async () => ({ totalOutputs: 1234, outputs: [] })) } }, adminOriginator: 'wallet.internal' }
  harness.effects = []
  harness.setters = []
})

const payment = { messageId: 'receipt', token: { amount: 5000 } } as IncomingPayment

describe('dashboard account balance', () => {
  it('pauses observations during a switch and after interruption without replacing the balance with zero', async () => {
    harness.context.storageOperation = { busy: true, kind: 'set-primary' }
    const busy = useAccountBalance()
    expect(busy.status).toContain('Checking wallet locations')
    await busy.refresh()
    harness.context.storageOperation.busy = false
    harness.context.storageConfig.pendingOperation = { kind: 'set-primary' }
    const interrupted = useAccountBalance()
    expect(interrupted.status).toContain('Reopen Peacock')
    await interrupted.refresh()
    expect(harness.context.managers!.wallet.listOutputs).not.toHaveBeenCalled()
    expect(harness.setters[0]).not.toHaveBeenCalled()
  })

  it('refreshes the mounted dashboard after receipt without focus or reload', async () => {
    vi.stubGlobal('window', new EventTarget())
    const list = harness.context.managers!.wallet.listOutputs
    list.mockResolvedValueOnce({ totalOutputs: 10 }).mockResolvedValueOnce({ totalOutputs: 5010 })
    const balance = useAccountBalance()
    const cleanup = harness.effects[1]()
    try {
      await balance.refresh()
      expect(harness.setters[0]).toHaveBeenLastCalledWith(10)
      await receivePayment({ acceptPayment: vi.fn().mockResolvedValue({ paymentResult: { accepted: true } }) }, payment)
      await vi.waitFor(() => expect(harness.setters[0]).toHaveBeenLastCalledWith(5010))
      expect(list).toHaveBeenCalledTimes(2)
    } finally {
      if (typeof cleanup === 'function') cleanup()
      vi.unstubAllGlobals()
    }
  })

  it('checks storage after a lost reply without assuming credit or notifying backups', async () => {
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const activity = vi.fn()
    events.addEventListener('wallet-activity-committed', activity)
    const list = harness.context.managers!.wallet.listOutputs
    list.mockResolvedValueOnce({ totalOutputs: 10 })
    useAccountBalance()
    const cleanup = harness.effects[1]()
    try {
      const client = { acceptPayment: vi.fn().mockRejectedValue(new Error('Lost reply')) }
      await expect(receivePayment(client, payment)).rejects.toThrow('Lost reply')
      await vi.waitFor(() => expect(harness.setters[0]).toHaveBeenLastCalledWith(10))
      expect(client.acceptPayment).toHaveBeenCalledExactlyOnceWith(payment)
      expect(activity).not.toHaveBeenCalled()
      expect(list).toHaveBeenCalledTimes(1)
    } finally {
      if (typeof cleanup === 'function') cleanup()
      vi.unstubAllGlobals()
    }
  })

  it('uses one storage balance request when the response contains no outputs', async () => {
    await useAccountBalance().refresh()
    expect(harness.context.managers!.wallet.listOutputs).toHaveBeenCalledExactlyOnceWith(
      { basket: WalletToolboxSdk.specOpWalletBalance }, 'wallet.internal'
    )
    expect(harness.setters[0]).toHaveBeenCalledWith(1234)
    expect(harness.setters[1]).toHaveBeenCalledWith(false)
  })

  it('does not overlap a slow refresh with another focus/manual refresh', async () => {
    let resolve!: (value: { totalOutputs: number, outputs: [] }) => void
    harness.context.managers!.wallet.listOutputs.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    const balance = useAccountBalance()
    const pending = balance.refresh()
    await balance.refresh()
    expect(harness.context.managers!.wallet.listOutputs).toHaveBeenCalledTimes(1)
    resolve({ totalOutputs: 7, outputs: [] })
    await pending
    await balance.refresh()
    expect(harness.context.managers!.wallet.listOutputs).toHaveBeenCalledTimes(2)
  })

  it('discards a response after the hook is unmounted', async () => {
    let resolve!: (value: { totalOutputs: number, outputs: [] }) => void
    harness.context.managers!.wallet.listOutputs.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    const balance = useAccountBalance()
    const pending = balance.refresh()
    const cleanup = harness.effects[0]()
    if (typeof cleanup === 'function') cleanup()
    resolve({ totalOutputs: 7, outputs: [] })
    await pending
    expect(harness.setters[0]).not.toHaveBeenCalled()
  })

  it('revalidates once after a wallet write invalidates an in-flight balance request', async () => {
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    let resolve!: (value: { totalOutputs: number, outputs: [] }) => void
    harness.context.managers!.wallet.listOutputs.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    const balance = useAccountBalance()
    const cleanup = harness.effects[1]()
    const pending = balance.refresh()
    await receivePayment({ acceptPayment: vi.fn().mockResolvedValue({ paymentResult: { accepted: true } }) }, payment)
    events.dispatchEvent(new Event('wallet-balance-updated'))
    expect(harness.context.managers!.wallet.listOutputs).toHaveBeenCalledTimes(1)
    resolve({ totalOutputs: 7, outputs: [] })
    await pending
    await vi.waitFor(() => expect(harness.setters[0]).toHaveBeenLastCalledWith(1234))
    expect(harness.context.managers!.wallet.listOutputs).toHaveBeenCalledTimes(2)
    expect(harness.setters[0]).not.toHaveBeenCalledWith(7)
    expect(harness.setters[0]).toHaveBeenLastCalledWith(1234)
    if (typeof cleanup === 'function') cleanup()
    vi.unstubAllGlobals()
  })

  it('allows retry after a failed balance request without publishing a partial balance', async () => {
    harness.context.managers!.wallet.listOutputs.mockRejectedValueOnce(new Error('offline'))
    const balance = useAccountBalance()
    await balance.refresh()
    expect(harness.setters[0]).not.toHaveBeenCalled()
    await balance.refresh()
    expect(harness.setters[0]).toHaveBeenCalledWith(1234)
  })

  it('recovers after a stalled read and discards a late response', async () => {
    vi.useFakeTimers()
    try {
      const list = harness.context.managers!.wallet.listOutputs
      let resolve!: (value: { totalOutputs: number }) => void
      list.mockImplementationOnce(() => new Promise(done => { resolve = done }))
      const balance = useAccountBalance()
      const stalled = balance.refresh()
      await vi.advanceTimersByTimeAsync(15_000)
      await stalled
      expect(harness.setters[0]).not.toHaveBeenCalled()
      expect(harness.setters[2]).toHaveBeenLastCalledWith('Could not refresh the balance. Try again.')
      await balance.refresh()
      resolve({ totalOutputs: 0 })
      await vi.runAllTimersAsync()
      expect(harness.setters[0]).toHaveBeenCalledExactlyOnceWith(1234)
      expect(harness.setters[2]).toHaveBeenLastCalledWith('')
    } finally { vi.useRealTimers() }
  })

  it('finishes loading without requests when balance fetching is disabled', async () => {
    await useAccountBalance(false).refresh()
    expect(harness.context.managers!.wallet.listOutputs).not.toHaveBeenCalled()
    expect(harness.setters[1]).toHaveBeenCalledWith(false)
  })
})

describe('available balance during a wallet request', () => {
  it('retains the previously available amount alongside an observed zero while a request is open', () => {
    expect(balanceStatus(0, 73, true, false)).toBe('Previously available: 73 sats. An open request may temporarily reserve funds.')
    expect(balanceStatus(73, 73, false, false)).toBe('')
    expect(balanceStatus(null, 73, true, false)).toBe('')
    expect(balanceStatus(0, 73, false, true)).toMatch(/Last checked/)
  })
})
