import type { LookupNetworkPreset } from '@bsv/sdk'

export type WalletChain = 'main' | 'ttn'
export type WalletEnvironmentName = 'mainnet' | 'teratestnet'

export interface WalletEnvironment {
  name: WalletEnvironmentName
  chain: WalletChain
  networkPreset: LookupNetworkPreset
  storageUrl: string
  messageBoxHost: string
  chaintracksUrl?: string
  arcadeUrl?: string
}

export const WALLET_ENVIRONMENT_STORAGE_KEY = 'peacock:wallet-environment:v1'

const MAINNET_ENVIRONMENT: WalletEnvironment = Object.freeze({
  name: 'mainnet',
  chain: 'main',
  networkPreset: 'mainnet',
  storageUrl: 'https://storage.babbage.systems',
  messageBoxHost: 'https://messagebox.babbage.systems'
})

const TERATESTNET_ENVIRONMENT: WalletEnvironment = Object.freeze({
  name: 'teratestnet',
  chain: 'ttn',
  networkPreset: 'teratestnet',
  storageUrl: 'https://staging-storage.babbage.systems',
  messageBoxHost: 'https://staging-messagebox.babbage.systems',
  chaintracksUrl: 'https://staging-chaintracks.babbage.systems',
  arcadeUrl: 'https://arcade-v2-ttn-us-1.bsvblockchain.tech'
})

const ENVIRONMENTS: Record<WalletEnvironmentName, WalletEnvironment> = {
  mainnet: MAINNET_ENVIRONMENT,
  teratestnet: TERATESTNET_ENVIRONMENT
}

type WalletEnvironmentStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
type WalletEnvironmentSwitchStorage = WalletEnvironmentStorage & Pick<Storage, 'key' | 'length'>
type WalletEnvironmentSessionStorage = Pick<Storage, 'clear'>

const LEGACY_MAINNET_UNLOCK_KEYS = new Set(['snap', 'primaryKeyHex', 'mnemonic12'])
const NETWORK_INDEPENDENT_STORAGE_KEYS = new Set([
  'userTheme',
  'user-wallet:diagnostics-enabled:v1',
  'user-wallet:diagnostics-informed-consent:v2',
  'user-wallet:diagnostics-anonymous-id:v1',
])

function browserStorage(): WalletEnvironmentStorage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

function browserSwitchStorage(): WalletEnvironmentSwitchStorage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

function browserSessionStorage(): WalletEnvironmentSessionStorage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.sessionStorage
  } catch {
    return undefined
  }
}

function shouldPreserveAcrossEnvironmentSwitch(key: string): boolean {
  return key.startsWith('peacock.wallet-') ||
    key.startsWith('peacock.device-backup-preferences.v1.') ||
    /^peacock:(mainnet|teratestnet):wallet:v1:/.test(key) ||
    isReceiptAttemptStorageKey(key) ||
    LEGACY_MAINNET_UNLOCK_KEYS.has(key) ||
    NETWORK_INDEPENDENT_STORAGE_KEYS.has(key)
}

/**
 * Resolve a wallet environment name. Mainnet remains the safe default; aliases
 * are accepted for operator convenience, but unknown values fail fast.
 */
export function resolveWalletEnvironment(value?: string): WalletEnvironment {
  const normalized = value?.trim().toLowerCase()
  if (normalized == null || normalized === '' || normalized === 'main') {
    return MAINNET_ENVIRONMENT
  }
  if (normalized === 'ttn' || normalized === 'terratestnet') {
    return TERATESTNET_ENVIRONMENT
  }
  if (Object.prototype.hasOwnProperty.call(ENVIRONMENTS, normalized)) {
    return ENVIRONMENTS[normalized as WalletEnvironmentName]
  }
  throw new Error(
    `Unsupported wallet environment "${value}". Use mainnet or teratestnet.`
  )
}

/** Resolve the persisted user choice, falling back to the build-time default. */
export function resolveActiveWalletEnvironment(
  buildDefault?: string,
  storage: WalletEnvironmentStorage | undefined = browserStorage()
): WalletEnvironment {
  const persisted = storage?.getItem(WALLET_ENVIRONMENT_STORAGE_KEY)
  if (persisted) {
    try {
      return resolveWalletEnvironment(persisted)
    } catch {
      storage?.removeItem(WALLET_ENVIRONMENT_STORAGE_KEY)
    }
  }
  return resolveWalletEnvironment(buildDefault)
}

export function persistWalletEnvironment(
  name: WalletEnvironmentName,
  storage: WalletEnvironmentStorage | undefined = browserStorage()
): WalletEnvironment {
  const environment = resolveWalletEnvironment(name)
  if (!storage) throw new Error('Wallet environment storage is unavailable.')
  storage.setItem(WALLET_ENVIRONMENT_STORAGE_KEY, environment.name)
  return environment
}

/**
 * Remove network-derived UI caches before selecting a different environment.
 * Unlock material remains isolated and available for both networks, while
 * transient app handoffs and cached actions, identities, certificates,
 * permissions, app catalogs, and purchase state are discarded before reload.
 */
export function prepareWalletEnvironmentSwitch(
  name: WalletEnvironmentName,
  storage: WalletEnvironmentSwitchStorage | undefined = browserSwitchStorage(),
  session: WalletEnvironmentSessionStorage | undefined = browserSessionStorage()
): WalletEnvironment {
  const environment = resolveWalletEnvironment(name)
  if (!storage) throw new Error('Wallet environment storage is unavailable.')

  const keys: string[] = []
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index)
    if (key) keys.push(key)
  }
  for (const key of keys) {
    if (!shouldPreserveAcrossEnvironmentSwitch(key)) storage.removeItem(key)
  }

  session?.clear()
  storage.setItem(WALLET_ENVIRONMENT_STORAGE_KEY, environment.name)
  return environment
}

export const ACTIVE_WALLET_ENVIRONMENT = resolveActiveWalletEnvironment(
  import.meta.env.VITE_WALLET_ENVIRONMENT
)

export function walletEnvironmentStoragePrefix(
  environmentName: WalletEnvironmentName = ACTIVE_WALLET_ENVIRONMENT.name
): string {
  return `peacock:${environmentName}:wallet:v1:`
}

export function walletEnvironmentStorageKey(
  key: string,
  environmentName: WalletEnvironmentName = ACTIVE_WALLET_ENVIRONMENT.name
): string {
  return `${walletEnvironmentStoragePrefix(environmentName)}${key}`
}

const SAVED_PAYMENT_PREFIX = 'peerpay-outgoing:'

export function savedPaymentStoragePrefix(sender: string, chain: WalletChain): string {
  return walletEnvironmentStorageKey(`${SAVED_PAYMENT_PREFIX}${sender}:`, resolveWalletEnvironment(chain).name)
}

export function isSavedPaymentStorageKey(key: string): boolean {
  return Object.values(ENVIRONMENTS).some(environment =>
    key.startsWith(walletEnvironmentStorageKey(SAVED_PAYMENT_PREFIX, environment.name)))
}

/** Pending receipt checks remain recoverable after logout and environment changes.
 * Readers still require the exact receiving identity and chain. */
export function isReceiptAttemptStorageKey(key: string): boolean {
  return /^peacock:receipt-attempt:v1:(main|ttn):(02|03)[a-f0-9]{64}:/i.test(key)
}

/** Clear only the current session; retain durable payment recovery journals. */
export function clearWalletSessionStorage(
  storage: WalletEnvironmentSwitchStorage,
  environmentName: WalletEnvironmentName = ACTIVE_WALLET_ENVIRONMENT.name
): void {
  const activeEnvironmentPrefix = walletEnvironmentStoragePrefix(environmentName)
  const preserveLegacyMainnetUnlock = environmentName !== 'mainnet'
  const keys: string[] = []
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index)
    if (key) keys.push(key)
  }
  // Remove in place: clearing and rewriting can lose retained recovery data if a write fails.
  for (const key of keys) {
    const belongsToAnotherEnvironment = key.startsWith('peacock:') &&
      key.includes(':wallet:v1:') && !key.startsWith(activeEnvironmentPrefix)
    const isLegacyMainnetUnlock = preserveLegacyMainnetUnlock && LEGACY_MAINNET_UNLOCK_KEYS.has(key)
    const keep = key.startsWith('peacock.wallet-') ||
      key.startsWith('peacock.device-backup-preferences.v1') ||
      isSavedPaymentStorageKey(key) ||
      isReceiptAttemptStorageKey(key) ||
      key === WALLET_ENVIRONMENT_STORAGE_KEY ||
      // Diagnostics consent is a device preference, not an account session.
      key === 'user-wallet:diagnostics-informed-consent:v2' ||
      key.startsWith('uw_region_currency_prompted_v1:') ||
      key.startsWith('uw_first_login_done_v1:') ||
      belongsToAnotherEnvironment || isLegacyMainnetUnlock
    if (!keep) storage.removeItem(key)
  }
}

/**
 * Wallet unlock material is isolated by network. Existing mainnet installs are
 * migrated lazily from the legacy unscoped keys; TTN never reads those keys.
 */
export function getWalletEnvironmentStorageItem(
  key: string,
  storage: WalletEnvironmentStorage | undefined = browserStorage(),
  environmentName: WalletEnvironmentName = ACTIVE_WALLET_ENVIRONMENT.name
): string | null {
  if (!storage) return null
  const scopedKey = walletEnvironmentStorageKey(key, environmentName)
  const scopedValue = storage.getItem(scopedKey)
  if (scopedValue != null) return scopedValue

  if (environmentName === 'mainnet') {
    const legacyValue = storage.getItem(key)
    if (legacyValue != null) storage.setItem(scopedKey, legacyValue)
    return legacyValue
  }
  return null
}

export function setWalletEnvironmentStorageItem(
  key: string,
  value: string,
  storage: WalletEnvironmentStorage | undefined = browserStorage(),
  environmentName: WalletEnvironmentName = ACTIVE_WALLET_ENVIRONMENT.name
): void {
  if (!storage) throw new Error('Wallet environment storage is unavailable.')
  storage.setItem(walletEnvironmentStorageKey(key, environmentName), value)
  // Keep current mainnet installations backward-compatible with a rollback.
  if (environmentName === 'mainnet') storage.setItem(key, value)
}

export function removeWalletEnvironmentStorageItem(
  key: string,
  storage: WalletEnvironmentStorage | undefined = browserStorage(),
  environmentName: WalletEnvironmentName = ACTIVE_WALLET_ENVIRONMENT.name
): void {
  if (!storage) return
  storage.removeItem(walletEnvironmentStorageKey(key, environmentName))
  if (environmentName === 'mainnet') storage.removeItem(key)
}

// Compatibility exports for callers that do not need the complete profile.
export const DEFAULT_STORAGE_URL = ACTIVE_WALLET_ENVIRONMENT.storageUrl
export const DEFAULT_CHAIN = ACTIVE_WALLET_ENVIRONMENT.chain
export const MESSAGEBOX_HOST = ACTIVE_WALLET_ENVIRONMENT.messageBoxHost
export { INTERNAL_ADMIN_ORIGINATOR as ADMIN_ORIGINATOR } from './walletBridgeOrigin'
