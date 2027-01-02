export type WalletRefusalOutcome = Readonly<{ code: 'WALLET_ACTION_OUTCOME_UNKNOWN'; message: string }>
const outcome: WalletRefusalOutcome = Object.freeze({
  code: 'WALLET_ACTION_OUTCOME_UNKNOWN',
  message: 'The payment result is unclear. Check Activity in your wallet. Don’t pay again.'
})
const ordinaryFields = new Set(['message', 'name', 'stack', 'line', 'column', 'sourceURL', 'code', 'isError'])

const outcomeFields = ['txid', 'tx', 'signature', 'reference', 'signableTransaction', 'sendWithResults', 'reviewActionResults', 'results', 'noSendChange', 'walletInterrupted', 'cancellationReason', 'status']

function field(error: object, key: string): PropertyDescriptor | undefined {
  let object: object | null = error
  for (let depth = 0; object && depth < 16; depth++, object = Object.getPrototypeOf(object)) {
    const found = Object.getOwnPropertyDescriptor(object, key)
    if (found) return found
  }
  if (object) throw new Error('Unverifiable error prototype')
  return undefined
}

/** Inspect before SDK serialization loses any additional outcome evidence. */
export function walletRefusalOutcome(error: unknown): WalletRefusalOutcome | undefined {
  try { return inspect(error) } catch { return { ...outcome } }
}
function inspect(error: unknown): WalletRefusalOutcome | undefined {
  if (!error || typeof error !== 'object') return undefined
  // Never invoke own discriminator getters; legacy inherited getters remain valid.
  for (const key of ['code', 'name', 'permissionDenied']) {
    const descriptor = Object.getOwnPropertyDescriptor(error, key)
    if (descriptor && !('value' in descriptor)) return { ...outcome }
  }
  const value = (key: string) => field(error, key)?.value
  const code = value('code'), name = value('name')
  if (code === outcome.code) return { ...outcome }
  const funds = code === 7 || code === 'WERR_INSUFFICIENT_FUNDS' || name === 'WERR_INSUFFICIENT_FUNDS'
  const denied = code === 'ERR_PERMISSION_DENIED' || code === 'WERR_UNAUTHORIZED' || name === 'WERR_UNAUTHORIZED' ||
    value('permissionDenied') === true
  if (!funds && !denied && (name === 'WERR_REVIEW_ACTIONS' || name === 'WERR_INVALID_PARAMETER')) return undefined
  if (!funds && !denied) {
    const inheritedAccessor = ['code', 'name', 'permissionDenied'].some(key => { const descriptor = field(error, key); return descriptor && !('value' in descriptor) })
    return inheritedAccessor && (outcomeFields.some(key => field(error, key)) || Reflect.ownKeys(error).some(key => typeof key !== 'string' || (!ordinaryFields.has(key) && !(key === 'details' && Object.getOwnPropertyDescriptor(error, key)?.value === undefined && 'value' in Object.getOwnPropertyDescriptor(error, key)!)))) ? { ...outcome } : undefined
  }
  if (funds && denied) return { ...outcome }
  if (!['code', 'name', 'permissionDenied'].some(key => Object.getOwnPropertyDescriptor(error, key) !== undefined)) return { ...outcome }
  if (funds && code !== undefined && code !== 7 && code !== 'WERR_INSUFFICIENT_FUNDS') return { ...outcome }
  if (outcomeFields.some(key => field(error, key))) return { ...outcome }
  // Extra own fields, even empty results, cannot establish a clean refusal.
  // Do not inspect or return their values to the requesting app.
  if (funds) {
    const total = field(error, 'totalSatoshisNeeded'), more = field(error, 'moreSatoshisNeeded')
    if (total || more) {
      const needed = total?.value, shortfall = more?.value
      if (!Object.getOwnPropertyDescriptor(error, 'totalSatoshisNeeded') || !Object.getOwnPropertyDescriptor(error, 'moreSatoshisNeeded') ||
          !total || !more || !('value' in total) || !('value' in more) ||
          !Number.isSafeInteger(needed) || !Number.isSafeInteger(shortfall) || shortfall <= 0 || shortfall > needed || needed > 21e14) return { ...outcome }
    }
  }
  for (const key of Reflect.ownKeys(error)) {
    if (typeof key !== 'string') return { ...outcome }
    if (ordinaryFields.has(key)) continue
    if (funds && (key === 'totalSatoshisNeeded' || key === 'moreSatoshisNeeded')) continue
    if (denied && key === 'permissionDenied') continue
    // The published legacy Toolbox error class always adds this empty field.
    const descriptor = Object.getOwnPropertyDescriptor(error, key)
    if (key === 'details' && descriptor && 'value' in descriptor && descriptor.value === undefined) continue
    return { ...outcome }
  }
  return undefined
}
