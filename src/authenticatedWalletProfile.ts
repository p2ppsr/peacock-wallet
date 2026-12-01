import { Utils, type WalletInterface } from '@bsv/sdk'
import type { WalletProfile } from './types/WalletProfile'

export async function authenticatedWalletProfile(
  wallet: Pick<WalletInterface, 'getPublicKey'> & { listProfiles?: () => WalletProfile[] },
  originator: string, expected: string
): Promise<WalletProfile> {
  const { publicKey } = await wallet.getPublicKey({ identityKey: true }, originator)
  if (publicKey !== expected) throw new Error('The active wallet and storage identities do not match.')
  if (!wallet.listProfiles) return { id: Utils.toArray(publicKey, 'hex'), identityKey: publicKey, active: true, name: 'default', createdAt: null }
  const profiles = wallet.listProfiles()
  const active = profiles.filter(profile => profile.active)
  const matching = (active.length ? active : profiles).filter(profile => profile.identityKey === publicKey)
  if (active.length > 1 || matching.length !== 1) throw new Error('The active profile could not be verified.')
  return matching[0]
}
