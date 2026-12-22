import { findStoreForTarget, type WalletStorageInfoLike } from './walletStorageRuntime'
import type { NetworkWalletStorageConfig } from './walletStorageConfig'

/** Only the local provider check can classify this. Do not trust provider error text. */
export class InactiveWalletLocationError extends Error {
  constructor () {
    super('This copy is a backup. Open the device with your main wallet and check Settings → Backups.')
    this.name = 'InactiveWalletLocationError'
  }
}

export function requireActiveLocation (
  stores: WalletStorageInfoLike[],
  enabled: boolean,
  config: NetworkWalletStorageConfig
): void {
  const primary = findStoreForTarget(stores, config.primary)
  if (enabled && primary?.isActive && primary.isEnabled) return

  // A pending handoff or conflicting providers need reconciliation. Do not
  // describe either as a backup, or change a provider as a side effect of login.
  if (config.primary.kind === 'remote' && !config.pendingOperation &&
      primary && !primary.isEnabled && !stores.some(store => store.isConflicting)) {
    throw new InactiveWalletLocationError()
  }
  throw new Error('Your configured main wallet location is not active. Reconcile the existing wallet locations before making new changes.')
}
