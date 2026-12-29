import 'fake-indexeddb/auto'
import { deleteDB } from 'idb'
import { describe, expect, it, vi } from 'vitest'
import type { IncomingPayment } from '@bsv/message-box-client'
import { LockingScript, PrivateKey, Transaction, UnlockingScript, type WalletInterface } from '@bsv/sdk'
import type { sdk } from '@bsv/wallet-toolbox-client'
import { WalletStorageIdb } from '../../../walletStorageIdb'
import { WalletBackupStorageManager } from '../../../walletStorageConnections'
import { assertPeerPayAcceptanceSucceeded, receiveOnlyWallet, receivePayment } from './peerPayAcceptance'

describe('PeerPay acceptance result', () => {
  it('accepts a confirmed payment result', () => {
    expect(() => assertPeerPayAcceptanceSucceeded({ paymentResult: { accepted: true } })).not.toThrow()
  })

  it('treats the PeerPay error string as a failure', () => {
    expect(() => assertPeerPayAcceptanceSucceeded('Unable to receive payment!')).toThrow(
      'Unable to receive payment!'
    )
  })

  it('rejects a missing acceptance result', () => {
    expect(() => assertPeerPayAcceptanceSucceeded(undefined)).toThrow(
      'PeerPay did not confirm that the payment was accepted'
    )
  })
})

it.each([{}, { paymentResult: {} }, { paymentResult: { accepted: false } }])('requires confirmed receipt', result => {
  expect(() => assertPeerPayAcceptanceSucceeded(result)).toThrow(/did not confirm/)
})

it.each([25, 1999, 2000, 50000])('never retries or issues an outgoing transfer on ambiguous receipt of %s sats', async amount => {
  const payment = { messageId: 'one', token: { amount } } as IncomingPayment
  const client = {
    acceptPayment: vi.fn().mockRejectedValueOnce(new Error('Lost reply')),
    rejectPayment: vi.fn(), listIncomingPayments: vi.fn(), sendPayment: vi.fn()
  }
  await expect(receivePayment(client, payment)).rejects.toThrow('Lost reply')
  expect(client.acceptPayment).toHaveBeenCalledExactlyOnceWith(payment)
  expect(client.listIncomingPayments).not.toHaveBeenCalled()
  expect(client.rejectPayment).not.toHaveBeenCalled()
  expect(client.sendPayment).not.toHaveBeenCalled()
})

function receiptFixture() {
  const source = new Transaction()
  const lockingScript = LockingScript.fromHex('51')
  source.addOutput({ lockingScript, satoshis: 60 })
  const tx = new Transaction()
  tx.addInput({ sourceTransaction: source, sourceOutputIndex: 0, unlockingScript: new UnlockingScript([]) })
  tx.addOutput({ lockingScript, satoshis: 25 })
  tx.addOutput({ lockingScript, satoshis: 25 })
  const customInstructions = { derivationPrefix: 'cHJlZml4', derivationSuffix: 'c3VmZml4' }
  const payment: IncomingPayment = {
    messageId: 'redelivery', sender: PrivateKey.fromHex('02').toPublicKey().toString(),
    token: { amount: 25, outputIndex: 1, transaction: tx.toAtomicBEEF(), customInstructions }
  }
  const credit = {
    txid: tx.id('hex'), vout: 1, satoshis: 25, senderIdentityKey: payment.sender,
    ...customInstructions, spendable: false
  }
  const client = {
    acceptPayment: vi.fn().mockResolvedValue({ paymentResult: { accepted: true } }),
    findIncomingPaymentsByMessageId: vi.fn().mockResolvedValue([payment]),
    acknowledgeMessage: vi.fn().mockResolvedValue('success')
  }
  const inbox = {
    storage: { findOutputs: vi.fn().mockResolvedValue([credit]) },
    host: 'https://inbox.example.com',
    isCurrent: () => true
  }
  return { payment, credit, client, inbox }
}

describe('PeerPay redelivery after reopening', () => {
  it.each(['completed', 'unproven'] as const)('recognizes a spent %s credit through authorized storage and only clears its notice', async status => {
    const { client, payment, credit, inbox } = receiptFixture()
    const local = new WalletStorageIdb({ chain: 'test', feeModel: { model: 'sat/kb', value: 1 }, commissionSatoshis: 0 })
    local.dbName = crypto.randomUUID()
    try {
      await local.migrate('Fixture', '1'.repeat(64))
      const storage = new WalletBackupStorageManager(PrivateKey.fromHex('01').toPublicKey().toString())
      storage.setServices({} as sdk.WalletServices)
      await storage.addWalletStorageProvider(local)
      const { userId } = await storage.getAuth(true)
      const owned = { userId: userId!, created_at: new Date(), updated_at: new Date(), txid: credit.txid, satoshis: 25 }
      const transactionId = await local.insertTransaction({
        ...owned, status, transactionId: 0, reference: 'Zml4dHVyZQ==', description: 'PeerPay payment', isOutgoing: false
      })
      await local.insertOutput({
        ...owned, ...credit, transactionId, outputId: 0, change: true, providedBy: 'storage', purpose: 'change',
        type: 'P2PKH', outputDescription: 'PeerPay credit', lockingScript: [81]
      })
      client.acknowledgeMessage.mockRejectedValueOnce(new Error('Lost acknowledgement'))
      await expect(receivePayment(client, payment, { ...inbox, storage })).resolves.toBe('already-received')
      expect(client.acceptPayment).not.toHaveBeenCalled()
      expect(client.findIncomingPaymentsByMessageId).toHaveBeenCalledExactlyOnceWith(payment.messageId, inbox.host)
      expect(client.acknowledgeMessage).toHaveBeenCalledExactlyOnceWith({ messageIds: [payment.messageId], host: inbox.host })
      const other = { ...payment, token: { ...payment.token, outputIndex: 0 } }
      await expect(receivePayment(client, other, { ...inbox, storage })).resolves.toBe('received')
      expect(client.acceptPayment).toHaveBeenCalledExactlyOnceWith(other)
    } finally {
      await local.destroy()
      await deleteDB(local.dbName)
    }
  })

  it('leaves a replaced notice untouched even if the ID, sender and amount match', async () => {
    const { client, payment, inbox } = receiptFixture()
    client.findIncomingPaymentsByMessageId.mockResolvedValue([{ ...payment, token: { ...payment.token, outputIndex: 0 } }])
    await expect(receivePayment(client, payment, inbox)).resolves.toBe('already-received')
    expect(client.acceptPayment).not.toHaveBeenCalled()
    expect(client.acknowledgeMessage).not.toHaveBeenCalled()
  })

  it('does not credit or dismiss conflicting, unreadable or cross-wallet results', async () => {
    const { client, payment, credit, inbox } = receiptFixture()
    const { findOutputs } = inbox.storage
    findOutputs.mockResolvedValueOnce([credit, credit])
      .mockResolvedValueOnce([{ ...credit, senderIdentityKey: 'other' }])
      .mockResolvedValueOnce([{ ...credit, derivationSuffix: 'AQ==' }])
      .mockRejectedValueOnce(new Error('Offline'))
    for (let index = 0; index < 4; index++) await expect(receivePayment(client, payment, inbox)).rejects.toThrow()
    await expect(receivePayment(client, { ...payment, token: { ...payment.token, amount: 30 } }, inbox)).rejects.toThrow()
    await expect(receivePayment(client, payment, { ...inbox, isCurrent: () => false })).rejects.toThrow()
    expect(client.acceptPayment).not.toHaveBeenCalled()
    expect(client.acknowledgeMessage).not.toHaveBeenCalled()
  })

  it('serializes simultaneous deliveries of one output under different IDs', async () => {
    const { client, payment, inbox } = receiptFixture()
    inbox.storage.findOutputs.mockResolvedValue([])
    const first = receivePayment(client, payment, inbox)
    await expect(receivePayment(client, { ...payment, messageId: 'duplicate' }, inbox)).rejects.toThrow(/being checked/)
    await expect(first).resolves.toBe('received')
    expect(client.acceptPayment).toHaveBeenCalledOnce()
  })

  it('keeps inbox transport unable to spend while letting the wallet receive', async () => {
    const original = { createAction: vi.fn(), signAction: vi.fn(), abortAction: vi.fn(), internalizeAction: vi.fn() }
    const inbox = receiveOnlyWallet(original as unknown as WalletInterface)
    for (const method of ['createAction', 'signAction', 'abortAction'] as const) {
      await expect(inbox[method](undefined)).rejects.toThrow(/cannot spend/)
      expect(original[method]).not.toHaveBeenCalled()
    }
    await inbox.internalizeAction(undefined)
    expect(original.internalizeAction).toHaveBeenCalledOnce()
  })
})
