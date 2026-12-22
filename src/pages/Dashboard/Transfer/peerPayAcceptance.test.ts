import { describe, expect, it, vi } from 'vitest'
import type { IncomingPayment } from '@bsv/message-box-client'
import { assertPeerPayAcceptanceSucceeded, receivePayment } from './peerPayAcceptance'

describe('PeerPay acceptance result', () => {
  it('accepts a confirmed payment result', () => {
    expect(() => assertPeerPayAcceptanceSucceeded({ paymentResult: { accepted: true } })).not.toThrow()
  })

  it('treats the PeerPay error string as a failure', () => {
    expect(() => assertPeerPayAcceptanceSucceeded('Unable to receive payment!')).toThrow(
      'Unable to receive payment!'
    )
  })

  it('rejects a missing acceptance result', () => {
    expect(() => assertPeerPayAcceptanceSucceeded(undefined)).toThrow(
      'PeerPay did not confirm that the payment was accepted'
    )
  })
})

it.each([{}, { paymentResult: {} }, { paymentResult: { accepted: false } }])('requires confirmed receipt', result => {
  expect(() => assertPeerPayAcceptanceSucceeded(result)).toThrow(/did not confirm/)
})

it.each([25, 1999, 2000, 50000])('never retries or issues an outgoing transfer on ambiguous receipt of %s sats', async amount => {
  const payment = { messageId: 'one', token: { amount } } as IncomingPayment
  const client = {
    acceptPayment: vi.fn().mockRejectedValueOnce(new Error('Lost reply')),
    rejectPayment: vi.fn(), listIncomingPayments: vi.fn(), sendPayment: vi.fn()
  }
  await expect(receivePayment(client, payment)).rejects.toThrow('Lost reply')
  expect(client.acceptPayment).toHaveBeenCalledExactlyOnceWith(payment)
  expect(client.listIncomingPayments).not.toHaveBeenCalled()
  expect(client.rejectPayment).not.toHaveBeenCalled()
  expect(client.sendPayment).not.toHaveBeenCalled()
})
