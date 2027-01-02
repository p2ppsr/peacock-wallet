import type { WalletInterface } from '@bsv/sdk'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { balanceActivity, subscribeToBalanceActivity } from './walletBalanceActivity'
import { guardWalletSessionEffects } from './walletSession'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

function setup() {
  const sign = vi.fn().mockResolvedValue({ txid: 'ab'.repeat(32) })
  const abort = vi.fn().mockResolvedValue({ aborted: true })
  const prepare = vi.fn(async ({ description }) => ({ signableTransaction: { reference: description } }))
  const wallet = { createAction: prepare, signAction: sign, abortAction: abort } as unknown as WalletInterface
  const current = vi.fn()
  const guarded = guardWalletSessionEffects(wallet, current)
  return {
    state: () => balanceActivity(wallet),
    start: (description: string) => guarded.createAction({ description }),
    finish: (reference: string) => guarded.signAction({ reference, spends: {} }),
    cancel: (reference: string) => guarded.abortAction({ reference }),
    prepare, sign, abort, current
  }
}

it('keeps a preparation across the app handoff and isolates other wallets and references', async () => {
  const a = setup(), b = setup()
  const initial = a.state()
  await a.start('first')
  await a.start('second')
  await b.start('first')
  await a.cancel('unrelated')
  expect(a.state().pending).toBe(2)
  await a.finish('second')
  expect(a.state().pending).toBe(1)
  await a.cancel('first')
  expect(a.state()).toEqual({ pending: 0, delayed: false })
  expect(a.state()).not.toBe(initial)
  expect(b.state().pending).toBe(1)
  await b.finish('first')
  expect(vi.getTimerCount()).toBe(0)
})

it('allows fresh availability with a warning for a stalled request without resubmitting', async () => {
  const a = setup()
  await a.start('first')
  vi.advanceTimersByTime(29_999)
  expect(a.state()).toEqual({ pending: 1, delayed: false })
  vi.advanceTimersByTime(1)
  expect(a.state()).toEqual({ pending: 1, delayed: true })
  expect(a.prepare).toHaveBeenCalledOnce()
  expect(a.sign).not.toHaveBeenCalled()
  expect(a.abort).not.toHaveBeenCalled()
  await a.finish('first')
  expect(a.state()).toEqual({ pending: 0, delayed: false })
  await a.start('second')
  expect(a.state().delayed).toBe(false)
  await a.cancel('second')
})

it('does not infer a release from a lost reply, refused cancel or rejected preparation', async () => {
  const a = setup()
  a.prepare.mockRejectedValueOnce(new Error('storage failed'))
  await expect(a.start('first')).rejects.toThrow('storage failed')
  expect(a.state().pending).toBe(0)
  await a.start('second')
  a.sign.mockRejectedValueOnce(new Error('lost response'))
  await expect(a.finish('second')).rejects.toThrow('lost response')
  expect(a.state()).toEqual({ pending: 1, delayed: true })
  a.abort.mockResolvedValueOnce({aborted: false})
  await a.cancel('second')
  expect(a.state()).toEqual({ pending: 1, delayed: true })
  await a.cancel('second')
  expect(a.state()).toEqual({ pending: 0, delayed: false })
  expect(a.sign).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('does not begin an update on a stale session', () => {
  const a = setup()
  a.current.mockImplementation(() => { throw Error('retired') })
  expect(() => a.start('no longer selected')).toThrow('retired')
  expect(a.state().pending).toBe(0)
  expect(a.prepare).not.toHaveBeenCalled()
})

it.each(['stalled', 'lost signature'])('a %s request cannot unmask a new reservation or a resumed signature', async mode => {
  const a = setup()
  await a.start('old')
  if (mode === 'stalled') vi.advanceTimersByTime(30_000)
  else {
    a.sign.mockRejectedValueOnce(new Error('lost'))
    await expect(a.finish('old')).rejects.toThrow('lost')
  }
  expect(a.state().delayed).toBe(true)
  await a.start('new')
  expect(a.state()).toEqual({ pending: 2, delayed: false })
  const sign = a.finish('new')
  expect(a.state().delayed).toBe(false)
  await sign
  expect(a.state()).toEqual({ pending: 1, delayed: true })
  const abort = a.cancel('old')
  expect(a.state()).toEqual({ pending: 1, delayed: false })
  await abort
  expect(a.state().pending).toBe(0)
})

it('a subscriber failure cannot change a wallet result or prevent another observer from updating', async () => {
  const a = setup()
  const next = vi.fn()
  const unsubscribe = subscribeToBalanceActivity(() => { throw Error('disposed') })
  const finish = subscribeToBalanceActivity(next)
  try {
    await a.start('first')
    await a.finish('first')
    expect(next).toHaveBeenCalledTimes(3)
    expect(a.prepare).toHaveBeenCalledOnce()
    expect(a.sign).toHaveBeenCalledOnce()
    expect(a.state().pending).toBe(0)
  } finally { unsubscribe(); finish() }
})
