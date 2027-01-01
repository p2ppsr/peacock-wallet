import 'fake-indexeddb/auto'
import { deleteDB } from 'idb'
import { describe, expect, it, vi } from 'vitest'
import type { IncomingPayment } from '@bsv/message-box-client'
import { LockingScript, PrivateKey, Transaction, UnlockingScript, type WalletInterface } from '@bsv/sdk'
import type { sdk } from '@bsv/wallet-toolbox-client'
import { WalletStorageIdb } from '../../../walletStorageIdb'
import { WalletBackupStorageManager } from '../../../walletStorageConnections'
import { assertPeerPayAcceptanceSucceeded, receiveOnlyWallet, receivePayment, mergeNotices, paymentOutput, reviewIncomingPayments, PaymentNotImported } from './peerPayAcceptance'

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
    ...customInstructions, userId: 4, spendable: false
  }
  const client = {
    acceptPayment: vi.fn().mockResolvedValue({ paymentResult: { accepted: true } }),
    findIncomingPaymentsByMessageId: vi.fn().mockResolvedValue([payment]),
    acknowledgeMessage: vi.fn().mockResolvedValue('success')
  }
  const inbox = {
    storage: { findOutputs: vi.fn().mockResolvedValue([credit]), getAuth: vi.fn().mockResolvedValue({userId:4}) },
    isCurrent: () => true
  }
  return { payment, credit, client, inbox }
}

describe('PeerPay redelivery after reopening', () => {
  it('classifies an unreadable preflight as no import and allows review after storage recovers', async () => {
    const { client, payment, inbox, credit } = receiptFixture()
    inbox.storage.findOutputs.mockRejectedValueOnce(new Error('Storage unavailable'))
    await expect(receivePayment(client, payment, inbox)).rejects.toBeInstanceOf(PaymentNotImported)
    expect(client.acceptPayment).not.toHaveBeenCalled()
    inbox.storage.findOutputs.mockResolvedValueOnce([]).mockResolvedValueOnce([credit])
    await expect(receivePayment(client, payment, inbox)).resolves.toBe('received')
    expect(client.acceptPayment).toHaveBeenCalledExactlyOnceWith(payment)
  })

  it.each(['owner unavailable', 'owner changed', 'selection changed', 'invalid output'] as const)(
    'classifies %s before acceptance as no import', async condition => {
      const { client, payment, inbox } = receiptFixture()
      if (condition === 'owner unavailable') inbox.storage.getAuth.mockRejectedValueOnce(new Error('Offline'))
      if (condition === 'owner changed') inbox.storage.getAuth.mockResolvedValueOnce({ userId: 4 }).mockResolvedValue({ userId: 5 })
      if (condition === 'selection changed') inbox.isCurrent = () => false
      const candidate = condition === 'invalid output' ? { ...payment, token: { ...payment.token, amount: 30 } } : payment
      await expect(receivePayment(client, candidate, inbox)).rejects.toBeInstanceOf(PaymentNotImported)
      expect(client.acceptPayment).not.toHaveBeenCalled()
      expect(client.acknowledgeMessage).not.toHaveBeenCalled()
    }
  )

  it.each(['missing', 'unreadable'] as const)('keeps %s credit uncertain after acceptance starts', async condition => {
    const { client, payment, inbox } = receiptFixture()
    inbox.storage.findOutputs.mockResolvedValueOnce([])
    if (condition === 'missing') inbox.storage.findOutputs.mockResolvedValue([])
    else inbox.storage.findOutputs.mockRejectedValue(new Error('Storage unavailable'))
    const error = await receivePayment(client, payment, inbox).catch(error => error)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(PaymentNotImported)
    expect(client.acceptPayment).toHaveBeenCalledExactlyOnceWith(payment)
  })

  it('keeps distinct live payments under a reused ID and the latest object for the same delivery', () => {
    const { payment } = receiptFixture()
    const other = { ...payment, token: { ...payment.token, outputIndex: 0 } }
    const repeated = structuredClone(other)
    const merged = mergeNotices([payment], [other, repeated])
    expect(merged).toHaveLength(2)
    expect(merged[0]).toBe(payment)
    expect(merged[1]).toBe(repeated)
    expect(paymentOutput(payment)).not.toBe(paymentOutput(other))
    expect(paymentOutput({ ...payment, messageId: 'new' })).toBe(paymentOutput(payment))
  })

  it('does not offer receipt when the output amount or proof cannot be verified', () => {
    const { payment } = receiptFixture()
    expect(paymentOutput({ ...payment, token: { ...payment.token, amount: 99 } })).toBeUndefined()
    expect(paymentOutput({ ...payment, token: { ...payment.token, transaction: [] } })).toBeUndefined()
  })

  it.each(['completed', 'unproven'] as const)('recognizes a spent %s credit without deleting a different payment by ID', async status => {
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
        ...owned, ...credit, userId, transactionId, outputId: 0, change: true, providedBy: 'storage', purpose: 'change',
        type: 'P2PKH', outputDescription: 'PeerPay credit', lockingScript: [81]
      })
      const reopened = { ...inbox, storage }
      const other = { ...payment, token: { ...payment.token, outputIndex: 0 } }
      const repeated = { ...payment, messageId: 'delivery-two' }
      const changed = { ...payment, token: { ...payment.token, customInstructions: {
        ...payment.token.customInstructions, derivationSuffix: 'dHdv'
      } } }
      for (const notices of [mergeNotices([payment], [other, changed]), [repeated, other, changed]]) {
        await expect(reviewIncomingPayments(notices, reopened)).resolves.toEqual({
          pending: [other], credited: [notices[0]], uncertain: [changed],
        })
      }
      await expect(receivePayment(client, payment, reopened)).resolves.toBe('already-received')
      expect(client.acceptPayment).not.toHaveBeenCalled()
      expect(client.findIncomingPaymentsByMessageId).not.toHaveBeenCalled()
      expect(client.acknowledgeMessage).not.toHaveBeenCalled()
      client.acceptPayment.mockImplementationOnce(async () => {
        await local.insertOutput({...owned,...credit,userId, vout:0, transactionId, outputId:0,change:true,providedBy:'storage',purpose:'change',type:'P2PKH',outputDescription:'Second payment',lockingScript:[81]})
        return {paymentResult:{accepted:true}}
      })
      await expect(receivePayment(client, other, { ...inbox, storage })).resolves.toBe('received')
      expect(client.acceptPayment).toHaveBeenCalledExactlyOnceWith(other)
    } finally {
      await local.destroy()
      await deleteDB(local.dbName)
    }
  })

  it('does not treat a missing owner, unreadable receipt or changed session as evidence either way', async () => {
    const { payment, credit, inbox } = receiptFixture()
    const { findOutputs } = inbox.storage
    const getAuth = vi.fn().mockResolvedValue({ userId: 4 })
    const review = () => reviewIncomingPayments([payment], { storage: { findOutputs, getAuth }, isCurrent: inbox.isCurrent })
    getAuth.mockRejectedValueOnce(new Error('Offline'))
    findOutputs.mockRejectedValueOnce(new Error('Read failed'))
      .mockResolvedValueOnce([{ ...credit, userId: 5 }])
      .mockResolvedValueOnce([credit, credit])
      .mockResolvedValueOnce([{ ...credit, userId: 4, senderIdentityKey: 'other' }])
    for (let i = 0; i < 5; i++) {
      expect(await review()).toEqual({ pending: [], credited: [], uncertain: [payment] })
    }
    inbox.isCurrent = () => false
    expect(await review()).toEqual({ pending: [], credited: [], uncertain: [payment] })
    expect(findOutputs).toHaveBeenCalledTimes(4)
  })

  it('bounds remote reads and preserves unrelated payments when one credit read fails', async () => {
    const { payment } = receiptFixture()
    let active = 0
    let max = 0
    const storage = {
      getAuth: vi.fn().mockResolvedValue({ userId: 4 }),
      findOutputs: vi.fn(async (): Promise<[]> => {
        max = Math.max(max, ++active)
        await Promise.resolve()
        active--
        return []
      }).mockRejectedValueOnce(new Error('Offline')),
    }
    const notices = Array.from({ length: 10 }, (_, i) => ({ ...payment, messageId: String(i) }))
    const result = await reviewIncomingPayments(notices, { storage, isCurrent: () => true })
    expect(result).toEqual({ pending: notices.slice(1), uncertain: [notices[0]], credited: [] })
    expect(max).toBe(4)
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

  it.each(['absent', 'duplicate', 'other sender', 'other profile', 'unreadable'])('leaves a lost response unconfirmed on %s credit evidence', async condition => {
    const { client, payment, inbox, credit } = receiptFixture()
    client.acceptPayment.mockRejectedValueOnce(new Error('Response lost'))
    inbox.storage.findOutputs.mockResolvedValueOnce([])
    if (condition === 'absent') inbox.storage.findOutputs.mockResolvedValueOnce([])
    if (condition === 'duplicate') inbox.storage.findOutputs.mockResolvedValueOnce([credit, credit])
    if (condition === 'other sender') inbox.storage.findOutputs.mockResolvedValueOnce([{ ...credit, senderIdentityKey: 'other' }])
    if (condition === 'other profile') inbox.isCurrent = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false)
    if (condition === 'unreadable') inbox.storage.findOutputs.mockRejectedValueOnce(new Error('Offline'))
    await expect(receivePayment(client, payment, inbox)).rejects.toThrow()
    expect(client.acceptPayment).toHaveBeenCalledOnce()
    expect(client.acknowledgeMessage).not.toHaveBeenCalled()
  })

  it.each(['wrong', 'missing'])('does not report a %s-owner row as a receipt at click time', async condition => {
    const { client, payment, inbox, credit } = receiptFixture()
    const row = { ...credit, userId: condition === 'wrong' ? 5 : undefined }
    inbox.storage.findOutputs.mockResolvedValueOnce([row])
    await expect(receivePayment(client, payment, inbox)).rejects.toThrow()
    expect(client.acceptPayment).not.toHaveBeenCalled()
  })

  it.each(['wrong', 'missing'])('does not report a %s-owner row after a lost write', async condition => {
    const { client, payment, inbox, credit } = receiptFixture()
    const row = {...credit, userId:condition === 'wrong' ? 5 : undefined}
    inbox.storage.findOutputs.mockResolvedValueOnce([]).mockResolvedValueOnce([row])
    client.acceptPayment.mockRejectedValueOnce(new Error('Response lost'))
    await expect(receivePayment(client, payment, inbox)).rejects.toThrow()
    expect(client.acceptPayment).toHaveBeenCalledOnce()
  })

  it('retains one owner through both reads after a lost response', async () => {
    const { client, payment, inbox, credit } = receiptFixture()
    inbox.storage.findOutputs.mockResolvedValueOnce([]).mockResolvedValueOnce([{...credit, userId:5}])
    client.acceptPayment.mockRejectedValueOnce(new Error('Response lost'))
    inbox.storage.getAuth.mockResolvedValueOnce({userId:4}).mockResolvedValueOnce({userId:4})
      .mockResolvedValueOnce({userId:4}).mockResolvedValue({userId:5})
    await expect(receivePayment(client,payment,inbox)).rejects.toThrow(/wallet changed/)
    expect(client.acceptPayment).toHaveBeenCalledOnce()
    expect(inbox.storage.findOutputs).toHaveBeenCalledTimes(1)
  })

  it('checks session selection after the awaited owner read completes', async () => {
    const { client, payment, inbox } = receiptFixture()
    let current = true
    inbox.isCurrent = () => current
    inbox.storage.getAuth.mockImplementationOnce(async () => ({userId:4}))
      .mockImplementationOnce(async () => ({userId:4}))
      .mockImplementationOnce(async () => {current=false;return {userId:4}})
    await expect(receivePayment(client,payment,inbox)).rejects.toThrow(/wallet changed/)
    expect(client.acceptPayment).not.toHaveBeenCalled()
  })

  it('does not report a completed response on a newly selected owner', async () => {
    const { client, payment, inbox } = receiptFixture()
    inbox.storage.findOutputs.mockResolvedValue([])
    client.acceptPayment.mockImplementationOnce(async () => {
      inbox.storage.getAuth.mockResolvedValue({userId:5})
      return {paymentResult:{accepted:true}}
    })
    await expect(receivePayment(client,payment,inbox)).rejects.toThrow(/wallet changed/)
    expect(client.acceptPayment).toHaveBeenCalledOnce()
  })

  it.each(['absent','wrong owner','missing owner'])('keeps an accepted reply unresolved with %s receipt evidence', async condition => {
    const { client, payment, inbox, credit } = receiptFixture()
    inbox.storage.findOutputs.mockResolvedValueOnce([])
    if (condition === 'absent') inbox.storage.findOutputs.mockResolvedValue([])
    if (condition === 'wrong owner') inbox.storage.findOutputs.mockResolvedValue([{...credit,userId:5}])
    if (condition === 'missing owner') inbox.storage.findOutputs.mockResolvedValue([{...credit,userId:undefined}])
    await expect(receivePayment(client,payment,inbox)).rejects.toThrow()
    expect(client.acceptPayment).toHaveBeenCalledOnce()
  })

  it('serializes simultaneous deliveries of one output under different IDs', async () => {
    const { client, payment, inbox } = receiptFixture()
    inbox.storage.findOutputs.mockResolvedValueOnce([])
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
