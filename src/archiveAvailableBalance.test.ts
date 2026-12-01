import 'fake-indexeddb/auto'
import { LockingScript, Transaction, UnlockingScript, Utils } from '@bsv/sdk'
import { describe, expect, it } from 'vitest'
import { reviewArchiveBalance } from './archiveAvailableBalance'
import { portabilityFixture } from './walletPortabilityFixture'
import { canonicalArchiveJson, encodeArchive } from './walletPortability'
import { prepareArchiveActivation, prepareArchiveImport } from './walletPortabilityStore'

function changeHistory(linked: boolean) {
  const archive = portabilityFixture()
  archive.sourceStorage.chain = 'ttn'
  const lockingScript = LockingScript.fromASM('OP_TRUE')
  const amounts = [260, 170, 114]
  const received = new Transaction(1, [], amounts.map(satoshis => ({ satoshis, lockingScript })), 0)
  const receiveId = received.id('hex')
  const sent = new Transaction(1, [0, 1].map(sourceOutputIndex => ({
    sourceTXID: receiveId, sourceOutputIndex, unlockingScript: new UnlockingScript(), sequence: 0xffffffff
  })), [{ satoshis: 425, lockingScript }], 0)
  const original = archive.tables.transactions[0]
  original.rawTx = Utils.toBase64(received.toBinary())
  original.txid = receiveId
  Object.assign(archive.tables.provenTxs[0], { txid: receiveId, merkleRoot: receiveId, rawTx: original.rawTx })
  Object.assign(archive.tables.provenTxReqs[0], { txid: receiveId, rawTx: original.rawTx })
  const spend: typeof original = { ...original, transactionId: 2, txid: sent.id('hex'), rawTx: Utils.toBase64(sent.toBinary()),
    status: 'unproven', isOutgoing: true, reference: btoa('spend'), description: 'Recorded spend' }
  delete spend.provenTxId
  archive.tables.transactions.push(spend)
  const source = archive.tables.outputs[0]
  archive.tables.outputs = amounts.map((satoshis, vout) => ({
    ...source, outputId: vout + 1, vout, satoshis, txid: receiveId, change: true, spendable: true,
    type: 'P2PKH', providedBy: 'storage', purpose: 'change', ...(linked && vout < 2 ? { spentBy: 2 } : {})
  }))
  return archive
}

describe('archived available funds', () => {
  it('counts only unused managed outputs with matching recorded inputs and covers all chain names', () => {
    const data = changeHistory(true)
    for (const chain of ['main', 'test', 'ttn']) {
      data.sourceStorage.chain = chain
      expect(reviewArchiveBalance(data)).toEqual({ availableSats: 114, reconstructedSats: 114, consistent: true })
    }
    const source = data.tables.transactions[0]
    delete source.rawTx // Packed source transaction can be read from the retained proof.
    expect(reviewArchiveBalance(data).consistent).toBe(true)
  })

  it('rejects a missing source, a wrong coin amount, or a link to a different spender', () => {
    for (const change of [
      (data: ReturnType<typeof changeHistory>) => { delete data.tables.transactions[1].rawTx },
      (data: ReturnType<typeof changeHistory>) => { data.tables.outputs[2].satoshis = 500 },
      (data: ReturnType<typeof changeHistory>) => { data.tables.outputs[0].spentBy = 1 }
    ]) {
      const data = changeHistory(true)
      change(data)
      expect(reviewArchiveBalance(data).consistent).toBe(false)
    }
  })

  it.each(['brc38', 'brc39'] as const)('retains the original %s file and blocks activation if recorded inputs already spent a flagged output', async format => {
    const data = changeHistory(false)
    const before = canonicalArchiveJson(data)
    const bytes = await encodeArchive(data, format, 'offline fixture only')
    const job = await prepareArchiveImport(new Blob([new Uint8Array(bytes)]), 'wallet-data', 'offline fixture only', () => {})
    expect(job.balanceReview).toEqual({ availableSats: 544, reconstructedSats: 114, consistent: false })
    await expect(prepareArchiveActivation(job.id, () => {})).rejects.toMatchObject({ code: 'balance' })
    expect(canonicalArchiveJson(data)).toBe(before)
  })

  it('activates a checked copy after reading its exact available total from real storage', async () => {
    const data = changeHistory(true)
    const job = await prepareArchiveImport(new Blob([canonicalArchiveJson(data)]), 'wallet-data', '', () => {})
    const active = await prepareArchiveActivation(job.id, () => {})
    expect(active.balanceReview).toEqual({ availableSats: 114, reconstructedSats: 114, consistent: true })
    expect(active.activationDatabaseName).toBeTruthy()
  })
})
