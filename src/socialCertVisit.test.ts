import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthFetch, Utils, WalletWireProcessor, WalletWireTransceiver, type WalletInterface } from '@bsv/sdk'
import { WalletPermissionsManager } from '@bsv/wallet-toolbox-client'
import { VisitPermissionsManager, SOCIALCERT_STAGE as site } from './socialCertVisit'
import { parseBridgeOrigin } from './walletBridgeOrigin'
import type { WalletStorageNetwork as WalletChain } from './walletStorageConfig'
import type { GroupedPermissions } from './types/GroupedPermissions'

const issuer = '020428e6d072b132242b4c12e7a59b812af13beee3008c092d1234366e1b241103'
const group: GroupedPermissions = {
  protocolPermissions: [
    { protocolID: [1, 'identity key retrieval'], description: 'Wallet identity' },
    { protocolID: [2, 'server hmac'], counterparty: 'self', description: 'Wallet connection' },
    { protocolID: [2, 'auth message signature'], counterparty: issuer, description: 'Verify messages' }
  ],
  basketAccess: [], certificateAccess: []
}

function fixture(network: WalletChain = 'ttn') {
  const wallet = {
    getPublicKey: vi.fn(async () => ({ publicKey: issuer })),
    createSignature: vi.fn(async () => ({ signature: [1] })),
    verifySignature: vi.fn(async () => ({ valid: true })),
    createHmac: vi.fn(async () => ({ hmac: new Array(32).fill(2) })),
    verifyHmac: vi.fn(async () => ({ valid: true })),
    createAction: vi.fn()
  }
  const permissions = new VisitPermissionsManager(wallet as unknown as WalletInterface, 'internal.example', {
    seekGroupedPermission: true, seekProtocolPermissionsForHMAC: false
  }, network)
  vi.spyOn(permissions as any, 'findProtocolToken').mockResolvedValue(undefined)
  vi.spyOn(permissions as any, 'fetchManifestPermissions').mockResolvedValue({ groupPermissions: structuredClone(group) })
  const single = vi.fn(async ({ requestID }) => { await permissions.denyPermission(requestID) })
  permissions.bindCallback('onProtocolPermissionRequested', single)
  const review = vi.fn(async ({ requestID, originator, permissions: requested }) => {
    const offer = permissions.socialCertOffer(requestID, originator, requested)
    if (offer) await offer()
    else await permissions.denyGroupedPermission(requestID)
  })
  permissions.bindCallback('onGroupedPermissionRequested', review)
  return { wallet, permissions, single, review }
}

const identity = { identityKey: true } as const
const signature = {
  protocolID: [2, 'auth message signature'] as [2, string],
  counterparty: issuer,
  keyID: [32, 48].map(length => Utils.toBase64(new Array(length).fill(4))).join(' ')
}

afterEach(() => vi.restoreAllMocks())

describe('SocialCert visit on the published permissions manager', () => {
  it('connects once for the issuer handshake, verification and receipt, without saving a token', async () => {
    const { wallet, permissions, single, review } = fixture()
    const client = new AuthFetch(permissions)
    await permissions.getPublicKey(identity, site)
    const hmac = { protocolID: [2, 'server hmac'] as [2, string], counterparty: 'self', keyID: 'a'.repeat(16), data: new Array(16).fill(97) }
    await permissions.createHmac(hmac, site)
    await permissions.verifyHmac({ ...hmac, hmac: new Array(32).fill(2) }, site)
    const attemptId = '1653af41-9358-427e-80ea-1d7bab7e7f12'
    for (const [path, body] of [
      ['/handleEmailVerification', { email: 'qa@example.org', funcAction: 'sendEmail' }],
      ['/handleEmailVerification', { verifyEmail: 'qa@example.org', funcAction: 'verifyCode', verificationCode: '123456', attemptId }],
      ['/terraCertificateReceipt', { attemptId }]
    ] as const) {
      await permissions.getPublicKey(identity, site)
      const url = new URL('https://staging-backend.socialcert.net' + path)
      const frame = await (client as any).serializeRequest('POST', { 'content-type': 'application/json' }, JSON.stringify(body), url, new Array(32).fill(1))
      await permissions.createSignature({ ...signature, data: frame.toArray() }, site)
      await permissions.verifySignature({ ...signature, data: [1], signature: new Array(70).fill(2) }, site)
    }
    expect(review).toHaveBeenCalledOnce()
    expect(single).not.toHaveBeenCalled()
    expect(wallet.getPublicKey).toHaveBeenCalledTimes(4)
    expect(wallet.createSignature).toHaveBeenCalledTimes(3)
    expect(wallet.verifySignature).toHaveBeenCalledTimes(3)
    expect(wallet.createAction).not.toHaveBeenCalled()
  })

  it('keeps certificate checks, saving, disclosure, labels and spending separate', async () => {
    const { permissions, single } = fixture()
    await permissions.getPublicKey(identity, site)
    await expect(permissions.listCertificates({ certifiers: [], types: [] }, site)).rejects.toThrow(/denied/i)
    await expect(permissions.acquireCertificate({ type: 'test' } as never, site)).rejects.toThrow(/denied/i)
    expect(single).toHaveBeenCalledTimes(2)
    const base = WalletPermissionsManager.prototype
    const disclosure = vi.spyOn(base, 'ensureCertificateAccess').mockRejectedValue(new Error('review'))
    const labels = vi.spyOn(base, 'ensureLabelAccess').mockRejectedValue(new Error('review'))
    const spending = vi.fn(async ({ requestID }) => { await permissions.denyPermission(requestID) })
    permissions.bindCallback('onSpendingAuthorizationRequested', spending)
    await expect(permissions.proveCertificate({ certificate: { type: 'test' } } as never, site)).rejects.toThrow('review')
    await expect(permissions.ensureLabelAccess({ originator: site, label: 'papertrade purchase 1653af41-9358-427e-80ea-1d7bab7e7f12', usageType: 'apply' })).rejects.toThrow('review')
    await expect(permissions.ensureSpendingAuthorization({ originator: site, satoshis: 1 })).rejects.toThrow(/denied/i)
    for (const check of [disclosure, labels, spending]) expect(check).toHaveBeenCalledOnce()
  })

  it('rejects scope expansion and mainnet. A declined or stale visit grants nothing', async () => {
    const { permissions, wallet, review } = fixture()
    review.mockImplementationOnce(async ({ requestID, originator, permissions: requested }) => {
      for (const change of [
        { basketAccess: [{}] }, { certificateAccess: [{}] }, { spendingAuthorization: { amount: 1 } },
        { protocolPermissions: requested.protocolPermissions.slice(0, 1) },
        { protocolPermissions: requested.protocolPermissions.map((p: object) => ({ ...p, privileged: true })) },
        { protocolPermissions: requested.protocolPermissions.map((p: object) => ({ ...p, counterparty: 'self' })) }
      ]) expect(permissions.socialCertOffer(requestID, originator, { ...requested, ...change })).toBeUndefined()
      const offer = permissions.socialCertOffer(requestID, originator, requested)
      permissions.clearVisits()
      await expect(offer!()).rejects.toThrow('visit ended')
    })
    await expect(permissions.getPublicKey(identity, site)).rejects.toThrow()
    expect(wallet.getPublicKey).not.toHaveBeenCalled()
    const other = fixture('main')
    await expect(other.permissions.getPublicKey(identity, site)).rejects.toThrow(/denied/i)
    expect(other.wallet.getPublicKey).not.toHaveBeenCalled()
  })

  it('expires without extending on reuse, and routes unrelated calls to ordinary checks', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
    const { permissions, review } = fixture()
    await permissions.getPublicKey(identity, site)
    clock.mockReturnValue(299_900)
    await permissions.getPublicKey(identity, site)
    expect(review).toHaveBeenCalledOnce()
    const base = WalletPermissionsManager.prototype
    const sign = vi.spyOn(base, 'createSignature').mockRejectedValue(new Error('review'))
    for (const [origin, args] of [
      [site, { ...signature, data: [4] as number[] }],
      [site, { ...signature, data: new Array(80).fill(4), hashToDirectlySign: [1] as number[] }],
      [site, { ...signature, data: new Array(80).fill(4), privileged: true }],
      [site, { ...signature, data: new Array(80).fill(4), counterparty: 'self' }],
      [site + '.example', { ...signature, data: new Array(80).fill(4) }]
    ] as const) await expect(permissions.createSignature(args, origin)).rejects.toThrow('review')
    expect(sign).toHaveBeenCalledTimes(5)
    clock.mockReturnValue(300_100)
    await permissions.getPublicKey(identity, site)
    expect(review).toHaveBeenCalledTimes(2)
    permissions.clearVisits()
    await expect(permissions.getPublicKey(identity, site)).rejects.toThrow(/denied/i)
  })

  it('reuses the authenticated visit across the binary SDK bridge and asks again after app pause', async () => {
    const { permissions, review, wallet } = fixture()
    const bridge = new WalletWireTransceiver(new WalletWireProcessor(permissions))
    await bridge.getPublicKey(identity, site)
    await bridge.getPublicKey(identity, site)
    const client = new AuthFetch(bridge)
    const url = new URL('https://staging-backend.socialcert.net/handleEmailVerification')
    const data = JSON.stringify({ funcAction: 'sendEmail', email: 'qa@example.org' })
    const frame = await (client as any).serializeRequest('POST', { 'content-type': 'application/json' }, data, url, new Array(32).fill(1))
    wallet.createSignature.mockResolvedValueOnce({ signature: [48, 6, 2, 1, 1, 2, 1, 1] })
    await bridge.createSignature({ ...signature, data: frame.toArray() }, site)
    expect(review).toHaveBeenCalledOnce()
    expect(wallet.createSignature).toHaveBeenCalledOnce()
    permissions.revokeSessionPermissions(site, ['protocol'])
    await bridge.getPublicKey(identity, site)
    expect(review).toHaveBeenCalledTimes(2)
  })

  it('does not extend a visit to other requests, routes or headers', async () => {
    const { wallet, permissions } = fixture()
    await permissions.getPublicKey(identity, site)
    const client = new AuthFetch(permissions)
    const body = { email: 'qa@example.org', funcAction: 'sendEmail' }
    const sign = vi.spyOn(WalletPermissionsManager.prototype, 'createSignature').mockRejectedValue(new Error('review'))
    for (const [path, data, extra] of [
      ['/handleEmailVerification', {}, {}],
      ['/handleEmailVerification', { ...body, unrelated: true }, {}],
      ['/handleEmailVerification', body, { 'x-bsv-payment': 'unexpected' }],
      ['/handleEmailVerification?other=true', body, {}],
      ['/terraCertificateReceipt', body, {}],
      ['/terraCertificateReceipt', { attemptId: 'invalid' }, {}],
      ['/other', body, {}]
    ] as const) {
      const url = new URL('https://staging-backend.socialcert.net' + path)
      const frame = await (client as any).serializeRequest('POST', { 'content-type': 'application/json', ...extra },
        JSON.stringify(data), url, new Array(32).fill(1))
      await expect(permissions.createSignature({ ...signature, data: frame.toArray() }, site)).rejects.toThrow('review')
    }
    expect(sign).toHaveBeenCalledTimes(7)
    expect(wallet.createSignature).not.toHaveBeenCalled()
  })

  it('only accepts the HTTPS browser origin for the staged site', () => {
    expect(parseBridgeOrigin({ origin: 'https://' + site })).toBe(site)
    expect(() => parseBridgeOrigin({ origin: 'http://' + site })).toThrow(/HTTPS/)
    expect(() => parseBridgeOrigin({ originator: site })).toThrow(/HTTPS/)
    expect(parseBridgeOrigin({ origin: 'http://localhost:8123' })).toBe('localhost:8123')
  })
})
