import assert from 'node:assert/strict'
import { test } from 'vitest'
import { acknowledgement, permitsReceipt, receiptSources } from './receipt-policy.mjs'

const routes = [
  'https://arc.gorillapool.io/v1/tx',
  'https://arc.taal.com/v1/tx',
  'https://api.bitails.io/tx/broadcast/multi',
  'https://api.whatsonchain.com/v1/bsv/main/tx/raw'
]

test('CSP includes the four submission routes observed during PeerPay settlement', () => {
  assert.deepEqual(receiptSources.split(' '), routes)
  assert.equal(acknowledgement, 'https://messagebox.babbage.systems/acknowledgeMessage')
})

test('only an active receipt can submit and acknowledge', () => {
  for (const url of [...routes, acknowledgement]) {
    assert.equal(permitsReceipt(false, 'POST', url), false)
    assert.equal(permitsReceipt(true, 'POST', url), true)
    for (const method of ['GET', 'PUT', 'DELETE']) {
      assert.equal(permitsReceipt(true, method, url), false)
    }
    for (const other of [url + '/extra', url + '?next=1', url.replace('https:', 'http:'),
      url.replace('.io/', '.io.invalid/').replace('.com/', '.com.invalid/').replace('.systems/', '.systems.invalid/')]) {
      assert.equal(permitsReceipt(true, 'POST', other), false)
    }
  }
  assert.equal(permitsReceipt(true, 'POST', 'https://messagebox.babbage.systems/sendMessage'), false)
})
