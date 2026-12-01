import { describe, expect, it } from 'vitest'
import { PrivateKey, ProtoWallet, Utils } from '@bsv/sdk'
import type { WalletProfile } from './types/WalletProfile'
import { authenticatedWalletProfile } from './authenticatedWalletProfile'

describe('reopen with the connected signer and its matching storage', () => {
  const keys = [new PrivateKey(31), new PrivateKey(32)]
  const profiles: WalletProfile[] = keys.map((key, i): WalletProfile => ({
    id: Utils.toArray(key.toPublicKey().toString(), 'hex'), identityKey: key.toPublicKey().toString(),
    active: false, name: `Profile ${i + 1}`, createdAt: null
  }))
  const open = () => Object.assign(new ProtoWallet(keys[1]), { listProfiles: () => profiles })
  it('resolves the returning profile again after reopening, even if a different profile is listed first', async () => {
    for (const provider of [open(), open()]) {
      expect((await authenticatedWalletProfile(provider, 'wallet.internal', profiles[1].identityKey)).name).toBe('Profile 2')
    }
  })
  it('refuses another storage identity or a conflicting active flag', async () => {
    await expect(authenticatedWalletProfile(open(), 'wallet.internal', profiles[0].identityKey)).rejects.toThrow('identities')
    const conflicting = Object.assign(new ProtoWallet(keys[1]), { listProfiles: () => profiles.map((p, i) => ({ ...p, active: i === 0 })) })
    await expect(authenticatedWalletProfile(conflicting, 'wallet.internal', profiles[1].identityKey)).rejects.toThrow('profile')
  })
  it('uses the signer on single-profile managers', async () => {
    const profile = await authenticatedWalletProfile(new ProtoWallet(keys[1]), 'wallet.internal', profiles[1].identityKey)
    expect(profile.identityKey).toBe(profiles[1].identityKey)
  })
})
