import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkAzureSigningLeaf, checkProfileOid } from './verify-profile.mjs'
import { targets, verifyTarget } from './targets.mjs'

const company = 'Peer to Peer Privacy Systems Research LLC'
const code = '1.3.6.1.5.5.7.3.3'
const trust = '1.3.6.1.4.1.311.97.1.0'
const fixtureProfile = '1.3.6.1.4.1.311.97.123.456.789.777'
const cert = (ekus = [code, trust, fixtureProfile], org = company) => ({
  ca: false, keyUsage: ekus, toLegacyObject: () => ({ subject: { CN: company, O: org } })
})

test('rotating leaf requires the verified organization, public trust, and the distinct profile', () => {
  checkAzureSigningLeaf(cert(), fixtureProfile)
  for (const oid of [undefined, trust, code, '1.3.6.1.4.1.311.97.bad']) {
    assert.throws(() => checkProfileOid(oid))
  }
  for (const usages of [[code, trust], [code, fixtureProfile], [trust, fixtureProfile],
    [code, trust, fixtureProfile, '1.3.6.1.4.1.311.10.3.13']]) {
    assert.throws(() => checkAzureSigningLeaf(cert(usages), fixtureProfile))
  }
  assert.throws(() => checkAzureSigningLeaf(cert(undefined, 'Another Publisher'), fixtureProfile))
  assert.throws(() => checkAzureSigningLeaf(cert(undefined, 'Peer to Peer Privacy Systems Research, LLC'), fixtureProfile), /publisher/)
  assert.throws(() => checkAzureSigningLeaf({ ...cert(), ca: true }, fixtureProfile))
})
test('the generic and native format targets accept only their own Peacock updater', () => {
  assert.equal(targets.length, 6)
  verifyTarget('windows-x86_64', 'user-wallet-updater-windows-x86_64.exe')
  verifyTarget('windows-x86_64-nsis', 'user-wallet-updater-windows-x86_64.exe')
  verifyTarget('windows-x86_64-msi', 'user-wallet-updater-windows-x86_64.msi')
  for (const file of ['other-wallet-updater-windows-x86_64.msi', 'user-wallet-updater-windows-x86_64.exe',
    'https://example.com/user-wallet-updater-windows-x86_64.msi', '../user-wallet-updater-windows-x86_64.msi']) {
    assert.throws(() => verifyTarget('windows-x86_64-msi', file))
  }
  assert.throws(() => verifyTarget('__proto__', 'unrelated.exe'))
})
