import type { WalletInterface } from '@bsv/sdk'
import { describe, expect, it, vi } from 'vitest'
import { todoHosts, todoNetwork } from './paperTradeOrigin'
import { PaperTradePermissionsManager } from './paperTradeReadingPermissions'
import { reviewFundedPermissionChanges } from './permissionFeeConsent'
import { requestSpendingLimit } from './spendingLimitRequest'
import { checkTaskManifest, matchesTaskGroup } from './todoVisit'

const originator = 'staging-todo.metanet.app'
const basket = 'todo tokens'
const group = {
  description: 'Use your wallet to save, read and complete private tasks.',
  protocolPermissions: [{ protocolID: [0, 'todo list'], counterparty: 'self', description: 'Encrypt your tasks and open them when you return.' }],
  basketAccess: [{ basket, description: 'Save tasks and read your task list.' }],
  certificateAccess: [] as const
}
const manifest = { metanet: { groupPermissions: group }, babbage: { groupPermissions: group } }
const check = { originator, basket, usageType: 'listing', seekPermission: false } as const

function response(value: unknown, url = 'https://' + originator + '/manifest.json') {
  const result = Response.json(value)
  Object.defineProperty(result, 'url', { value: url })
  return result
}

function fixture() {
  const listOutputs = vi.fn(async () => ({ outputs: [], totalOutputs: 0 }))
  const fetcher = vi.fn(async () => response(manifest))
  const pm = new PaperTradePermissionsManager({ listOutputs } as unknown as WalletInterface, 'wallet.internal', {
    seekGroupedPermission: true, differentiatePrivilegedOperations: true,
    seekBasketInsertionPermissions: true, seekBasketListingPermissions: true, seekBasketRemovalPermissions: true
  }, fetcher)
  vi.spyOn(pm as any, 'findBasketToken').mockResolvedValue(undefined)
  vi.spyOn(pm as any, 'fetchManifestPermissions').mockResolvedValue({ groupPermissions: group })
  const oldLimit = vi.spyOn(pm as any, 'findSpendingToken').mockResolvedValue({ authorizedAmount: 9999 })
  const save = vi.fn(async () => {})
  reviewFundedPermissionChanges(pm, save)
  const ask = vi.fn(async ({ requestID }) => { await pm.denyPermission(requestID) })
  pm.bindCallback('onBasketAccessRequested', ask)
  const pay = vi.fn(async ({ requestID }) => { await pm.grantPermission({ requestID, ephemeral: true }) })
  pm.bindCallback('onSpendingAuthorizationRequested', pay)
  const read = () => pm.listOutputs({ basket }, originator)
  const prompt = vi.fn(async ({ requestID, permissions }) => {
    const offer = await pm.prepareTodoVisitOffer(requestID, originator, permissions)
    await offer!.allow()
  })
  return { pm, read, ask, save, pay, oldLimit, listOutputs, fetcher, prompt }
}

describe('ToDo free visit with the published manager', () => {
  it('authorizes one bounded basket session while every spend still needs a separate decision', async () => {
    const { pm, read, ask, save, pay, oldLimit, listOutputs, fetcher, prompt } = fixture()
    pm.bindCallback('onGroupedPermissionRequested', prompt)
    await read()
    await read()
    expect(listOutputs).toHaveBeenCalledTimes(2)
    expect(prompt).toHaveBeenCalledOnce()
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(pm.listSessionPermissions()).toMatchObject([{ request: { type: 'basket', originator, basket } }])
    await expect(pm.ensureBasketAccess({ ...check, usageType: 'insertion' })).resolves.toBe(true)
    await expect(pm.ensureBasketAccess({ ...check, usageType: 'removal' })).rejects.toThrow(/cannot remove/)
    await expect(pm.ensureBasketAccess({ ...check, basket: 'other' })).rejects.toThrow()
    await expect(pm.ensureBasketAccess({ ...check, originator: 'todo.metanet.app' })).rejects.toThrow()
    for (let i = 0; i < 2; ++i) {
      await expect(pm.ensureSpendingAuthorization({ originator, satoshis: 12 })).resolves.toBe(true)
    }
    await expect(pm.ensureSpendingAuthorization({ originator, satoshis: 12, seekPermission: false })).rejects.toThrow(/separate/)
    expect(pay).toHaveBeenCalledTimes(2)
    expect(oldLimit).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(pm.revokeSessionPermissions(originator)).toBe(1)
    await expect(pm.ensureBasketAccess(check)).rejects.toThrow()
  })

  it('expires at five minutes and clears on profile or network switch', async () => {
    const { pm, read, prompt } = fixture()
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      pm.bindCallback('onGroupedPermissionRequested', prompt)
      await read()
      clock.mockReturnValue(now + 299999)
      await expect(pm.ensureBasketAccess(check)).resolves.toBe(true)
      clock.mockReturnValue(now + 300000)
      await expect(pm.ensureBasketAccess(check)).rejects.toThrow()
      await read()
      pm.clearVisits()
      await expect(pm.ensureBasketAccess(check)).rejects.toThrow()
    } finally {
      clock.mockRestore()
    }
  })

  it.each(['pause', 'switch', 'broader manifest', 'changed scope', 'stale capture'])('cannot install a stale grant after %s', async reason => {
    const { pm, read, fetcher, listOutputs, save } = fixture()
    let current = true
    const rejected = vi.fn()
    pm.bindCallback('onGroupedPermissionRequested', async ({ requestID, permissions }) => {
      const offer = await pm.prepareTodoVisitOffer(requestID, originator, permissions, () => {
        if (!current) throw new Error('Wallet changed')
      })
      if (reason === 'switch') pm.clearVisits()
      if (reason === 'pause') pm.revokeSessionPermissions(originator)
      if (reason === 'stale capture') current = false
      if (reason === 'changed scope') permissions.basketAccess = [{ basket: 'other', description: 'Changed' }]
      if (reason === 'broader manifest') fetcher.mockImplementationOnce(async () => response({
        ...manifest, babbage: { groupPermissions: { ...group, spendingAuthorization: { amount: 1 } } }
      }))
      await offer!.allow().catch(rejected)
    })
    await expect(read()).rejects.toThrow()
    await vi.waitFor(() => expect(rejected).toHaveBeenCalledOnce())
    expect(listOutputs).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(pm.listSessionPermissions()).toEqual([])
  })

  it('checks the exact host, envelopes and capabilities independently of Toolbox filtering', async () => {
    expect(todoHosts.map(todoNetwork)).toEqual(['main', 'ttn'])
    for (const host of todoHosts) {
      await expect(requestSpendingLimit(fixture().pm, host, 1, 'create')).rejects.toThrow(/each ToDo payment/)
    }
    expect(todoNetwork(originator + '.example')).toBeUndefined()
    const filtered = { ...group, protocolPermissions: [] as const }
    expect(matchesTaskGroup(filtered, true)).toBe(true)
    expect(matchesTaskGroup(group, true)).toBe(false)
    expect(matchesTaskGroup(filtered, false)).toBe(false)
    for (const extra of [
      { spendingAuthorization: {} }, { certificateAccess: [{}] },
      { basketAccess: [...group.basketAccess, { basket: 'other' }] },
      { protocolPermissions: [{ protocolID: [1, 'todo list'], counterparty: 'self' }] },
      { basketAccess: [{ ...group.basketAccess[0], usageType: 'removal' }] }
    ]) {
      expect(matchesTaskGroup({ ...group, ...extra }, false)).toBe(false)
      expect(matchesTaskGroup({ ...filtered, ...extra }, true)).toBe(false)
    }
    expect(await checkTaskManifest(originator, async () => response(manifest, 'https://todo.metanet.app/manifest.json'))).toBe(false)
    expect(await checkTaskManifest(originator, async () => response({ ...manifest, groupPermissions: group }))).toBe(false)
  })
})
