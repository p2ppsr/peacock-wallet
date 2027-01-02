import {
  ACTIVE_WALLET_ENVIRONMENT,
  resolveWalletEnvironment,
  WALLET_ENVIRONMENT_STORAGE_KEY,
  setWalletEnvironmentStorageItem,
  walletEnvironmentStorageKey
} from '../../config'
import { readCredential, persistKeyMaterial } from '../../utils/keyMaterial'

export type KeyType = 'phrase' | 'hex'

export { readCredential }

const fields = ['snap', 'primaryKeyHex', 'mnemonic12']
const scoped = fields.map((key) => walletEnvironmentStorageKey(key))
const names = ACTIVE_WALLET_ENVIRONMENT.name === 'mainnet' ? [...scoped, ...fields] : scoped

// Read without reconciliation or migration. WalletContext owns normal startup.
export function savedAccess() {
  const network = localStorage.getItem(WALLET_ENVIRONMENT_STORAGE_KEY)
  if (network && resolveWalletEnvironment(network).name !== ACTIVE_WALLET_ENVIRONMENT.name)
    throw new Error('Network changed')
  const entries = names.map((name) => [name, localStorage.getItem(name)] as const)
  const unchanged = () =>
    localStorage.getItem(WALLET_ENVIRONMENT_STORAGE_KEY) === network &&
    entries.every(([name, value]) => localStorage.getItem(name) === value)
  return {
    present: entries.some(([, value]) => value !== null),
    unchanged,
    save(key: ReturnType<typeof readCredential>, snapshot: string) {
      if (!unchanged()) throw new Error('Saved wallet changed')
      // Restore the previous access if a write fails mid-save. No async steps.
      try {
        persistKeyMaterial(key.keyHex, key.mnemonic)
        setWalletEnvironmentStorageItem('snap', snapshot)
      } catch (error) {
        for (const [name, value] of entries) {
          if (value === null) localStorage.removeItem(name)
        }
        for (const [name, value] of entries) {
          if (value !== null && localStorage.getItem(name) !== value) localStorage.setItem(name, value)
        }
        throw error
      }
    }
  }
}
