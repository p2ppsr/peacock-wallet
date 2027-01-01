/** Let queued UI/cancellation work run without waiting for a visible animation frame. */
export function yieldWalletStorageTask (): Promise<void> {
  return new Promise(resolve => {
    if (typeof MessageChannel !== 'function') {
      setTimeout(resolve, 0)
      return
    }
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      channel.port2.close()
      resolve()
    }
    channel.port2.postMessage(null)
  })
}

/** One queue per mounted profile. Coalesce activity even while another operation is draining. */
export function scheduleWalletBackups (
  activityEvent: string,
  afterCurrent: () => Promise<void>,
  run: (online: boolean) => Promise<void>
): () => void {
  let active = true, queued = false, online = false
  let activity: number
  const request = (force = false) => {
    if (!active) return
    online ||= force
    if (queued) return
    queued = true
    void afterCurrent().then(async () => {
      if (!active) return
      queued = false
      const bypassDelay = online
      online = false
      await run(bypassDelay)
    }).catch(() => {
      // Storage operations already publish bounded diagnostics and their visible status.
    })
  }
  const onActivity = () => {
    window.clearTimeout(activity)
    activity = window.setTimeout(() => request(), 1_000)
  }
  const onOnline = () => {
    window.clearTimeout(activity)
    request(true)
  }
  const startup = window.setTimeout(() => request(), 0)
  const interval = window.setInterval(() => request(), 5 * 60_000)
  window.addEventListener('online', onOnline)
  window.addEventListener(activityEvent, onActivity)
  return () => {
    active = false
    window.clearTimeout(startup)
    window.clearTimeout(activity)
    window.clearInterval(interval)
    window.removeEventListener('online', onOnline)
    window.removeEventListener(activityEvent, onActivity)
  }
}
