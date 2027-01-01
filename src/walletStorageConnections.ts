import { WalletStorageManager, type StorageProvider, type sdk } from '@bsv/wallet-toolbox-client'
import type { NetworkWalletStorageConfig, WalletStorageTarget } from './walletStorageConfig'
import { canRefreshBackups, walletStorageTargetId } from './walletStorageConfig'
import { findStoreForTarget } from './walletStorageRuntime'
import { changePrimary, recoverPrimary, reconnectLocations } from './walletPrimaryChange'
import { requireActiveLocation } from './walletLocationError'

/** One access queue survives manager replacement and drains requests using old sessions. */
class WalletStorageAccess {
  private tail: Promise<void> = Promise.resolve()
  private closed?: string

  async run<R> (operation: () => Promise<R>): Promise<R> {
    const previous = this.tail
    let release!: () => void
    this.tail = new Promise<void>(resolve => { release = resolve })
    await previous
    try {
      if (this.closed) throw new Error(this.closed)
      return await operation()
    } finally { release() }
  }

  retire (): void { this.closed = reconnectLocations }

  /** Logout fences immediately and only drains. It must not run a restore or
   * reopen an access queue retired by an unfinished primary-location change. */
  async drainForLogout (): Promise<void> {
    this.closed ??= 'This wallet session has ended. Reopen the wallet before continuing.'
    await this.tail
  }

  async close (operation: () => Promise<void>): Promise<void> {
    await this.run(async () => { this.closed = 'Wallet data was restored. Restart the wallet before continuing.'; await operation() })
  }
}

/** Published Toolbox versions identify remotes by constructor name, which bundling/subclassing changes. */
export class WalletBackupStorageManager extends WalletStorageManager {
  constructor (
    private readonly walletIdentityKey: string,
    active?: sdk.WalletStorageProvider,
    backups?: sdk.WalletStorageProvider[],
    private readonly access = new WalletStorageAccess()
  ) {
    super(walletIdentityKey, active, backups)
  }

  createSession (): WalletBackupStorageManager {
    const next = new WalletBackupStorageManager(this.walletIdentityKey, undefined, undefined, this.access)
    next.setServices(this.getServices())
    return next
  }

  // A primary change uses its own manager. In-flight requests drain here,
  // and queued requests may never write through a stale location after cutover.
  async switchSession<T> (change: (retire: () => void) => Promise<T>): Promise<T> {
    return await this.access.run(() => change(() => this.access.retire()))
  }

  async drainForLogout (): Promise<void> {
    await this.access.drainForLogout()
  }

  /** Drain old requests and fence every session before changing the on-disk binding. */
  async closeForRestore (operation: () => Promise<void>): Promise<void> {
    await this.access.close(operation)
  }

  override async runAsReader<R> (reader: (active: sdk.WalletStorageReader) => Promise<R>): Promise<R> {
    return await this.access.run(async () => super.runAsReader(reader))
  }

  override async runAsWriter<R> (writer: (active: sdk.WalletStorageWriter) => Promise<R>): Promise<R> {
    return await this.access.run(async () => super.runAsWriter(writer))
  }

  override async runAsSync<R> (
    sync: (active: sdk.WalletStorageSync) => Promise<R>, activeSync?: sdk.WalletStorageSync
  ): Promise<R> {
    // Toolbox passes an already-held sync provider to nested merge/copy operations.
    if (activeSync) return await super.runAsSync(sync, activeSync)
    return await this.access.run(async () => super.runAsSync(sync))
  }

  override async runAsStorageProvider<R> (sync: (active: StorageProvider) => Promise<R>): Promise<R> {
    return await this.access.run(async () => super.runAsStorageProvider(sync))
  }

  override getStoreEndpointURL (store: { storage: sdk.WalletStorageProvider }): string | undefined {
    const url = (store.storage as { endpointUrl?: unknown }).endpointUrl
    return typeof url === 'string' && url.length > 0 ? url : undefined
  }
}

/** Stage topology changes away from the manager used by wallet/profile requests. */
export class WalletStorageConnections {
  private providers: Map<string, sdk.WalletStorageProvider>
  // A connection set belongs to one profile and network. A new wallet starts fresh.
  private readonly retries = new Map<string, { minutes: number; after: number }>()

  backupDue (target: WalletStorageTarget): boolean {
    const retry = this.retries.get(walletStorageTargetId(target))
    return !retry || Date.now() >= retry.after
  }

  delayBackup (target: WalletStorageTarget): void {
    const id = walletStorageTargetId(target)
    const previous = this.retries.get(id)
    const minutes = previous ? Math.min(60, previous.minutes * 2) : 5
    this.retries.set(id, { minutes, after: Date.now() + minutes * 60_000 })
  }

  constructor (
    readonly identityKey: string,
    public manager: WalletBackupStorageManager,
    primary: WalletStorageTarget,
    provider: sdk.WalletStorageProvider,
    private readonly publish: (manager: WalletBackupStorageManager) => void
  ) {
    this.providers = new Map([[walletStorageTargetId(primary), provider]])
  }

  private async prepare (providers: Map<string, sdk.WalletStorageProvider>): Promise<WalletBackupStorageManager> {
    const next = this.manager.createSession()
    for (const provider of providers.values()) await next.addWalletStorageProvider(provider)
    return next
  }

  private commit (manager: WalletBackupStorageManager, providers: Map<string, sdk.WalletStorageProvider>): void {
    this.manager = manager
    this.providers = providers
    this.publish(manager)
  }

  async attach (
    target: WalletStorageTarget,
    provider: sdk.WalletStorageProvider,
    config: NetworkWalletStorageConfig,
    progress?: (message: string) => void,
    synchronize = false
  ): Promise<void> {
    const providers = new Map(this.providers)
    providers.set(walletStorageTargetId(target), provider)
    if (synchronize) await this.copyToBackup(provider, config, progress)
    // Committing a new copy must not depend on an unrelated backup answering.
    // Retain every registered location for the next independent sync pass.
    const primaryId = walletStorageTargetId(config.primary)
    const required = new Map([...providers].filter(([id]) => id === primaryId || id === walletStorageTargetId(target)))
    const next = await this.prepare(synchronize ? required : providers)
    const primary = findStoreForTarget(next.getStores(), config.primary)
    if (!next.isActiveEnabled || !primary?.isActive || !primary.isEnabled) {
      throw new Error('This backup has a conflicting main location. Sync again to reconcile it safely.')
    }
    // No partially attached provider or mutated conflict cache becomes live.
    this.commit(next, providers)
    if (synchronize) this.retries.delete(walletStorageTargetId(target))
  }

  /** A new manager re-reads persisted authorizations and owns a new request queue. */
  private async freshManager (providers: Map<string, sdk.WalletStorageProvider>): Promise<WalletBackupStorageManager> {
    const next = new WalletBackupStorageManager(this.identityKey)
    next.setServices(this.manager.getServices())
    for (const provider of providers.values()) await next.addWalletStorageProvider(provider)
    return next
  }

  async changePrimary (
    config: NetworkWalletStorageConfig, target: WalletStorageTarget, id: string,
    save: (value: NetworkWalletStorageConfig) => NetworkWalletStorageConfig,
    report: (message: string) => void
  ): Promise<NetworkWalletStorageConfig> {
    return await this.manager.switchSession(async retire => {
      const providers = new Map<string, sdk.WalletStorageProvider>()
      for (const location of [config.primary, ...config.backups]) {
        const key = walletStorageTargetId(location)
        const provider = this.providers.get(key)
        if (!provider || !findStoreForTarget(this.manager.getStores(), location)) throw new Error(reconnectLocations)
        providers.set(key, provider)
      }
      const manager = await this.freshManager(providers)
      const changed = await changePrimary({ config, identity: this.identityKey, providers, manager }, target, id, pending => {
        const journal = save(pending)
        retire()
        return journal
      }, report)
      const verified = await this.freshManager(providers)
      requireActiveLocation(verified.getStores(), verified.isActiveEnabled, changed)
      const final = save(changed)
      this.commit(verified, providers)
      return final
    })
  }

  /** Only during startup, before publishing any wallet or accepting writes. */
  async recoverPrimary (
    config: NetworkWalletStorageConfig, backups: Map<string, sdk.WalletStorageProvider>,
    confirmLegacy: () => Promise<boolean>
  ): Promise<NetworkWalletStorageConfig> {
    const providers = new Map([...this.providers, ...backups])
    const recovered = await recoverPrimary({
      config, identity: this.identityKey, providers, manager: this.manager
    }, confirmLegacy)
    const verified = await this.freshManager(providers)
    requireActiveLocation(verified.getStores(), verified.isActiveEnabled, recovered)
    this.commit(verified, providers)
    return recovered
  }

  private async primaryOnly (config: NetworkWalletStorageConfig): Promise<WalletBackupStorageManager> {
    const id = walletStorageTargetId(config.primary)
    const provider = this.providers.get(id)
    if (!provider) throw new Error('Reconnect to your main wallet location before continuing.')
    const next = await this.prepare(new Map([[id, provider]]))
    const primary = findStoreForTarget(next.getStores(), config.primary)
    if (!next.isActiveEnabled || !primary?.isActive || !primary.isEnabled) {
      throw new Error('Your main wallet location needs recovery. Its saved data has not been changed.')
    }
    return next
  }

  private async copyToBackup (
    provider: sdk.WalletStorageProvider,
    config: NetworkWalletStorageConfig,
    progress?: (message: string) => void
  ): Promise<void> {
    const primary = await this.primaryOnly(config)
    const settings = await provider.makeAvailable()
    const primaryKey = primary.getActiveStore()
    if (settings.storageIdentityKey === primaryKey) {
      throw new Error('This location is already your main wallet storage.')
    }
    const { user } = await provider.findOrInsertUser(this.identityKey)
    if (user.identityKey !== this.identityKey || !user.userId || !user.activeStorage) {
      throw new Error('Could not verify the wallet at this backup location.')
    }
    const expected = user.activeStorage
    const auth = { identityKey: this.identityKey, userId: user.userId, isActive: false }
    // Share the live manager's lock with ordinary wallet writes during each copy.
    // Staging must not bypass Toolbox's serialization of writes and sync merges.
    await this.manager.runAsSync(async active => {
      if (expected !== primaryKey) {
        progress?.('Preserving existing data from this backup before connecting it…')
        // syncFromReader preserves the chosen primary's activeStorage on every page.
        // setActive's conflict merge does not do so in older published Toolbox clients.
        await primary.syncFromReader(this.identityKey, provider, active)
        // Change only the destination, and only after its unique data has been merged.
        // A lost acknowledgement is recovered by re-reading its user/checkpoint on resume.
        if ((await provider.compareAndSetActive?.(auth, expected, primaryKey)) !== true) {
          throw new Error('The backup location changed. Reconnect both locations and check the saved copies.')
        }
      }
      await primary.syncToWriter(auth, provider, active, undefined, message => {
        progress?.(message)
        return message
      })
    })
  }

  /** Refresh a file-export source without enrolling it in automatic backups. */
  async copyForExport (provider: sdk.WalletStorageProvider, config: NetworkWalletStorageConfig, progress?: (message: string) => void): Promise<void> {
    await this.copyToBackup(provider, config, progress)
  }

  async sync (
    config: NetworkWalletStorageConfig,
    progress?: (message: string) => void,
    options: {
      automatic?: boolean
      reconnect?: (target: WalletStorageTarget) => Promise<sdk.WalletStorageProvider>
      checkCancelled?: () => void
    } = {}
  ) {
    if (!canRefreshBackups(config)) throw new Error('Finish the interrupted storage change before syncing.')
    const synced: WalletStorageTarget[] = []
    const errors = new Map<string, Error>()
    const deferred = options.automatic ? config.backups.filter(target => !this.backupDue(target)) : []
    const due = config.backups.filter(target => !deferred.includes(target))
    if (!due.length) return { synced, errors, deferred, phase: undefined }
    options.checkCancelled?.()
    let next: WalletBackupStorageManager
    try {
      next = await this.primaryOnly(config)
    } catch (error) {
      if (error instanceof Error && error.name === 'WalletStorageOperationCancelledError') throw error
      for (const target of due) {
        this.delayBackup(target)
        errors.set(walletStorageTargetId(target), error instanceof Error ? error : new Error(String(error)))
      }
      return { synced, errors, deferred, phase: 'primary' }
    }
    const providers = new Map(this.providers)
    let phase: string | undefined
    for (const target of due) {
      options.checkCancelled?.()
      let step = 'connect'
      const id = walletStorageTargetId(target)
      try {
        // Reopen a missing or previously failed location exactly once. Never fall
        // through to the stale client after a failed reconnect.
        let provider = providers.get(id)
        if (options.reconnect && (!provider || this.retries.has(id))) provider = await options.reconnect(target)
        if (!provider) throw new Error('Reconnect this backup location and try again.')
        options.checkCancelled?.()
        step = 'copy'
        await this.copyToBackup(provider, config, progress)
        providers.set(id, provider)
        synced.push(target)
      } catch (error) {
        if (error instanceof Error && error.name === 'WalletStorageOperationCancelledError') throw error
        phase ??= step
        errors.set(id, error instanceof Error ? error : new Error(String(error)))
      }
    }
    // Register each copy once in a private session. A rejected registration may
    // have partially modified that manager. Only then rebuild it, replaying
    // successful registrations without copying pages again.
    for (let index = 0; index < synced.length;) {
      options.checkCancelled?.()
      const target = synced[index]
      const id = walletStorageTargetId(target)
      try {
        await next.addWalletStorageProvider(providers.get(id)!)
        await next.getAuth(true)
        const stores = next.getStores()
        requireActiveLocation(stores, next.isActiveEnabled, config)
        if (!findStoreForTarget(stores, target)?.isBackup) throw new Error('Could not verify this backup location.')
        index++
      } catch (error) {
        if (error instanceof Error && error.name === 'WalletStorageOperationCancelledError') throw error
        phase ??= 'verify'
        errors.set(id, error instanceof Error ? error : new Error(String(error)))
        synced.splice(index, 1)
        next = await this.primaryOnly(config)
        index = 0
      }
    }
    options.checkCancelled?.()
    this.commit(next, providers)
    for (const target of due) {
      const id = walletStorageTargetId(target)
      if (errors.has(id)) this.delayBackup(target)
      else this.retries.delete(id)
    }
    return { synced, errors, deferred, phase }
  }

  /** Prepare a healthy main-only manager without contacting the failed target or deleting data. */
  async preparePrimary (config: NetworkWalletStorageConfig): Promise<() => void> {
    const id = walletStorageTargetId(config.primary)
    const provider = this.providers.get(id)
    if (!provider) throw new Error('Reconnect to your main wallet location before cancelling setup.')
    const providers = new Map([[id, provider]])
    const next = await this.primaryOnly(config)
    return () => this.commit(next, providers)
  }
}

/** Distinguish newly failed attempts from copies still waiting for an automatic retry. */
export class IncompleteBackupSync extends Error {
  constructor (readonly result: Awaited<ReturnType<WalletStorageConnections['sync']>>) {
    const saved = result.synced.length, total = saved + result.errors.size + result.deferred.length
    super(result.phase === 'primary' ? 'Could not check the main wallet location.'
      : saved ? `Updated ${saved} of ${total} backup copies.`
      : 'No backup updates were verified.')
    this.name = 'IncompleteBackupSync'
  }
}
