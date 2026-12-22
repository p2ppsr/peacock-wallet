export type PaymentAmount = { value: number; satoshis?: number; error?: string }

/** Parse user input without turning signs, exponents or malformed decimals into another amount. */
export function parsePaymentAmount(input: string, currency: string): PaymentAmount {
  const text = input.trim()
  const code = currency.toUpperCase()
  if (!text || text === '.') return { value: 0, satoshis: 0 }
  if (!['SATS', 'BSV', 'USD', 'GBP', 'EUR'].includes(code)) return { value: 0, error: 'Choose a supported currency.' }
  const parts = text.split('.')
  const integer = parts[0] || '0'
  const fraction = parts[1] ?? ''
  const validInteger = /^\d+$/.test(integer) || /^\d{1,3}(?:[, _]\d{3})+$/.test(integer)
  if (!validInteger || parts.length > 2 || (parts.length === 2 && !/^\d*$/.test(fraction))) return { value: 0, error: 'Enter a positive amount. Use a dot for decimals.' }
  if (code === 'SATS' && parts.length > 1) return { value: 0, error: 'Sats must be a whole number.' }
  if (fraction.length > 8) return { value: 0, error: 'Use no more than 8 decimal places.' }
  const whole = integer.replace(/[, _]/g, '')
  const value = Number(`${whole}${parts.length === 2 ? `.${fraction}` : ''}`)
  if (!Number.isFinite(value) || value <= 0) return { value: 0, error: 'Enter an amount greater than zero.' }
  if (code === 'SATS' || code === 'BSV') {
    const sats = code === 'SATS' ? BigInt(whole) : BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, '0'))
    if (sats > BigInt(Number.MAX_SAFE_INTEGER)) return { value: 0, error: 'The amount is too large.' }
    return { value, satoshis: Number(sats) }
  }
  return { value }
}
