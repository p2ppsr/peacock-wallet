import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WalletInterface } from '@bsv/sdk'
import { PaperTradePermissionsManager } from './paperTradeReadingPermissions'

const originator = 'staging-papertrade.metanet.app'
const peer = '02' + 'a'.repeat(64)
const identity = { protocolID: [1, 'identity key retrieval'] as [1, string] }
const reader = { protocolID: [2, 'papertrade reader access'] as [2, string], counterparty: peer }
const authentication = { protocolID: [2, 'auth message signature'] as [2, string], counterparty: peer }
const manifest = { protocolPermissions: [identity, reader, authentication] }
const envelope = (permissions: typeof manifest) => ({ metanet: { groupPermissions: permissions }, babbage: { groupPermissions: permissions } })

function fixture() {
  let currentManifest = structuredClone(manifest)
  const wallet = {
    getPublicKey: vi.fn(async () => ({ publicKey: peer })),
    encrypt: vi.fn(async () => ({ ciphertext: [1] }))
  } as unknown as WalletInterface
  const fetchManifest = vi.fn(async () => {
    const response = Response.json(envelope(structuredClone(currentManifest)))
    Object.defineProperty(response, 'url', { value: `https://${originator}/manifest.json` })
    return response
  })
  const permissions = new PaperTradePermissionsManager(wallet, 'wallet.internal', { seekGroupedPermission: true }, fetchManifest)
  vi.spyOn(permissions as any, 'findProtocolToken').mockResolvedValue(undefined)
  vi.spyOn(permissions as any, 'fetchManifestPermissions').mockImplementation(async () => ({ groupPermissions: structuredClone(currentManifest) }))
  return { wallet, permissions, fetchManifest, changeManifest: (next: typeof manifest) => { currentManifest = structuredClone(next) } }
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

async function pendingOffer(assertCurrent: () => void = () => {}) {
  const state = fixture()
  type Offer = NonNullable<Awaited<ReturnType<PaperTradePermissionsManager['preparePaperTradeReadingOffer']>>>
  let prepared!: (value: { requestID: string; offer: Offer }) => void
  const ready = new Promise<{ requestID: string; offer: Offer }>(resolve => { prepared = resolve })
  state.permissions.bindCallback('onGroupedPermissionRequested', async request => {
    const offer = await state.permissions.preparePaperTradeReadingOffer(request.requestID, originator, request.permissions, assertCurrent)
    expect(offer).toBeDefined()
    prepared({ requestID: request.requestID, offer: offer! })
  })
  const outcome = state.permissions.getPublicKey({ identityKey: true }, originator).then(
    result => ({ result, error: undefined as unknown }),
    (error: unknown) => ({ result: undefined as { publicKey: string } | undefined, error })
  )
  return { ...state, ...await ready, outcome }
}

describe('PaperTrade visit recovery on the published permission manager', () => {
  it('keeps explicitly approved visit identity available after a denied group and an individual one-time approval', async () => {
    const { wallet, permissions } = fixture()
    const requestedGroups: string[][] = []
    const individual = vi.fn(async ({ requestID }) => permissions.grantPermission({ requestID, ephemeral: true }))
    permissions.bindCallback('onProtocolPermissionRequested', individual)
    permissions.bindCallback('onGroupedPermissionRequested', async request => {
      requestedGroups.push((request.permissions.protocolPermissions ?? []).map(permission => permission.protocolID[1]))
      if (requestedGroups.length === 1) await permissions.denyGroupedPermission(request.requestID)
      else if (requestedGroups.length === 2) await permissions.dismissGroupedPermission(request.requestID)
      else if (requestedGroups.length === 3) {
        const offer = await permissions.preparePaperTradeReadingOffer(request.requestID, originator, request.permissions)
        expect(offer?.reviewedPermissions.protocolPermissions?.map(permission => permission.protocolID[1]).sort()).toEqual([
          'identity key retrieval', 'papertrade reader access', 'auth message signature'
        ].sort())
        await offer!.allow()
      } else await permissions.denyGroupedPermission(request.requestID)
    })

    await expect(permissions.getPublicKey({ identityKey: true }, originator)).rejects.toMatchObject({ code: 'ERR_PERMISSION_DENIED' })
    await expect(permissions.getPublicKey({ identityKey: true }, originator)).resolves.toEqual({ publicKey: peer })
    await expect(permissions.ensureProtocolPermission({
      ...reader, originator, privileged: false, usageType: 'signing'
    })).resolves.toBe(true)

    // The installed manager removes the already-approved identity from this
    // later callback. An explicit free visit must still review its full scope.
    expect(requestedGroups[2]).toEqual(['papertrade reader access', 'auth message signature'])
    const promptsAtVisitApproval = requestedGroups.length
    await expect(permissions.getPublicKey({ identityKey: true }, originator)).resolves.toEqual({ publicKey: peer })
    expect(requestedGroups).toHaveLength(promptsAtVisitApproval)
    expect(individual).toHaveBeenCalledOnce()
    expect(wallet.getPublicKey).toHaveBeenCalledTimes(2)
  })

  it('grants nothing before the explicit full visit approval and keeps payments separate', async () => {
    const state = await pendingOffer()
    expect(state.wallet.getPublicKey).not.toHaveBeenCalled()
    expect(state.offer.reviewedPermissions.protocolPermissions?.map(permission => permission.protocolID[1]).sort()).toEqual([
      'identity key retrieval', 'papertrade reader access', 'auth message signature'
    ].sort())
    await state.offer.allow()
    expect(await state.outcome).toEqual({ result: { publicKey: peer }, error: undefined })
    await expect(state.permissions.getPublicKey({ identityKey: true, seekPermission: false }, originator)).resolves.toEqual({ publicKey: peer })
    await expect(state.permissions.ensureSpendingAuthorization({ originator, satoshis: 1, seekPermission: false })).rejects.toThrow('separate payment review')
    await expect(state.permissions.ensureProtocolPermission({ ...reader, originator: 'papertrade.metanet.app', privileged: false, usageType: 'signing', seekPermission: false })).rejects.toThrow(/No protocol permission/)
    await expect(state.offer.allow()).rejects.toThrow(/visit ended/i)
  })

  it('invalidates a denied offer and never reuses it as a visit grant', async () => {
    const state = await pendingOffer()
    await state.permissions.denyGroupedPermission(state.requestID)
    expect((await state.outcome).error).toMatchObject({ code: 'ERR_PERMISSION_DENIED' })
    await expect(state.offer.allow()).rejects.toThrow(/visit ended/i)
    expect(state.wallet.getPublicKey).not.toHaveBeenCalled()
    await expect(state.permissions.getPublicKey({ identityKey: true, seekPermission: false }, originator)).rejects.toThrow(/No protocol permission/)
  })

  it('requires the manifest and captured wallet scope to stay current while approval is pending', async () => {
    const changedManifest = await pendingOffer()
    changedManifest.changeManifest({ protocolPermissions: [identity, reader] })
    await expect(changedManifest.offer.allow()).rejects.toThrow(/access changed/i)
    expect(changedManifest.wallet.getPublicKey).not.toHaveBeenCalled()
    expect((await changedManifest.outcome).error).toMatchObject({ code: 'ERR_PERMISSION_DENIED' })

    let current = true
    const changedScope = await pendingOffer(() => { if (!current) throw new Error('Wallet changed') })
    current = false
    await expect(changedScope.offer.allow()).rejects.toThrow('Wallet changed')
    expect(changedScope.wallet.getPublicKey).not.toHaveBeenCalled()
    expect((await changedScope.outcome).error).toMatchObject({ code: 'ERR_PERMISSION_DENIED' })

    const closed = await pendingOffer()
    closed.permissions.clearPaperTradeReading()
    expect((await closed.outcome).error).toMatchObject({ code: 'ERR_PERMISSION_DENIED' })
    await expect(closed.offer.allow()).rejects.toThrow(/visit ended/i)
    expect(closed.wallet.getPublicKey).not.toHaveBeenCalled()
  })

  it('does not extend level-1 identity access to encryption when a non-self counterparty is supplied', async () => {
    const { wallet, permissions } = fixture()
    let reviewedGroups = 0
    permissions.bindCallback('onGroupedPermissionRequested', async request => {
      const offer = await permissions.preparePaperTradeReadingOffer(request.requestID, originator, request.permissions)
      expect(offer).toBeDefined()
      reviewedGroups++
      await offer!.allow()
    })
    permissions.bindCallback('onProtocolPermissionRequested', async request => {
      await permissions.denyPermission(request.requestID)
    })
    const outcome = await permissions.encrypt({ ...identity, counterparty: peer, keyID: 'identity-boundary', plaintext: [7] }, originator).then(
      result => ({ result, error: undefined as unknown }),
      (error: unknown) => ({ result: undefined as { ciphertext: number[] } | undefined, error })
    )
    expect(outcome, `Explicitly reviewed groups=${reviewedGroups}`).toMatchObject({ error: expect.anything() })
    expect(wallet.encrypt).not.toHaveBeenCalled()
  })

  it.each([
    { kind: 'reader', protocol: reader },
    { kind: 'identity', protocol: { ...identity, counterparty: peer } }
  ])('rejects an unrelated $kind operation before it can open, join or reuse a reader visit', async ({ protocol }) => {
    const wrongUse = { ...protocol, keyID: 'reader', plaintext: [1] }
    const unopened = fixture()
    unopened.permissions.bindCallback('onGroupedPermissionRequested', async request => {
      const offer = await unopened.permissions.preparePaperTradeReadingOffer(request.requestID, originator, request.permissions)
      await offer!.allow()
    })
    await expect(unopened.permissions.encrypt(wrongUse, originator)).rejects.toThrow(/no protocol permission/i)
    expect(unopened.fetchManifest).not.toHaveBeenCalled()
    expect(unopened.wallet.encrypt).not.toHaveBeenCalled()
    const state = await pendingOffer()
    await expect(state.permissions.encrypt(wrongUse, originator)).rejects.toThrow(/no protocol permission/i)
    await state.offer.allow()
    await expect(state.permissions.encrypt(wrongUse, originator)).rejects.toThrow(/no protocol permission/i)
    expect(state.wallet.encrypt).not.toHaveBeenCalled()
    expect((await state.outcome).result?.publicKey).toBe(peer)
  })

  it('rejects removed identity or a different merchant instead of extending a reviewed offer', async () => {
    for (const next of [
      { protocolPermissions: [reader, authentication] },
      { protocolPermissions: [identity, { ...reader, counterparty: '03' + 'b'.repeat(64) }, { ...authentication, counterparty: '03' + 'b'.repeat(64) }] }
    ]) {
      const state = await pendingOffer()
      state.changeManifest(next)
      await expect(state.offer.allow()).rejects.toThrow(/access changed/i)
      expect(state.wallet.getPublicKey).not.toHaveBeenCalled()
      expect((await state.outcome).error).toMatchObject({ code: 'ERR_PERMISSION_DENIED' })
    }
  })

  it('cannot activate an offer after the wallet closes during the final manifest read', async () => {
    const state = await pendingOffer()
    let release!: (response: Response) => void
    state.fetchManifest.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const approval = state.offer.allow()
    state.permissions.clearPaperTradeReading()
    const response = Response.json(envelope(manifest))
    Object.defineProperty(response, 'url', { value: `https://${originator}/manifest.json` })
    release(response)
    await expect(approval).rejects.toThrow(/visit ended/i)
    expect(state.wallet.getPublicKey).not.toHaveBeenCalled()
    expect((await state.outcome).error).toMatchObject({ code: 'ERR_PERMISSION_DENIED' })
  })

  it('settles the original request when the final manifest fetch rejects or times out', async () => {
    const rejected = await pendingOffer()
    rejected.fetchManifest.mockRejectedValueOnce(new Error('Synthetic network unavailable'))
    await expect(rejected.offer.allow()).rejects.toThrow()
    expect((await rejected.outcome).error).toMatchObject({ code: 'ERR_PERMISSION_DENIED' })
    expect(rejected.wallet.getPublicKey).not.toHaveBeenCalled()

    const timedOut = await pendingOffer()
    timedOut.fetchManifest.mockImplementationOnce(() => new Promise<Response>(() => {}))
    vi.useFakeTimers()
    const approval = expect(timedOut.offer.allow()).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(5_001)
    await approval
    expect((await timedOut.outcome).error).toMatchObject({ code: 'ERR_PERMISSION_DENIED' })
    expect(timedOut.wallet.getPublicKey).not.toHaveBeenCalled()
  })

  it('settles an original request if its wallet scope becomes stale during offer preparation', async () => {
    const state = fixture()
    let release!: (response: Response) => void
    state.fetchManifest.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    let current = true
    let began!: () => void
    const preparing = new Promise<void>(resolve => { began = resolve })
    let preparation: ReturnType<PaperTradePermissionsManager['preparePaperTradeReadingOffer']> | undefined
    state.permissions.bindCallback('onGroupedPermissionRequested', async request => {
      preparation = state.permissions.preparePaperTradeReadingOffer(request.requestID, originator, request.permissions,
        () => { if (!current) throw new Error('Wallet changed') })
      began()
      await preparation
    })
    const outcome = state.permissions.getPublicKey({ identityKey: true }, originator).then(
      (): unknown => undefined, (error: unknown): unknown => error)
    await preparing
    current = false
    const response = Response.json(envelope(manifest))
    Object.defineProperty(response, 'url', { value: `https://${originator}/manifest.json` })
    release(response)
    await expect(preparation).rejects.toThrow('Wallet changed')
    expect(await outcome).toMatchObject({ code: 'ERR_PERMISSION_DENIED' })
    expect(state.wallet.getPublicKey).not.toHaveBeenCalled()
  })

  it('rejects a superseded preparation without producing a stale review offer', async () => {
    const state = fixture()
    let release!: (response: Response) => void
    state.fetchManifest.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const stale = state.permissions.preparePaperTradeReadingOffer('earlier-review', originator, manifest)
    const rejection = expect(stale).rejects.toThrow(/visit ended/i)
    const current = await state.permissions.preparePaperTradeReadingOffer('current-review', originator, manifest)
    expect(current).toBeDefined()
    const response = Response.json(envelope(manifest))
    Object.defineProperty(response, 'url', { value: `https://${originator}/manifest.json` })
    release(response)
    await rejection
    expect(state.wallet.getPublicKey).not.toHaveBeenCalled()
    state.permissions.clearPaperTradeReading()
  })

  it('ends the free visit after five minutes without treating it as a saved grant', async () => {
    let now = 100
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const state = await pendingOffer()
    await state.offer.allow()
    await state.outcome
    now += 5 * 60_000 - 1
    await expect(state.permissions.getPublicKey({ identityKey: true, seekPermission: false }, originator)).resolves.toEqual({ publicKey: peer })
    now += 1
    await expect(state.permissions.getPublicKey({ identityKey: true, seekPermission: false }, originator)).rejects.toThrow(/No protocol permission/)
  })
})
