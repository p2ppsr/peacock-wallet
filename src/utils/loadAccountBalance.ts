import type { ListOutputsArgs, WalletInterface } from '@bsv/sdk';
import { sdk as WalletToolboxSdk } from '@bsv/wallet-toolbox-client';

/**
 * Read an exact account balance without materializing every output in the
 * renderer. Wallet Storage computes this special operation in the database and
 * returns the satoshi total in `totalOutputs` with an empty outputs array.
 */
export async function loadAccountBalance(
  wallet: WalletInterface,
  originator: string,
  basket: string = 'default'
): Promise<number> {
  const args: ListOutputsArgs =
    basket === 'default'
      ? { basket: WalletToolboxSdk.specOpWalletBalance }
      : {
          basket,
          tags: [WalletToolboxSdk.specOpWalletBalance],
        };

  const result = await wallet.listOutputs(args, originator);
  if (!Number.isSafeInteger(result.totalOutputs) || result.totalOutputs < 0) {
    throw new Error('Storage did not return a valid available balance');
  }
  return result.totalOutputs;
}
