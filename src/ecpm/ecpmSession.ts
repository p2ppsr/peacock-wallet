import { createEcpmModule, type EcpmAuthorizationRequest, type EcpmKeyDeriver } from '@bsv/ecpm-permission-module'
import { KeyDeriver, WalletError, type PrivateKey } from '@bsv/sdk'
import type { PermissionsModule, WalletPermissionsManager } from '@bsv/wallet-toolbox-client'

type ECPMModule = ReturnType<typeof createEcpmModule>
type PermissionManager = Pick<WalletPermissionsManager, 'ensureProtocolPermission'>
type PermissionManagerSource = () => PermissionManager | undefined
export type EcpmWallet = {
  keyDeriver: EcpmKeyDeriver
  privilegedKeyManager?: unknown
}
type ECPMPromptRequest = { request: EcpmAuthorizationRequest; answer(allow: boolean): void }

const maximumRequests = 64
const protectedPromptTimeoutMs = 120_000

/** An adapter for the open wallet only. Ordinary grants stay with Wallet Toolbox. */
export class EcpmSession {
  private generation = 0
  private readonly active = new Set<ECPMModule>()
  private readonly listeners = new Set<() => void>()
  private pending: ECPMPromptRequest[] = []

  getSnapshot = (): ECPMPromptRequest | null => this.pending[0] ?? null

  getGeneration = (): number => this.generation

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) for (const prompt of [...this.pending]) prompt.answer(false)
    }
  }

  private authorizeProtected(request: EcpmAuthorizationRequest): Promise<boolean> {
    if (this.listeners.size === 0) return Promise.resolve(false)
    return new Promise(resolve => {
      const prompt: ECPMPromptRequest = {
        request,
        answer: allow => {
          if (!this.pending.includes(prompt)) return
          clearTimeout(timeout)
          this.pending = this.pending.filter(item => item !== prompt)
          resolve(allow)
          this.listeners.forEach(listener => listener())
        }
      }
      const timeout = setTimeout(() => prompt.answer(false), protectedPromptTimeoutMs)
      this.pending.push(prompt)
      this.listeners.forEach(listener => listener())
    })
  }

  replace(wallet: EcpmWallet, managerForWallet: PermissionManagerSource, expectedGeneration?: number): PermissionsModule {
    if (expectedGeneration !== undefined && expectedGeneration !== this.generation) {
      throw new Error('ECPM wallet session changed during build')
    }
    const generation = this.dispose()
    const checkWallet = () => {
      if (generation !== this.generation) throw new Error('ECPM wallet session changed')
    }

    return {
      async onRequest() { throw new WalletError('ECPM: semantic request adapter required', 1) },
      async onResponse() { throw new WalletError('ECPM: semantic request adapter required', 1) },
      handleRequest: async (request: Parameters<ECPMModule['handleRequest']>[0], next: Parameters<ECPMModule['handleRequest']>[1]) => {
        let module: ECPMModule | undefined
        try {
          checkWallet()
          if (this.active.size >= maximumRequests) throw new Error('ECPM: authorization queue is full')
          module = createEcpmModule({
            keyDeriver: wallet.keyDeriver,
            authorizationTTL: 0,
            checkAuthorized: async authorization => {
              checkWallet()
              if (authorization.privileged) return false
              const allowed = await managerForWallet()?.ensureProtocolPermission({
                originator: authorization.originator,
                privileged: false,
                protocolID: [authorization.securityLevel, `p ecpm ${authorization.logicalProtocolID}`],
                counterparty: authorization.counterparty,
                reason: 'Mask and unmask data for this app feature. Payments need separate approval.',
                usageType: 'generic',
                seekPermission: false,
                moduleDetails: { scheme: 'ecpm', operation: authorization.operation, point: authorization.point, keyID: authorization.keyID }
              })
              checkWallet()
              return allowed === true
            },
            authorize: async authorization => {
              checkWallet()
              if (authorization.privileged && !(wallet.privilegedKeyManager as { getPrivilegedKey?: unknown } | undefined)?.getPrivilegedKey) {
                throw new Error('ECPM: protected-key access is not supported by this wallet.')
              }
              const allowed = authorization.privileged
                ? await this.authorizeProtected(authorization)
                : await managerForWallet()?.ensureProtocolPermission({
                  originator: authorization.originator,
                  privileged: false,
                  protocolID: [authorization.securityLevel, `p ecpm ${authorization.logicalProtocolID}`],
                  counterparty: authorization.counterparty,
                  reason: 'Mask and unmask data for this app feature. Payments need separate approval.',
                  usageType: 'generic',
                  seekPermission: true,
                  moduleDetails: { scheme: 'ecpm', operation: authorization.operation, point: authorization.point, keyID: authorization.keyID }
                })
              checkWallet()
              return allowed === true
            },
            privilegedKeyDeriver: async reason => {
              checkWallet()
              const protectedManager = wallet.privilegedKeyManager as {
                getPrivilegedKey?(reason: string): Promise<PrivateKey>
              } | undefined
              if (!protectedManager?.getPrivilegedKey) throw new Error('ECPM: protected key access unavailable')
              const key = await protectedManager.getPrivilegedKey(reason)
              checkWallet()
              return new KeyDeriver(key)
            }
          })
          this.active.add(module)
          const result = await module.handleRequest(request, next)
          checkWallet()
          return result
        } catch (error) {
          const denied = (error as { code?: unknown })?.code === 'ERR_PERMISSION_DENIED'
          const message = denied ? 'ECPM: user denied permission'
            : error instanceof Error && error.message.startsWith('ECPM') ? error.message
              : 'ECPM: wallet could not complete this request'
          throw new WalletError(message, 1)
        } finally {
          if (module) {
            module.dispose()
            this.active.delete(module)
          }
        }
      }
    }
  }

  dispose = () => {
    this.generation++
    for (const module of this.active) module.dispose()
    this.active.clear()
    for (const prompt of [...this.pending]) prompt.answer(false)
    return this.generation
  }
}
