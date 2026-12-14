import { StorageIdb } from '@bsv/wallet-toolbox-client';
import { openDB } from 'idb';

type WalletDatabase = Awaited<ReturnType<StorageIdb['initDB']>>;
type KeyPath = string | string[];
type StoreSchema = [
  keyPath: KeyPath,
  autoIncrement: boolean,
  indexes: Record<string, [KeyPath, boolean?]>,
];

export const WALLET_DATABASE_COMPATIBILITY_ERROR =
  'This device backup uses a database schema this build cannot safely open. Update Peacock to a compatible version. Your saved data has not been changed.';

// Toolbox 2.15.1 uses version 7 with a proof-height index. Toolbox 2.14 used version 6. The PR42 binary-sync candidate used version 7
// with the same records/stores and additional, non-unique sync indexes. Accept
// only that known additive schema; never silently accept an unknown newer one.
const pr42Stores: Record<string, StoreSchema> = {
  users: ['userId', true, { identityKey: ['identityKey', true] }],
  settings: ['storageIdentityKey', false, {}],
  proven_txs: ['provenTxId', true, { txid: ['txid', true] }],
  proven_tx_reqs: [
    'provenTxReqId',
    true,
    {
      batch: ['batch'],
      provenTxId: ['provenTxId'],
      status: ['status'],
      txid: ['txid', true],
      provenTxReqId_txid: [['provenTxReqId', 'txid']],
    },
  ],
  transactions: [
    'transactionId',
    true,
    {
      userId: ['userId'],
      reference: ['reference', true],
      status: ['status'],
      provenTxId: ['provenTxId'],
      status_userId: [['status', 'userId']],
      txid_userId: [['txid', 'userId']],
      provenTxId_userId: [['provenTxId', 'userId']],
      noSendExpiryState: ['noSendExpiryState'],
      noSendExpiryReclaimTxid: ['noSendExpiryReclaimTxid'],
    },
  ],
  outputs: [
    'outputId',
    true,
    {
      userId: ['userId'],
      transactionId: ['transactionId'],
      basketId: ['basketId'],
      spentBy: ['spentBy'],
      transactionId_vout_userId: [['transactionId', 'vout', 'userId'], true],
      txid_vout_userId: [['txid', 'vout', 'userId'], true],
      userId_basketId: [['userId', 'basketId']],
    },
  ],
  output_baskets: [
    'basketId',
    true,
    { userId: ['userId'], name_userId: [['name', 'userId'], true] },
  ],
  output_tags: ['outputTagId', true, { userId: ['userId'], tag_userId: [['tag', 'userId'], true] }],
  tx_labels: ['txLabelId', true, { userId: ['userId'], label_userId: [['label', 'userId'], true] }],
  output_tags_map: [
    ['outputTagId', 'outputId'],
    false,
    { outputTagId: ['outputTagId'], outputId: ['outputId'] },
  ],
  tx_labels_map: [
    ['txLabelId', 'transactionId'],
    false,
    { txLabelId: ['txLabelId'], transactionId: ['transactionId'] },
  ],
  certificates: [
    'certificateId',
    true,
    {
      userId: ['userId'],
      userId_type_certifier_serialNumber: [['userId', 'type', 'certifier', 'serialNumber'], true],
    },
  ],
  certificate_fields: [
    ['certificateId', 'fieldName'],
    false,
    { certificateId: ['certificateId'], userId: ['userId'] },
  ],
  commissions: [
    'commissionId',
    true,
    { userId: ['userId'], transactionId: ['transactionId', true] },
  ],
  sync_states: [
    'syncStateId',
    true,
    { userId: ['userId'], refNum: ['refNum', true], status: ['status'] },
  ],
  monitor_events: ['id', true, {}],
  action_batches: [
    'actionBatchId',
    true,
    {
      userId: ['userId'],
      userId_batchId: [['userId', 'batchId'], true],
      expiresAt: ['expiresAt'],
    },
  ],
  action_batch_outputs: ['outputId', false, { actionBatchId: ['actionBatchId'] }],
  action_batch_blobs: [['actionBatchId', 'digest'], false, { actionBatchId: ['actionBatchId'] }],
};
const syncStores = new Set([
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
]);

function matchesKnownSchema(db: WalletDatabase, release: boolean): boolean {
  const names = Object.keys(pr42Stores);
  if (
    db.objectStoreNames.length !== names.length ||
    names.some((name) => !db.objectStoreNames.contains(name))
  )
    return false;
  const transaction = db.transaction(names, 'readonly');
  return names.every((name) => {
    const store = transaction.objectStore(name);
    const [keyPath, autoIncrement, baseIndexes] = pr42Stores[name];
    const indexes = { ...baseIndexes };
    if (release) {
      if (name === 'proven_txs') indexes.height = ['height'];
      if (name === 'proven_tx_reqs') delete indexes.provenTxReqId_txid;
      if (name === 'transactions') delete indexes.provenTxId_userId;
    } else if (syncStores.has(name)) indexes.updated_at = ['updated_at'];
    return (
      JSON.stringify(store.keyPath) === JSON.stringify(keyPath) &&
      store.autoIncrement === autoIncrement &&
      store.indexNames.length === Object.keys(indexes).length &&
      Object.entries(indexes).every(([indexName, [path, unique = false]]) => {
        if (!store.indexNames.contains(indexName)) return false;
        const index = store.index(indexName);
        return (
          JSON.stringify(index.keyPath) === JSON.stringify(path) &&
          index.unique === unique &&
          !index.multiEntry
        );
      })
    );
  });
}

/** Shared by writable backups and read-only archive exports. Does not migrate. */
export function assertWalletDatabaseSchema(db: WalletDatabase): void {
  if (db.version === 6 || (db.version === 7 && (matchesKnownSchema(db, false) || matchesKnownSchema(db, true)))) return;
  throw new Error(WALLET_DATABASE_COMPATIBILITY_ERROR);
}

const isVersionError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'name' in error && error.name === 'VersionError';

export class WalletStorageIdb extends StorageIdb {
  override async initDB(
    storageName?: string,
    storageIdentityKey?: string
  ): Promise<WalletDatabase> {
    try {
      const db = await super.initDB(storageName, storageIdentityKey);
      try { assertWalletDatabaseSchema(db); return db; } catch (error) { db.close(); throw error; }
    } catch (error) {
      if (!isVersionError(error)) throw error;
    }

    // Only reached after Toolbox refused a newer database. Abort any upgrade
    // (e.g. if another context replaced it meanwhile); do not create a blank DB.
    let db: WalletDatabase;
    try {
      db = await openDB(this.dbName, 7, {
        upgrade(_db, _oldVersion, _newVersion, transaction) {
          // openDB rejects the request; also consume the aborted transaction promise.
          void transaction.done.catch(() => {});
          transaction.abort();
        },
      });
    } catch (error) {
      if (isVersionError(error)) throw new Error(WALLET_DATABASE_COMPATIBILITY_ERROR);
      throw error;
    }
    try {
      assertWalletDatabaseSchema(db);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }
}
