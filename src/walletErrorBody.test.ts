import { HTTPWalletJSON, WalletError, WERR_REVIEW_ACTIONS, type ReviewActionResult, type WalletInterface } from '@bsv/sdk'
import { expect, it, vi } from 'vitest'
import { PaperTradePermissionsManager } from './paperTradeReadingPermissions'
import { walletErrorBody } from './walletErrorBody'

it.each([
  { status: 'serviceError', resultStatus: 'sending' },
  { status: 'invalidTx', resultStatus: 'failed' }
] as const)('preserves a typed $status review over the HTTP SDK', async ({ status, resultStatus }) => {
  const txid = '1'.repeat(64)
  const review: ReviewActionResult = { txid, status, competingTxs: [] }
  const error = new WERR_REVIEW_ACTIONS([review], [{ txid, status: resultStatus }])
  const client = new HTTPWalletJSON('example.com', undefined, async () => Response.json(walletErrorBody(error), { status: 400 }))
  await expect(client.createAction({
    description: 'Submit prepared payment', options: { sendWith: [txid], acceptDelayedBroadcast: false }
  })).rejects.toMatchObject({ code: 5, reviewActionResults: [{ txid, status }], sendWithResults: [{ txid, status: resultStatus }] })
  expect(review.competingTxs).toEqual([])
})

it('keeps competing transaction evidence and existing permission hints', () => {
  const review: ReviewActionResult = { txid: '1'.repeat(64), status: 'doubleSpend', competingTxs: ['2'.repeat(64)] }
  expect(walletErrorBody(new WERR_REVIEW_ACTIONS([review], [])).reviewActionResults).toEqual([review])
  expect(walletErrorBody(new Error('seekPermission=false'))).toMatchObject({ retryable: true })
})

it('preserves a denied module request over the HTTP wallet boundary', async () => {
  const error = new WalletError('ECPM: user denied permission', 1)
  const client = new HTTPWalletJSON('example.com', undefined, async () => Response.json(walletErrorBody(error), { status: 400 }))
  await expect(client.getPublicKey({ identityKey: true })).rejects.toMatchObject({ code: 'WALLET_PERMISSION_DENIED', message: expect.stringContaining(error.message) })
})

it.each(['group', 'payment'] as const)('preserves an explicit %s refusal through the installed HTTP wallet client', async kind => {
  const originator = 'staging-papertrade.metanet.app'
  const group = { protocolPermissions: [{ protocolID: [1, 'identity key retrieval'] }] }
  const manager = new PaperTradePermissionsManager({
    listOutputs: async () => ({ totalOutputs: 0, outputs: [] as never[] })
  } as unknown as WalletInterface, 'wallet.internal', { seekGroupedPermission: true })
  vi.spyOn(manager as any, 'fetchManifestPermissions').mockResolvedValue({ groupPermissions: group })
  manager.bindCallback('onGroupedPermissionRequested', async ({ requestID }) => manager.denyGroupedPermission(requestID))
  manager.bindCallback('onSpendingAuthorizationRequested', async ({ requestID }) => manager.denyPermission(requestID))
  const client = new HTTPWalletJSON(originator, undefined, async () => {
    try {
      if (kind === 'payment') await manager.ensureSpendingAuthorization({ originator, satoshis: 36 })
      else await manager.getPublicKey({ identityKey: true }, originator)
    } catch (error) {
      return Response.json(walletErrorBody(error), { status: 400 })
    }
    throw new Error('Expected the wallet to refuse the request')
  })
  const request = kind === 'payment'
    ? client.createAction({ description: 'Unlock a page', options: { sendWith: ['1'.repeat(64)] } })
    : client.getPublicKey({ identityKey: true })
  await expect(request).rejects.toMatchObject({ code: 'ERR_PERMISSION_DENIED' })
})

it.each([new Error('Permission denied.'), new Error('Connection interrupted'), null])(
  'keeps an unclassified failure distinct from an explicit refusal', async error => {
    const body = walletErrorBody(error)
    expect(body).not.toHaveProperty('isError')
    expect(body).not.toHaveProperty('code')
    const client = new HTTPWalletJSON('example.com', undefined, async () => Response.json(body, { status: 400 }))
    await expect(client.getPublicKey({ identityKey: true })).rejects.toThrow('HTTPWalletJSON getPublicKey failed with HTTP status 400')
  }
)

it('keeps an explicit receipt refusal across an HTTP listActions call', async () => {
  const denied = Object.assign(new Error('Permission denied.'), { code: 'ERR_PERMISSION_DENIED' })
  const body = walletErrorBody(denied)
  expect(body).not.toHaveProperty('isError')
  const client = new HTTPWalletJSON('example.com', undefined, async () => Response.json(body, { status: 400 }))
  await expect(client.listActions({ labels: ['payment receipt'] })).rejects.toMatchObject({ code: 'ERR_PERMISSION_DENIED' })
})
