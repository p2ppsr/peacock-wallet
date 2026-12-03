import { describe, expect, it } from 'vitest'
import { parsePaymentAmount } from './paymentAmount'

describe('payment amount parsing', () => {
  it.each(['-100', '+100', '1e3', '0x10', '1.2.3', '1,2', '100oops', 'NaN', 'Infinity'])('rejects %s instead of sending a different amount', input => {
    expect(parsePaymentAmount(input, 'SATS')).toMatchObject({ value: 0, error: expect.any(String) })
  })
  it.each(['1.5', '1.0', '0.00000001'])('rejects fractional sats %s', input => {
    expect(parsePaymentAmount(input, 'SATS')).toMatchObject({ value: 0, error: 'Sats must be a whole number.' })
  })
  it.each(['1,000', '1_000', '1 000'])('accepts grouped whole sats %s', input => {
    expect(parsePaymentAmount(input, 'SATS')).toEqual({ value: 1000, satoshis: 1000 })
  })
  it.each([['0.00000029', 29], ['.00000001', 1], ['1.00000001', 100000001]])('converts %s BSV exactly without floating-point truncation', (input, sats) => {
    expect(parsePaymentAmount(input, 'BSV').satoshis).toBe(sats)
  })
  it('rejects sub-satoshi BSV precision and unsafe satoshi totals', () => {
    expect(parsePaymentAmount('0.000000001', 'BSV').error).toBeTruthy()
    expect(parsePaymentAmount('9007199254740992', 'SATS').error).toBeTruthy()
  })
  it('preserves valid fiat micropayment precision for the exchange-rate conversion', () => {
    expect(parsePaymentAmount('0.000187', 'USD')).toEqual({ value: 0.000187 })
  })
})
