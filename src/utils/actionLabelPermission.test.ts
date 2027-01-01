import { describe, expect, it } from 'vitest'
import { parseActionLabelPermission, permissionFeature } from './actionLabelPermission'

describe('permission scope display', () => {
  it('keeps applying a label separate from reading history', () => {
    const apply = parseActionLabelPermission(1, 'admin label apply invoices')!
    const list = parseActionLabelPermission(1, 'admin label list invoices')!
    const broad = parseActionLabelPermission(1, 'action label invoices')!
    expect(apply.operation).toBe('apply')
    expect(permissionFeature(1, 'admin label apply invoices')!.description).toContain('does not allow reading wallet history')
    expect(list.operation).toBe('list')
    expect(list.description).toContain('matching activity from other apps')
    expect(broad.operation).toBe('both')
    expect(broad.description).toContain('both operations')
    expect(parseActionLabelPermission(2, 'admin label list invoices')).toBeNull()
  })
  it('describes the actual canonical ECPM feature without payment permission', () => {
    expect(permissionFeature(2, 'p ecpm shared board')).toEqual({
      kind: 'ecpm', title: 'Use data masking', feature: 'shared board',
      description: 'Mask and unmask data for “shared board” using your wallet keys. This grants no payment permission.'
    })
    expect(permissionFeature(0, 'p ecpm shared board')).toBeNull()
    expect(permissionFeature(2, 'p ecpm ')).toBeNull()
    expect(permissionFeature(1, 'ordinary protocol')).toBeNull()
    expect(permissionFeature(1, undefined as unknown as string)).toBeNull()
  })
})
