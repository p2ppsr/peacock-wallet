import { HTTPWalletJSON, WalletError, WERR_INSUFFICIENT_FUNDS, WERR_REVIEW_ACTIONS, type ReviewActionResult, type WalletInterface } from '@bsv/sdk'
import { expect, it, vi } from 'vitest'
import { sdk } from '@bsv/wallet-toolbox-client'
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

it.each(['refusal', 'shortfall'] as const)(
  'preserves uncertainty over HTTP when a %s also contains transaction evidence',
  async (type) => {
    const id = 'a'.repeat(64)
    const initial =
      type === 'refusal'
        ? Object.assign(Error('Denied ' + id), { code: 'ERR_PERMISSION_DENIED' })
        : new WERR_INSUFFICIENT_FUNDS(5, 4)
    const body = walletErrorBody(Object.assign(initial, { txid: id }))
    expect(body).toEqual({
      code: 'WALLET_ACTION_OUTCOME_UNKNOWN',
      message: expect.stringMatching(/Don’t pay again/)
    })
    expect(body.message).not.toContain(id)
    const client = new HTTPWalletJSON('example.com', undefined, async () =>
      Response.json(body, { status: 400 })
    )
    const options = { signAndProcess: false, returnTXIDOnly: false }
    for (const request of [
      () => client.createAction({ description: 'Verify mixed evidence', options }),
      () => client.signAction({ reference: 'cGVhY29jaw==', spends: {} })
    ]) {
      const result = await request().catch((error: unknown) => error)
      expect(result).toBeInstanceOf(Error)
      expect(result).toHaveProperty('code', 'WALLET_ACTION_OUTCOME_UNKNOWN')
      expect(result).not.toHaveProperty('retryable')
      expect(result).toHaveProperty('message', expect.stringContaining('Don’t pay again'))
    }
  }
)

it.each([new WERR_INSUFFICIENT_FUNDS(5, 4), new sdk.WERR_INSUFFICIENT_FUNDS(5, 4)])(
  'preserves the installed SDK and Toolbox shortfall when no payment evidence accompanies it',
  async (error) => {
    const body = walletErrorBody(error)
    const client = new HTTPWalletJSON('example.com', undefined, async () =>
      Response.json(body, { status: 400 })
    )
    await expect(
      client.createAction({ description: 'Unsigned proposal', options: { signAndProcess: false } })
    ).rejects.toMatchObject({ code: 7, totalSatoshisNeeded: 5, moreSatoshisNeeded: 4 })
  }
)

it.each([
  { reference: 'cGVhY29jaw==' },
  { tx: [1] },
  { signableTransaction: {} },
  { sendWithResults: [] },
  { reviewActionResults: [] },
  { noSendChange: [] },
  { walletInterrupted: true },
  { cancellationReason: 'interrupted' },
  { status: 'interrupted' },
  { unknownMetadata: true }
])('does not reduce interrupted or mixed action evidence to a retry hint', (detail) => {
  const error = Object.assign(new Error('seekPermission=false'), { code: 'ERR_PERMISSION_DENIED' }, detail)
  expect(walletErrorBody(error)).toEqual({
    code: 'WALLET_ACTION_OUTCOME_UNKNOWN',
    message: expect.stringContaining('Don’t pay again')
  })
})

it.each(['code', 'name', 'permissionDenied'])('does not read an untrusted %s accessor while classifying a refusal', field => {
  const get = vi.fn(() => { throw Error('Do not invoke') })
  const error = Object.defineProperty(new Error('Denied'), field, {get})
  expect(walletErrorBody(error)).toMatchObject({code: 'WALLET_ACTION_OUTCOME_UNKNOWN'})
  expect(get).not.toHaveBeenCalled()
})

it('keeps an ambiguous module denial from becoming a fresh retry', () => {
  const error = Object.assign(new WalletError('ECPM: denied', 1), { permissionDenied: true, sendWithResults: [] })
  expect(walletErrorBody(error)).toMatchObject({code: 'WALLET_ACTION_OUTCOME_UNKNOWN'})
})

it.each([
  Object.assign(new WERR_INSUFFICIENT_FUNDS(5, 4), { permissionDenied: true }),
  Object.assign(new WERR_INSUFFICIENT_FUNDS(5, 4), { code: 'ERR_PERMISSION_DENIED' }),
  Object.assign(new WalletError('Access denied', 7), { name: 'WERR_UNAUTHORIZED' })
])('does not turn conflicting funds and denial indicators into a retry', error => {
  expect(walletErrorBody(error)).toEqual({
    code: 'WALLET_ACTION_OUTCOME_UNKNOWN',
    message: expect.stringContaining('Don’t pay again')
  })
})

it('round-trips a genuine Toolbox review through HTTP even with its inherited code getter', async () => {
  const txid = '1'.repeat(64)
  const review: ReviewActionResult = { txid, status: 'serviceError', competingTxs: [] }
  const error = new sdk.WERR_REVIEW_ACTIONS([review], [{txid, status: 'sending'}])
  const body = walletErrorBody(error)
  const client = new HTTPWalletJSON('example.com', undefined, async () => Response.json(body, {status: 400}))
  await expect(client.createAction({
    description: 'Submit prepared payment', options: { sendWith: [txid], acceptDelayedBroadcast: false }
  })).rejects.toMatchObject({ code: 5, reviewActionResults: [{ txid, status: 'serviceError' }] })
})

it('preserves the Toolbox invalid parameter envelope', async () => {
  const error = new sdk.WERR_INVALID_PARAMETER('description')
  const body = walletErrorBody(error)
  const client = new HTTPWalletJSON('example.com', undefined, async () => Response.json(body, {status: 400}))
  await expect(client.createAction({description: 'Review an invalid field'})).rejects.toMatchObject({
    code: 6, parameter: 'description'
  })
})

it('reserves a refusal with inherited evidence without evaluating the evidence', () => {
  const inherited = Object.create(Error.prototype)
  const get = vi.fn(() => { throw Error('Do not inspect the transaction') })
  Object.defineProperty(inherited, 'txid', { get })
  const error = Object.assign(Object.create(inherited), {code: 'ERR_PERMISSION_DENIED'})
  expect(walletErrorBody(error)).toMatchObject({code: 'WALLET_ACTION_OUTCOME_UNKNOWN'})
  expect(get).not.toHaveBeenCalled()
})

it('rejects an inconsistent shortfall before SDK serialization', () => {
  expect(walletErrorBody(new sdk.WERR_INSUFFICIENT_FUNDS(5, 6))).toMatchObject({code: 'WALLET_ACTION_OUTCOME_UNKNOWN'})
})

it('keeps an inactive store distinguishable from a payment in doubt', async () => {
  const body = walletErrorBody(new sdk.WERR_NOT_ACTIVE())
  const client = new HTTPWalletJSON('example.com', undefined, async () => Response.json(body, {status: 400}))
  await expect(client.listActions({ labels: ['payment receipt'] })).rejects.toMatchObject({ code: 'WERR_NOT_ACTIVE' })
})
