import { WalletStorageManager, type sdk } from '@bsv/wallet-toolbox-client';
import {
  beginWalletStorageOperation,
  clearPendingWalletStorageOperation,
  makePrimaryTarget,
  walletStorageTargetId,
  type NetworkWalletStorageConfig,
  type WalletStorageTarget,
} from './walletStorageConfig';

type Provider = sdk.WalletStorageProvider;
type Participant = {
  provider: Provider;
  key: string;
  userId: number;
  selected: string;
};

export const reconnectLocations =
  'Reconnect both wallet locations and reopen Peacock to check the change. Keep your saved copies.';
const mismatch =
  'The wallet locations disagree. Keep both copies and contact support before moving your wallet.';

/** Read provider state, independently of Toolbox's cached user/authorization. */
async function inspect(
  identity: string,
  provider: Provider,
  expected?: string
): Promise<Participant> {
  const key = provider.getSettings().storageIdentityKey;
  if (!key || (expected && expected !== key)) throw new Error(mismatch);
  const { user, isNew } = await provider.findOrInsertUser(identity);
  if (isNew || user.identityKey !== identity || !user.userId || !user.activeStorage)
    throw new Error(mismatch);
  return { provider, key, userId: user.userId, selected: user.activeStorage };
}

async function verify(identity: string, stores: Participant[], selection: string): Promise<void> {
  for (const store of stores) {
    const observed = await inspect(identity, store.provider, store.key);
    if (observed.userId !== store.userId || observed.selected !== selection)
      throw new Error(mismatch);
  }
}

type Change = {
  identity: string;
  config: NetworkWalletStorageConfig;
  providers: Map<string, Provider>;
  manager: Selection;
};

type Selection = {
  setActive(key: string, progress?: (message: string) => string): Promise<string>;
  getActiveStore(): string;
  isActiveEnabled: boolean;
};

async function participants(
  { config, providers, identity }: Change,
  keys?: string[]
): Promise<Participant[]> {
  const locations = [config.primary, ...config.backups];
  if (
    keys !== undefined &&
    (!Array.isArray(keys) ||
      keys.length !== locations.length ||
      keys.some((k) => typeof k !== 'string' || !k))
  )
    throw new Error(mismatch);
  const result: Participant[] = [];
  for (const [index, target] of locations.entries()) {
    const provider = providers.get(walletStorageTargetId(target));
    if (!provider) throw new Error(reconnectLocations);
    const entry = await inspect(identity, provider, keys?.[index]);
    if (
      result.some((other) => other.key === entry.key) ||
      (target.kind === 'local' && entry.key !== config.localStorageIdentityKey) ||
      (result.length && result[0].provider.getSettings().chain !== provider.getSettings().chain)
    )
      throw new Error(mismatch);
    result.push(entry);
  }
  return result;
}

function targetIndex(config: NetworkWalletStorageConfig, target: WalletStorageTarget): number {
  const index = config.backups.findIndex(
    (backup) => walletStorageTargetId(backup) === walletStorageTargetId(target)
  );
  if (index < 0) throw new Error(mismatch);
  return index + 1;
}

async function requireLegacy(identity: string, store: Participant): Promise<void> {
  const auth = { identityKey: identity, userId: store.userId };
  const control = await (
    store.provider as Provider & {
      getPrimaryHandoffControl?(): Promise<
        { status(auth: sdk.AuthId): Promise<unknown> } | undefined
      >;
    }
  ).getPrimaryHandoffControl?.();
  if (control && (await control.status(auth)) !== undefined) throw new Error(mismatch);
}

// Copy through a destination-only manager. Its pull path preserves the
// destination's selected location until every page has been acknowledged.
async function resumeCopy(identity: string, source: Participant, destination: Participant) {
  const target = new WalletStorageManager(identity);
  await target.addWalletStorageProvider(destination.provider);
  await verify(identity, [destination], destination.selected);
  await target.syncFromReader(identity, source.provider, destination.provider);
  await verify(identity, [source], source.selected);
}

/** The legacy timestamp merge can leave a newer remote user pointing back
 * at the old store. Never bypass an enrolled provider's handoff protocol. */
async function finishLegacyCopy(
  identity: string,
  store: Participant,
  oldKey: string,
  newKey: string
): Promise<void> {
  const observed = await inspect(identity, store.provider, store.key);
  if (observed.userId !== store.userId) throw new Error(mismatch);
  if (observed.selected === newKey) return;
  if (observed.selected !== oldKey) throw new Error(mismatch);
  await requireLegacy(identity, store);
  const auth = { identityKey: identity, userId: store.userId };
  if ((await store.provider.compareAndSetActive?.(auth, oldKey, newKey)) !== true)
    throw new Error(mismatch);
}

export async function changePrimary(
  input: Change,
  target: WalletStorageTarget,
  id: string,
  save: (value: NetworkWalletStorageConfig) => NetworkWalletStorageConfig,
  report: (message: string) => void
): Promise<NetworkWalletStorageConfig> {
  const { config, manager, identity } = input;
  const index = targetIndex(config, target);
  const stores = await participants(input);
  const oldKey = stores[0].key;
  const newKey = stores[index].key;
  if (
    !manager.isActiveEnabled ||
    manager.getActiveStore() !== oldKey ||
    stores.some((s) => s.selected !== oldKey)
  ) {
    throw new Error(mismatch);
  }
  const pending = beginWalletStorageOperation(config, 'set-primary', target, id);
  pending.pendingOperation!.providerKeys = stores.map((s) => s.key);
  const journal = save(pending);
  await manager.setActive(newKey, (message) => {
    report(message);
    return message;
  });
  report('Checking the saved wallet locations…');
  // Toolbox completes its own handoff. Conditional repair is for interrupted recovery only.
  await verify(identity, stores, newKey);
  const next = makePrimaryTarget(journal, target);
  // Selection verifies the writer, not a fresh copy at every other location.
  return clearPendingWalletStorageOperation(next);
}

/** An interrupted switch must include the original target. No ordinary login
 * may promote a backup. A legacy two-way cycle needs explicit consent. */
export async function recoverPrimary(
  input: Change,
  confirmLegacy: () => Promise<boolean>
): Promise<NetworkWalletStorageConfig> {
  const { config, identity } = input;
  const pending = config.pendingOperation;
  if (pending && pending.kind !== 'set-primary') throw new Error(mismatch);
  const stores = await participants(input, pending?.providerKeys);
  const [first, second] = stores;
  for (const store of stores) await requireLegacy(identity, store);
  if (!pending) {
    // A previous client reported success and saved the new primary before
    // verifying the server. Only accept an exact cross-reference to a known
    // device copy, never a valid backup or an unknown third writer.
    if (
      stores.length !== 2 ||
      config.primary.kind !== 'remote' ||
      config.backups[0].kind !== 'local' ||
      first.selected !== second.key ||
      second.selected !== first.key ||
      !config.lastSuccessfulSyncAt.local ||
      !(await confirmLegacy())
    )
      throw new Error(mismatch);
    await verify(identity, [second], first.key);
    await verify(identity, [first], second.key);
    await resumeCopy(identity, second, first);
    await finishLegacyCopy(identity, first, second.key, first.key);
    await verify(identity, stores, first.key);
    return config;
  }

  const next = stores[targetIndex(config, pending.target)];
  if (stores.every((s) => s.selected === first.key))
    return clearPendingWalletStorageOperation(config);
  if (
    first.selected !== next.key ||
    stores.some((s) => s.selected !== first.key && s.selected !== next.key)
  ) {
    throw new Error(mismatch);
  }
  // Old provider has retired. Finish its interrupted pages before enabling
  // the chosen writer. Never infer a completed copy from a cached selection.
  for (const store of stores.slice(1)) {
    await resumeCopy(identity, first, store);
    await finishLegacyCopy(identity, store, first.key, next.key);
  }
  await verify(identity, stores, next.key);
  return clearPendingWalletStorageOperation(makePrimaryTarget(config, pending.target));
}
