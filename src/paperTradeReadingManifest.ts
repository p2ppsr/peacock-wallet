import { isPaperTradeOrigin, visitAppName } from './paperTradeOrigin'
import { createPublicHTTPSFetch } from '@bsv/sdk'
import type { GroupedPermissions } from '@bsv/wallet-toolbox-client'

const MAX_MANIFEST_BYTES = 64 * 1024
const MANIFEST_TIMEOUT_MS = 5_000
const merchantProtocols = new Set(['papertrade reader access', 'auth message signature', '3241645161d8'])
const groupKeys = new Set(['description', 'protocolPermissions', 'basketAccess', 'certificateAccess'])
const protocolKeys = new Set(['protocolID', 'counterparty', 'description'])
const descriptions: Record<string, string> = {
  'identity key retrieval': 'Recognize this wallet profile.',
  'server hmac': 'Check the secure PaperTrade connection.',
  'papertrade reader access': 'Check which pages this profile has unlocked.',
  'auth message signature': 'Connect securely to PaperTrade.',
  '3241645161d8': 'Prepare a purchase destination; payment requires separate approval.'
}

export interface PaperTradeReadingManifest {
  permissions: GroupedPermissions
  /** Exact origin and sorted capabilities; display text cannot expand authority. */
  fingerprint: string
}

function record(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function plainDescription(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && value.length <= 200 &&
    Array.from(value).every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127))
}

/** Canonicalize only the fixed free-reader capabilities, never spending or data access. */
export function canonicalizePaperTradeReadingGroup(value: unknown, requireIdentity = false): GroupedPermissions | undefined {
  if (!record(value) || Object.keys(value).some(key => !groupKeys.has(key)) || !plainDescription(value.description) ||
      (value.basketAccess !== undefined && (!Array.isArray(value.basketAccess) || value.basketAccess.length !== 0)) ||
      (value.certificateAccess !== undefined && (!Array.isArray(value.certificateAccess) || value.certificateAccess.length !== 0)) ||
      !Array.isArray(value.protocolPermissions) || value.protocolPermissions.length < 1 || value.protocolPermissions.length > 5) return undefined

  const protocols: NonNullable<GroupedPermissions['protocolPermissions']> = []
  const names = new Set<string>()
  let merchant: string | undefined
  for (const item of value.protocolPermissions) {
    if (!record(item) || Object.keys(item).some(key => !protocolKeys.has(key)) || !plainDescription(item.description) ||
        !Array.isArray(item.protocolID) || item.protocolID.length !== 2) return undefined
    const [level, name] = item.protocolID
    if (typeof name !== 'string' || names.has(name)) return undefined
    let counterparty: string | undefined
    if (level === 1 && name === 'identity key retrieval') {
      if (item.counterparty !== undefined && item.counterparty !== '' && item.counterparty !== 'self') return undefined
    } else if (level === 2 && name === 'server hmac' && item.counterparty === 'self') {
      counterparty = 'self'
    } else if (level === 2 && merchantProtocols.has(name) && typeof item.counterparty === 'string' && /^(02|03)[a-f0-9]{64}$/.test(item.counterparty)) {
      if (merchant !== undefined && merchant !== item.counterparty) return undefined
      counterparty = item.counterparty
      merchant = counterparty
    } else return undefined
    names.add(name)
    const protocolID = Object.freeze([level, name]) as unknown as [1 | 2, string]
    protocols.push(Object.freeze({ protocolID, ...(counterparty === undefined ? {} : { counterparty }), description: descriptions[name] }))
  }
  if (requireIdentity && (!names.has('identity key retrieval') || !names.has('papertrade reader access') ||
      !names.has('auth message signature'))) return undefined
  protocols.sort((a, b) => JSON.stringify(a.protocolID).localeCompare(JSON.stringify(b.protocolID)))
  return Object.freeze({ protocolPermissions: Object.freeze(protocols), basketAccess: Object.freeze([]), certificateAccess: Object.freeze([]) }) as unknown as GroupedPermissions
}

function capabilities(permissions: GroupedPermissions) {
  return permissions.protocolPermissions!.map(p => [p.protocolID[0], p.protocolID[1], p.counterparty ?? ''])
}

function manifestPermissions(manifest: Record<string, unknown>): GroupedPermissions | undefined {
  // Match the published manager's metanet-first envelope, while refusing an
  // ambiguous legacy copy rather than approving one wallet's different scope.
  const owns = (key: string) => Object.prototype.hasOwnProperty.call(manifest, key)
  if (owns('groupPermissions')) return undefined
  const hasMetanet = owns('metanet')
  const hasBabbage = owns('babbage')
  if (!hasMetanet && !hasBabbage) return undefined
  const read = (value: unknown) => record(value) ? canonicalizePaperTradeReadingGroup(value.groupPermissions, true) : undefined
  const metanet = hasMetanet ? read(manifest.metanet) : undefined
  const babbage = hasBabbage ? read(manifest.babbage) : undefined
  if ((hasMetanet && !metanet) || (hasBabbage && !babbage)) return undefined
  if (metanet && babbage && JSON.stringify(capabilities(metanet)) !== JSON.stringify(capabilities(babbage))) return undefined
  return metanet ?? babbage
}

/** Fetch one exact site's complete reader manifest for a separately displayed approval. */
export async function readPaperTradeReadingManifest(originator: string, fetcher?: typeof fetch): Promise<PaperTradeReadingManifest | undefined> {
  const host = originator.toLowerCase()
  if (!isPaperTradeOrigin(host)) return undefined
  const manifest = await readVisitManifest(host, fetcher)
  const permissions = manifest && manifestPermissions(manifest)
  if (!permissions) return undefined
  const fingerprint = JSON.stringify([host, capabilities(permissions)])
  return Object.freeze({ permissions, fingerprint })
}

export async function readVisitManifest(host: string, fetcher?: typeof fetch): Promise<Record<string, unknown> | undefined> {
  const app = visitAppName(host)
  if (!app) return undefined
  const origin = `https://${host}`
  const url = `${origin}/manifest.json`
  const request = fetcher ?? createPublicHTTPSFetch(origin)
  const controller = new AbortController()
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      void reader?.cancel().catch(() => {})
      reject(new Error(`The ${app} access review timed out.`))
    }, MANIFEST_TIMEOUT_MS)
  })
  try {
    return await Promise.race([timeout, (async () => {
      const response = await request(url, { method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', signal: controller.signal })
      reader = response.body?.getReader()
      controller.signal.throwIfAborted()
      // The SDK's pinned Node HTTPS transport constructs a Response with no URL.
      // Injected transports and the browser must identify the exact response URL.
      if (response.status !== 200 || response.redirected || (response.url ? response.url !== url : fetcher !== undefined)) return undefined
      const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
      if (contentType !== 'application/json' && contentType !== 'application/manifest+json') return undefined
      const length = response.headers.get('content-length')
      if (length !== null && (!/^(0|[1-9]\d*)$/.test(length) || Number(length) > MAX_MANIFEST_BYTES)) return undefined
      if (!reader) return undefined
      const chunks: Uint8Array[] = []
      let size = 0
      while (true) {
        const { done, value } = await reader.read()
        controller.signal.throwIfAborted()
        if (done) break
        size += value.byteLength
        if (size > MAX_MANIFEST_BYTES) return undefined
        chunks.push(value)
      }
      const bytes = new Uint8Array(size)
      let offset = 0
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
      let manifest: unknown
      try { manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { return undefined }
      return record(manifest) ? manifest : undefined
    })()])
  } finally {
    clearTimeout(timer)
    controller.abort()
    void reader?.cancel().catch(() => {})
  }
}
