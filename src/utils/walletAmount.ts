import { isSupportedFiatCurrency } from './currency'

export type PaymentAmount = { value: number; satoshis?: number; error?: string }
export type WalletRates = { satoshisPerUSD: number; fiatPerUSD: Record<string, number>; usdPerBsv?: number }

export const validSats = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= 2_100_000_000_000_000

export const decimalMark = new Intl.NumberFormat().formatToParts(1.1).find(part => part.type === 'decimal')?.value ?? '.'

export type AmountDraft = { key: string; text: string; error?: string }
const lineBreak = /[\r\n\u2028\u2029]/
const oneAmount = 'Paste one amount on a single line.'

// Single-line inputs can strip newlines before onChange, turning two values into one.
export function guardAmountPaste(key: string, update: (next: AmountDraft) => void) {
  return (event: { clipboardData: Pick<DataTransfer, 'getData'>, preventDefault(): void }) => {
    if (!lineBreak.test(event.clipboardData.getData('text/plain'))) return
    event.preventDefault()
    update({ key, text: '', error: oneAmount })
  }
}

/** Read the entire string. Numeric browser inputs can silently remove punctuation before onChange. */
export function parsePaymentAmount(input: string, currency: string, mark = decimalMark): PaymentAmount {
  const text = input.trim()
  const code = currency.toUpperCase()
  const invalid = (error: string) => ({ value: 0, error })
  if (lineBreak.test(input)) return invalid(oneAmount)
  if (!text) return { value: 0, satoshis: 0 }
  if (code !== 'SATS' && code !== 'BSV' && !isSupportedFiatCurrency(code)) return invalid('Choose a supported currency.')
  if (text.length > 40) return invalid('The amount is too large.')
  const parts = text.split(mark)
  if (code === 'SATS' && parts.length > 1) return invalid('Sats must be a whole number.')
  const [whole, fraction = ''] = parts
  if (!/^\d*$/.test(whole) || parts.length > 2 || (parts.length === 2 && !/^\d+$/.test(fraction))) {
    return invalid(code === 'SATS' ? 'Use digits only, like 1250.' : `Use a decimal like 1${mark}25. Leave out thousands separators.`)
  }
  if (fraction.length > 8) return invalid('Use no more than 8 decimal places.')
  const value = Number(`${whole || '0'}.${fraction}`)
  if (!(value > 0)) return invalid('Enter an amount greater than zero.')
  if (code !== 'SATS' && code !== 'BSV') return { value }
  const satoshis = Number(code === 'SATS' ? BigInt(whole) : BigInt((whole || '0') + fraction.padEnd(8, '0')))
  return validSats(satoshis) ? { value, satoshis } : invalid('The amount is too large.')
}

// Only validated user decimals and finite positive rates reach this helper.
function ratio(decimal: string) {
  const [base, exponent = '0'] = decimal.split('e')
  const [whole, fraction = ''] = base.split('.')
  const scale = fraction.length - Number(exponent)
  return [BigInt(whole + fraction) * 10n ** BigInt(Math.max(0, -scale)), 10n ** BigInt(Math.max(0, scale))]
}

export function walletUnit(code: string, rates: WalletRates, test: boolean) {
  const currency = test ? 'SATS' : code.toUpperCase()
  const fiat = isSupportedFiatCurrency(currency)
  const perUsd = currency === 'USD' ? 1 : rates.fiatPerUSD?.[currency]
  const price = rates.usdPerBsv
  const direct = price !== undefined
  const rate = direct ? price : rates.satoshisPerUSD
  const available = !fiat || [perUsd, rate].every(n => Number.isFinite(n) && n > 0)
  const key = JSON.stringify([currency, test, decimalMark, ...(fiat ? [direct, rate, perUsd] : [])])
  const label = test ? 'test sats' : currency === 'SATS' ? 'sats' : currency
  const parse = (text: string): PaymentAmount => {
    const result = parsePaymentAmount(text, currency)
    if (result.error || !fiat || !result.value) return result
    if (!available) return { value: 0, error: 'Rates are unavailable. Use sats instead.' }
    // Calculate once from the original decimal text. A limit must never exceed the entered amount.
    const [a, b] = ratio(text.trim().replace(decimalMark, '.'))
    const [c, d] = ratio(String(perUsd))
    const [e, f] = ratio(String(rate))
    const sats = direct ? a * d * f * 100000000n / (b * c * e) : a * d * e / (b * c * f)
    if (sats === 0n) return { value: 0, error: 'The amount is less than one sat.' }
    const satoshis = Number(sats)
    return validSats(satoshis) ? { ...result, satoshis } : { value: 0, error: 'The amount is too large.' }
  }
  return { currency, label, key, parse, available, numeric: currency === 'SATS' }
}

export function limitUnit(preference: string, rates: WalletRates, test: boolean) {
  const currency = preference.toUpperCase()
  const code = isSupportedFiatCurrency(currency) ? currency : /BSV|BITCOIN/.test(currency) ? 'BSV' : 'SATS'
  const unit = walletUnit(code, rates, test)
  return unit.available ? unit : walletUnit('SATS', rates, test)
}

export function exactSats(n: number, test: boolean) {
  return `${n.toLocaleString()} ${test ? 'test ' : ''}${n === 1 ? 'sat' : 'sats'}`
}

type Unit = ReturnType<typeof walletUnit>

/** Invert the quote for an existing cap without increasing or rounding away its value. */
export function limitText(sats: unknown, unit: Unit, rates: WalletRates) {
  if (!validSats(sats)) return ''
  if (unit.numeric) return String(sats)
  const scale = 100_000_000n
  let value = BigInt(sats)
  if (unit.currency !== 'BSV') {
    if (!unit.available) return ''
    const [n, d] = ratio(String(unit.currency === 'USD' ? 1 : rates.fiatPerUSD[unit.currency]))
    const direct = rates.usdPerBsv !== undefined
    const [a, b] = ratio(String(direct ? rates.usdPerBsv : rates.satoshisPerUSD))
    const numerator = direct ? value * n * a : value * n * b * scale
    const denominator = direct ? d * b : d * a
    value = (numerator + denominator - 1n) / denominator
  }
  const fraction = String(value % scale).padStart(8, '0').replace(/0+$/, '')
  const text = String(value / scale) + (fraction ? decimalMark + fraction : '')
  return unit.parse(text).satoshis === sats ? text : ''
}

export function reviewLimit(draft: AmountDraft, unit: Unit, previous?: number) {
  if (draft.key !== unit.key) return { text: '', error: 'The currency or rate changed. Enter the limit again.' }
  if (draft.error) return { text: '', error: draft.error }
  const parsed = unit.parse(draft.text)
  const sats = parsed.satoshis
  if (!validSats(sats)) return { text: draft.text, error: parsed.error ?? 'Enter a positive monthly limit.' }
  if (sats === previous) return { text: draft.text, error: 'This is already the monthly limit.' }
  return { text: draft.text, sats, lower: previous !== undefined && sats < previous }
}
