import { readVisitManifest } from './paperTradeReadingManifest'
import { todoNetwork } from './paperTradeOrigin'

export const taskBasket = 'todo tokens'
export const taskAccess = { basket: taskBasket, description: 'Save tasks and read your task list.' }

function objectWithKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => keys.includes(key))
}

// Toolbox removes the already-public level zero protocol from the prompt.
// Never approve capabilities inferred from that filtered view alone.
export function matchesTaskGroup(group: unknown, filtered: boolean): boolean {
  if (!objectWithKeys(group, ['description', 'protocolPermissions', 'basketAccess', 'certificateAccess']) ||
      !Array.isArray(group.certificateAccess) || group.certificateAccess.length !== 0 ||
      !Array.isArray(group.basketAccess) || group.basketAccess.length !== 1 ||
      !Array.isArray(group.protocolPermissions)) return false
  const basket = group.basketAccess[0]
  if (!objectWithKeys(basket, ['basket', 'description']) ||
      basket.basket !== taskBasket || basket.description !== taskAccess.description) return false
  if (filtered) return group.protocolPermissions.length === 0
  const protocol = group.protocolPermissions[0]
  return group.protocolPermissions.length === 1 &&
    objectWithKeys(protocol, ['protocolID', 'counterparty', 'description']) && protocol.counterparty === 'self' &&
    Array.isArray(protocol.protocolID) && protocol.protocolID.length === 2 &&
    protocol.protocolID[0] === 0 && protocol.protocolID[1] === 'todo list'
}

export async function checkTaskManifest(originator: string, fetcher?: typeof fetch) {
  if (!todoNetwork(originator)) return false
  const manifest = await readVisitManifest(originator, fetcher)
  if (!manifest || 'groupPermissions' in manifest) return false
  const envelopes = [manifest.metanet, manifest.babbage].filter(value => value !== undefined)
  return envelopes.length !== 0 && envelopes.every(value =>
    value !== null && typeof value === 'object' && 'groupPermissions' in value &&
    matchesTaskGroup(value.groupPermissions, false))
}
