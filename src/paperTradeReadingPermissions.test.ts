import { describe, expect, it, vi } from 'vitest'
import type { WalletInterface } from '@bsv/sdk'
import { WalletPermissionsManager } from '@bsv/wallet-toolbox-client'
import { PaperTradePermissionsManager } from './paperTradeReadingPermissions'

const reader = 'staging-papertrade.metanet.app'
const merchant = '02' + 'a'.repeat(64)
const identity: [1, string] = [1, 'identity key retrieval']
const proof: [2, string] = [2, 'papertrade reader access']
const group = { protocolPermissions: [
  { protocolID: identity },
  { protocolID: proof, counterparty: merchant },
  { protocolID: [2, 'auth message signature'] as [2, string], counterparty: merchant }
] }
const protocolCheck = { protocolID: proof, counterparty: merchant, privileged: false, seekPermission: false } as const

function fixture() {
  const wallet = { getPublicKey: vi.fn(async () => ({ publicKey: merchant })) } as unknown as WalletInterface
  const fetchManifest = async () => {
    const response = Response.json({ metanet: { groupPermissions: group }, babbage: { groupPermissions: group } })
    Object.defineProperty(response, 'url', { value: `https://${reader}/manifest.json` })
    return response
  }
  const permissions = new PaperTradePermissionsManager(wallet, 'internal.example', { seekGroupedPermission: true }, fetchManifest)
  vi.spyOn(permissions as any, 'findProtocolToken').mockResolvedValue(undefined)
  vi.spyOn(permissions as any, 'fetchManifestPermissions').mockResolvedValue({ groupPermissions: group })
  return { wallet, permissions }
}

describe('PaperTrade on the published wallet permissions manager', () => {
  it('resolves grouped reading without a stored token and requires separate spending approval', async () => {
    const { wallet, permissions } = fixture()
    const sessionReview = vi.fn(async ({ requestID, permissions: filtered }) => {
      const offer = await permissions.preparePaperTradeReadingOffer(requestID, reader, filtered)
      expect(offer).toBeDefined()
      await offer!.allow()
    })
    permissions.bindCallback('onGroupedPermissionRequested', sessionReview)
    const individual = vi.fn()
    permissions.bindCallback('onProtocolPermissionRequested', individual)
    const spendingReview = vi.fn(async ({ requestID }) => {
      await permissions.denyPermission(requestID)
    })
    permissions.bindCallback('onSpendingAuthorizationRequested', spendingReview)
    const oldLimit = vi.spyOn(permissions as any, 'findSpendingToken').mockResolvedValue({ authorizedAmount: 1000 })
    await expect(permissions.getPublicKey({ identityKey: true }, reader)).resolves.toEqual({ publicKey: merchant })
    await expect(permissions.ensureProtocolPermission({
      ...protocolCheck, originator: reader, usageType: 'signing'
    })).resolves.toBe(true)
    expect(wallet.getPublicKey).toHaveBeenCalledOnce()
    expect(sessionReview).toHaveBeenCalledOnce()
    expect(individual).not.toHaveBeenCalled()
    await expect(permissions.ensureSpendingAuthorization({ originator: reader, satoshis: 15 })).rejects.toThrow(/denied/i)
    expect(spendingReview).toHaveBeenCalledOnce()
    expect(oldLimit).not.toHaveBeenCalled()
    await expect(permissions.ensureProtocolPermission({
      ...protocolCheck, originator: 'papertrade.metanet.app', usageType: 'signing'
    })).rejects.toThrow(/no protocol permission/i)
    await expect(permissions.ensureProtocolPermission({
      ...protocolCheck, originator: reader, usageType: 'encrypting'
    })).rejects.toThrow(/no protocol permission/i)
    permissions.clearPaperTradeReading()
    await expect(permissions.ensureProtocolPermission({
      ...protocolCheck, originator: reader, usageType: 'signing'
    })).rejects.toThrow(/no protocol permission/i)
  })

  it('applies checkout recovery labels during the visit while preserving history approval', async () => {
    const { permissions } = fixture()
    const ledger = vi.spyOn(WalletPermissionsManager.prototype, 'ensureLabelAccess').mockResolvedValue(false)
    try {
      permissions.bindCallback('onGroupedPermissionRequested', async ({ requestID, permissions: filtered }) => {
        const offer = await permissions.preparePaperTradeReadingOffer(requestID, reader, filtered)
        expect(offer).toBeDefined()
        await offer!.allow()
      })
      await permissions.getPublicKey({ identityKey: true }, reader)
      const receipt = 'papertrade purchase 1653af41-9358-427e-80ea-1d7bab7e7f12'
      const derivation = `brc105 ${'a'.repeat(96)} ${'b'.repeat(96)}`
      const apply = (label: string, originator = reader) => permissions.ensureLabelAccess({ originator, label, usageType: 'apply' })
      await expect(apply(receipt)).resolves.toBe(true)
      await expect(apply(derivation)).resolves.toBe(true)
      await expect(apply('other label')).resolves.toBe(false)
      await expect(apply(receipt, 'other.example')).resolves.toBe(false)
      await expect(permissions.ensureLabelAccess({ originator: reader, label: receipt, usageType: 'list' })).resolves.toBe(false)
      permissions.clearPaperTradeReading()
      await expect(apply(receipt)).resolves.toBe(false)
      expect(ledger).toHaveBeenCalledTimes(4)
    } finally {
      ledger.mockRestore()
    }
  })

  it('keeps spending, certificates, and unexpected origins out of the free visit', () => {
    const { permissions } = fixture()
    expect(permissions.isPaperTradeReading(reader, group)).toBe(true)
    expect(permissions.isPaperTradeReading(reader, { ...group, spendingAuthorization: {} })).toBe(false)
    expect(permissions.isPaperTradeReading(reader, { ...group, certificateAccess: [{}] })).toBe(false)
    expect(permissions.isPaperTradeReading(reader, { ...group, basketAccess: [{}] })).toBe(false)
    expect(permissions.isPaperTradeReading(reader, { protocolPermissions: [{ protocolID: [2, 'unknown'], counterparty: merchant }] })).toBe(false)
    expect(permissions.isPaperTradeReading(reader + '.example', group)).toBe(false)
  })
})
