import 'fake-indexeddb/auto';
import { afterEach, it, expect, vi } from 'vitest';
import { deleteDB } from 'idb';
import {
  beginWalletStorageOperation,
  makePrimaryTarget,
  walletStorageTargetId,
  type NetworkWalletStorageConfig,
} from './walletStorageConfig';
import { WalletStorageIdb } from './walletStorageIdb';
import { WalletBackupStorageManager, WalletStorageConnections } from './walletStorageConnections';
import { type sdk } from '@bsv/wallet-toolbox-client';
const identity = '02' + 'a'.repeat(64);
const localKey = '1'.repeat(64),
  remoteKey = '2'.repeat(64);
const primary = { kind: 'local' } as const,
  target = { kind: 'remote', url: 'https://remote.example.com' } as const;
const config: NetworkWalletStorageConfig = {
  revision: 1,
  updatedAt: '',
  localStorageIdentityKey: localKey,
  primary,
  backups: [target],
  lastSuccessfulSyncAt: {},
};
const stores: WalletStorageIdb[] = [];
afterEach(async () => {
  for (const p of stores.splice(0)) {
    await p.destroy();
    await deleteDB(p.dbName);
  }
});
async function fixture() {
  const provider = async (key: string) => {
    const p = new WalletStorageIdb({
      chain: 'test',
      feeModel: { model: 'sat/kb', value: 1 },
      commissionSatoshis: 0,
    });
    if (key === remoteKey) Object.assign(p, { endpointUrl: target.url });
    p.dbName = crypto.randomUUID();
    stores.push(p);
    await p.migrate('Fixture', key);
    return p;
  };
  const local = await provider(localKey),
    remote = await provider(remoteKey);
  const manager = new WalletBackupStorageManager(identity);
  manager.setServices({} as sdk.WalletServices);
  await manager.addWalletStorageProvider(local);
  const connections = new WalletStorageConnections(identity, manager, primary, local, () => {});
  const { userId } = await manager.getAuth(true);
  const [{ basketId }] = await local.findOutputBaskets({ partial: { userId, name: 'default' } });
  const date = new Date();
  const owned = {
    userId: userId!,
    created_at: date,
    updated_at: date,
    txid: 'e'.repeat(64),
    satoshis: 10009,
  };
  const transactionId = await local.insertTransaction({
    ...owned,
    transactionId: 0,
    status: 'completed',
    reference: 'Zml4dHVyZQ==',
    description: 'Independent balance check',
    isOutgoing: false,
  });
  await local.insertOutput({
    ...owned,
    transactionId,
    outputId: 0,
    basketId,
    change: true,
    spendable: true,
    outputDescription: 'Test credit',
    vout: 0,
    providedBy: 'you',
    purpose: 'fixture',
    type: 'custom',
    lockingScript: [81],
  });
  await connections.attach(target, remote, config, undefined, true);
  const { user } = await remote.findOrInsertUser(identity);
  await remote.updateUser(user.userId, { updated_at: new Date(Date.now() + 60000) });
  return { local, remote, connections };
}

async function reopen(provider: WalletStorageIdb, cfg: NetworkWalletStorageConfig) {
  const manager = new WalletBackupStorageManager(identity);
  manager.setServices({} as sdk.WalletServices);
  await manager.addWalletStorageProvider(provider);
  return new WalletStorageConnections(identity, manager, cfg.primary, provider, () => {});
}
async function checkRecords(provider: WalletStorageIdb, selected: string) {
  const { user } = await provider.findOrInsertUser(identity);
  expect(user).toMatchObject({ identityKey: identity, activeStorage: selected });
  const partial = { userId: user.userId };
  const outputs = await provider.findOutputs({ partial });
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toMatchObject({
    txid: 'e'.repeat(64),
    vout: 0,
    satoshis: 10009,
    spendable: true,
  });
  const history = await provider.findTransactions({ partial });
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({
    txid: outputs[0].txid,
    satoshis: 10009,
    description: 'Independent balance check',
    isOutgoing: false,
  });
  expect(await provider.findCommissions({ partial })).toHaveLength(0);
}
const key = walletStorageTargetId(target);
const report = () => {};
it('switches to a newer-clock backup, verifies after reopen, then switches back with the original records intact', async () => {
  const { local, remote, connections } = await fixture();
  const old = connections.manager;
  const journal: NetworkWalletStorageConfig[] = [];
  const changed = await connections.changePrimary(
    config,
    target,
    'request',
    (v) => {
      journal.push(v);
      return v;
    },
    report
  );
  expect(journal).toHaveLength(2);
  expect(journal[0].pendingOperation?.providerKeys).toEqual([localKey, remoteKey]);
  expect(changed.pendingOperation).toBeUndefined();
  expect(changed.primary).toEqual(target);
  expect(changed.lastSuccessfulSyncAt).toEqual(config.lastSuccessfulSyncAt);
  await expect(old.runAsWriter(async () => true)).rejects.toThrow(/Reconnect/);
  const reopened = await reopen(remote, changed);
  await reopened.attach(primary, local, changed);
  expect(reopened.manager.getActiveStore()).toBe(remoteKey);
  await checkRecords(local, remoteKey);
  await checkRecords(remote, remoteKey);
  const restored = await reopened.changePrimary(changed, primary, 'back', (v) => v, report);
  expect(restored.primary).toEqual(primary);
  await checkRecords(local, localKey);
  await checkRecords(remote, localKey);
});
it.each(['before', 'after', 'page', 'final'])(
  'recovers an interrupted change (%s) with both copies and no second spend',
  async (phase) => {
    const { local, remote, connections } = await fixture();
    let durable = config;
    if (phase === 'before')
      vi.spyOn(local, 'compareAndSetActive').mockRejectedValueOnce(new Error('Offline'));
    if (phase === 'after') {
      const set = local.compareAndSetActive.bind(local);
      vi.spyOn(local, 'compareAndSetActive').mockImplementationOnce(async (...args) => {
        await set(...args);
        throw new Error('Lost reply');
      });
    }
    if (phase === 'page')
      vi.spyOn(remote, 'processSyncChunk').mockRejectedValueOnce(new Error('Offline'));
    await expect(
      connections.changePrimary(
        config,
        target,
        'request',
        (v) => {
          if (!v.pendingOperation && phase === 'final') throw new Error('Interrupted');
          return (durable = v);
        },
        report
      )
    ).rejects.toThrow();
    expect(durable.pendingOperation?.kind).toBe('set-primary');
    const writer = vi.fn(async () => true);
    await expect(connections.manager.runAsWriter(writer)).rejects.toThrow(/Reconnect/);
    expect(writer).not.toHaveBeenCalled();
    const restarted = await reopen(local, durable);
    const confirm = vi.fn(async () => true);
    await expect(restarted.recoverPrimary(durable, new Map(), confirm)).rejects.toThrow(
      /Reconnect/
    );
    expect(durable.pendingOperation?.kind).toBe('set-primary');
    const result = await restarted.recoverPrimary(durable, new Map([[key, remote]]), confirm);
    const expected = phase === 'before' ? localKey : remoteKey;
    expect(result.pendingOperation).toBeUndefined();
    expect(result.primary).toEqual(phase === 'before' ? primary : target);
    expect(restarted.manager.getActiveStore()).toBe(expected);
    expect(confirm).not.toHaveBeenCalled();
    await checkRecords(local, expected);
    await checkRecords(remote, expected);
  }
);
it('offers repair only for the exact legacy cycle and makes no change when declined', async () => {
  const { local, remote } = await fixture();
  const cfg = {
    ...makePrimaryTarget(config, target),
    lastSuccessfulSyncAt: { local: new Date().toISOString() },
  };
  const auth = { identityKey: identity, userId: 1 };
  await local.setActive(auth, remoteKey);
  const restarted = await reopen(remote, cfg);
  const backups = new Map([['local', local]]);
  const confirm = vi.fn(async () => false);
  await expect(restarted.recoverPrimary(cfg, backups, confirm)).rejects.toThrow(/disagree/);
  expect(confirm).toHaveBeenCalledTimes(1);
  await checkRecords(local, remoteKey);
  await checkRecords(remote, localKey);
  const writePage = remote.processSyncChunk.bind(remote);
  vi.spyOn(remote, 'processSyncChunk').mockImplementationOnce(async (...args) => {
    await writePage(...args);
    throw new Error('Lost page confirmation');
  });
  await expect(restarted.recoverPrimary(cfg, backups, async () => true)).rejects.toThrow(
    /Lost page/
  );
  await checkRecords(local, remoteKey);
  await checkRecords(remote, localKey);
  const retry = await reopen(remote, cfg);
  const result = await retry.recoverPrimary(cfg, backups, async () => true);
  expect(result.primary).toEqual(target);
  await checkRecords(local, remoteKey);
  await checkRecords(remote, remoteKey);
});
it('does not redirect another active device, a changed identity, or a replacement provider', async () => {
  const { local, remote } = await fixture();
  const pending = beginWalletStorageOperation(config, 'set-primary', target, 'request');
  const restarted = await reopen(local, pending);
  const backups = new Map([[key, remote]]);
  const confirm = vi.fn(async () => true);
  pending.pendingOperation!.providerKeys = [localKey, '4'.repeat(64)];
  await expect(restarted.recoverPrimary(pending, backups, confirm)).rejects.toThrow(/disagree/);
  pending.pendingOperation!.providerKeys = [localKey, remoteKey];
  await remote.setActive({ identityKey: identity, userId: 1 }, '5'.repeat(64));
  await expect(restarted.recoverPrimary(pending, backups, confirm)).rejects.toThrow(/disagree/);
  expect(confirm).not.toHaveBeenCalled();
  await checkRecords(remote, '5'.repeat(64));
  await checkRecords(local, localKey);
});

it('leaves enrolled provider handoffs to the negotiated protocol', async () => {
  const { local, remote } = await fixture();
  const pending = beginWalletStorageOperation(config, 'set-primary', target, 'request');
  const restarted = await reopen(local, pending);
  const backups = new Map([[key, remote]]);
  const status = vi.fn(async () => ({ phase: 'transferring' }));
  Object.assign(remote, { getPrimaryHandoffControl: async () => ({ status }) });
  await expect(restarted.recoverPrimary(pending, backups, async () => true)).rejects.toThrow(
    /disagree/
  );
  expect(status).toHaveBeenCalledOnce();
  await checkRecords(local, localKey);
  await checkRecords(remote, localKey);
});

it('never announces the backup as the main location when retirement was ignored', async () => {
  const { local, remote, connections } = await fixture();
  let durable = config;
  vi.spyOn(local, 'compareAndSetActive').mockResolvedValueOnce(false);
  await expect(
    connections.changePrimary(config, target, 'retire', (next) => (durable = next), report)
  ).rejects.toThrow();
  expect(durable.pendingOperation?.kind).toBe('set-primary');
  expect(durable.primary).toEqual(primary);
  await checkRecords(local, localKey);
  const retired = connections.manager;
  const restore = vi.fn(async () => {});
  await expect(retired.closeForRestore(restore)).rejects.toThrow(/Reconnect/);
  await expect(retired.drainForLogout()).resolves.toBeUndefined();
  await expect(retired.drainForLogout()).resolves.toBeUndefined();
  await expect(retired.runAsWriter(async () => true)).rejects.toThrow(/Reconnect/);
  await expect(retired.closeForRestore(restore)).rejects.toThrow(/Reconnect/);
  expect(restore).not.toHaveBeenCalled();
  expect(durable.pendingOperation?.kind).toBe('set-primary');
  const reopened = await reopen(local, durable);
  const recovered = await reopened.recoverPrimary(durable, new Map([[key, remote]]), async () => true);
  expect(recovered.pendingOperation).toBeUndefined();
  expect(recovered.primary).toEqual(primary);
  await checkRecords(remote, localKey);
  await checkRecords(local, localKey);
});
