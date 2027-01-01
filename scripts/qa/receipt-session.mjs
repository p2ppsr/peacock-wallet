// Actual Transfer with the concrete session-guarded published permission layer.
import { WalletSessionError } from '@bsv/sdk';
import { Wallet, WalletPermissionsManager } from '@bsv/wallet-toolbox-client';
import { guardWalletSessionEffects } from '../../src/walletSession.ts';
import { runOfflineReceiptQA } from './receipt-offline.mjs';

export async function runSessionReceiptQA(observe = async () => {}) {
  let layers = 0;
  const offline = await runOfflineReceiptQA(observe, wallet => {
    let active = true;
    const guarded = guardWalletSessionEffects(wallet, () => { if (!active) throw new WalletSessionError(); });
    const permissions = new WalletPermissionsManager(guarded, 'combined.example', {seekGroupedPermission: false});
    if (!(guarded instanceof Wallet) || guarded.storage !== wallet.storage || guarded.identityKey !== wallet.identityKey) {
      throw Error('Session wallet does not preserve the concrete receiving profile.');
    }
    active = false;
    let rejected = false;
    try { guarded.getPublicKey({identityKey: true}); } catch (error) { rejected = error instanceof WalletSessionError; }
    if (!rejected) throw Error('An obsolete profile can still enter the raw wallet.');
    active = true;
    layers++;
    return permissions;
  });
  return { layers, concreteGuardChecks: true, offline };
}
