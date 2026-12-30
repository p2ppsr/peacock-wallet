import { describe, expect, it, vi } from 'vitest'
import { guardAmountPaste, parsePaymentAmount, limitUnit, walletUnit, validSats, limitText, reviewLimit } from './walletAmount'

describe('payment amount parsing', () => {
  it.each(['-100', '+100', '1e3', '0x10', '1.2.3', '1,2', '100oops', 'NaN', 'Infinity'])('rejects %s instead of sending a different amount', input => {
    expect(parsePaymentAmount(input, 'SATS')).toMatchObject({ value: 0, error: expect.any(String) })
  })
  it.each(['1.5', '1.0', '0.00000001'])('rejects fractional sats %s', input => {
    expect(parsePaymentAmount(input, 'SATS')).toMatchObject({ value: 0, error: 'Sats must be a whole number.' })
  })
  it.each(['1,000', '1_000', '1 000'])('rejects ambiguous whole sats %s', input => {
    expect(parsePaymentAmount(input, 'SATS').error).toBeTruthy()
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

describe('typed transfer and monthly limit guard', () => {
  it.each(['1,25', '0,001', '1,250', '1_000,000', '1 000', '1_000', '1.', '1.2.3', '+2', '-1.25', '1e3', '1.000000001'])('does not reinterpret %s', text => {
    for (const currency of ['SATS', 'BSV', 'USD']) expect(parsePaymentAmount(text, currency).error).toBeTruthy()
  })
  it('accepts a locale decimal only in a decimal currency', () => {
    expect(parsePaymentAmount('1,25', 'BSV', ',').satoshis).toBe(125000000)
    expect(parsePaymentAmount('1.000', 'BSV', ',').error).toBeTruthy()
    expect(parsePaymentAmount('1,000', 'SATS', ',').error).toBeTruthy()
  })
})

describe('monthly spending review', () => {
  const rates = { satoshisPerUSD: 6250000, fiatPerUSD: { USD: 1, JPY: 125, EUR: 0.9 } }
  const sats = limitUnit('SATS', rates, false)
  const usd = limitUnit('USD', rates, false)
  it.each(['-1.25', '1,25', '1.5', '24.9', '1e3', '9007199254740993', '0', '25', ''])('never starts revocation for invalid or unchanged %s', text => {
    const review = reviewLimit({ text, key: sats.key }, sats, 25)
    expect(review.error).toBeTruthy()
    expect(review.sats).toBeUndefined()
    expect(review.lower).toBeFalsy()
  })
  it('checks limits on the exact approved unit and rate', () => {
    const draft = { text: '13', key: sats.key }
    expect(reviewLimit(draft, sats, 25)).toMatchObject({ sats: 13, lower: true })
    expect(reviewLimit(draft, usd, 25).sats).toBeUndefined()
    expect(reviewLimit({ text: '1', key: usd.key }, walletUnit('USD', { ...rates, satoshisPerUSD: 6250001 }, false)).sats).toBeUndefined()
    expect(reviewLimit(draft, limitUnit('USD', rates, true)).sats).toBeUndefined()
    expect(limitUnit('JPY', rates, false).label).toBe('JPY')
    expect(limitUnit('USD', { ...rates, satoshisPerUSD: NaN }, false).label).toBe('sats')
  })
  it('floors only the exact decimal result and round-trips an existing cap', () => {
    expect(usd.parse('0.29').satoshis).toBe(1812500)
    expect(walletUnit('EUR', { ...rates, usdPerBsv: 16 }, false).parse('0.261').satoshis).toBe(1812500)
    expect(walletUnit('USD', { ...rates, usdPerBsv: 17 }, false).parse('0.00000016').satoshis).toBeUndefined()
    for (const amount of [1, 25, 73, 999_999, 2_100_000_000_000_000]) {
      for (const code of ['USD', 'EUR', 'JPY', 'BSV', 'SATS']) {
        for (const quote of [rates, { ...rates, usdPerBsv: 17 }]) {
          const unit = limitUnit(code, quote, false)
          expect(unit.parse(limitText(amount, unit, quote)).satoshis).toBe(amount)
        }
      }
    }
    for (const amount of [NaN, '13', '1e3', 1.1, -1, 2_100_000_000_000_001]) {
      expect(validSats(amount)).toBe(false)
      expect(limitText(amount, sats, rates)).toBe('')
    }
  })
})

describe('single-line amount fields', () => {
  it.each(['1\n25', '1\r25', '1\r\n250', '1\u202825', '1\u202925', '19\n'])(
    'blocks %j before browser normalization and removes the previous amount',
    text => {
      const preventDefault = vi.fn()
      const unit = walletUnit('SATS', { satoshisPerUSD: 0, fiatPerUSD: {} }, false)
      let draft = { key: unit.key, text: '19' }
      guardAmountPaste(unit.key, next => { draft = next })({ preventDefault, clipboardData: { getData: () => text } })
      expect(preventDefault).toHaveBeenCalledOnce()
      expect(draft.text).toBe('')
      expect(reviewLimit(draft, unit, 25)).toEqual({ text: '', error: 'Paste one amount on a single line.' })
      expect(unit.parse(text).satoshis).toBeUndefined()
    }
  )
  it('allows single-line input to use normal selection and amount validation', () => {
    const preventDefault = vi.fn(), clear = vi.fn()
    guardAmountPaste('sats', clear)({ preventDefault, clipboardData: { getData: () => '29' } })
    expect(preventDefault).not.toHaveBeenCalled()
    expect(clear).not.toHaveBeenCalled()
  })
})
