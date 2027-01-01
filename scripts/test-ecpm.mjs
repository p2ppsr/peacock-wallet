import assert from 'node:assert/strict'
import { readFile, writeFile, unlink } from 'node:fs/promises'
import ts from 'typescript'
import { KeyDeriver, PrivateKey, ProtoWallet, WalletWireProcessor, WalletWireTransceiver } from '@bsv/sdk'
import { WalletPermissionsManager } from '@bsv/wallet-toolbox-client'

const source = new URL('../src/ecpm/ecpmSession.ts', import.meta.url)
const compiled = new URL('./.ecpm-release-test.mjs', import.meta.url)
const waitForPrompt = async session => {
  for (let i = 0; i < 20; i++) {
    const prompt = session.getSnapshot()
    if (prompt) return prompt
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail('The expected protected request did not open a prompt')
}
await writeFile(compiled, ts.transpileModule(await readFile(source, 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
}).outputText)
const originalFetch = globalThis.fetch
try {
  const { EcpmSession } = await import(compiled.href)
  globalThis.fetch = async () => { throw new Error('OFFLINE_ONLY') }
  const keyDeriver = new KeyDeriver(new PrivateKey(17))
  const point = new PrivateKey(31).toPublicKey().toString()
  const underlying = new ProtoWallet(keyDeriver)
  underlying.listOutputs = async () => ({ totalOutputs: 0, outputs: [] })
  const origin = 'game.example'
  const args = (operation = 'apply', encodedPoint = point, extra = {}) => ({
    protocolID: [2, `p ecpm ${operation} ${encodedPoint} shuffle deck`],
    keyID: 'deck mask', counterparty: 'self', ...extra
  })

  const session = new EcpmSession()
  let manager
  let promptCount = 0
  const host = session.replace({ keyDeriver }, () => manager)
  manager = new WalletPermissionsManager(underlying, 'wallet.local', { permissionModules: { ecpm: host } })
  manager.bindCallback('onProtocolPermissionRequested', async ({ requestID, protocolID, originator, ...request }) => {
    promptCount++
    assert.deepEqual(protocolID, [2, 'p ecpm shuffle deck'])
    assert.equal(request.counterparty, 'self')
    if (originator === origin) await manager.grantPermission({ requestID, ephemeral: true })
    else await manager.denyPermission(requestID)
  })

  await assert.rejects(manager.getPublicKey(args('apply', point, { seekPermission: false }), origin))
  assert.equal(promptCount, 0, 'an application no-prompt request may not request a new permission')
  const wire = new WalletWireTransceiver(new WalletWireProcessor(manager))
  const { publicKey: masked } = await wire.getPublicKey(args(), origin)
  assert.notEqual(masked, point)
  assert.equal(promptCount, 1)
  assert.equal((await wire.getPublicKey(args('remove', masked), origin)).publicKey, point)
  await assert.rejects(manager.getPublicKey(args('apply', point, { seekPermission: false }), 'other.example'))
  assert.equal(promptCount, 2, 'ephemeral approvals apply only once, and no-prompt probes stay silent')
  await assert.rejects(manager.getPublicKey(args(), 'other.example'), error => error.code === 1)
  assert.equal(promptCount, 3, 'an ordinary denial is bridged as a wallet failure')
  session.dispose()
  await assert.rejects(manager.getPublicKey(args(), origin), /wallet session changed/)

  const grants = new Set([origin])
  const authorizeInputs = []
  const policy = {
    ensureProtocolPermission: async request => {
      authorizeInputs.push(request)
      return grants.has(request.originator)
    }
  }
  let keyRequests = 0
  const protectedSession = new EcpmSession()
  const unsubscribe = protectedSession.subscribe(() => {})
  const protectedModule = protectedSession.replace({
    keyDeriver,
    privilegedKeyManager: {
      getPrivilegedKey: async reason => {
        assert.equal(reason, 'Use protected deck key')
        keyRequests++
        return new PrivateKey(23)
      }
    }
  }, () => policy)
  const protectedManager = new WalletPermissionsManager(underlying, 'wallet.local', { permissionModules: { ecpm: protectedModule } })
  const granted = args('apply', point, { seekPermission: false })
  await protectedManager.getPublicKey(granted, origin)
  grants.delete(origin)
  await assert.rejects(protectedManager.getPublicKey(granted, origin))
  assert.ok(authorizeInputs.every(input => !input.seekPermission))
  assert.equal(authorizeInputs.length, 2, 'both calls reach the current host policy without a module cache')

  const protectedArgs = args('apply', point, { privileged: true, privilegedReason: 'Use protected deck key' })
  await assert.rejects(protectedManager.getPublicKey({ ...protectedArgs, seekPermission: false }, origin))
  assert.equal(keyRequests, 0)
  assert.equal(protectedSession.getSnapshot(), null)
  const approved = protectedManager.getPublicKey(protectedArgs, origin)
  const prompt = await waitForPrompt(protectedSession)
  prompt.answer(true)
  assert.ok((await approved).publicKey)
  assert.equal(keyRequests, 1)
  const abandoned = protectedManager.getPublicKey(protectedArgs, origin)
  const rejected = assert.rejects(abandoned)
  await waitForPrompt(protectedSession)
  protectedSession.dispose()
  await rejected
  unsubscribe()
  assert.equal(keyRequests, 1, 'profile teardown must not unlock a pending protected request')
  // Drive the published PM's manifest and grouped grant broker. Only fixture
  // manifest bytes are supplied; the module and permission checks are real.
  const fixtureOrigin = 'localhost:4242'
  const feature = [2, 'p ecpm shuffle deck']
  const transcript = [2, 'shuffle transcript']
  const manifest = {metanet: {groupPermissions: {protocolPermissions: [
    {protocolID: feature, counterparty: 'self', description: 'Mask game data'},
    {protocolID: transcript, counterparty: 'self', description: 'Sign the transcript'}
  ]}}}
  globalThis.fetch = async input => {
    assert.equal(String(input), 'http://localhost/manifest.json', 'the published manager normalizes the origin before loading its manifest')
    return Response.json(manifest)
  }
  const groupedSession = new EcpmSession()
  let groupedManager, groupPrompts = 0, singlePrompts = 0
  const groupedModule = groupedSession.replace({keyDeriver}, () => groupedManager)
  groupedManager = new WalletPermissionsManager(underlying, 'wallet.local', {
    permissionModules: {ecpm: groupedModule}, seekGroupedPermission: true
  })
  groupedManager.bindCallback('onProtocolPermissionRequested', async ({requestID}) => {
    singlePrompts++
    await groupedManager.denyPermission(requestID)
  })
  groupedManager.bindCallback('onGroupedPermissionRequested', async request => {
    groupPrompts++
    assert.deepEqual(request.permissions.protocolPermissions.map(p => p.protocolID), [feature, transcript])
    await groupedManager.grantGroupedPermission({requestID: request.requestID, granted: request.permissions, sessionDurationMs: 60_000})
  })
  await groupedManager.getPublicKey(args(), fixtureOrigin)
  assert.equal(groupPrompts, 1)
  assert.equal(singlePrompts, 0)
  await groupedManager.createSignature({protocolID: transcript, keyID: 'transcript', counterparty: 'self', data: [1,2,3], seekPermission: false}, fixtureOrigin)
  await groupedManager.getPublicKey(args('apply', point, {seekPermission: false}), fixtureOrigin)
  assert.equal(groupPrompts, 1, 'one BRC-116 group covers only the declared feature and transcript')
  await assert.rejects(groupedManager.ensureSpendingAuthorization({originator: fixtureOrigin, satoshis: 1, seekPermission: false}))
  assert.ok(groupedManager.revokeSessionPermissions(fixtureOrigin) > 0)
  await assert.rejects(groupedManager.getPublicKey(args('apply', point, {seekPermission: false}), fixtureOrigin))
  assert.equal(groupPrompts, 1, 'revoked no-prompt access never opens another group')

  // Ask each time is exercised against the mounted wallet provider, which
  // owns the existing grouped-prompt cooldown. A bare PM may visit both its
  // peer-group and app-group brokers before the individual fallback.

  // Scoped Action Label permissions must not silently grant history access.
  // These are public host grants; no transaction or permission token is made.
  const labels = new WalletPermissionsManager(underlying, 'wallet.local', {differentiateActionLabelOperations: true, seekGroupedPermission: false})
  let labelPrompts = 0
  labels.bindCallback('onProtocolPermissionRequested', async request => {
    labelPrompts++
    assert.deepEqual(request.protocolID, [1, 'admin label apply invoices'])
    await labels.grantPermission({requestID: request.requestID, sessionDurationMs: 60_000})
  })
  await labels.ensureLabelAccess({originator: fixtureOrigin, label: 'invoices', usageType: 'apply', seekPermission: true})
  await labels.ensureLabelAccess({originator: fixtureOrigin, label: 'invoices', usageType: 'apply', seekPermission: false})
  await assert.rejects(labels.ensureLabelAccess({originator: fixtureOrigin, label: 'invoices', usageType: 'list', seekPermission: false}))
  assert.equal(labelPrompts, 1, 'applying labels cannot authorize reading labeled history')
  const legacyLabels = new WalletPermissionsManager(underlying, 'wallet.local', {differentiateActionLabelOperations: true, seekGroupedPermission: false})
  legacyLabels.bindCallback('onProtocolPermissionRequested', async request => {
    assert.deepEqual(request.protocolID, [1, 'action label legacy invoices'])
    await legacyLabels.grantPermission({requestID: request.requestID, sessionDurationMs: 60_000})
  })
  await legacyLabels.ensureProtocolPermission({originator: fixtureOrigin, privileged: false, protocolID: [1, 'action label legacy invoices'], counterparty: '', seekPermission: true})
  await legacyLabels.ensureLabelAccess({originator: fixtureOrigin, label: 'legacy invoices', usageType: 'apply', seekPermission: false})
  await legacyLabels.ensureLabelAccess({originator: fixtureOrigin, label: 'legacy invoices', usageType: 'list', seekPermission: false})

  // The counterparty approval path uses the same canonical feature scope.
  const peer = new PrivateKey(23).toPublicKey().toString()
  globalThis.fetch = async () => Response.json({metanet: {counterpartyPermissions: {protocols: [
    {protocolName: feature[1], description: 'Mask game data'},
    {protocolName: transcript[1], description: 'Sign the transcript'}
  ]}}})
  const peerSession = new EcpmSession()
  let peerManager, peerPrompts = 0
  const peerModule = peerSession.replace({keyDeriver}, () => peerManager)
  peerManager = new WalletPermissionsManager(underlying, 'wallet.local', {permissionModules: {ecpm: peerModule}, seekGroupedPermission: true})
  peerManager.bindCallback('onCounterpartyPermissionRequested', async request => {
    peerPrompts++
    assert.equal(request.counterparty, peer)
    await peerManager.grantCounterpartyPermission({requestID: request.requestID, granted: request.permissions, sessionDurationMs: 60_000})
  })
  await peerManager.getPublicKey({...args(), counterparty: peer}, fixtureOrigin)
  await peerManager.getPublicKey({...args('apply', point, {seekPermission: false}), counterparty: peer}, fixtureOrigin)
  assert.equal(peerPrompts, 1)
  peerManager.revokeSessionPermissions(fixtureOrigin)
  await assert.rejects(peerManager.getPublicKey({...args('apply', point, {seekPermission: false}), counterparty: peer}, fixtureOrigin))
  assert.equal(peerPrompts, 1, 'revoked PAT scope stays silent and refused')

  // A module can produce its own result, so dispose must fence the result
  // even when ordinary approval was already awaiting the user.
  const delayedSession = new EcpmSession()
  let finishApproval, enteredApproval
  const entered = new Promise(resolve => {enteredApproval = resolve})
  const approval = new Promise(resolve => {finishApproval = resolve})
  const delayedModule = delayedSession.replace({keyDeriver}, () => ({ensureProtocolPermission: async () => {enteredApproval(); await approval; return true}}))
  const delayedManager = new WalletPermissionsManager(underlying, 'wallet.local', {permissionModules: {ecpm: delayedModule}})
  const delayed = delayedManager.getPublicKey(args(), origin)
  const delayedRejected = assert.rejects(delayed, /wallet session changed/)
  await entered
  delayedSession.dispose()
  finishApproval()
  await delayedRejected

  const absentSession = new EcpmSession()
  const stopAbsent = absentSession.subscribe(() => {})
  const absentModule = absentSession.replace({keyDeriver}, () => policy)
  const absentManager = new WalletPermissionsManager(underlying, 'wallet.local', {permissionModules: {ecpm: absentModule}})
  await assert.rejects(absentManager.getPublicKey(protectedArgs, origin), /protected-key access is not supported/)
  assert.equal(absentSession.getSnapshot(), null, 'unsupported protected access refuses before an impossible approval')
  absentSession.dispose(); stopAbsent()

  // Peacock deliberately has no privileged-key unlock. An approved protected
  // prompt must fail without an ordinary-key fallback.
  const unsupportedSession = new EcpmSession()
  const stopUnsupported = unsupportedSession.subscribe(() => {})
  let disabledUnlocks = 0
  const unsupportedModule = unsupportedSession.replace({keyDeriver, privilegedKeyManager: {getPrivilegedKey: async () => {
    disabledUnlocks++
    throw new Error('Privileged operations are not supported with this wallet.')
  }}}, () => policy)
  const unsupportedManager = new WalletPermissionsManager(underlying, 'wallet.local', {permissionModules: {ecpm: unsupportedModule}})
  const unsupported = unsupportedManager.getPublicKey(protectedArgs, origin)
  const unsupportedRejected = assert.rejects(unsupported, /ECPM:/)
  ;(await waitForPrompt(unsupportedSession)).answer(true)
  await unsupportedRejected
  assert.equal(disabledUnlocks, 1)
  unsupportedSession.dispose(); stopUnsupported()
  groupedSession.dispose(); peerSession.dispose(); delayedSession.dispose()
  globalThis.fetch = originalFetch

  const { version } = JSON.parse(await readFile(new URL('../node_modules/@bsv/ecpm-permission-module/package.json', import.meta.url), 'utf8'))
  console.log('ECPM', version, 'passed published Toolbox consent, binary round-trip, scope isolation, no-prompt policy, revocation and teardown checks.')
} finally {
  globalThis.fetch = originalFetch
  await unlink(compiled)
}
