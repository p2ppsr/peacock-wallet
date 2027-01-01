import { parseActionLabelPermission } from '@bsv/wallet-toolbox-client'
export { parseActionLabelPermission } from '@bsv/wallet-toolbox-client'

/** The canonical module scope identifies the feature, rather than one payload. */
export function permissionFeature(securityLevel: number, protocol: string) {
  if (typeof protocol !== 'string') return null
  const label = parseActionLabelPermission(securityLevel, protocol)
  if (label) return {
    kind: 'action-label' as const, title: label.title, feature: label.label,
    description: label.description + (label.operation === 'apply' ? ' This does not allow reading wallet history.' : '')
  }
  if ((securityLevel === 1 || securityLevel === 2) && protocol.startsWith('p ecpm ') && protocol.length > 7) {
    const feature = protocol.slice(7)
    return {
      kind: 'ecpm' as const,
      title: 'Use data masking',
      feature,
      description: `Mask and unmask data for “${feature}” using your wallet keys. This grants no payment permission.`
    }
  }
  return null
}
