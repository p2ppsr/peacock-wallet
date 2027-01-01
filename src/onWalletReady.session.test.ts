import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HTTPWalletJSON, PrivateKey, WalletSessionError, WalletSessionRegistry, type WalletInterface, type WalletSessionCapture } from '@bsv/sdk'
import { assertWalletSessionEpoch, guardWalletSessionEffects } from './walletSession'
import { onWalletReady } from './onWalletReady'
import { WalletPermissionsManager } from '@bsv/wallet-toolbox-client'
import { clearWalletSessionStorage, prepareWalletEnvironmentSwitch } from './config'
import { forgetReceiptAttempt, readReceiptAttempts, rememberReceiptAttempt, verifyReceiptAttempt } from './pages/Dashboard/Transfer/receiptAttempts'

const bridge = vi.hoisted(() => ({
  listener: undefined as ((event: { payload: string }) => void) | undefined,
  responses: new Map<number, { status: number; body: string }>(),
  waiting: new Map<number, (response: { status: number; body: string }) => void>()
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (_event: string, listener: (event: { payload: string }) => void) => {
    bridge.listener = listener
    return () => { bridge.listener = undefined }
  }),
  emit: vi.fn(async (_event: string, response: { request_id: number; status: number; body: string }) => {
    bridge.responses.set(response.request_id, response)
    bridge.waiting.get(response.request_id)?.(response)
  })
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => {}) }))
vi.mock('./binaryBridge', () => ({ startBinaryBridge: vi.fn(async () => () => {}) }))

const identityA = new PrivateKey(1).toPublicKey().toString()
const identityB = new PrivateKey(2).toPublicKey().toString()
const expected = { protocol: 'brc100-wallet-session-v1', identityKey: identityA, network: 'mainnet' }
const origin = 'https://example.com'
let nextId = 0
let cleanup: (() => void) | undefined
let current: WalletSessionCapture
let now: number
const actionA = vi.fn(async () => ({ marker: 'A' }))
const actionB = vi.fn(async () => ({ marker: 'B' }))
const makeWallet = (createAction = actionA, network: 'mainnet' | 'testnet' = 'mainnet') => ({
  createAction,
  getNetwork: vi.fn(async () => ({ network })),
  getVersion: vi.fn(async () => ({ version: 'wallet-brc100-1.0.0' }))
}) as unknown as WalletInterface

function start(path: string, body: unknown = {}, headers: Record<string, string> = { Origin: origin }, method = 'POST', rawBody = false) {
  const request_id = ++nextId
  const result = new Promise<{ status: number; body: string }>(resolve => bridge.waiting.set(request_id, resolve))
  bridge.listener!({ payload: JSON.stringify({ method, path, headers, body: rawBody ? body : JSON.stringify(body), request_id }) })
  return result.then(response => ({ status: response.status, body: JSON.parse(response.body) }))
}
async function token(headers: Record<string, string> = { Origin: origin }) {
  const response = await start('/walletSession', expected, headers)
  expect(response.status).toBe(200)
  expect(response.body).toMatchObject(expected)
  expect(response.body.sessionToken).toMatch(/^[0-9a-f]{64}$/)
  return response.body.sessionToken as string
}
async function attach(options: { registry?: boolean; legacy?: WalletInterface; warmStorageConnection?: () => void } = {}) {
  const registry = new WalletSessionRegistry(() => current, { now: () => now })
  cleanup = await onWalletReady(options.legacy ?? makeWallet(), options.registry === false ? undefined : {
    walletSessions: registry,
    warmStorageConnection: options.warmStorageConnection,
    getPermissionBaseline: async () => ({ protocols: 0, baskets: 0, certificates: 0, spending: 0 })
  })
  return registry
}

beforeEach(() => {
  now = Date.now()
  current = { wallet: makeWallet(), identityKey: identityA, network: 'mainnet', epoch: 1 }
  actionA.mockClear()
  actionB.mockClear()
  bridge.responses.clear()
  bridge.waiting.clear()
})
afterEach(() => {
  cleanup?.()
  cleanup = undefined
  vi.unstubAllGlobals()
})

describe('Peacock real JSON bridge profile sessions', () => {
  it('negotiates v1, dispatches to the concrete captured wallet, and preserves legacy calls', async () => {
    await attach({ legacy: makeWallet(actionB) })
    const session = await token()
    expect((await start('/createAction', {}, { Origin: origin, 'X-BSV-Wallet-Session': session })).body.marker).toBe('A')
    expect(actionA).toHaveBeenCalledWith({}, 'example.com')
    expect(actionB).not.toHaveBeenCalled()
    expect((await start('/createAction')).body.marker).toBe('B')
    expect(actionB).toHaveBeenCalledOnce()
  })

  it.each(['epoch', 'identity', 'network', 'wallet'] as const)('rejects a changed %s before invoking any wallet', async change => {
    await attach()
    const session = await token()
    if (change === 'epoch') current = { ...current, epoch: 2 }
    if (change === 'identity') current = { ...current, identityKey: identityB }
    if (change === 'network') current = { ...current, network: 'testnet' }
    if (change === 'wallet') current = { ...current, wallet: makeWallet(actionB) }
    const response = await start('/createAction', {}, { Origin: origin, 'X-BSV-Wallet-Session': session })
    expect(response.status).toBe(409)
    expect(response.body.code).toBe('WALLET_SESSION_CHANGED')
    expect(actionA).not.toHaveBeenCalled()
    expect(actionB).not.toHaveBeenCalled()
  })

  it('rejects expiry and malformed tokens without a legacy fallback', async () => {
    await attach()
    const session = await token()
    now += 300_000
    for (const value of [session, '', 'f'.repeat(64)]) {
      expect((await start('/createAction', {}, { Origin: origin, 'X-BSV-Wallet-Session': value })).status).toBe(409)
    }
    expect(actionA).not.toHaveBeenCalled()
  })

  it('binds exact browser origins and preserves legitimate Originator-only clients', async () => {
    await attach()
    const session = await token()
    for (const headers of [
      { Origin: 'http://example.com' },
      { Origin: 'https://elsewhere.com' },
      { Originator: 'example.com' }
    ]) {
      expect((await start('/createAction', {}, { ...headers, 'X-BSV-Wallet-Session': session })).status).toBe(409)
    }
    const nativeSession = await token({ Originator: 'example.com' })
    expect((await start('/createAction', {}, { Originator: 'example.com', 'X-BSV-Wallet-Session': nativeSession })).status).toBe(200)
    expect(actionA).toHaveBeenCalledOnce()
    expect((await start('/walletSession', expected, { Originator: 'admin.com' })).status).toBe(403)
  })

  it('captures handshake before scheduler yield including a same-identity recreation', async () => {
    await attach()
    let resume: (() => void) | undefined
    vi.stubGlobal('window', { requestIdleCallback: (callback: () => void) => { resume = callback } })
    const pending = start('/walletSession', expected)
    current = { ...current, epoch: 2, wallet: makeWallet(actionB) }
    resume!()
    expect((await pending).status).toBe(409)
    expect(actionA).not.toHaveBeenCalled()
    expect(actionB).not.toHaveBeenCalled()
  })

  it('rejects a profile switch during final asynchronous network verification before the effect', async () => {
    const warmer = vi.fn()
    await attach({ warmStorageConnection: warmer })
    const session = await token()
    let resume: (() => void) | undefined
    vi.stubGlobal('window', { requestIdleCallback: (callback: () => void) => { resume = callback } })
    const pending = start('/createAction', {}, { Origin: origin, 'X-BSV-Wallet-Session': session })
    const finalNetworkCheck = Promise.resolve().then(() => {
      current = { wallet: makeWallet(actionB, 'testnet'), identityKey: identityB, network: 'testnet', epoch: 2 }
      return { network: 'mainnet' }
    })
    await finalNetworkCheck
    resume!()
    const response = await pending
    expect(response.status).toBe(409)
    expect(response.body).toMatchObject({ code: 'WALLET_SESSION_CHANGED' })
    expect(warmer).not.toHaveBeenCalled()
    expect(actionA).not.toHaveBeenCalled()
    expect(actionB).not.toHaveBeenCalled()
  })

  it('checks the concrete raw boundary after awaited permission approval', async () => {
    let approve: (() => void) | undefined
    const approval = new Promise<void>(resolve => { approve = resolve })
    const epoch = current.epoch
    const raw = guardWalletSessionEffects(makeWallet(), () => {
      if (current.epoch !== epoch) throw new WalletSessionError()
    })
    const entered = vi.fn()
    const permissionWallet = { createAction: async (args: object, originator: string) => {
      entered()
      await approval
      return raw.createAction(args as never, originator)
    } } as unknown as WalletInterface
    current = { ...current, wallet: permissionWallet }
    await attach()
    const session = await token()
    const pending = start('/createAction', {}, { Origin: origin, 'X-BSV-Wallet-Session': session })
    await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce())
    current = { ...current, epoch: 2, wallet: makeWallet(actionB) }
    approve!()
    expect((await pending).status).toBe(409)
    expect(actionA).not.toHaveBeenCalled()
    expect(actionB).not.toHaveBeenCalled()
  })

  it('carries real SDK session negotiation and scoped calls through this bridge', async () => {
    await attach({ legacy: makeWallet(actionB) })
    const fetchBridge: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      const headers = Object.fromEntries(new Headers(init?.headers).entries())
      const response = await start(url.pathname, JSON.parse(String(init?.body)), headers, init?.method)
      return Response.json(response.body, { status: response.status })
    }
    const client = new HTTPWalletJSON('example.com', 'http://localhost:3321', fetchBridge)
    const bound = await client.bindSession({ identityKey: identityA, network: 'mainnet' })
    expect(await bound.getNetwork({})).toEqual({ network: 'mainnet' })
    current = { wallet: makeWallet(actionB), identityKey: identityB, network: 'mainnet', epoch: 2 }
    await expect(bound.createAction({ description: 'Review a test payment' })).rejects.toMatchObject({ code: 'WALLET_SESSION_CHANGED' })
    expect(actionA).not.toHaveBeenCalled()
    expect(actionB).not.toHaveBeenCalled()
  })

  it('protects the actual published permission manager when its prompt resumes after a switch', async () => {
    const getPublicKey = vi.fn(async () => ({ publicKey: identityA }))
    const epoch = current.epoch
    const guarded = guardWalletSessionEffects({ getPublicKey } as unknown as WalletInterface, () => {
      if (current.epoch !== epoch) throw new WalletSessionError()
    })
    const permissions = new WalletPermissionsManager(guarded, 'internal.example', { seekGroupedPermission: false })
    vi.spyOn(permissions as unknown as { findProtocolToken: () => Promise<unknown> }, 'findProtocolToken').mockResolvedValue(undefined)
    let requestID: string | undefined
    permissions.bindCallback('onProtocolPermissionRequested', request => { requestID = request.requestID })
    current = { ...current, wallet: permissions }
    await attach()
    const session = await token()
    const pending = start('/getPublicKey', { identityKey: true }, { Origin: origin, 'X-BSV-Wallet-Session': session })
    await vi.waitFor(() => expect(requestID).toBeTypeOf('string'))
    current = { ...current, epoch: 2, wallet: makeWallet(actionB) }
    await permissions.grantPermission({ requestID: requestID!, ephemeral: true } as never)
    expect((await pending).status).toBe(409)
    expect(getPublicKey).not.toHaveBeenCalled()
    expect(actionB).not.toHaveBeenCalled()
  })

  it('prevents a cancelled in-flight wallet build from reinstalling its capture', async () => {
    let epoch = 1
    let finishSetup!: () => void
    const setup = new Promise<void>(resolve => { finishSetup = resolve })
    const install = vi.fn()
    const capturedEpoch = epoch
    const build = async () => {
      await setup
      assertWalletSessionEpoch(capturedEpoch, epoch)
      install()
    }
    const pending = build()
    epoch += 1 // logout or unmount while storage setup is in flight
    finishSetup()
    await expect(pending).rejects.toMatchObject({ code: 'WALLET_SESSION_CHANGED' })
    expect(install).not.toHaveBeenCalled()
    const raw = guardWalletSessionEffects(makeWallet(), () => assertWalletSessionEpoch(capturedEpoch, epoch))
    expect(() => raw.createAction({ description: 'Stale setup payment' })).toThrow(WalletSessionError)
    expect(actionA).not.toHaveBeenCalled()
  })

  it('rejects malformed handshake JSON as an invalid request before creating a session', async () => {
    await attach()
    const response = await start('/walletSession', '{broken', { Origin: origin }, 'POST', true)
    expect(response.status).toBe(400)
    expect(response.body.code).toBe('INVALID_REQUEST')
    expect(actionA).not.toHaveBeenCalled()
  })

  it('preserves an original receipt through session invalidation, network roundtrip and logout', async () => {
    const values = new Map<string, string>()
    const store = { getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) },
      key: (index: number) => [...values.keys()][index] ?? null, get length() { return values.size } }
    const row = { version: 1 as const, output: 'ab'.repeat(32) + '.1', amount: 25, sender: identityB,
      derivationPrefix: 'cHJlZml4', derivationSuffix: 'c3VmZml4' }
    rememberReceiptAttempt(store, identityA, 'ttn', row)
    await attach()
    const session = await token()
    prepareWalletEnvironmentSwitch('mainnet', store, { clear() {} })
    current = { ...current, epoch: 2, network: 'testnet', wallet: makeWallet(actionB, 'testnet') }
    expect((await start('/createAction', {}, { Origin: origin, 'X-BSV-Wallet-Session': session })).status).toBe(409)
    prepareWalletEnvironmentSwitch('teratestnet', store, { clear() {} })
    clearWalletSessionStorage(store, 'teratestnet')
    expect(readReceiptAttempts(store, identityA, 'ttn')).toEqual([row])
    expect(readReceiptAttempts(store, identityB, 'ttn')).toEqual([])
    expect(readReceiptAttempts(store, identityA, 'main')).toEqual([])
    const findOutputs = vi.fn(async () => [{ userId: 7, txid: 'ab'.repeat(32), vout: 1,
      satoshis: 25, senderIdentityKey: identityB, derivationPrefix: row.derivationPrefix,
      derivationSuffix: row.derivationSuffix, spendable: false }])
    expect(await verifyReceiptAttempt({ storage: { getAuth: async () => ({userId: 7, identityKey: identityA}), findOutputs } as never,
      isCurrent: () => true }, identityA, row)).toBe(true)
    forgetReceiptAttempt(store, identityA, 'ttn', row.output)
    expect(findOutputs).toHaveBeenCalledOnce()
    expect(readReceiptAttempts(store, identityA, 'ttn')).toEqual([])
    expect(actionA).not.toHaveBeenCalled()
    expect(actionB).not.toHaveBeenCalled()
  })

  it('requires POST and keeps unsupported negotiation explicit', async () => {
    await attach({ registry: false })
    expect((await start('/walletSession', expected)).status).toBe(404)
    expect((await start('/walletSession', expected, { Origin: origin }, 'GET')).status).toBe(405)
    expect((await start('/createAction', {}, { Origin: origin, 'X-BSV-Wallet-Session': 'a'.repeat(64) })).status).toBe(409)
    expect(actionA).not.toHaveBeenCalled()
  })
})
