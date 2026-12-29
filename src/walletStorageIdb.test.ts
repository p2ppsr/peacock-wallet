import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deleteDB, openDB } from 'idb';
import { StorageIdb } from '@bsv/wallet-toolbox-client';
import { WalletStorageIdb, WALLET_DATABASE_COMPATIBILITY_ERROR } from './walletStorageIdb';
import { captureArchive, openArchiveStorage } from './walletPortabilityStore';
import { restoreIdbArchive } from './walletPortabilityIdb';
import { portabilityFixture } from './walletPortabilityFixture';

const options = {
  commissionSatoshis: 0,
  chain: 'test' as const,
  feeModel: { model: 'sat/kb' as const, value: 1 },
};
const databases: string[] = [];
const stores: StorageIdb[] = [];
const storageKey = 'a'.repeat(64);
function provider<T extends StorageIdb>(
  Constructor: new (configuration: typeof options) => T,
  name?: string
): T {
  const store = new Constructor(options);
  store.dbName = name ?? `synthetic-compatibility-${crypto.randomUUID()}`;
  if (!databases.includes(store.dbName)) databases.push(store.dbName);
  stores.push(store);
  return store;
}
afterEach(async () => {
  for (const store of stores.splice(0)) await store.destroy();
  for (const name of databases.splice(0)) await deleteDB(name);
});

// Build a legacy release-v6 fixture independently from the compatibility guard.
async function downgradeFixtureToV6(name: string): Promise<void> {
  const db = await openDB(name);
  const names = [...db.objectStoreNames];
  const tx = db.transaction(names, 'readonly');
  const schemas = await Promise.all(names.map(async name => {
    const store = tx.objectStore(name);
    return { name, keyPath: store.keyPath, autoIncrement: store.autoIncrement,
      indexes: [...store.indexNames].filter(index => !(name === 'proven_txs' && index === 'height')).map(index => {
        const value = store.index(index);
        return { name: index, keyPath: value.keyPath, unique: value.unique, multiEntry: value.multiEntry };
      }), rows: await store.getAll() };
  }));
  await tx.done;
  db.close();
  await deleteDB(name);
  const legacy = await openDB(name, 6, { upgrade(db) {
    for (const schema of schemas) {
      const store = db.createObjectStore(schema.name, { keyPath: schema.keyPath, autoIncrement: schema.autoIncrement });
      for (const index of schema.indexes) store.createIndex(index.name, index.keyPath, { unique: index.unique, multiEntry: index.multiEntry });
      for (const row of schema.rows) void store.put(row);
    }
  } });
  legacy.close();
}

// Reproduce the additive migration in the preserved PR42 candidate, separately
// from the implementation's schema validator so omission tests are meaningful.
async function upgradePr42(name: string, omitIndex = false): Promise<void> {
  const db = await openDB(name, 7, {
    upgrade(_db, _old, _new, tx) {
      tx.objectStore('transactions').createIndex('provenTxId_userId', ['provenTxId', 'userId']);
      tx.objectStore('proven_tx_reqs').createIndex('provenTxReqId_txid', ['provenTxReqId', 'txid']);
      for (const name of [
        'proven_txs',
        'proven_tx_reqs',
        'transactions',
        'outputs',
        'output_baskets',
        'output_tags',
        'tx_labels',
        'output_tags_map',
        'tx_labels_map',
        'certificates',
        'certificate_fields',
        'commissions',
      ]) {
        if (omitIndex && name === 'outputs') continue;
        tx.objectStore(name).createIndex('updated_at', 'updated_at');
      }
    },
  });
  db.close();
}
async function existingPr42(omitIndex = false) {
  const original = provider(StorageIdb);
  await original.migrate('Synthetic original backup', storageKey);
  const document = portabilityFixture();
  // PR42 already applied this normal Toolbox policy migration when it opened.
  document.tables.outputBaskets[0].minimumDesiredUTXOValue = 5000;
  await restoreIdbArchive(original, document);
  await original.destroy();
  await downgradeFixtureToV6(original.dbName);
  await upgradePr42(original.dbName, omitIndex);
  return { name: original.dbName, document };
}
async function rows(name: string) {
  const db = await openDB(name);
  try {
    const names = [...db.objectStoreNames];
    const tx = db.transaction(names, 'readonly');
    const values = await Promise.all(
      names.map(async (table) => [table, await tx.objectStore(table).getAll()])
    );
    await tx.done;
    return { version: db.version, values };
  } finally {
    db.close();
  }
}

describe('PR42 device database compatibility', () => {
  it('uses the published version-7 schema for new and existing databases', async () => {
    const first = provider(WalletStorageIdb);
    expect(await first.migrate('Synthetic backup', storageKey)).toBe('7');
    const before = await rows(first.dbName);
    await first.destroy();
    const reopened = provider(WalletStorageIdb, first.dbName);
    expect(await reopened.migrate('Ignored replacement', 'b'.repeat(64))).toBe('7');
    expect(await rows(first.dbName)).toEqual(before);
  });

  it('upgrades a genuine version-6 database while preserving wallet rows and settings', async () => {
    const original = provider(StorageIdb);
    await original.migrate('Synthetic original backup', storageKey);
    await original.destroy();
    await downgradeFixtureToV6(original.dbName);
    const before = await rows(original.dbName);
    expect(before.version).toBe(6);
    const fixed = provider(WalletStorageIdb, original.dbName);
    expect(await fixed.migrate('Ignored replacement', 'b'.repeat(64))).toBe('7');
    const after = await rows(original.dbName);
    expect(after.values).toEqual(before.values);
  });

  it('adds the required proof-height index to PR42 once, preserving all records and settings', async () => {
    const { name, document } = await existingPr42();
    const before = await rows(name);
    const fixed = provider(WalletStorageIdb, name);
    expect(await fixed.migrate('Ignored replacement', 'b'.repeat(64))).toBe('8');
    const settings = await fixed.makeAvailable();
    expect(settings.storageIdentityKey).toBe(storageKey);
    const users = await fixed.findUsers({
      partial: { identityKey: String(document.user.identityKey) },
    });
    expect(users).toHaveLength(1);
    expect(await rows(name)).toEqual({ ...before, version: 8 });
    const db = await fixed.verifyDB();
    const height = db.transaction('proven_txs').store.index('height');
    expect(height.keyPath).toBe('height');
    expect(height.unique).toBe(false);
    await fixed.destroy();
    const reopened = provider(WalletStorageIdb, name);
    expect(await reopened.migrate('Synthetic', storageKey)).toBe('8');
    expect(await rows(name)).toEqual({ ...before, version: 8 });
  });

  it('does not upgrade a legacy database from another network', async () => {
    const { name } = await existingPr42();
    const before = await rows(name);
    const other = new WalletStorageIdb({ ...options, chain: 'main' });
    other.dbName = name;
    stores.push(other);
    await expect(other.migrate('Synthetic', storageKey)).rejects.toThrow(WALLET_DATABASE_COMPATIBILITY_ERROR);
    expect(await rows(name)).toEqual(before);
  });

  it('permits a read-only archive snapshot of the known version-7 schema without changing records', async () => {
    const { name, document } = await existingPr42();
    const before = await rows(name);
    const captured = await captureArchive({
      databaseName: name,
      identityKey: String(document.user.identityKey),
      chain: 'test',
      copiedFrom: 'synthetic-test',
    });
    expect(captured.user.identityKey).toBe(document.user.identityKey);
    expect(captured.tables).toEqual(document.tables);
    expect(await rows(name)).toEqual(before);
  });

  it('rejects an incomplete version-7 schema and keeps it untouched, including through export', async () => {
    const { name } = await existingPr42(true);
    const before = await rows(name);
    const fixed = provider(WalletStorageIdb, name);
    await expect(fixed.migrate('Synthetic', storageKey)).rejects.toThrow(
      WALLET_DATABASE_COMPATIBILITY_ERROR
    );
    await expect(openArchiveStorage(name, 'test')).rejects.toMatchObject({ code: 'unsupported' });
    expect(await rows(name)).toEqual(before);
    // A blocked deletion would expose a leaked connection on the rejection path.
    await deleteDB(name);
  });

  it('rejects unknown newer versions without changing their contents or version', async () => {
    const { name } = await existingPr42();
    const newer = await openDB(name, 8);
    newer.close();
    const before = await rows(name);
    const fixed = provider(WalletStorageIdb, name);
    await expect(fixed.migrate('Synthetic', storageKey)).rejects.toThrow(
      WALLET_DATABASE_COMPATIBILITY_ERROR
    );
    await expect(openArchiveStorage(name, 'test')).rejects.toMatchObject({ code: 'unsupported' });
    expect(await rows(name)).toEqual(before);
  });

  it('does not reinterpret unrelated initialization failures as schema compatibility', async () => {
    const fixed = provider(WalletStorageIdb);
    const error = new DOMException('Synthetic quota failure', 'QuotaExceededError');
    const initialize = vi.spyOn(StorageIdb.prototype, 'initDB').mockRejectedValueOnce(error);
    try {
      await expect(fixed.migrate('Synthetic', storageKey)).rejects.toBe(error);
      expect((await indexedDB.databases()).some((db) => db.name === fixed.dbName)).toBe(false);
    } finally {
      initialize.mockRestore();
    }
  });

  it('does not create an empty replacement if the database disappears before the compatibility open', async () => {
    const fixed = provider(WalletStorageIdb);
    const initialize = vi
      .spyOn(StorageIdb.prototype, 'initDB')
      .mockRejectedValueOnce(new DOMException('Synthetic concurrent removal', 'VersionError'));
    try {
      await expect(fixed.migrate('Synthetic', storageKey)).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect((await indexedDB.databases()).some((db) => db.name === fixed.dbName)).toBe(false);
    } finally {
      initialize.mockRestore();
    }
  });
});
