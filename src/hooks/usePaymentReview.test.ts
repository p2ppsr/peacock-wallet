import { describe, expect, it } from 'vitest'
import { samePayment } from './usePaymentReview'

describe('payment approval identity', () => {
  const details = { wallet: {}, client: {}, sender: 'current-profile', recipient: 'chosen-recipient', chain: 'ttn', amount: 95, route: 'identity', host: 'https://relay.example' }
  it('recognizes the reviewed sender, destination, amount, chain, transport and wallet instance', () => {
    expect(samePayment(details, { ...details })).toBe(true)
    for (const change of [
      { wallet: {} }, { client: {} }, { sender: 'other-profile' }, { recipient: 'another-recipient' },
      { chain: 'main' }, { amount: 96 }, { route: 'address' }, { host: 'https://other.example' }, { entry: 'USD:0.29' }
    ]) expect(samePayment(details, { ...details, ...change })).toBe(false)
  })
})
