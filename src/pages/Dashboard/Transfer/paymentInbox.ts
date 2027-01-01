import {
  decodePeerPayBody, PeerPayClient, STANDARD_PAYMENT_MESSAGEBOX,
  type IncomingPayment, type PeerMessage, type PeerPayClientConfig
} from '@bsv/message-box-client'
import { BEEF_V1, BEEF_V2, Beef, Transaction } from '@bsv/sdk'
import { resolveWalletEnvironment, type WalletChain } from '../../../config'
import { sameNotice, PaymentNotImported, PaymentReceiptUncertain } from './peerPayAcceptance'

// The public decoder accepts historical notices. SDK settlement needs Atomic
// BEEF. Only convert plain envelopes with a single complete dependency graph.
// Keep the relay's message object so SDK source binding survives the conversion.
function normalizeLegacyNotice(message: PeerMessage) {
  try {
    const body = typeof message.body === 'string' ? JSON.parse(message.body) : message.body
    if (body?.sender != null && body.sender !== message.sender) return
    const { transaction: bytes } = decodePeerPayBody(body)
    if (bytes.length < 4 || bytes.length > 4 * 1024 * 1024) return
    const version = new DataView(Uint8Array.from(bytes.slice(0, 4)).buffer).getUint32(0, true)
    if (version !== BEEF_V1 && version !== BEEF_V2) return
    const graph = Beef.fromBinaryStrict(bytes)
    const subject = graph.txs.at(-1)?.txid
    if (!subject || graph.atomicTxid != null || !graph.isAtomic(subject) || !graph.isValid()) return
    // SDK 4.4 permits missing parents unless allowPartial is explicitly false.
    const transaction = graph.findAtomicTransaction(subject)?.toAtomicBEEF(false)
    if (transaction && Transaction.fromAtomicBEEF(transaction).id('hex') === subject) {
      message.body = { ...body, transaction }
    }
  } catch { /* Preserve invalid notices for the regular decoder and settlement checks. */ }
}

/** One receiving client per configured inbox. Keep settlement, origin checks,
 * and sender-derived output validation in the published PeerPay client. */
export class PaymentInbox extends PeerPayClient {
  private readonly relay: string
  private reviewed?: IncomingPayment
  private readonly receiptWrite: { started: boolean; verify?: () => Promise<void> }
  private readonly configuredWallet: PeerPayClientConfig['walletClient']
  private readonly chain: WalletChain
  private readonly receiptOriginator?: string

  constructor({ chain, ...config }: Pick<PeerPayClientConfig, 'walletClient' | 'originator' | 'enableLogging'> & { chain: WalletChain }) {
    // A staging relay alone still selects the SDK's mainnet directory.
    const { messageBoxHost, networkPreset } = resolveWalletEnvironment(chain)
    const receiptWrite: { started: boolean; verify?: () => Promise<void> } = { started: false }
    const walletClient = new Proxy(config.walletClient, {
      get(target, key) {
        const value = Reflect.get(target, key, target)
        if (key === 'internalizeAction') return async (...args: Parameters<typeof target.internalizeAction>) => {
          // A rejected or lost response can still have committed. Once this
          // request starts, only original-credit evidence resolves the result.
          await receiptWrite.verify?.()
          receiptWrite.started = true
          const result = await target.internalizeAction(...args)
          await receiptWrite.verify?.()
          return result
        }
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
    super({ ...config, walletClient, messageBoxHost, networkPreset })
    this.configuredWallet = config.walletClient
    this.chain = chain
    this.receiptOriginator = config.originator
    this.receiptWrite = receiptWrite
    this.relay = messageBoxHost
  }

  // Strict decoding can leave an unreadable notice at the relay. Retain that
  // visible outcome without importing, acknowledging, or reconstructing it.
  async listForReview() {
    const payments: IncomingPayment[] = []
    let offset = 0
    let needsDetails = 0
    for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
      const page = await this.listIncomingPaymentsPage({ host: this.relay, offset, limit: 100 })
      payments.push(...page.payments)
      needsDetails += page.skipped
      if (!page.hasMore) return { payments, needsDetails, moreAvailable: false }
      if (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset) throw new Error('Could not read the next payment page.')
      offset = page.nextOffset
    }
    return { payments, needsDetails, moreAvailable: true }
  }

  override async listMessages(args: Parameters<PeerPayClient['listMessages']>[0]) {
    const rows = await super.listMessages(args)
    if (args.messageBox === STANDARD_PAYMENT_MESSAGEBOX) rows.forEach(normalizeLegacyNotice)
    return rows
  }

  override async listMessagesLite(args: Parameters<PeerPayClient['listMessagesLite']>[0]) {
    const rows = await super.listMessagesLite(args)
    if (args.messageBox === STANDARD_PAYMENT_MESSAGEBOX) {
      // A malformed sibling cannot turn an ambiguous ID into one valid row
      // when the SDK filters unreadable messages.
      if (args.messageId && rows.length > 1) throw new Error('More than one payment shares this notice.')
      rows.forEach(normalizeLegacyNotice)
    }
    return rows
  }

  override async listenForLiveMessages(args: Parameters<PeerPayClient['listenForLiveMessages']>[0]) {
    if (args.messageBox !== STANDARD_PAYMENT_MESSAGEBOX) return super.listenForLiveMessages(args)
    return super.listenForLiveMessages({
      ...args,
      onMessage(message) {
        normalizeLegacyNotice(message)
        args.onMessage(message)
      }
    })
  }

  override async acceptPayment(payment: IncomingPayment) {
    return await this.acceptReviewedPayment(payment)
  }

  /** Keep local selection and SDK source binding on the same client. The
   * guard is checked at the actual wallet write and acknowledgement. */
  async acceptReviewedPayment(payment: IncomingPayment, selection?: () => Promise<void>) {
    if (this.reviewed) throw new Error('A payment is being checked.')
    this.reviewed = payment
    this.receiptWrite.started = false
    let failure: unknown
    let identity: string | undefined
    const verify = async () => {
      if (failure) throw failure
      try {
        await selection?.()
        const current = (await this.configuredWallet.getPublicKey({ identityKey: true }, this.receiptOriginator)).publicKey.toLowerCase()
        const { network } = await this.configuredWallet.getNetwork({}, this.receiptOriginator)
        await selection?.()
        identity ??= current
        if (current !== identity || network !== (this.chain === 'main' ? 'mainnet' : 'testnet')) {
          throw new Error('The receiving wallet changed. Check the original wallet activity.')
        }
      } catch (error) {
        failure = error
        throw error
      }
    }
    this.receiptWrite.verify = verify
    try {
      await verify()
      const result = await super.acceptPayment(payment)
      await verify()
      return result
    }
    catch (error) {
      if (!this.receiptWrite.started) throw new PaymentNotImported()
      if (failure) throw new PaymentReceiptUncertain()
      throw error
    }
    finally { this.reviewed = undefined; this.receiptWrite.started = false; this.receiptWrite.verify = undefined }
  }

  override async findIncomingPaymentsByMessageId(id: string, host = this.relay) {
    if (host !== this.relay) throw new Error('The receiving inbox changed.')
    const rows = await super.findIncomingPaymentsByMessageId(id, host)
    if (this.reviewed && (rows.length !== 1 || !sameNotice(this.reviewed, rows[0]))) {
      throw new Error('The payment changed. Refresh your inbox.')
    }
    return rows
  }

  // A relay may reuse the ID during the wallet write. Recheck after
  // successful settlement before letting the SDK clear that notice.
  override async acknowledgeMessage(args: Parameters<PeerPayClient['acknowledgeMessage']>[0]) {
    if (this.reviewed) {
      await this.receiptWrite.verify?.()
      if (args.messageIds.length !== 1 || args.messageIds[0] !== this.reviewed.messageId) throw new Error('The payment changed.')
      await this.findIncomingPaymentsByMessageId(this.reviewed.messageId, args.host)
    }
    await this.receiptWrite.verify?.()
    return super.acknowledgeMessage({ ...args, host: this.relay })
  }
  protected override async acknowledgeInboxMessage(id: string, host: string, ackRevision?: string) {
    await this.receiptWrite.verify?.()
    return await super.acknowledgeInboxMessage(id, host, ackRevision)
  }

}
