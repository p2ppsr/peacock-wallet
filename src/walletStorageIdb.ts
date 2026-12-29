import { StorageIdb } from '@bsv/wallet-toolbox-client';
import { openDB, type IDBPDatabase, type IDBPTransaction } from 'idb';

type WalletDatabase = Awaited<ReturnType<StorageIdb['initDB']>>;
type WalletSchema = WalletDatabase extends IDBPDatabase<infer T> ? T : never;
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

function matchesKnownSchema(
  db: WalletDatabase,
  layout: 'release' | 'legacy' | 'indexed',
  upgrade?: IDBPTransaction<WalletSchema, string[], 'versionchange'>
): boolean {
  const names = Object.keys(pr42Stores);
  if (
    db.objectStoreNames.length !== names.length ||
    names.some((name) => !db.objectStoreNames.contains(name))
  )
    return false;
  const transaction = upgrade ?? db.transaction(names, 'readonly');
  return names.every((name) => {
    const store = transaction.objectStore(name);
    const [keyPath, autoIncrement, baseIndexes] = pr42Stores[name];
    const indexes = { ...baseIndexes };
    if (name === 'proven_txs' && layout !== 'legacy') indexes.height = ['height'];
    if (layout === 'release') {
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
  if (
    db.version === 6 ||
    (db.version === 7 && (matchesKnownSchema(db, 'legacy') || matchesKnownSchema(db, 'release'))) ||
    (db.version === 8 && matchesKnownSchema(db, 'indexed'))
  )
    return;
  throw new Error(WALLET_DATABASE_COMPATIBILITY_ERROR);
}

const isVersionError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'name' in error && error.name === 'VersionError';

export class WalletStorageIdb extends StorageIdb {
  override async initDB(
    storageName?: string,
    storageIdentityKey?: string
  ): Promise<WalletDatabase> {
    let db: WalletDatabase;
    try {
      db = await super.initDB(storageName, storageIdentityKey);
    } catch (error) {
      if (!isVersionError(error)) throw error;
      // Reopen already-indexed PR42 backups only. Never create a missing DB.
      db = await openDB(this.dbName, undefined, {
        upgrade(_db, _oldVersion, _newVersion, transaction) {
          void transaction.done.catch(() => {});
          transaction.abort();
        },
      });
      if (db.version !== 8 || !matchesKnownSchema(db, 'indexed')) {
        db.close();
        throw new Error(WALLET_DATABASE_COMPATIBILITY_ERROR);
      }
      return db;
    }

    if (db.version === 7 && matchesKnownSchema(db, 'release')) return db;
    const legacy = db.version === 7 && matchesKnownSchema(db, 'legacy');
    db.close();
    if (!legacy) throw new Error(WALLET_DATABASE_COMPATIBILITY_ERROR);

    // Toolbox 3 requires the proof-height index. Add it in place on the exact
    // older PR42 layout only. Recheck inside the atomic upgrade to guard
    // against another context replacing the database between opens.
    const chain = this.chain;
    let incompatible = false;
    const indexed: WalletDatabase = await openDB<WalletSchema>(this.dbName, 8, {
      async upgrade(database, previous, _next, transaction) {
        void transaction.done.catch(() => {});
        try {
          if (previous === 7 && matchesKnownSchema(database, 'legacy', transaction)) {
            const settings = await transaction.objectStore('settings').getAll(undefined, 2);
            const [row] = settings;
            if (
              settings.length === 1 &&
              row?.chain === chain &&
              row.dbtype === 'IndexedDB' &&
              row.storageIdentityKey &&
              row.storageName
            ) {
              transaction.objectStore('proven_txs').createIndex('height', 'height');
              return;
            }
          }
          incompatible = true;
        } catch {
          // A failed upgrade must leave the original version and data intact.
        }
        transaction.abort();
      },
    }).catch((error) => {
      if (incompatible || isVersionError(error))
        throw new Error(WALLET_DATABASE_COMPATIBILITY_ERROR);
      throw error;
    });
    if (matchesKnownSchema(indexed, 'indexed')) return indexed;
    indexed.close();
    throw new Error(WALLET_DATABASE_COMPATIBILITY_ERROR);
  }
}
