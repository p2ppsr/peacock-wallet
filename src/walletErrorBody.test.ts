import { HTTPWalletJSON, WalletError, WERR_REVIEW_ACTIONS, type ReviewActionResult } from '@bsv/sdk'
import { expect, it } from 'vitest'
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
