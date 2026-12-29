import { encodePeerPayBody, type IncomingPayment, type PeerPayClient } from '@bsv/message-box-client'
import { Transaction, type WalletInterface } from '@bsv/sdk'
import { normalizeBRC100ByteArray } from '@bsv/sdk/wallet/BRC100ByteEncoding'
import type { Wallet } from '@bsv/wallet-toolbox-client'
import { notifyWalletActivityCommitted, notifyWalletBalanceUpdated } from '../../../walletBalanceEvents'

export const PEER_PAY_ACCEPTANCE_ERROR_MESSAGE =
  'Receipt unconfirmed. Check your wallet activity before trying again. Do not ask for another payment.'

export const assertPeerPayAcceptanceSucceeded = (result: unknown): void => {
  if (typeof result === 'string') throw new Error(result || 'PeerPay did not accept the payment')
  if ((result as { paymentResult?: { accepted?: boolean } } | null)?.paymentResult?.accepted !== true) {
    throw new Error('PeerPay did not confirm that the payment was accepted')
  }
}

/** The inbox can import a payment. A transport fee challenge must never
 * create an outgoing payment on the user's behalf. */
export function receiveOnlyWallet(wallet: WalletInterface): WalletInterface {
  return new Proxy(wallet, {
    get(target, key) {
      if (key === 'createAction' || key === 'signAction' || key === 'abortAction') {
        return async () => { throw new Error('Checking the inbox cannot spend money.') }
      }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}

export function sameNotice(a: IncomingPayment, b: IncomingPayment): boolean {
  return a.messageId === b.messageId && a.sender === b.sender &&
    encodePeerPayBody(a.token) === encodePeerPayBody(b.token)
}

type Inbox = {
  storage: Pick<Wallet['storage'], 'findOutputs'>
  host: string
  isCurrent: () => boolean
}
type Acceptor = Pick<PeerPayClient, 'acceptPayment'> &
  Partial<Pick<PeerPayClient, 'findIncomingPaymentsByMessageId' | 'acknowledgeMessage'>>

// Use the wallet's actual outpoint, including spent credits. Message IDs
// differ across deliveries and one transaction can pay several recipients.
function paymentPoint({ transaction, outputIndex = 0, amount }: IncomingPayment['token']) {
  const bytes = normalizeBRC100ByteArray(transaction)
  if (!bytes?.length || !Number.isSafeInteger(amount) || amount <= 0 ||
      !Number.isSafeInteger(outputIndex) || outputIndex < 0) throw new Error('Invalid payment output.')
  const tx = Transaction.fromAtomicBEEF(bytes)
  if (tx.outputs[outputIndex]?.satoshis !== amount) throw new Error('Payment amount changed.')
  return { txid: tx.id('hex'), vout: outputIndex }
}

const receiving = new Set<string>()

/** A lost response is ambiguous. Never substitute a newly listed item with
 * the same ID or start an outgoing transaction from the receive action. */
export async function receivePayment(
  client: Acceptor, payment: IncomingPayment, inbox?: Inbox
): Promise<'received' | 'already-received'> {
  let active: string | undefined
  try {
    if (inbox) {
      const { storage, host, isCurrent } = inbox
      const point = paymentPoint(payment.token)
      const key = `${point.txid}.${point.vout}`
      if (receiving.has(key)) throw new Error('This payment is being checked.')
      receiving.add(key)
      active = key
      const rows = await storage.findOutputs({
        partial: point, txStatus: ['completed', 'unproven'], noScript: true, paged: { limit: 2 }
      })
      if (!isCurrent()) throw new Error('The receiving wallet changed.')
      if (rows.length) {
        const [credit] = rows
        const { derivationPrefix, derivationSuffix } = payment.token.customInstructions
        if (rows.length !== 1 || credit.txid !== point.txid || credit.vout !== point.vout ||
            credit.satoshis !== payment.token.amount || credit.senderIdentityKey !== payment.sender ||
            credit.derivationPrefix !== derivationPrefix || credit.derivationSuffix !== derivationSuffix) {
          throw new Error('Check this payment in Activity.')
        }
        // An acknowledgement may have been lost after the credit. Only
        // remove the exact authenticated notice from its original host.
        try {
          const fresh = await client.findIncomingPaymentsByMessageId?.(payment.messageId, host)
          if (fresh?.length === 1 && sameNotice(payment, fresh[0]) && isCurrent()) {
            await client.acknowledgeMessage?.({ messageIds: [payment.messageId], host })
          }
        } catch { /* An offline inbox cannot undo an existing wallet credit. */ }
        return 'already-received'
      }
    }
    assertPeerPayAcceptanceSucceeded(await client.acceptPayment(payment))
    notifyWalletActivityCommitted()
    return 'received'
  } finally {
    if (active) receiving.delete(active)
    notifyWalletBalanceUpdated()
  }
}
