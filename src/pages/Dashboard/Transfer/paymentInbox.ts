import {
  decodePeerPayBody, PeerPayClient, STANDARD_PAYMENT_MESSAGEBOX,
  type IncomingPayment, type PeerMessage, type PeerPayClientConfig
} from '@bsv/message-box-client'
import { BEEF_V1, BEEF_V2, Beef, Transaction } from '@bsv/sdk'
import { resolveWalletEnvironment, type WalletChain } from '../../../config'
import { sameNotice, PaymentNotImported } from './peerPayAcceptance'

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
  private readonly receiptWrite: { started: boolean }

  constructor({ chain, ...config }: Pick<PeerPayClientConfig, 'walletClient' | 'originator' | 'enableLogging'> & { chain: WalletChain }) {
    // A staging relay alone still selects the SDK's mainnet directory.
    const { messageBoxHost, networkPreset } = resolveWalletEnvironment(chain)
    const receiptWrite = { started: false }
    const walletClient = new Proxy(config.walletClient, {
      get(target, key) {
        const value = Reflect.get(target, key, target)
        if (key === 'internalizeAction') return async (...args: Parameters<typeof target.internalizeAction>) => {
          // A rejected or lost response can still have committed. Once this
          // request starts, only original-credit evidence resolves the result.
          receiptWrite.started = true
          return await target.internalizeAction(...args)
        }
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
    super({ ...config, walletClient, messageBoxHost, networkPreset })
    this.receiptWrite = receiptWrite
    this.relay = messageBoxHost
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
    if (this.reviewed) throw new Error('A payment is being checked.')
    this.reviewed = payment
    this.receiptWrite.started = false
    try { return await super.acceptPayment(payment) }
    catch (error) {
      if (!this.receiptWrite.started) throw new PaymentNotImported()
      throw error
    }
    finally { this.reviewed = undefined; this.receiptWrite.started = false }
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
      if (args.messageIds.length !== 1 || args.messageIds[0] !== this.reviewed.messageId) throw new Error('The payment changed.')
      await this.findIncomingPaymentsByMessageId(this.reviewed.messageId, args.host)
    }
    return super.acknowledgeMessage({ ...args, host: this.relay })
  }
}
