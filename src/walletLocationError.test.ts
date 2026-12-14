import { expect, it } from 'vitest'
import { InactiveWalletLocationError, requireActiveLocation } from './walletLocationError'
import type { NetworkWalletStorageConfig } from './walletStorageConfig'
import type { WalletStorageInfoLike } from './walletStorageRuntime'

const primary = { kind: 'remote', url: 'https://wallet.example.com/' } as const
const config: NetworkWalletStorageConfig = {
  revision: 1, primary, backups: [], localStorageIdentityKey: 'local', lastSuccessfulSyncAt: {}, updatedAt: ''
}
const backup: WalletStorageInfoLike = {
  isEnabled: false, isActive: false, isBackup: true, isConflicting: false,
  storageIdentityKey: 'store', storageName: 'Backup', storageClass: 'remote', endpointURL: primary.url
}

it('identifies an observed inactive backup without trying to promote it', () => {
  expect(() => requireActiveLocation([backup], false, config)).toThrow(InactiveWalletLocationError)
  expect(() => requireActiveLocation([{ ...backup, isEnabled: true, isActive: true }], true, config)).not.toThrow()
})

it('keeps unknown, conflicted, or pending locations distinct from a backup', () => {
  const pendingOperation = { kind: 'set-primary', id: 'change', target: primary, startedAt: '' } as const
  for (const [stores, current] of [
    [[], config],
    [[{ ...backup, isConflicting: true }], config],
    [[backup], { ...config, pendingOperation }]
  ] as const) {
    expect(() => requireActiveLocation([...stores], false, current)).toThrow(/Reconcile/)
  }
})
