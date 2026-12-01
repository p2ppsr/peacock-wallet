/** Invalidate visible balances after a wallet write, including uncertain results. */
export const WALLET_BALANCE_UPDATED_EVENT = 'wallet-balance-updated'
export function notifyWalletBalanceUpdated(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(WALLET_BALANCE_UPDATED_EVENT))
}
