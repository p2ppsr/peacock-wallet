import { afterEach, describe, expect, it, vi } from 'vitest'
import { watchReceiveInbox } from './watchReceiveInbox'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('foreground receive refresh', () => {
  it('reads on entry and return, coalesces events, respects manual reads and stops on tab exit', () => {
    vi.useFakeTimers()
    const doc = Object.assign(new EventTarget(), { hidden: false })
    const win = new EventTarget()
    vi.stubGlobal('document', doc)
    vi.stubGlobal('window', win)
    const lastRead = { current: 0 }
    const read = vi.fn(async () => { lastRead.current = Date.now() })
    const stop = watchReceiveInbox(read, lastRead)
    expect(read).toHaveBeenCalledTimes(1)
    doc.hidden = true
    vi.advanceTimersByTime(60_000)
    win.dispatchEvent(new Event('focus'))
    win.dispatchEvent(new Event('online'))
    expect(read).toHaveBeenCalledTimes(1)
    doc.hidden = false
    doc.dispatchEvent(new Event('visibilitychange'))
    win.dispatchEvent(new Event('focus'))
    expect(read).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(1000)
    win.dispatchEvent(new Event('online'))
    expect(read).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(1000)
    void read()
    win.dispatchEvent(new Event('focus'))
    expect(read).toHaveBeenCalledTimes(4)
    stop()
    vi.advanceTimersByTime(60_000)
    win.dispatchEvent(new Event('focus'))
    win.dispatchEvent(new Event('online'))
    doc.dispatchEvent(new Event('visibilitychange'))
    expect(read).toHaveBeenCalledTimes(4)
  })
})
