import { SimplifiedFetchTransport, Utils, type WalletInterface } from '@bsv/sdk'
import type { WalletStorageNetwork } from './walletStorageConfig'
import { SOCIALCERT_STAGE } from './paperTradeOrigin'
import { PaperTradePermissionsManager } from './paperTradeReadingPermissions'
import type { GroupedPermissions } from './types/GroupedPermissions'

export { SOCIALCERT_STAGE }
const STAGE_ISSUER = '020428e6d072b132242b4c12e7a59b812af13beee3008c092d1234366e1b241103'
const VISIT_WINDOW_MS = 5 * 60_000

function exactGroup(group: GroupedPermissions) {
  const protocols = group.protocolPermissions
  if (Object.keys(group).some(key => !['description', 'protocolPermissions', 'basketAccess', 'certificateAccess'].includes(key)) ||
      group.spendingAuthorization != null || group.basketAccess?.length || group.certificateAccess?.length ||
      !Array.isArray(protocols) || protocols.length !== 3) return false
  const includes = (level: number, name: string, peer?: string) => protocols.some(p =>
    Array.isArray(p?.protocolID) && Object.keys(p).every(key => ['protocolID', 'counterparty', 'description'].includes(key)) &&
    p.protocolID.length === 2 && p.protocolID[0] === level &&
    p.protocolID[1] === name && p.counterparty === peer)
  return includes(1, 'identity key retrieval') && includes(2, 'server hmac', 'self') &&
    includes(2, 'auth message signature', STAGE_ISSUER)
}

// Match the mobile wallet's bounded SocialCert authentication frames. The
// transport is used only as a decoder. It never contacts the service here.
const stageFrames = new SimplifiedFetchTransport('https://staging-backend.socialcert.net')
const exactBytes = (value: unknown, min: number, max = min): value is number[] | Uint8Array => (
  (Array.isArray(value) || value instanceof Uint8Array) &&
  value.length >= min &&
  value.length <= max &&
  Array.from(value).every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)
)

function isPeerNonce(value: string) {
  // The SDK uses canonical Base64 on a 32-byte request or a 48-byte session nonce.
  if (value.length !== 44 && value.length !== 64) return false
  try {
    const bytes = Utils.toArray(value, 'base64')
    return (bytes.length === 32 || bytes.length === 48) && Utils.toBase64(bytes) === value
  } catch {
    return false
  }
}

function isStageAuthenticationFrame(data: number[] | Uint8Array, nonces: string[]) {
  // Peer signs an initial nonce pair and unqueried BRC-104 POSTs to the two
  // fixed stage routes. Leave any other shape to the ordinary permission flow.
  const challenge = nonces.flatMap(nonce => Utils.toArray(nonce, 'base64'))
  if (challenge.length === 96 && challenge.length === data.length && challenge.every((value, i) => value === data[i])) return true
  try {
    if (challenge.length !== 80 || nonces[0].length !== 44) return false
    const frame = stageFrames.deserializeRequestPayload(Array.from(data))
    if (frame.method !== 'POST' || (frame.urlPostfix !== '/handleEmailVerification' &&
        frame.urlPostfix !== '/terraCertificateReceipt')) return false
    if (Object.keys(frame.headers).length !== 1 || frame.headers['content-type'] !== 'application/json') return false
    const body = JSON.parse(Utils.toUTF8(frame.body))
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false
    const keys = Object.keys(body).sort().join(',')
    const attempt = typeof body.attemptId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.attemptId)
    if (frame.urlPostfix === '/terraCertificateReceipt') return keys === 'attemptId' && attempt
    const email = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 254
    if (body.funcAction === 'sendEmail') return keys === 'email,funcAction' && email(body.email)
    return body.funcAction === 'verifyCode' && keys === 'attemptId,funcAction,verificationCode,verifyEmail' &&
      attempt && email(body.verifyEmail) && typeof body.verificationCode === 'string' &&
      body.verificationCode.length > 0 && body.verificationCode.length <= 16
  } catch {
    return false
  }
}

function socialCertVisitOperation(method: string, args: unknown): boolean {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false
  const a = args as Record<string, unknown>
  if (a.privileged || a.seekPermission === false || a.hashToDirectlySign !== undefined || a.hashToDirectlyVerify !== undefined) return false
  if (method === 'getPublicKey') {
    if (a.identityKey === true && a.protocolID === undefined && a.keyID === undefined && a.counterparty === undefined)
      return true
    return false
  }
  if (!Array.isArray(a.protocolID) || a.protocolID.length !== 2 || a.protocolID[0] !== 2) return false

  if (a.protocolID[1] === 'server hmac' && (method === 'createHmac' || method === 'verifyHmac')) {
    if (a.counterparty === 'self' && exactBytes(a.data, 16) && a.keyID === Utils.toUTF8(Array.from(a.data)) &&
        (method === 'createHmac' || exactBytes(a.hmac, 32)))
      return true
    return false
  }

  if (a.protocolID[1] === 'auth message signature' && (method === 'createSignature' || method === 'verifySignature')) {
    if (a.counterparty !== STAGE_ISSUER || typeof a.keyID !== 'string' || !exactBytes(a.data, 1, 64 * 1024) ||
        (method === 'verifySignature' && !exactBytes(a.signature, 8, 72)))
      return false
    const nonces = a.keyID.split(' ')
    if (nonces.length === 2 && nonces.every(isPeerNonce) &&
        (method === 'verifySignature' || isStageAuthenticationFrame(a.data, nonces)))
      return true
  }
  return false
}

// Desktop's browser bridge identifies an HTTPS site, not a browser tab. Keep
// consent local to the current TTN wallet and end it after five minutes.
export class VisitPermissionsManager extends PaperTradePermissionsManager {
  private identityRequests = 0
  private expiresAt = 0
  private closed = false

  constructor(
    private readonly visitWallet: WalletInterface,
    admin: string,
    config: ConstructorParameters<typeof PaperTradePermissionsManager>[2],
    private readonly network: WalletStorageNetwork
  ) {
    super(visitWallet, admin, config)
  }

  override clearVisits() {
    this.closed = true
    this.expiresAt = 0
    super.clearVisits()
    if (this.network === 'ttn') this.revokeSessionPermissions(SOCIALCERT_STAGE, ['protocol'])
  }

  override revokeSessionPermissions(...args: Parameters<PaperTradePermissionsManager['revokeSessionPermissions']>) {
    const [origin, types] = args
    if ((!origin || origin === SOCIALCERT_STAGE) && (!types || types.includes('protocol'))) this.expiresAt = 0
    return super.revokeSessionPermissions(...args)
  }

  override revokeAllForOriginator(...args: Parameters<PaperTradePermissionsManager['revokeAllForOriginator']>) {
    if (args[0] === SOCIALCERT_STAGE && args[1]?.protocol !== false) this.expiresAt = 0
    return super.revokeAllForOriginator(...args)
  }

  socialCertOffer(requestID: string, originator: string, group: GroupedPermissions, assertCurrent: () => void = () => {}) {
    if (originator !== SOCIALCERT_STAGE || this.network !== 'ttn' || this.closed ||
        this.identityRequests < 1 || !exactGroup(group)) return undefined
    let used = false
    return async () => {
      if (used) throw new Error('This visit ended.')
      used = true
      try {
        assertCurrent()
        if (this.closed || this.identityRequests < 1 || !exactGroup(group) || !this.isPermissionRequestActive(requestID)) {
          throw new Error('This visit ended.')
        }
        // Dismiss without a permission token, then recheck the initiating identity request.
        this.expiresAt = performance.now() + VISIT_WINDOW_MS
        await this.dismissGroupedPermission(requestID)
      } catch (error) {
        this.expiresAt = 0
        await this.denyGroupedPermission(requestID).catch(() => {})
        throw error
      }
    }
  }

  private activeVisit(originator?: string) {
    return originator === SOCIALCERT_STAGE && !this.closed && performance.now() < this.expiresAt
  }

  override async hasProtocolPermission(check: Parameters<PaperTradePermissionsManager['hasProtocolPermission']>[0]) {
    if (this.activeVisit(check.originator) && this.identityRequests > 0 && !check.privileged &&
        check.protocolID[0] === 1 && check.protocolID[1] === 'identity key retrieval' &&
        (check.counterparty === '' || check.counterparty === 'self')) return true
    return super.hasProtocolPermission(check)
  }

  override async getPublicKey(...args: Parameters<WalletInterface['getPublicKey']>) {
    if (this.network !== 'ttn' || args[1] !== SOCIALCERT_STAGE || this.closed ||
        !socialCertVisitOperation('getPublicKey', args[0])) return super.getPublicKey(...args)
    if (this.activeVisit(args[1])) return this.visitWallet.getPublicKey(...args)
    this.identityRequests++
    try {
      return await super.getPublicKey(...args)
    } finally {
      this.identityRequests--
    }
  }

  override async createHmac(...args: Parameters<WalletInterface['createHmac']>) {
    if (this.activeVisit(args[1]) && socialCertVisitOperation('createHmac', args[0])) return this.visitWallet.createHmac(...args)
    return super.createHmac(...args)
  }

  override async verifyHmac(...args: Parameters<WalletInterface['verifyHmac']>) {
    if (this.activeVisit(args[1]) && socialCertVisitOperation('verifyHmac', args[0])) return this.visitWallet.verifyHmac(...args)
    return super.verifyHmac(...args)
  }

  override async createSignature(...args: Parameters<WalletInterface['createSignature']>) {
    if (this.activeVisit(args[1]) && socialCertVisitOperation('createSignature', args[0])) return this.visitWallet.createSignature(...args)
    return super.createSignature(...args)
  }

  override async verifySignature(...args: Parameters<WalletInterface['verifySignature']>) {
    if (this.activeVisit(args[1]) && socialCertVisitOperation('verifySignature', args[0])) return this.visitWallet.verifySignature(...args)
    return super.verifySignature(...args)
  }
}
