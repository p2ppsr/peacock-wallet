import type { WalletInterface } from '@bsv/sdk'
import type { WalletEnvironment } from '../../config'

// The former hosted shop is offline. Only an explicitly configured independent
// integration may reach checkout or look up the active wallet's purchases.
export async function canUseShop(
  environment: WalletEnvironment,
  wallet: Pick<WalletInterface, 'getNetwork'>,
  endpoint: string
): Promise<boolean> {
  if (environment.chain !== 'main' || environment.name !== 'mainnet') return false
  try {
    const url = new URL(endpoint)
    const host = url.hostname.replace(/\.+$/, '')
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      host === 'satoshi-shop.babbage.systems' ||
      host === 'staging-satoshi-shop.babbage.systems'
    )
      return false
    return (await wallet.getNetwork({})).network === 'mainnet'
  } catch {
    return false
  }
}
