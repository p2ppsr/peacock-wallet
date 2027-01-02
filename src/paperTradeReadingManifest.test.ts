import { afterEach, describe, expect, it, vi } from 'vitest'
import { canonicalizePaperTradeReadingGroup, readPaperTradeReadingManifest } from './paperTradeReadingManifest'

const host = 'staging-papertrade.metanet.app'
const url = `https://${host}/manifest.json`
const merchant = '02' + 'ab'.repeat(32)
const group = () => ({
  description: 'Check access; payments are separate.',
  protocolPermissions: [
    { protocolID: [2, 'auth message signature'], counterparty: merchant },
    { protocolID: [1, 'identity key retrieval'] },
    { protocolID: [2, 'papertrade reader access'], counterparty: merchant },
    { protocolID: [2, 'server hmac'], counterparty: 'self' },
    { protocolID: [2, '3241645161d8'], counterparty: merchant }
  ],
  basketAccess: [] as unknown[], certificateAccess: [] as unknown[]
})
const response = (body: BodyInit | null, init: ResponseInit = {}, responseUrl = url) => {
  const value = new Response(body, { headers: { 'content-type': 'application/json' }, ...init })
  Object.defineProperty(value, 'url', { value: responseUrl })
  return value
}
// PaperTrade appManifest/server web.ts publishes both current and legacy
// envelopes; the public web-manifest metadata is not a permissions envelope.
const manifest = (permissions: unknown = group()) => JSON.stringify({
  name: 'PaperTrade', start_url: '/', display: 'standalone',
  metanet: { schemaVersion: 1, brcs: ['BRC-100', 'BRC-29', 'BRC-73', 'BRC-116'],
    serverIdentityKey: merchant, groupPermissions: permissions },
  babbage: { groupPermissions: permissions }
})
const fetcher = (value: Response) => vi.fn(async () => value) as unknown as typeof fetch

afterEach(() => vi.useRealTimers())

describe('bounded PaperTrade free-reader manifest', () => {
  it('reads the exact HTTPS site and returns a stable immutable capability snapshot', async () => {
    const get = fetcher(response(manifest()))
    const first = await readPaperTradeReadingManifest(host, get)
    expect(get).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({
      method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', signal: expect.any(AbortSignal)
    }))
    expect(first?.permissions.protocolPermissions).toHaveLength(5)
    expect(first?.permissions.protocolPermissions?.find(p => p.protocolID[0] === 1)?.counterparty).toBeUndefined()
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first?.permissions.protocolPermissions?.[0].protocolID)).toBe(true)
    const reordered = group()
    reordered.description = 'A different harmless display label.'
    reordered.protocolPermissions.reverse()
    const second = await readPaperTradeReadingManifest(host, fetcher(response(manifest(reordered))))
    expect(second?.fingerprint).toBe(first?.fingerprint)
    expect(first?.permissions.protocolPermissions?.every(p => !p.description.includes('harmless'))).toBe(true)
  })

  it('rejects non-allowlisted origins before any request and refuses moved responses', async () => {
    const get = fetcher(response(manifest()))
    for (const origin of [host + '.example', `https://${host}`, `${host}:443`, `${host}/other`, 'localhost', 'papertrade.metanet.app@localhost']) {
      await expect(readPaperTradeReadingManifest(origin, get)).resolves.toBeUndefined()
    }
    expect(get).not.toHaveBeenCalled()
    for (const moved of [`https://papertrade.metanet.app/manifest.json`, `https://${host}/other`, `${url}?changed`, '']) {
      await expect(readPaperTradeReadingManifest(host, fetcher(response(manifest(), {}, moved)))).resolves.toBeUndefined()
    }
    const redirected = response(manifest())
    Object.defineProperty(redirected, 'redirected', { value: true })
    await expect(readPaperTradeReadingManifest(host, fetcher(redirected))).resolves.toBeUndefined()
  })

  it('accepts only the complete fixed reader scope with one merchant and no hidden authority', () => {
    const changes: Array<(value: ReturnType<typeof group>) => unknown> = [
      value => ({ ...value, spendingAuthorization: { amount: 1 } }),
      value => ({ ...value, basketAccess: [{ basket: 'default' }] }),
      value => ({ ...value, certificateAccess: [{}] }),
      value => ({ ...value, unexpected: true }),
      value => ({ ...value, protocolPermissions: value.protocolPermissions.slice(0, 1) }),
      value => ({ ...value, protocolPermissions: [...value.protocolPermissions, value.protocolPermissions[0]] }),
      value => ({ ...value, protocolPermissions: value.protocolPermissions.map((p, i) => i ? p : { ...p, privileged: true }) }),
      value => ({ ...value, protocolPermissions: value.protocolPermissions.map((p, i) => i ? p : { ...p, counterparty: '03' + 'cd'.repeat(32) }) }),
      value => ({ ...value, protocolPermissions: value.protocolPermissions.map((p, i) => i ? p : { ...p, protocolID: [2, 'unknown'] }) }),
      value => ({ ...value, description: 'x'.repeat(201) }),
      value => ({ ...value, description: 'read\nsecret' })
    ]
    for (const change of changes) expect(canonicalizePaperTradeReadingGroup(change(group()), true)).toBeUndefined()
    const identityOnly = { protocolPermissions: [{ protocolID: [1, 'identity key retrieval'], counterparty: 'self' }] }
    expect(canonicalizePaperTradeReadingGroup(identityOnly)).toBeDefined()
    expect(canonicalizePaperTradeReadingGroup(identityOnly, true)).toBeUndefined()
    const minimalVisit = group()
    minimalVisit.protocolPermissions = minimalVisit.protocolPermissions.filter(p => ['identity key retrieval', 'papertrade reader access', 'auth message signature'].includes(p.protocolID[1] as string))
    expect(canonicalizePaperTradeReadingGroup(minimalVisit, true)).toBeDefined()
    for (const required of ['identity key retrieval', 'papertrade reader access', 'auth message signature']) {
      expect(canonicalizePaperTradeReadingGroup({ ...minimalVisit, protocolPermissions: minimalVisit.protocolPermissions.filter(p => p.protocolID[1] !== required) }, true)).toBeUndefined()
    }
    expect(canonicalizePaperTradeReadingGroup({ protocolPermissions: [{ protocolID: [2, 'papertrade reader access'], counterparty: merchant }] })).toBeDefined()
    expect(canonicalizePaperTradeReadingGroup({ protocolPermissions: [{ protocolID: [2, 'server hmac'], counterparty: merchant }] })).toBeUndefined()
  })

  it('binds fingerprints to the exact origin, merchant and complete capability set', async () => {
    const initial = await readPaperTradeReadingManifest(host, fetcher(response(manifest())))
    const changed = group()
    changed.protocolPermissions = changed.protocolPermissions.map(p => p.counterparty === merchant ? { ...p, counterparty: '03' + 'cd'.repeat(32) } : p)
    const other = await readPaperTradeReadingManifest(host, fetcher(response(manifest(changed))))
    expect(other?.fingerprint).not.toBe(initial?.fingerprint)
    const removed = group()
    removed.protocolPermissions.pop()
    expect((await readPaperTradeReadingManifest(host, fetcher(response(manifest(removed)))))?.fingerprint).not.toBe(initial?.fingerprint)
    const main = await readPaperTradeReadingManifest('papertrade.metanet.app', fetcher(response(manifest(), {}, 'https://papertrade.metanet.app/manifest.json')))
    expect(main?.fingerprint).not.toBe(initial?.fingerprint)
  })

  it('uses actual metanet and legacy envelopes and rejects conflicting or misplaced permissions', async () => {
    const full = group()
    const current = await readPaperTradeReadingManifest(host, fetcher(response(manifest(full))))
    expect(current).toBeDefined()
    const accepted = [
      { metanet: { groupPermissions: full } },
      { babbage: { groupPermissions: full } },
      { metanet: { groupPermissions: full }, babbage: { groupPermissions: { ...full, protocolPermissions: [...full.protocolPermissions].reverse() } } }
    ]
    for (const shape of accepted) {
      const result = await readPaperTradeReadingManifest(host, fetcher(response(JSON.stringify(shape))))
      expect(result?.fingerprint).toBe(current?.fingerprint)
    }
    const changed = group()
    changed.protocolPermissions = changed.protocolPermissions.map(p => p.counterparty === merchant ? { ...p, counterparty: '03' + 'cd'.repeat(32) } : p)
    const rejected = [
      { groupPermissions: full },
      { metanet: { groupPermissions: full }, groupPermissions: full },
      { metanet: { groupPermissions: full }, babbage: { groupPermissions: changed } },
      { metanet: null, babbage: { groupPermissions: full } },
      { metanet: {}, babbage: { groupPermissions: full } },
      { metanet: { groupPermissions: full }, babbage: {} },
      { metanet: { groupPermissions: full }, babbage: { groupPermissions: { ...full, spendingAuthorization: { amount: 1 } } } }
    ]
    for (const shape of rejected) await expect(readPaperTradeReadingManifest(host, fetcher(response(JSON.stringify(shape))))).resolves.toBeUndefined()
  })

  it('bounds both advertised and streamed bytes, cancels invalid responses, and rejects malformed text', async () => {
    for (const length of ['65537', '-1', '1e4', '001']) {
      await expect(readPaperTradeReadingManifest(host, fetcher(response(manifest(), { headers: { 'content-type': 'application/json', 'content-length': length } })))).resolves.toBeUndefined()
    }
    const cancelled = vi.fn()
    const large = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(65537)) }, cancel: cancelled })
    await expect(readPaperTradeReadingManifest(host, fetcher(response(large)))).resolves.toBeUndefined()
    expect(cancelled).toHaveBeenCalledOnce()
    for (const value of [response(manifest(), { status: 503 }), response(manifest(), { headers: { 'content-type': 'text/html' } }),
      response('{invalid'), response(new Uint8Array([0xff])), response('{}'), response('null')]) {
      await expect(readPaperTradeReadingManifest(host, fetcher(value))).resolves.toBeUndefined()
    }
    // Browsers can decode compressed bodies while retaining the compressed length.
    await expect(readPaperTradeReadingManifest(host, fetcher(response(manifest(), { headers: { 'content-type': 'application/json', 'content-length': '10', 'content-encoding': 'gzip' } })))).resolves.toBeDefined()
  })

  it('bounds a stuck fetch and a stuck response body to five seconds', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    const stuck = vi.fn(async (_input, init) => { signal = init?.signal; return await new Promise<Response>(() => {}) }) as unknown as typeof fetch
    const pending = readPaperTradeReadingManifest(host, stuck)
    const rejected = expect(pending).rejects.toThrow('timed out')
    await vi.advanceTimersByTimeAsync(5000)
    await rejected
    expect(signal?.aborted).toBe(true)
    const cancelled = vi.fn()
    const stream = new ReadableStream<Uint8Array>({ cancel: cancelled })
    const body = readPaperTradeReadingManifest(host, fetcher(response(stream)))
    const bodyRejected = expect(body).rejects.toThrow('timed out')
    await vi.advanceTimersByTimeAsync(5000)
    await bodyRejected
    expect(cancelled).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
})
