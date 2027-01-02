import { Mnemonic } from '@bsv/sdk/compat'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WalletEnvironmentName } from '../../config'

// Disposable fixtures only. Both access paths must use the same memory store.
const fixture = Array.from({ length: 32 }, (_, index) => index + 1)
const fixtureHex = fixture.map((byte) => byte.toString(16).padStart(2, '0')).join('')
const networkKey = 'peacock:wallet-environment:v1'
let entries: Map<string, string>
let deniedWrite: string | undefined

beforeEach(() => {
  vi.resetModules()
  entries = new Map()
  deniedWrite = undefined
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem(key: string, value: string) {
      if (key === deniedWrite) throw new Error('Storage denied')
      entries.set(key, value)
    },
    removeItem(key: string) {
      entries.delete(key)
    }
  }
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('window', { localStorage: storage })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

async function loadAccess(network: WalletEnvironmentName = 'mainnet') {
  entries.set(networkKey, network)
  const { walletEnvironmentStorageKey } = await import('../../config')
  return { ...(await import('./access')), scoped: walletEnvironmentStorageKey }
}

describe('Greeter credential compatibility', () => {
  it('keeps the legacy seed mapping for 12 words and accepts extra whitespace', async () => {
    const { readCredential } = await loadAccess()
    const phrase = Mnemonic.fromEntropy(fixture.slice(0, 16))
    const key = readCredential('phrase', '  ' + phrase.toString().split(' ').join('  \n') + ' ')
    expect(key.mnemonic).toBe(phrase.toString())
    expect(key.keyBytes).toEqual(phrase.toSeed().slice(0, 32))
    expect(entries.size).toBe(1)
  })

  it('restores the same 24-word wallet from its phrase or pasted hex', async () => {
    const { readCredential } = await loadAccess()
    const mnemonic = Mnemonic.fromEntropy(fixture).toString()
    const key = readCredential('hex', '  ' + fixtureHex.toUpperCase() + '  ')
    expect(key).toEqual({ keyHex: fixtureHex, keyBytes: fixture, mnemonic })
    expect(readCredential('phrase', mnemonic)).toEqual(key)
    expect(entries.size).toBe(1)
  })

  it('rejects malformed keys, zero and invalid words without writing anything', async () => {
    const { readCredential } = await loadAccess()
    for (const value of ['xx', 'z'.repeat(64), '0'.repeat(64), 'f'.repeat(64)]) {
      expect(() => readCredential('hex', value)).toThrow()
    }
    expect(() => readCredential('phrase', 'notaword '.repeat(12))).toThrow()
    expect(() => readCredential('phrase', Mnemonic.fromEntropy(Array(32).fill(0)).toString())).toThrow()
    expect(entries.size).toBe(1)
  })
})

describe('Greeter saved access', () => {
  it('hydrates a lone valid phrase without rewriting it, and never silently replaces an inconsistent key', async () => {
    const { scoped } = await loadAccess()
    const { reconcileStoredKeyMaterial } = await import('../../utils/keyMaterial')
    const phrase = Mnemonic.fromEntropy(fixture).toString()
    entries.set(scoped('mnemonic12'), phrase)
    deniedWrite = scoped('primaryKeyHex')
    expect(reconcileStoredKeyMaterial()).toEqual({ keyHex: fixtureHex, mnemonic: phrase })
    expect(entries.size).toBe(2)
    entries.set(scoped('primaryKeyHex'), 'aa'.repeat(32))
    const original = new Map(entries)
    expect(reconcileStoredKeyMaterial()).toEqual({ keyHex: '', mnemonic: '' })
    expect(entries).toEqual(original)
    entries.set(scoped('mnemonic12'), 'invalid')
    expect(reconcileStoredKeyMaterial()).toEqual({ keyHex: '', mnemonic: '' })
    expect(entries.get(scoped('mnemonic12'))).toBe('invalid')
  })

  it('detects legacy-only access without migrating it and refuses a stale replacement', async () => {
    const { savedAccess, readCredential } = await loadAccess()
    entries.set('snap', 'previous')
    const existing = savedAccess()
    expect(existing.present).toBe(true)
    expect(entries.size).toBe(2)
    entries.set('snap', 'changed elsewhere')
    expect(existing.unchanged()).toBe(false)
    expect(() => existing.save(readCredential('hex', fixtureHex), 'new')).toThrow('Saved wallet changed')
    expect(entries.get('snap')).toBe('changed elsewhere')
    expect(entries.size).toBe(2)
  })

  it('rejects a network switch during setup, including a fresh attempt before reload', async () => {
    const { savedAccess, readCredential } = await loadAccess()
    const empty = savedAccess()
    entries.set(networkKey, 'teratestnet')
    expect(empty.unchanged()).toBe(false)
    expect(() => empty.save(readCredential('hex', fixtureHex), 'new')).toThrow('Saved wallet changed')
    expect(() => savedAccess()).toThrow('Network changed')
    expect(entries.size).toBe(1)
  })

  it('rolls back both new and overwritten fields if the last legacy write fails', async () => {
    const { savedAccess, readCredential, scoped } = await loadAccess()
    entries.set('primaryKeyHex', 'legacy key')
    entries.set(scoped('mnemonic12'), 'existing phrase')
    entries.set('snap', 'original snapshot')
    const original = new Map(entries)
    const existing = savedAccess()
    deniedWrite = 'snap'
    expect(() => existing.save(readCredential('hex', fixtureHex), 'new')).toThrow('Storage denied')
    expect(entries).toEqual(original)
    expect(existing.unchanged()).toBe(true)
  })

  it('ignores mainnet and legacy access on TTN and writes only TTN fields', async () => {
    const { savedAccess, readCredential, scoped } = await loadAccess('teratestnet')
    for (const field of ['primaryKeyHex', 'mnemonic12', 'snap']) {
      entries.set(field, 'legacy')
      entries.set(scoped(field, 'mainnet'), 'mainnet')
    }
    const original = new Map(entries)
    const empty = savedAccess()
    expect(empty.present).toBe(false)
    const key = readCredential('hex', fixtureHex)
    empty.save(key, 'test snapshot')
    expect(entries).toEqual(
      original
        .set(scoped('primaryKeyHex', 'teratestnet'), key.keyHex)
        .set(scoped('mnemonic12', 'teratestnet'), key.mnemonic)
        .set(scoped('snap', 'teratestnet'), 'test snapshot')
    )
    expect(empty.unchanged()).toBe(false)
    expect(savedAccess().present).toBe(true)
  })
})
