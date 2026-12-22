import type { IncomingPayment, PeerPayClient } from '@bsv/message-box-client'
import { notifyWalletActivityCommitted, notifyWalletBalanceUpdated } from '../../../walletBalanceEvents'

export const PEER_PAY_ACCEPTANCE_ERROR_MESSAGE =
  'Receipt unconfirmed. Check your wallet activity before trying again. Do not ask for another payment.'

export const assertPeerPayAcceptanceSucceeded = (result: unknown): void => {
  if (typeof result === 'string') throw new Error(result || 'PeerPay did not accept the payment')
  if ((result as { paymentResult?: { accepted?: boolean } } | null)?.paymentResult?.accepted !== true) {
    throw new Error('PeerPay did not confirm that the payment was accepted')
  }
}

/** A lost response is ambiguous. Never substitute a newly listed item with
 * the same ID or start an outgoing transaction from the receive action. */
export async function receivePayment(
  client: Pick<PeerPayClient, 'acceptPayment'>, payment: IncomingPayment
): Promise<void> {
  try {
    assertPeerPayAcceptanceSucceeded(await client.acceptPayment(payment))
    notifyWalletActivityCommitted()
  } finally {
    notifyWalletBalanceUpdated()
  }
}
