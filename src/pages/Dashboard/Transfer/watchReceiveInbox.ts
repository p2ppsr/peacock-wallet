// One foreground read on entry, then only on return or reconnect. Multiple
// lifecycle events can arrive together. A manual read satisfies them too.
export function watchReceiveInbox(read: () => Promise<void>, lastRead: { current: number }) {
  const refresh = () => {
    if (!document.hidden && Date.now() - lastRead.current >= 250) void read()
  }
  if (!document.hidden) void read()
  window.addEventListener('focus', refresh)
  window.addEventListener('online', refresh)
  document.addEventListener('visibilitychange', refresh)
  return () => {
    window.removeEventListener('focus', refresh)
    window.removeEventListener('online', refresh)
    document.removeEventListener('visibilitychange', refresh)
  }
}
