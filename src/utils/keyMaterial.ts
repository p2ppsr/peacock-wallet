import { PrivateKey, Utils } from '@bsv/sdk'
import { Mnemonic } from '@bsv/sdk/compat'
import {
  getWalletEnvironmentStorageItem,
  setWalletEnvironmentStorageItem,
} from '../config'

export const normalizeMnemonic = (phrase: string): string =>
  phrase.trim().replace(/\s+/g, ' ')

const mnemonicToEntropy = (m: Mnemonic): number[] => {
  const mnemonic = m.toString()
  const { value: wordlist, space } = m.Wordlist
  const words = mnemonic.split(space)

  let bin = ''
  for (const word of words) {
    const index = wordlist.indexOf(word)
    if (index < 0) {
      throw new Error('Invalid mnemonic word')
    }
    bin += ('00000000000' + index.toString(2)).slice(-11)
  }

  if (bin.length % 11 !== 0) {
    throw new Error(
      `Entropy not an even multiple of 11 bits: ${bin.length}`
    )
  }

  const checksumBits = bin.length / 33
  const entropyBits = bin.slice(0, bin.length - checksumBits)
  const entropy: number[] = []

  for (let i = 0; i < entropyBits.length / 8; i++) {
    entropy.push(parseInt(entropyBits.slice(i * 8, (i + 1) * 8), 2))
  }

  return entropy
}

export const deriveKeyMaterialFromMnemonic = (
  phrase: string
): { keyHex: string; keyBytes: number[]; mnemonic: string } => {
  const normalized = normalizeMnemonic(phrase)
  const m = Mnemonic.fromString(normalized)
  const entropy = mnemonicToEntropy(m)

  // Prefer a reversible entropy-based mapping when the mnemonic encodes 32 bytes (24-word phrases),
  // but fall back to the legacy seed-derived mapping for 12-word phrases to preserve compatibility.
  if (entropy.length === 32) {
    const keyHex = Utils.toHex(entropy)
    return { keyHex, keyBytes: entropy, mnemonic: normalized }
  }

  const seed = m.toSeed()
  const keyBytes = seed.slice(0, 32)

  if (keyBytes.length !== 32) {
    throw new Error('Unable to derive key from mnemonic')
  }

  return { keyHex: Utils.toHex(keyBytes), keyBytes, mnemonic: normalized }
}

export function readCredential(type: 'phrase' | 'hex', value: string) {
  const derived = type === 'phrase' ? deriveKeyMaterialFromMnemonic(value) : undefined
  const keyHex = derived?.keyHex ?? value.trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(keyHex)) throw new Error('Invalid key format')
  const keyBytes = derived?.keyBytes ?? Utils.toArray(keyHex, 'hex')
  if (new PrivateKey(keyBytes, 10, 'be', 'error').isZero()) throw new Error('Invalid key')
  return { keyHex, keyBytes, mnemonic: derived?.mnemonic ?? mnemonicFromKeyHex(keyHex) }
}

export const mnemonicFromKeyHex = (keyHex: string): string => {
  const keyBytes = Utils.toArray(keyHex, 'hex')
  return Mnemonic.fromEntropy(keyBytes).toString()
}

export const persistKeyMaterial = (keyHex: string, mnemonic?: string): string => {
  const phrase = mnemonic ? normalizeMnemonic(mnemonic) : mnemonicFromKeyHex(keyHex)
  setWalletEnvironmentStorageItem('primaryKeyHex', keyHex)
  setWalletEnvironmentStorageItem('mnemonic12', phrase)
  return phrase
}

export const reconcileStoredKeyMaterial = (): { keyHex: string; mnemonic: string } => {
  if (typeof window === 'undefined') {
    return { keyHex: '', mnemonic: '' }
  }

  const storedMnemonic = (getWalletEnvironmentStorageItem('mnemonic12') || '').trim()
  const storedHex = (getWalletEnvironmentStorageItem('primaryKeyHex') || '').trim()

  // Recovery is a read. Never rewrite a different key or remove the only
  // saved phrase after a failed write. Only an explicit sign-in may replace it.
  try {
    if (storedMnemonic) {
      const { keyHex, mnemonic } = readCredential('phrase', storedMnemonic)
      if (!storedHex || storedHex.toLowerCase() === keyHex) return { keyHex, mnemonic }
    } else if (storedHex) {
      const { keyHex, mnemonic } = readCredential('hex', storedHex)
      return { keyHex, mnemonic }
    }
  } catch {
    // Malformed or inconsistent material stays untouched for recovery.
  }
  return { keyHex: '', mnemonic: '' }
}
