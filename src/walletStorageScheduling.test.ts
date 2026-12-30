import { MessageChannel } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { scheduleWalletBackups, yieldWalletStorageTask } from './walletStorageScheduling'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('wallet storage task scheduling', () => {
  it('allows a background copy to progress when animation frames never run', async () => {
    vi.stubGlobal('MessageChannel', MessageChannel)
    const animationFrame = vi.fn()
    vi.stubGlobal('requestAnimationFrame', animationFrame)
    let resumed = false
    const task = yieldWalletStorageTask().then(() => { resumed = true })
    expect(resumed).toBe(false)
    await task
    expect(resumed).toBe(true)
    expect(animationFrame).not.toHaveBeenCalled()
  })

  it('retains a timer fallback for hosts without message channels', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('MessageChannel', undefined)
    let resumed = false
    const task = yieldWalletStorageTask().then(() => { resumed = true })
    expect(resumed).toBe(false)
    await vi.runAllTimersAsync()
    await task
    expect(resumed).toBe(true)
  })
})

it('combines activity and reconnects while busy, and drops work queued for an old profile', async () => {
  vi.useFakeTimers()
  const host = Object.assign(new EventTarget(), { setTimeout, clearTimeout, setInterval, clearInterval })
  vi.stubGlobal('window', host)
  let finish!: () => void
  const busy = new Promise<void>(resolve => { finish = resolve })
  const run = vi.fn(async () => {})
  const close = scheduleWalletBackups('committed', () => busy, run)
  await vi.advanceTimersByTimeAsync(0)
  for (let i = 0; i < 5; i++) {
    host.dispatchEvent(new Event('committed'))
    await vi.advanceTimersByTimeAsync(1100)
  }
  host.dispatchEvent(new Event('online'))
  expect(run).not.toHaveBeenCalled()
  finish()
  await vi.advanceTimersByTimeAsync(0)
  expect(run.mock.calls).toEqual([[true]])
  host.dispatchEvent(new Event('committed'))
  host.dispatchEvent(new Event('committed'))
  await vi.advanceTimersByTimeAsync(1000)
  expect(run.mock.calls).toEqual([[true], [false]])
  host.dispatchEvent(new Event('online'))
  close()
  host.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(600_000)
  expect(run).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})
