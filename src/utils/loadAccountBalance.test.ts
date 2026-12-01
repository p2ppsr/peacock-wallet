import type { ListOutputsArgs, WalletInterface } from '@bsv/sdk';
import { describe, expect, it, vi } from 'vitest';
import { sdk as WalletToolboxSdk } from '@bsv/wallet-toolbox-client';
import { loadAccountBalance } from './loadAccountBalance';

function walletWithBalance(total: number) {
  const listOutputs = vi.fn(async (_args: ListOutputsArgs, _originator?: string) => ({
    totalOutputs: total,
    outputs: [],
  }));
  return {
    wallet: { listOutputs } as unknown as WalletInterface,
    listOutputs,
  };
}

describe('loadAccountBalance', () => {
  it('uses the bounded Wallet Storage balance special operation for default change', async () => {
    const { wallet, listOutputs } = walletWithBalance(1234);

    await expect(loadAccountBalance(wallet, 'metanet-client.wallet.internal')).resolves.toBe(1234);
    expect(listOutputs).toHaveBeenCalledWith(
      { basket: WalletToolboxSdk.specOpWalletBalance },
      'metanet-client.wallet.internal'
    );
  });

  it.each([Number.NaN, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid storage amount %s', async total => {
    await expect(loadAccountBalance(walletWithBalance(total).wallet, 'wallet.internal')).rejects.toThrow('valid available balance');
  });

  it('applies the balance operation as a tag for a named basket', async () => {
    const { wallet, listOutputs } = walletWithBalance(99);

    await expect(
      loadAccountBalance(wallet, 'metanet-client.wallet.internal', 'application')
    ).resolves.toBe(99);
    expect(listOutputs).toHaveBeenCalledWith(
      {
        basket: 'application',
        tags: [WalletToolboxSdk.specOpWalletBalance],
      },
      'metanet-client.wallet.internal'
    );
  });
});
