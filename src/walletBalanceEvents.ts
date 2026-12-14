/** Invalidate visible balances after a wallet write, including uncertain results. */
export const WALLET_BALANCE_UPDATED_EVENT = 'wallet-balance-updated'
export function notifyWalletBalanceUpdated(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(WALLET_BALANCE_UPDATED_EVENT))
}

/** A completed wallet write can be copied to configured backups. */
export const WALLET_ACTIVITY_COMMITTED_EVENT = 'wallet-activity-committed'
export function notifyWalletActivityCommitted(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(WALLET_ACTIVITY_COMMITTED_EVENT))
}
