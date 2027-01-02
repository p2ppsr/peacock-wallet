import { isPaperTradeOrigin, todoHosts, todoNetwork, visitAppName } from './paperTradeOrigin'
import { checkTaskManifest, matchesTaskGroup, taskAccess, taskBasket } from './todoVisit'
import { WalletPermissionsManager } from '@bsv/wallet-toolbox-client'
import { canonicalizePaperTradeReadingGroup, readPaperTradeReadingManifest } from './paperTradeReadingManifest'

export { isPaperTradeOrigin } from './paperTradeOrigin'

type Check = Parameters<WalletPermissionsManager['ensureProtocolPermission']>[0]
type Spend = Parameters<WalletPermissionsManager['ensureSpendingAuthorization']>[0]
type LabelCheck = Parameters<WalletPermissionsManager['ensureLabelAccess']>[0]
const receiptLabel = /^papertrade purchase [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const paymentDerivationLabel = /^brc105 [0-9a-f]{96} [0-9a-f]{96}$/
type Group = {
  protocolPermissions?: { protocolID: unknown; counterparty?: string }[]
  basketAccess?: unknown[]
  certificateAccess?: unknown[]
  spendingAuthorization?: unknown
}

const VISIT_MS = 5 * 60_000
const readerProtocols = new Map([
  ['papertrade reader access', 'signing'],
  ['auth message signature', 'signing'],
  ['3241645161d8', 'publicKey']
])

type Scope = { level: number; name: string; peer: string; usage: string }

function readingScope(level: number, name: string, peer?: string): Scope | undefined {
  if (level === 1 && name === 'identity key retrieval' && (peer == null || peer === '' || peer === 'self')) {
    return { level, name, peer: '', usage: 'identityKey' }
  }
  if (level !== 2) return undefined
  if (name === 'server hmac' && peer === 'self') return { level, name, peer, usage: 'hmac' }
  if (typeof peer !== 'string' || !/^(02|03)[\da-f]{64}$/.test(peer)) return undefined
  const usage = readerProtocols.get(name)
  return usage ? { level, name, peer, usage } : undefined
}

function readingGroup(originator: string, group: Group | undefined) {
  const host = originator.toLowerCase()
  const protocols = group?.protocolPermissions
  if (!isPaperTradeOrigin(host) || group?.spendingAuthorization != null || group?.basketAccess?.length ||
    group?.certificateAccess?.length || !Array.isArray(protocols) || !protocols.length ||
    protocols.length > 5) return undefined

  const entries: Scope[] = []
  const names = new Set<string>()
  let merchant: string | undefined
  for (const item of protocols) {
    if (!Array.isArray(item?.protocolID) || item.protocolID.length !== 2) return undefined
    const [level, name] = item.protocolID
    const entry = readingScope(level, name, item.counterparty)
    if (!entry || names.has(name)) return undefined
    if (level === 2 && entry.peer !== 'self') {
      if (merchant && entry.peer !== merchant) return undefined
      merchant = entry.peer
    }
    entries.push(entry)
    names.add(name)
  }
  return { host, entries }
}

export class PaperTradePermissionsManager extends WalletPermissionsManager {
  private readingSessions = new Map<string, { entries: Scope[]; expiresAt: number }>()
  private readingGeneration = 0
  private readingOffers = new Map<string, { host: string }>()
  private readingManifestFetcher?: typeof fetch

  constructor(wallet: ConstructorParameters<typeof WalletPermissionsManager>[0], admin: string,
    config?: ConstructorParameters<typeof WalletPermissionsManager>[2], manifestFetcher?: typeof fetch) {
    super(wallet, admin, config)
    this.readingManifestFetcher = manifestFetcher
  }

  /** Review the full free visit, never infer a visit grant from an individual Allow once. */
  async preparePaperTradeReadingOffer(requestID: string, originator: string, filtered: Group, assertCurrent: () => void = () => {}) {
    const requested = readingGroup(originator, canonicalizePaperTradeReadingGroup(filtered))
    if (!requested) return undefined
    const generation = this.readingGeneration
    for (const [id, offer] of this.readingOffers) if (offer.host === requested.host) this.readingOffers.delete(id)
    if (this.readingOffers.size >= 8) return undefined
    const token = { host: requested.host }
    this.readingOffers.set(requestID, token)
    const current = () => {
      assertCurrent()
      if (this.readingGeneration !== generation || this.readingOffers.get(requestID) !== token) throw new Error('This visit ended. Open PaperTrade again to continue.')
    }
    try {
      current()
      const snapshot = await readPaperTradeReadingManifest(originator, this.readingManifestFetcher)
      current()
      const full = snapshot && readingGroup(originator, snapshot.permissions)
      const key = (entry: Scope) => JSON.stringify([entry.level, entry.name, entry.peer])
      if (!snapshot || !full || requested.entries.some(entry => !full.entries.some(candidate => key(candidate) === key(entry)))) {
        this.readingOffers.delete(requestID)
        return undefined
      }
      let used = false
      return { reviewedPermissions: snapshot.permissions, allow: async () => {
        try {
          current()
          if (used) throw new Error('This visit ended. Open PaperTrade again to continue.')
          used = true
          const latest = await readPaperTradeReadingManifest(originator, this.readingManifestFetcher)
          current()
          if (!latest || latest.fingerprint !== snapshot.fingerprint) {
            this.readingOffers.delete(requestID)
            throw new Error('PaperTrade access changed. Check access again to review it.')
          }
          this.readingOffers.delete(requestID)
          await this.installReviewedReadingVisit(requestID, originator, snapshot.permissions, assertCurrent)
          assertCurrent()
        } catch (error) {
          if (this.readingOffers.get(requestID) === token) this.readingOffers.delete(requestID)
          await this.denyGroupedPermission(requestID).catch(() => {})
          throw error
        }
      } }
    } catch (error) {
      try { current() } catch {
        await this.denyGroupedPermission(requestID).catch(() => {})
        throw error
      }
      if (this.readingOffers.get(requestID) === token) this.readingOffers.delete(requestID)
      return undefined
    }
  }

  async prepareTodoVisitOffer(requestID: string, originator: string, filtered: Group, assertCurrent: () => void = () => {}) {
    if (!todoNetwork(originator) || !matchesTaskGroup(filtered, true)) return undefined
    const generation = this.readingGeneration
    const current = () => {
      assertCurrent()
      if (generation !== this.readingGeneration || !this.isPermissionRequestActive(requestID)) {
        throw new Error('This visit ended. Open ToDo again to continue.')
      }
    }
    current()
    const valid = await checkTaskManifest(originator, this.readingManifestFetcher).catch(() => false)
    current()
    if (!valid) return undefined
    let used = false
    return { reviewedPermissions: { basketAccess: [{ ...taskAccess }] }, allow: async () => {
      if (used) throw new Error('This visit ended. Open ToDo again to continue.')
      used = true
      try {
        current()
        const valid = await checkTaskManifest(originator, this.readingManifestFetcher)
        current()
        if (!valid || !matchesTaskGroup(filtered, true)) throw new Error('ToDo access changed. Check access again.')
        // A fixed basket only. The session API never creates a paid saved permission.
        await this.grantGroupedPermissionWithOutcome({
          requestID, granted: { basketAccess: [{ ...taskAccess }] }, sessionDurationMs: VISIT_MS
        })
      } catch (error) {
        await this.denyGroupedPermission(requestID).catch(() => {})
        throw error
      }
    } }
  }

  override async ensureBasketAccess(check: Parameters<WalletPermissionsManager['ensureBasketAccess']>[0]) {
    // The grouped basket grant itself includes removal. ToDo completes a task
    // via a separately approved action and never needs relinquishOutput.
    if (todoNetwork(check.originator) && check.basket === taskBasket && check.usageType === 'removal') {
      throw new Error('ToDo cannot remove wallet outputs.')
    }
    return super.ensureBasketAccess(check)
  }

  override denyGroupedPermission(requestID: string) {
    this.readingOffers.delete(requestID)
    return super.denyGroupedPermission(requestID)
  }

  override dismissGroupedPermission(requestID: string) {
    this.readingOffers.delete(requestID)
    return super.dismissGroupedPermission(requestID)
  }

  isPaperTradeReading(originator: string, group: Group) {
    return readingGroup(originator, group) != null
  }

  private async installReviewedReadingVisit(requestID: string, originator: string, group: Group, assertCurrent: () => void = () => {}) {
    const scope = readingGroup(originator, group)
    if (!scope) throw new Error('This visit ended. Open PaperTrade again to continue.')
    assertCurrent()
    const session = { entries: scope.entries, expiresAt: performance.now() + VISIT_MS }
    const previous = this.currentReadingSession(scope.host)
    this.readingSessions.set(scope.host, session)
    try {
      await this.dismissGroupedPermission(requestID)
      assertCurrent()
    } catch (error) {
      if (this.readingSessions.get(scope.host) === session) {
        if (previous) this.readingSessions.set(scope.host, previous)
        else this.readingSessions.delete(scope.host)
      }
      throw error
    }
  }

  clearVisits() {
    this.clearPaperTradeReading()
    for (const host of todoHosts) this.revokeSessionPermissions(host, ['basket'])
  }

  clearPaperTradeReading() {
    this.readingGeneration++
    for (const id of this.readingOffers.keys()) this.cancelPermissionRequest(id)
    this.readingOffers.clear()
    this.readingSessions.clear()
  }

  private currentReadingSession(originator?: string) {
    const session = this.readingSessions.get(originator?.toLowerCase() ?? '')
    return session && performance.now() < session.expiresAt ? session : undefined
  }

  private permitsPaperTradeReading({ originator, privileged, protocolID, counterparty, usageType }: Check) {
    const session = this.currentReadingSession(originator)
    if (privileged || !session) return false
    const [level, name] = protocolID
    const peer = level === 1 ? '' : counterparty
    return session.entries.some(entry => entry.level === level && entry.name === name &&
      entry.peer === peer && (entry.usage === usageType || usageType === 'generic'))
  }

  override async ensureProtocolPermission(check: Check) {
    if (isPaperTradeOrigin(check.originator)) {
      // Toolbox ignores the counterparty for level 1. Use the same scope here
      // and in the group recheck so identity access stays identity-only.
      const [level, name] = check.protocolID
      const scope = readingScope(level, name, level === 1 ? '' : check.counterparty)
      if (scope && check.usageType !== scope.usage && !(check.usageType === 'generic' && check.seekPermission === false)) {
        throw new Error('No protocol permission for this PaperTrade operation.')
      }
    }
    if (this.permitsPaperTradeReading(check)) return true
    return super.ensureProtocolPermission(check)
  }

  override async ensureLabelAccess(check: LabelCheck) {
    // Recovery labels record which approved payment to look up. Applying these
    // exact labels during a visit grants no access to wallet history or funds.
    if (check.usageType === 'apply' && this.currentReadingSession(check.originator) &&
        (receiptLabel.test(check.label) || paymentDerivationLabel.test(check.label))) return true
    return super.ensureLabelAccess(check)
  }

  override async ensureSpendingAuthorization(check: Spend) {
    const app = visitAppName(check.originator)
    if (!app) return super.ensureSpendingAuthorization(check)
    if (check.seekPermission === false) throw new Error(`${app} requires a separate payment review.`)

    // Use the installed manager's normal, per-payment request and settlement.
    // The old manifest could leave an existing monthly spending token.
    const request = Reflect.get(this, 'requestPermissionFlow')
    if (typeof request !== 'function') throw new Error('Payment review is unavailable. Nothing was sent.')
    return await request.call(this, {
      type: 'spending',
      originator: check.originator,
      spending: { satoshis: check.satoshis, lineItems: check.lineItems },
      reason: check.reason,
      renewal: false
    })
  }
}
