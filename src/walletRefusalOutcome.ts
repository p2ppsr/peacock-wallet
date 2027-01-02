export type WalletRefusalOutcome = Readonly<{ code: 'WALLET_ACTION_OUTCOME_UNKNOWN'; message: string }>
const outcome: WalletRefusalOutcome = Object.freeze({
  code: 'WALLET_ACTION_OUTCOME_UNKNOWN',
  message: 'The payment result is unclear. Check Activity in your wallet. Don’t pay again.'
})
const ordinaryFields = new Set(['message', 'name', 'stack', 'line', 'column', 'sourceURL', 'code', 'isError'])

/** Inspect before SDK serialization loses any additional outcome evidence. */
export function walletRefusalOutcome(error: unknown): WalletRefusalOutcome | undefined {
  if (!error || typeof error !== 'object') return undefined
  // Never invoke own discriminator getters; legacy inherited getters remain valid.
  for (const key of ['code', 'name', 'permissionDenied']) {
    const descriptor = Object.getOwnPropertyDescriptor(error, key)
    if (descriptor && !('value' in descriptor)) return { ...outcome }
  }
  const value = (key: string) => Object.getOwnPropertyDescriptor(error, key)?.value
  const code = value('code'), name = value('name')
  if (code === outcome.code) return { ...outcome }
  const funds = code === 7 || code === 'WERR_INSUFFICIENT_FUNDS' || name === 'WERR_INSUFFICIENT_FUNDS'
  const denied = code === 'ERR_PERMISSION_DENIED' || code === 'WERR_UNAUTHORIZED' || name === 'WERR_UNAUTHORIZED' ||
    value('permissionDenied') === true
  if (!funds && !denied) return undefined
  // Extra own fields, even empty results, cannot establish a clean refusal.
  // Do not inspect or return their values to the requesting app.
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
