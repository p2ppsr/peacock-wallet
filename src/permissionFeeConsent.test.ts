import { describe, expect, it, vi } from 'vitest'
import type { PermissionToken, WalletPermissionsManager } from '@bsv/wallet-toolbox-client'
import { PermissionFeeCancelled, currentFeeDecision, reviewFundedPermissionChanges, verifySavedLimit } from './permissionFeeConsent'

function fixture() {
  const operations = {
    grantPermission: vi.fn(),
    grantGroupedPermission: vi.fn(),
    grantCounterpartyPermission: vi.fn(),
    revokePermission: vi.fn(),
    revokePermissions: vi.fn(),
    listSpendingAuthorizations: vi.fn()
  }
  const manager = { ...operations } as unknown as WalletPermissionsManager
  reviewFundedPermissionChanges(manager)
  return { manager, operations }
}

describe('portable permission changes', () => {
  it('uses no fee consent or token write to release a single pending request or decline to save a group', async () => {
    const { manager, operations } = fixture()
    await manager.grantPermission({ requestID: 'one', ephemeral: true })
    await manager.grantGroupedPermission({ requestID: 'group', granted: {} })
    await manager.grantCounterpartyPermission({ requestID: 'peer', granted: { protocols: [] } })
    expect(operations.grantPermission).toHaveBeenCalledWith({ requestID: 'one', ephemeral: true })
    expect(operations.grantCounterpartyPermission).toHaveBeenCalledWith({ requestID: 'peer', granted: { protocols: [] } })
    expect(currentFeeDecision()).toBeNull()
  })

  it('waits before releasing an app or saving a limit and cancels without performing the operation', async () => {
    const { manager, operations } = fixture()
    const options = { requestID: 'limit', amount: 75 }
    const first = manager.grantPermission(options)
    options.amount = 7000
    expect(currentFeeDecision()).toMatchObject({ action: 'Save monthly limit', amount: 75 })
    expect(operations.grantPermission).not.toHaveBeenCalled()
    await expect(manager.grantPermission(options)).rejects.toThrow('open access change')
    currentFeeDecision()!.decide(false)
    await expect(first).rejects.toBeInstanceOf(PermissionFeeCancelled)
    expect(operations.grantPermission).not.toHaveBeenCalled()
    const second = manager.grantPermission({ requestID: 'limit', amount: 75 })
    const approval = currentFeeDecision()!
    approval.decide(true)
    approval.decide(true)
    await second
    expect(operations.grantPermission).toHaveBeenCalledExactlyOnceWith({ requestID: 'limit', amount: 75 })
  })

  it('reviews only the permissions being saved and cancels without a write', async () => {
    const { manager, operations } = fixture()
    const change = manager.grantGroupedPermission({ requestID: 'group', granted: {
      basketAccess: [{ basket: 'articles', description: 'Saved articles' }], spendingAuthorization: { amount: 35, description: 'App limit' }
    } })
    expect(currentFeeDecision()).toMatchObject({ action: 'Save access', count: 2, amount: 35 })
    currentFeeDecision()!.decide(false)
    await expect(change).rejects.toBeInstanceOf(PermissionFeeCancelled)
    expect(operations.grantGroupedPermission).not.toHaveBeenCalled()
  })

  it('binds approval to the selected group and never retries a rejected write', async () => {
    const { manager, operations } = fixture()
    operations.grantGroupedPermission.mockRejectedValueOnce(new Error('verification unavailable'))
    const args = { requestID: 'group', granted: { spendingAuthorization: { amount: 35, description: 'App limit' } } }
    const change = manager.grantGroupedPermission(args)
    args.granted.spendingAuthorization.amount = 500
    expect(currentFeeDecision()).toMatchObject({ action: 'Save access', amount: 35 })
    currentFeeDecision()!.decide(true)
    await expect(change).rejects.toThrow('verification unavailable')
    expect(operations.grantGroupedPermission).toHaveBeenCalledExactlyOnceWith({ requestID: 'group', granted: { spendingAuthorization: { amount: 35, description: 'App limit' } } })
  })

  it('requires a distinct consent for a single and a bulk revocation', async () => {
    const { manager, operations } = fixture()
    const token = { originator: 'wallet.example' } as PermissionToken
    const first = manager.revokePermission(token)
    expect(currentFeeDecision()).toMatchObject({ action: 'Revoke access', origin: 'wallet.example' })
    currentFeeDecision()!.decide(false)
    await expect(first).rejects.toBeInstanceOf(PermissionFeeCancelled)
    operations.revokePermissions.mockResolvedValueOnce([token])
    const tokens = [token]
    const bulk = manager.revokePermissions(tokens)
    tokens.push({ originator: 'other.example' } as PermissionToken)
    currentFeeDecision()!.decide(true)
    await bulk
    expect(operations.revokePermission).not.toHaveBeenCalled()
    expect(operations.revokePermissions).toHaveBeenCalledExactlyOnceWith([token])
  })

  it('accepts only a read-back of the requested unexpired limit', async () => {
    const { manager, operations } = fixture()
    operations.listSpendingAuthorizations.mockResolvedValue([{ originator: 'wallet.example', authorizedAmount: 5000, expiry: 0 }, { originator: 'wallet.example', authorizedAmount: 35, expiry: 1 }])
    expect(await verifySavedLimit(manager, 'wallet.example', 35)).toBe(false)
    operations.listSpendingAuthorizations.mockResolvedValue([{ originator: 'wallet.example', authorizedAmount: 35 }])
    expect(await verifySavedLimit(manager, 'wallet.example', 35)).toBe(true)
    operations.listSpendingAuthorizations.mockResolvedValue([{ originator: 'wallet.example', authorizedAmount: 35, expiry: 0 }])
    expect(await verifySavedLimit(manager, 'wallet.example', 35)).toBe(true)
    operations.listSpendingAuthorizations.mockResolvedValue([{ originator: 'wallet.example', authorizedAmount: 5000, expiry: 0 }, { originator: 'wallet.example', authorizedAmount: 35, expiry: 0 }])
    expect(await verifySavedLimit(manager, 'wallet.example', 35)).toBe(false)
    expect(operations.listSpendingAuthorizations).toHaveBeenLastCalledWith({ originator: 'wallet.example' })
  })
})

describe('spending consent boundaries', () => {
  it.each([0, -1, 1.5, Infinity, NaN, 2_100_000_000_000_001, '1e3'])('rejects a malformed cap (%s) before any grant', async input => {
    const { manager, operations } = fixture()
    const amount = input as number
    await expect(manager.grantPermission({ requestID: 'single', amount })).rejects.toThrow('Invalid monthly')
    await expect(manager.grantGroupedPermission({ requestID: 'group', granted: { spendingAuthorization: { amount, description: 'Auto payments' } } })).rejects.toThrow('Invalid monthly')
    expect(operations.grantPermission).not.toHaveBeenCalled()
    expect(operations.grantGroupedPermission).not.toHaveBeenCalled()
    expect(currentFeeDecision()).toBeNull()
  })
})
