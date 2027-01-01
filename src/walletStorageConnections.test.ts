import { describe, expect, it, vi } from 'vitest'
import { type sdk } from '@bsv/wallet-toolbox-client'
import { WalletBackupStorageManager, WalletStorageConnections } from './walletStorageConnections'
import { clearPendingWalletStorageOperation, type NetworkWalletStorageConfig } from './walletStorageConfig'

const primaryTarget = { kind: 'remote', url: 'https://primary.example.com' } as const
const backupTarget = { kind: 'remote', url: 'https://backup.example.com' } as const
const config: NetworkWalletStorageConfig = {
  revision: 1, primary: primaryTarget, backups: [], localStorageIdentityKey: 'local',
  lastSuccessfulSyncAt: {}, updatedAt: new Date(0).toISOString(),
  pendingOperation: { id: 'synthetic', kind: 'add-backup', target: backupTarget, startedAt: new Date(0).toISOString() }
}
const entities = ['provenTx', 'outputBasket', 'outputTag', 'txLabel', 'transaction', 'output',
  'txLabelMap', 'outputTagMap', 'certificate', 'certificateField', 'commission', 'provenTxReq']

// Synthetic durable paginated provider. Real Toolbox manages authentication, conflict
// classification and checkpoint requests; faults occur at actual provider boundaries.
class SyntheticProvider {
  user: { userId: number; identityKey: string; activeStorage: string; created_at: Date; updated_at: Date }
  rows = new Set<string>()
  offsets = new Map<string, number>()
  reads: number[] = []
  writes = 0
  failAvailable = false
  failWrite = 0
  loseAcknowledgement = false
  failSetActive = false
  chain: 'main' | 'test' = 'main'
  constructor (readonly key: string, readonly endpointUrl?: string, activeStorage = key) {
    this.user = { userId: 1, identityKey: 'wallet', activeStorage, created_at: new Date(0), updated_at: new Date(key === 'primary' ? 1 : 2) }
  }
  asProvider (): sdk.WalletStorageProvider { return this as unknown as sdk.WalletStorageProvider }
  isStorageProvider () { return false }
  isAvailable () { return true }
  setServices () {}
  getSettings () { return { chain: this.chain, storageIdentityKey: this.key, storageName: this.key } }
  async makeAvailable () {
    if (this.failAvailable) throw new Error('Timed out waiting for authenticated response.')
    return this.getSettings()
  }
  async findOrInsertUser () { return { user: { ...this.user }, isNew: false } }
  async findOrInsertSyncStateAuth (_auth: unknown, key: string) {
    return { syncState: {
      syncStateId: 1, userId: 1, storageIdentityKey: key, storageName: key,
      created_at: new Date(0), updated_at: new Date(0), init: false, refNum: '', status: 'unknown',
      syncMap: JSON.stringify(Object.fromEntries(entities.map(entityName => [entityName, {
        entityName, count: entityName === 'outputBasket' ? this.offsets.get(key) ?? 0 : 0, idMap: {}
      }])))
    }, isNew: false }
  }
  async getSyncChunk (args: sdk.RequestSyncChunkArgs) {
    const offset = args.offsets.find(o => o.name === 'outputBasket')!.offset
    this.reads.push(offset)
    const names = [...this.rows].slice(offset, offset + 1)
    return { fromStorageIdentityKey: this.key, toStorageIdentityKey: args.toStorageIdentityKey,
      userIdentityKey: 'wallet', user: { ...this.user },
      outputBaskets: names.map(name => ({ name, basketId: 1, userId: 1, created_at: new Date(0), updated_at: new Date(2) })) }
  }
  async processSyncChunk (args: sdk.RequestSyncChunkArgs, chunk: sdk.SyncChunk) {
    this.writes++
    const fail = this.writes === this.failWrite
    if (fail && !this.loseAcknowledgement) throw new Error('Timed out waiting for authenticated response.')
    if (chunk.user && chunk.user.updated_at > this.user.updated_at) this.user = { ...chunk.user } as typeof this.user
    for (const row of chunk.outputBaskets ?? []) this.rows.add(row.name)
    const oldOffset = args.offsets.find(o => o.name === 'outputBasket')!.offset
    this.offsets.set(args.fromStorageIdentityKey, oldOffset + (chunk.outputBaskets?.length ?? 0))
    if (fail) throw new Error('Timed out waiting for authenticated response.')
    return { inserts: chunk.outputBaskets?.length ?? 0, updates: 0, done: !chunk.outputBaskets?.length }
  }
  async compareAndSetActive (_auth: unknown, previous: string, key: string) {
    if (this.user.activeStorage !== previous) return false
    if (this.failSetActive) throw new Error('Timed out waiting for authenticated response.')
    this.user.activeStorage = key
    this.user.updated_at = new Date(this.user.updated_at.getTime() + 1)
    return true
  }
}

async function fixture () {
  const primary = new SyntheticProvider('primary', primaryTarget.url)
  primary.rows.add('main-data')
  const backup = new SyntheticProvider('backup', backupTarget.url)
  backup.rows.add('backup-only-a'); backup.rows.add('backup-only-b')
  const manager = new WalletBackupStorageManager('wallet')
  manager.setServices({} as sdk.WalletServices)
  await manager.addWalletStorageProvider(primary.asProvider())
  const publish = vi.fn()
  const connections = new WalletStorageConnections('wallet', manager, primaryTarget, primary.asProvider(), publish)
  return { primary, backup, manager, publish, connections }
}

describe('backup setup failure isolation with real Toolbox manager', () => {
  it('rejects a different declared backup network before copying', async () => {
    const { primary, backup, connections } = await fixture()
    backup.chain = 'test'
    await expect(connections.attach(backupTarget, backup.asProvider(), config, undefined, true)).rejects.toThrow(/matching declared network chains/)
    expect(primary.writes + backup.writes).toBe(0)
  })

  it('invalidates cached authorizations after an interrupted raw conflict merge', async () => {
    const { primary, backup, manager } = await fixture()
    primary.failWrite = 2
    await manager.addWalletStorageProvider(backup.asProvider())
    await expect(manager.setActive('primary')).rejects.toThrow(/Timed out/)
    await expect(manager.getAuth(true)).rejects.toMatchObject({ code: 'WERR_NOT_ACTIVE' })
    expect(primary.user.activeStorage).toBe('primary')
  })

  it('leaves a concurrently switched backup untouched and does not attach it', async () => {
    const { primary, backup, connections, publish } = await fixture()
    const update = backup.compareAndSetActive.bind(backup)
    vi.spyOn(backup, 'compareAndSetActive').mockImplementationOnce(async (...args) => {
      backup.user.activeStorage = 'other'
      return update(...args)
    })
    await expect(connections.attach(backupTarget, backup.asProvider(), config, undefined, true)).rejects.toThrow(/location changed/)
    expect(backup.user.activeStorage).toBe('other')
    expect(primary.user.activeStorage).toBe('primary')
    expect(publish).not.toHaveBeenCalled()
  })

  it('snapshots a mutable provider selection before merging and rejects non-boolean acknowledgements', async () => {
    const { primary, backup, connections, publish } = await fixture()
    vi.spyOn(backup, 'findOrInsertUser').mockImplementation(async () => ({ user: backup.user, isNew: false }))
    const merge = primary.processSyncChunk.bind(primary)
    vi.spyOn(primary, 'processSyncChunk').mockImplementationOnce(async (...args) => {
      backup.user.activeStorage = 'another-device'
      return merge(...args)
    })
    const change = vi.spyOn(backup, 'compareAndSetActive').mockResolvedValue('yes' as unknown as boolean)
    await expect(connections.attach(backupTarget, backup.asProvider(), config, undefined, true)).rejects.toThrow(/location changed/)
    expect(change).toHaveBeenCalledWith(expect.anything(), 'backup', 'primary')
    expect(backup.writes).toBe(0)
    expect(backup.user.activeStorage).toBe('another-device')
    expect(publish).not.toHaveBeenCalled()
  })

  it('preserves cached and persisted primary access after a partial conflict merge and resumes saved pages', async () => {
    const { primary, backup, manager, publish, connections } = await fixture()
    primary.failWrite = 2
    await expect(connections.attach(backupTarget, backup.asProvider(), config, undefined, true)).rejects.toThrow(/Timed out/)
    expect(connections.manager).toBe(manager)
    expect(publish).not.toHaveBeenCalled()
    expect(primary.user.activeStorage).toBe('primary')
    expect(primary.rows.has('backup-only-a')).toBe(true)
    await expect(manager.getAuth(true)).resolves.toMatchObject({ isActive: true })
    const fresh = new WalletBackupStorageManager('wallet', primary.asProvider())
    await expect(fresh.getAuth(true)).resolves.toMatchObject({ isActive: true })
    await connections.attach(backupTarget, backup.asProvider(), config, undefined, true)
    expect(backup.reads.slice(0, 3)).toEqual([0, 1, 1])
    expect(backup.rows).toEqual(primary.rows)
    expect(primary.user.activeStorage).toBe('primary')
    expect(backup.user.activeStorage).toBe('primary')
    await expect(connections.manager.getAuth(true)).resolves.toMatchObject({ isActive: true })
  })

  it('reads the durable destination checkpoint after a committed page loses its acknowledgement', async () => {
    const { primary, backup, connections } = await fixture()
    backup.user.activeStorage = 'primary'
    backup.failWrite = 1; backup.loseAcknowledgement = true
    await expect(connections.attach(backupTarget, backup.asProvider(), config, undefined, true)).rejects.toThrow(/Timed out/)
    expect(backup.rows.has('main-data')).toBe(true)
    await connections.attach(backupTarget, backup.asProvider(), config, undefined, true)
    expect(primary.reads).toEqual([0, 1])
    await expect(connections.manager.getAuth(true)).resolves.toMatchObject({ isActive: true })
  })

  it('cancels without contacting the failed backup, keeps its data, and permits a local backup', async () => {
    const { primary, backup, connections } = await fixture()
    backup.failSetActive = true
    await expect(connections.attach(backupTarget, backup.asProvider(), config, undefined, true)).rejects.toThrow(/Timed out/)
    backup.failAvailable = true
    const retained = [...backup.rows]
    const install = await connections.preparePrimary(config)
    const cancelled = clearPendingWalletStorageOperation(config)
    install()
    expect(cancelled.pendingOperation).toBeUndefined()
    await expect(connections.manager.getAuth(true)).resolves.toMatchObject({ isActive: true })
    const local = new SyntheticProvider('local', undefined, 'primary')
    await connections.attach({ kind: 'local' }, local.asProvider(), cancelled, undefined, true)
    expect(local.rows).toEqual(primary.rows)
    expect([...backup.rows]).toEqual(retained)
    expect(connections.manager.getStores().map(s => s.storageIdentityKey)).toEqual(['primary', 'local'])
  })

  it('keeps existing backup configuration when setup is cancelled and reconnects it later', async () => {
    const { primary, connections } = await fixture()
    const existing = new SyntheticProvider('existing', 'https://existing.example.com', 'primary')
    const existingTarget = { kind: 'remote', url: existing.endpointUrl! } as const
    const configured = { ...config, backups: [existingTarget] }
    await connections.attach(existingTarget, existing.asProvider(), configured)
    const install = await connections.preparePrimary(configured)
    const cancelled = clearPendingWalletStorageOperation(configured)
    install()
    expect(cancelled.backups).toEqual([existingTarget])
    await connections.attach(existingTarget, existing.asProvider(), cancelled, undefined, true)
    expect(existing.rows).toEqual(primary.rows)
    expect(connections.manager.getStores().map(s => s.storageIdentityKey)).toEqual(['primary', 'existing'])
  })

  it('adds a local copy independently of an already attached degraded backup', async () => {
    const { primary, connections } = await fixture()
    const remote = new SyntheticProvider('existing', 'https://existing.example.com', 'primary')
    const target = { kind: 'remote', url: remote.endpointUrl! } as const
    const configured = { ...clearPendingWalletStorageOperation(config), backups: [target] }
    await connections.attach(target, remote.asProvider(), configured)
    remote.failAvailable = true
    const local = new SyntheticProvider('local', undefined, 'primary')
    await connections.attach({ kind: 'local' }, local.asProvider(), configured, undefined, true)
    expect(local.rows).toEqual(primary.rows)
    expect(connections.manager.getStores().some(store => store.storageIdentityKey === 'local')).toBe(true)
    const result = await connections.sync({ ...configured, backups: [target, { kind: 'local' }] })
    expect(result.synced).toEqual([{ kind: 'local' }])
    expect(result.errors.get('remote:https://existing.example.com')?.message).toMatch(/Timed out/)
    remote.failAvailable = false
    const recovered = await connections.sync({ ...configured, backups: [target, { kind: 'local' }] })
    expect(recovered.errors.size).toBe(0)
    expect(recovered.synced).toHaveLength(2)
  })

  it('serializes conflict merges with wallet writes and releases the lock after failure', async () => {
    const { primary, backup, manager, connections } = await fixture()
    let start!: () => void
    let fail!: () => void
    const started = new Promise<void>(resolve => { start = resolve })
    const gate = new Promise<never>((_resolve, reject) => { fail = () => reject(new Error('Timed out waiting for authenticated response.')) })
    vi.spyOn(primary, 'processSyncChunk').mockImplementationOnce(async () => { start(); return gate })
    const setup = connections.attach(backupTarget, backup.asProvider(), config, undefined, true).catch(error => error)
    await started
    let writerEntered = false
    const write = manager.runAsWriter(async () => { writerEntered = true; return await manager.getAuth(true) })
    await Promise.resolve()
    expect(writerEntered).toBe(false)
    fail()
    expect(await setup).toBeInstanceOf(Error)
    await expect(write).resolves.toMatchObject({ isActive: true })
    expect(writerEntered).toBe(true)
  })

  it.each(['runAsReader', 'runAsWriter', 'runAsSync'] as const)(
    'keeps %s serialized with requests still using the manager replaced during recovery', async mode => {
      const { manager, connections } = await fixture()
      let enter!: () => void
      let release!: () => void
      const entered = new Promise<void>(resolve => { enter = resolve })
      const gate = new Promise<void>(resolve => { release = resolve })
      const order: string[] = []
      const oldRequest = manager.runAsWriter(async () => {
        order.push('old start'); enter(); await gate; order.push('old finish')
      })
      await entered
      const queuedOldRequest = manager.runAsWriter(async () => { order.push('queued old') })
      const install = await connections.preparePrimary(config)
      install()
      const newRequest = connections.manager[mode](async () => { order.push('new') })
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(order).toEqual(['old start'])
      release()
      await Promise.all([oldRequest, queuedOldRequest, newRequest])
      expect(order).toEqual(['old start', 'old finish', 'queued old', 'new'])
    })

  it('does not poison the live manager when provider discovery fails', async () => {
    const { backup, manager, connections } = await fixture()
    backup.failAvailable = true
    await expect(connections.attach(backupTarget, backup.asProvider(), config)).rejects.toThrow(/Timed out/)
    expect(connections.manager).toBe(manager)
    await expect(manager.getAuth(true)).resolves.toMatchObject({ isActive: true })
  })

  it('keeps a conflicting startup backup detached until explicitly reconciled', async () => {
    const { primary, backup, manager, connections } = await fixture()
    await expect(connections.attach(backupTarget, backup.asProvider(), config)).rejects.toThrow(/conflicting/)
    expect(primary.writes + backup.writes).toBe(0)
    await expect(manager.getAuth(true)).resolves.toMatchObject({ isActive: true })
  })

  it('fails closed when the saved main provider points to a different active location', async () => {
    const { primary, backup, connections } = await fixture()
    primary.user.activeStorage = 'elsewhere'
    await expect(connections.attach(backupTarget, backup.asProvider(), config, undefined, true)).rejects.toThrow(/needs recovery/)
    await expect(connections.preparePrimary(config)).rejects.toThrow(/needs recovery/)
    expect(primary.user.activeStorage).toBe('elsewhere')
    expect(backup.writes).toBe(0)
  })
})

it('drains the current operation and fences queued requests across all sessions for restore', async () => {
  const { manager } = await fixture()
  const sibling = manager.createSession()
  let release!: () => void
  const held = manager.runAsSync(async () => await new Promise<void>(resolve => { release = resolve }))
  while (!release) await Promise.resolve()
  const commit = vi.fn(async () => {})
  const closing = manager.closeForRestore(commit)
  const queued = sibling.runAsReader(async () => 'must not run')
  const rejected = expect(queued).rejects.toThrow(/Restart the wallet/)
  expect(commit).not.toHaveBeenCalled()
  release(); await held; await closing; await rejected
  expect(commit).toHaveBeenCalledTimes(1)
  await expect(manager.runAsWriter(async () => 'must not run')).rejects.toThrow(/Restart the wallet/)
})


it('refreshes a one-off export copy without enrolling a provider or changing backup preferences', async () => {
  const { primary, manager, connections, publish } = await fixture()
  const copy = new SyntheticProvider('export-copy', undefined, 'primary')
  const preferences = { ...clearPendingWalletStorageOperation(config), backupMode: 'device' as const, automaticBackups: false }
  await connections.copyForExport(copy.asProvider(), preferences)
  expect(copy.rows).toEqual(primary.rows)
  expect(connections.manager).toBe(manager)
  expect(connections.manager.getStores().map(store => store.storageIdentityKey)).toEqual(['primary'])
  expect(publish).not.toHaveBeenCalled()
  expect(preferences.backups).toEqual([])
  expect(preferences.automaticBackups).toBe(false)
})

describe('one backup attempt per location', () => {
  const local = { kind: 'local' } as const
  const configured = { ...clearPendingWalletStorageOperation(config), backups: [backupTarget, local] }
  const automatic = { automatic: true }

  it('keeps copying healthy data during a prolonged outage and bypasses the delay for manual recovery', async () => {
    const { primary, connections } = await fixture()
    const localProvider = new SyntheticProvider('local', undefined, 'primary')
    const remote = new SyntheticProvider('backup', backupTarget.url, 'primary')
    await connections.attach(local, localProvider.asProvider(), configured)
    await connections.attach(backupTarget, remote.asProvider(), configured)
    remote.failAvailable = true
    let minutes = 0
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => 1_800_000_000_000 + minutes * 60_000)
    const failed: number[] = []
    try {
      for (let i = 0; i < 559; i++) {
        minutes = i * 5
        if (i === 2) primary.rows.add('new activity')
        const pass = await connections.sync(configured, undefined, automatic)
        if (pass.errors.size) failed.push(minutes)
        expect(pass.synced).toEqual([local])
        expect(localProvider.rows).toEqual(primary.rows)
      }
      expect(failed.slice(0, 7)).toEqual([0, 5, 15, 35, 75, 135, 195])
      expect(failed).toHaveLength(50)
      remote.failAvailable = false
      const retried = await connections.sync(configured)
      expect(retried.synced).toEqual(configured.backups)
      expect(remote.rows).toEqual(primary.rows)
      expect((await connections.sync(configured, undefined, automatic)).synced).toEqual(configured.backups)
    } finally { clock.mockRestore() }
  })

  it('never trusts an old provider after a reconnect failed, and copies once on recovery', async () => {
    const { primary, connections } = await fixture()
    const single = { ...configured, backups: [backupTarget] }
    const old = new SyntheticProvider('backup', backupTarget.url, 'primary')
    await connections.attach(backupTarget, old.asProvider(), single)
    old.failAvailable = true
    await connections.sync(single)
    old.failAvailable = false
    const fresh = new SyntheticProvider('backup', backupTarget.url, 'primary')
    const reconnect = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(fresh.asProvider())
    const offline = await connections.sync(single, undefined, { reconnect })
    expect(offline.synced).toEqual([])
    expect(offline.errors.size).toBe(1)
    expect(old.writes).toBe(0)
    expect((await connections.sync(single, undefined, { automatic: true, reconnect })).deferred).toEqual([backupTarget])
    expect((await connections.sync(single, undefined, { reconnect })).synced).toEqual([backupTarget])
    expect(reconnect).toHaveBeenCalledTimes(2)
    expect(fresh.writes).toBe(primary.rows.size + 1) // one page per row, one end page
    expect(fresh.rows).toEqual(primary.rows)
  })

  it('checks the primary once before retrying and keeps all copies when it is unreachable', async () => {
    const { primary, connections, manager, publish } = await fixture()
    const reconnect = vi.fn()
    primary.failAvailable = true
    const check = vi.spyOn(primary, 'makeAvailable')
    const failed = await connections.sync(configured, undefined, { ...automatic, reconnect })
    expect(failed.phase).toBe('primary')
    expect(failed.synced).toEqual([])
    expect(failed.errors.size).toBe(2)
    expect((await connections.sync(configured, undefined, automatic)).deferred).toEqual(configured.backups)
    expect(reconnect).not.toHaveBeenCalled()
    expect(check).toHaveBeenCalledOnce()
    expect(connections.manager).toBe(manager)
    expect(publish).not.toHaveBeenCalled()
    expect(primary.rows).toEqual(new Set(['main-data']))
  })

  it('rejects a different wallet before copying, and leaves both providers untouched', async () => {
    const { primary, backup, connections, publish } = await fixture()
    backup.user.identityKey = 'another-profile'
    await expect(connections.attach(backupTarget, backup.asProvider(), config, undefined, true)).rejects.toThrow(/verify the wallet/)
    expect(primary.writes + backup.writes).toBe(0)
    expect(publish).not.toHaveBeenCalled()
  })

  it('records a missing destination, delays only its profile and never retries cancellation', async () => {
    const single = { ...configured, backups: [backupTarget] }
    const first = await fixture(), second = await fixture()
    const reconnect = vi.fn(async () => { throw new Error('timeout') })
    const pass = await first.connections.sync(single, undefined, { ...automatic, reconnect })
    expect(pass.errors.size).toBe(1)
    expect((await first.connections.sync(single, undefined, { ...automatic, reconnect })).deferred).toEqual([backupTarget])
    const cancel = Object.assign(new Error('cancel'), { name: 'WalletStorageOperationCancelledError' })
    await expect(second.connections.sync(single, undefined, { ...automatic, reconnect: async () => { throw cancel } })).rejects.toBe(cancel)
    expect((await second.connections.sync(single, undefined, { ...automatic, reconnect })).errors.size).toBe(1)
    expect(reconnect).toHaveBeenCalledTimes(2)
  })
})

it('does not recheck a completed destination every time a later location joins', async () => {
  const { connections, backup, primary } = await fixture()
  const local = new SyntheticProvider('local', undefined, 'primary')
  const pass = { ...clearPendingWalletStorageOperation(config), backups: [backupTarget, { kind: 'local' } as const] }
  backup.user.activeStorage = 'primary'
  const reconnect = async (target: { kind: string }) => target.kind === 'local' ? local.asProvider() : backup.asProvider()
  const find = backup.findOrInsertUser.bind(backup)
  let calls = 0
  vi.spyOn(backup, 'findOrInsertUser').mockImplementation(async () => {
    if (++calls > 4) throw new Error('Backup just went offline')
    return find()
  })
  const result = await connections.sync(pass, undefined, { reconnect })
  expect(result.synced).toEqual(pass.backups)
  expect(calls).toBe(4)
  expect(local.rows).toEqual(primary.rows)
})

it('keeps an interrupted addition detached while refreshing existing copies', async () => {
  const { connections } = await fixture()
  const local = new SyntheticProvider('local', undefined, 'primary')
  const pass = { ...config, backups: [{ kind: 'local' } as const] }
  const reconnect = vi.fn(async () => local.asProvider())
  const result = await connections.sync(pass, undefined, { reconnect })
  expect(result.synced).toEqual(pass.backups)
  expect(reconnect).toHaveBeenCalledTimes(1)
  expect(pass.pendingOperation).toEqual(config.pendingOperation)
  await expect(connections.sync({ ...pass, backups: [backupTarget] }, undefined, { reconnect })).rejects.toThrow(/interrupted/)
  await expect(connections.sync({ ...pass, pendingOperation: { ...config.pendingOperation!, kind: 'set-primary' } }, undefined, { reconnect })).rejects.toThrow(/interrupted/)
  expect(reconnect).toHaveBeenCalledTimes(1)
})

it('keeps previous delays and the live manager when a retry is cancelled after copying', async () => {
  const { connections, backup, manager, publish } = await fixture()
  const pass = { ...clearPendingWalletStorageOperation(config), backups: [backupTarget, { kind: 'local' } as const] }
  backup.user.activeStorage = 'primary'
  connections.delayBackup(backupTarget)
  const cancelled = Object.assign(new Error('cancel'), { name: 'WalletStorageOperationCancelledError' })
  const reconnect = async (target: { kind: string }) => {
    if (target.kind === 'local') throw cancelled
    return backup.asProvider()
  }
  await expect(connections.sync(pass, undefined, { reconnect })).rejects.toBe(cancelled)
  expect(connections.backupDue(backupTarget)).toBe(false)
  expect(connections.backupDue({ kind: 'local' })).toBe(true)
  expect(publish).not.toHaveBeenCalled()
  expect(connections.manager).toBe(manager)
})

it('discards a rejected registration, replaying only prior registrations without recopying', async () => {
  const { connections, backup, primary } = await fixture()
  const local = new SyntheticProvider('local', undefined, 'primary')
  const pass = { ...clearPendingWalletStorageOperation(config), backups: [backupTarget, { kind: 'local' } as const] }
  backup.user.activeStorage = 'primary'
  const reconnect = async (target: { kind: string }) => target.kind === 'local' ? local.asProvider() : backup.asProvider()
  const find = local.findOrInsertUser.bind(local)
  let calls = 0
  vi.spyOn(local, 'findOrInsertUser').mockImplementation(async () => {
    if (++calls === 4) throw new Error('Registration failed')
    return find()
  })
  const result = await connections.sync(pass, undefined, { reconnect })
  expect(result.synced).toEqual([backupTarget])
  expect(result.phase).toBe('verify')
  expect(result.errors.get('local')?.message).toBe('Registration failed')
  expect(backup.writes).toBe(primary.rows.size + 1)
  expect(local.writes).toBe(primary.rows.size + 1)
  expect(connections.manager.getStores().map(s => s.storageIdentityKey)).toEqual(['primary', 'backup'])
})

it('logout fences queued writes, drains active work, and never permits restore on the closed queue', async () => {
  const { manager } = await fixture()
  let enter!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const effects: string[] = []
  const active = manager.runAsWriter(async () => { effects.push('active'); enter(); await gate; effects.push('finished') })
  await entered
  const queued = manager.runAsWriter(async () => { effects.push('queued') }).catch(error => error)
  let drained = false
  const logout = manager.drainForLogout().then(() => { drained = true })
  await Promise.resolve()
  expect(drained).toBe(false)
  release()
  await Promise.all([active, logout])
  expect(await queued).toBeInstanceOf(Error)
  expect(effects).toEqual(['active', 'finished'])
  const restore = vi.fn(async () => {})
  await expect(manager.closeForRestore(restore)).rejects.toThrow(/session has ended/)
  expect(restore).not.toHaveBeenCalled()
  await expect(manager.drainForLogout()).resolves.toBeUndefined()
})
