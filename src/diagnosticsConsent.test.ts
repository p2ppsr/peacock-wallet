import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const invoke = vi.hoisted(() => vi.fn(async () => null))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
let store: Map<string, string>
let local: Storage
let fetchMock: ReturnType<typeof vi.fn>
const consent = 'user-wallet:diagnostics-informed-consent:v2'
const queueKey = 'user-wallet:diagnostics-queue:v2'
const legacyQueue = 'user-wallet:diagnostics-queue:v1'
const installKey = 'user-wallet:diagnostics-anonymous-id:v1'
beforeEach(() => {
  vi.resetModules(); vi.useFakeTimers(); invoke.mockClear(); store = new Map()
  local = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value) },
    removeItem: (key: string) => { store.delete(key) }, clear: () => store.clear(), key: (index: number) => [...store.keys()][index] ?? null, get length() { return store.size } }
  const window = Object.assign(new EventTarget(), { localStorage: local })
  vi.stubGlobal('window', window)
  fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => ({ ok: true, status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('starts off without generating an installation ID, queuing or sending diagnostics', async () => {
  const d = await import('./diagnostics'); d.initializeDiagnostics(); d.reportDiagnosticEvent('test.before_consent')
  await vi.runAllTimersAsync()
  expect(d.getDiagnosticsEnabled()).toBe(false); expect(fetchMock).not.toHaveBeenCalled(); expect(invoke).not.toHaveBeenCalled()
  expect(store.get(installKey)).toBeUndefined(); expect(store.get(queueKey)).toBeUndefined()
})
it('does not convert the old default-on preference or old queued reports into consent', async () => {
  store.set('user-wallet:diagnostics-enabled:v1', 'true'); store.set(legacyQueue, '[{"name":"old.preconsent"}]')
  const d = await import('./diagnostics'); d.initializeDiagnostics()
  await vi.runAllTimersAsync(); expect(d.getDiagnosticsEnabled()).toBe(false); expect(fetchMock).not.toHaveBeenCalled()
  expect(store.get(legacyQueue)).toBeUndefined()
})
it('fails closed when preference storage cannot be read or written', async () => {
  vi.spyOn(local, 'getItem').mockImplementation(() => { throw Error('unavailable') })
  vi.spyOn(local, 'setItem').mockImplementation(() => { throw Error('unavailable') })
  const d = await import('./diagnostics'); expect(d.getDiagnosticsEnabled()).toBe(false)
  expect(d.setDiagnosticsEnabled(true)).toBe(false); d.reportDiagnosticEvent('test.no_storage'); await d.flushDiagnostics()
  expect(fetchMock).not.toHaveBeenCalled(); expect(store.get(installKey)).toBeUndefined()
})
it('sends redacted opted-in reports with a stable installation pseudonym and no credentials', async () => {
  const d = await import('./diagnostics'); expect(d.setDiagnosticsEnabled(true)).toBe(true); expect(store.get(consent)).toBe('true')
  d.reportDiagnosticEvent('test.one', { context: { privateKey: 'never-send', durationMs: 10 } }); await d.flushDiagnostics()
  d.reportDiagnosticEvent('test.two'); await d.flushDiagnostics()
  expect(fetchMock).toHaveBeenCalledTimes(2)
  const batches = fetchMock.mock.calls.map(call => JSON.parse(String((call[1] as RequestInit).body)).events)
  expect(batches[0][0].anonymousId).toBe(batches[1][0].anonymousId)
  expect(JSON.stringify(batches)).not.toContain('never-send')
  expect(fetchMock).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ credentials: 'omit', referrerPolicy: 'no-referrer' }))
})
it('revocation aborts an active batch and never requeues it after a fresh opt-in', async () => {
  const d = await import('./diagnostics'); d.setDiagnosticsEnabled(true)
  let reject: (error: Error) => void = () => { throw Error('not entered') }
  fetchMock.mockImplementationOnce(() => new Promise((_resolve, no) => { reject = no }))
  const sending = d.flushDiagnostics(); const signal = (fetchMock.mock.calls[0][1] as RequestInit).signal!
  expect(d.setDiagnosticsEnabled(false)).toBe(false); expect(signal.aborted).toBe(true)
  expect(store.get(queueKey)).toBeUndefined(); expect(store.get(installKey)).toBeUndefined()
  d.setDiagnosticsEnabled(true); reject(Error('aborted')); await sending
  await d.flushDiagnostics()
  const latest = fetchMock.mock.calls.slice(1).flatMap(call => JSON.parse(String((call[1] as RequestInit).body)).events)
  expect(latest.filter((event: { name: string }) => event.name === 'diagnostics.enabled')).toHaveLength(1)
})
it('retains only reports collected after informed consent across a normal restart', async () => {
  const d = await import('./diagnostics'); d.setDiagnosticsEnabled(true)
  d.reportDiagnosticEvent('test.retained'); vi.clearAllTimers(); vi.resetModules()
  const reopened = await import('./diagnostics'); expect(reopened.getDiagnosticsEnabled()).toBe(true)
  await reopened.flushDiagnostics()
  const names = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)).events.map((event: { name: string }) => event.name)
  expect(names).toContain('test.retained')
})
it('does not revive pending native crash work across revoke and re-enable', async () => {
  store.set(consent, 'true')
  let finish: (value: unknown) => void = () => { throw Error('not entered') }
  invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }) as never)
  const d = await import('./diagnostics'); d.initializeDiagnostics()
  await vi.advanceTimersByTimeAsync(1)
  expect(invoke).toHaveBeenCalledOnce()
  d.setDiagnosticsEnabled(false); d.setDiagnosticsEnabled(true)
  finish({ kind: 'panic', file: 'fixture.rs' }); await Promise.resolve(); await d.flushDiagnostics()
  const reports = fetchMock.mock.calls.flatMap(call => JSON.parse(String((call[1] as RequestInit).body)).events)
  expect(reports.some((event: { name: string }) => event.name === 'app.native_crash_detected')).toBe(false)
})
it('observes consent removal immediately instead of caching an old opt-in', async () => {
  const d = await import('./diagnostics'); d.setDiagnosticsEnabled(true)
  expect(d.getDiagnosticsEnabled()).toBe(true)
  store.delete(consent); expect(d.getDiagnosticsEnabled()).toBe(false)
  d.reportDiagnosticEvent('test.after_external_off'); await d.flushDiagnostics(); expect(fetchMock).not.toHaveBeenCalled()
})
it('aborts and clears an active batch after another window revokes persisted consent', async () => {
  const d = await import('./diagnostics'); d.setDiagnosticsEnabled(true); d.initializeDiagnostics()
  let reject: (error: Error) => void = () => { throw Error('not entered') }
  fetchMock.mockImplementationOnce(() => new Promise((_resolve, no) => { reject = no }))
  const sending = d.flushDiagnostics(); const signal = (fetchMock.mock.calls[0][1] as RequestInit).signal!
  store.set(consent, 'false')
  window.dispatchEvent(Object.assign(new Event('storage'), { key: consent }))
  expect(signal.aborted).toBe(true); expect(store.get(queueKey)).toBeUndefined()
  reject(Error('aborted')); await sending; expect(d.getDiagnosticsEnabled()).toBe(false)
})
it('honors an external revocation event even if a newer opt-in is already persisted', async () => {
  const d = await import('./diagnostics'); d.setDiagnosticsEnabled(true); d.initializeDiagnostics()
  let reject: (error: Error) => void = () => { throw Error('not entered') }
  fetchMock.mockImplementationOnce(() => new Promise((_resolve, no) => { reject = no }))
  const sending = d.flushDiagnostics(); const signal = (fetchMock.mock.calls[0][1] as RequestInit).signal!
  store.set(consent, 'true')
  window.dispatchEvent(Object.assign(new Event('storage'), { key: consent, newValue: 'false' }))
  expect(signal.aborted).toBe(true); expect(store.get(queueKey)).toBeUndefined(); expect(store.get(installKey)).toBeUndefined()
  window.dispatchEvent(Object.assign(new Event('storage'), { key: consent, newValue: 'true' }))
  reject(Error('aborted')); await sending; await d.flushDiagnostics()
  expect(fetchMock).toHaveBeenCalledOnce()
})
it('falls back to deleting old consent if saving opt-out fails, and stays off after restart', async () => {
  const d = await import('./diagnostics'); d.setDiagnosticsEnabled(true)
  vi.spyOn(local, 'setItem').mockImplementation(() => { throw Error('quota') })
  expect(d.setDiagnosticsEnabled(false)).toBe(false); expect(store.get(consent)).toBeUndefined()
  vi.resetModules(); const reopened = await import('./diagnostics'); expect(reopened.getDiagnosticsEnabled()).toBe(false)
})
it('reports a non-durable opt-out while stopping this session if all storage writes fail', async () => {
  const d = await import('./diagnostics'); d.setDiagnosticsEnabled(true)
  vi.spyOn(local, 'setItem').mockImplementation(() => { throw Error('locked') })
  vi.spyOn(local, 'removeItem').mockImplementation(() => { throw Error('locked') })
  expect(() => d.setDiagnosticsEnabled(false)).toThrow('off for this session')
  expect(d.getDiagnosticsEnabled()).toBe(false)
  d.reportDiagnosticEvent('test.after_off'); await d.flushDiagnostics(); expect(fetchMock).not.toHaveBeenCalled()
})
it('keeps the device consent choice through wallet logout instead of silently revoking it', async () => {
  const d = await import('./diagnostics'); d.setDiagnosticsEnabled(true)
  const { clearWalletSessionStorage } = await import('./config')
  clearWalletSessionStorage(local); expect(store.get(consent)).toBe('true')
  expect(d.getDiagnosticsEnabled()).toBe(true)
})
it('keeps explicit feedback submission independent while diagnostics are off', async () => {
  const d = await import('./diagnostics'); expect(d.getDiagnosticsEnabled()).toBe(false)
  const { submitFeedback } = await import('./feedback'); await submitFeedback({ feedback: 'An intentionally submitted support message.' })
  expect(fetchMock).toHaveBeenCalledOnce(); expect(fetchMock.mock.calls[0][0]).toContain('/submit')
  expect(store.get(installKey)).toBeUndefined()
})
