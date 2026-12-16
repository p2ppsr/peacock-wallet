import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { PermissionDecisionActions } from './PermissionDecisionActions'

vi.mock('../WalletContext', () => ({ WalletContext: {} }))

describe('Permission decisions', () => {
  it('gives the two immediate choices equal space and keeps saving on a separate row', () => {
    const html = renderToStaticMarkup(
      <PermissionDecisionActions id="group-permission" allowId="group-permission-ask" allowLabel="Ask each time"
        saveId="group-permission-allow"
        onAllow={vi.fn()} onDeny={vi.fn()} onSave={vi.fn()} />
    )
    expect(html).toContain('repeat(auto-fit, minmax(min(100%, 11rem), 1fr))')
    expect(html).toContain('min-height:44px')
    expect(html).toContain('word-break:normal')
    expect(html).toMatch(/group-permission-deny[^>]*>Don’t allow[\s\S]*group-permission-ask[^>]*>Ask each time<\/button><\/div>/)
    expect(html).toMatch(/MuiButton-fullWidth[^>]*group-permission-allow[^>]*>Save for future requests…/)
  })

  it('keeps ask and deny available when there is nothing to save', () => {
    const html = renderToStaticMarkup(
      <PermissionDecisionActions id="group" allowLabel="Ask each time" saveUnavailable="No permissions to save."
        onAllow={vi.fn()} onDeny={vi.fn()} onSave={vi.fn()} />
    )
    expect(html).toContain('No permissions to save.')
    expect(html).toContain('Ask each time')
    expect(html).toContain('Don’t allow')
    expect(html).not.toContain('Save for future requests')
    expect(html).not.toContain('disabled=""')
  })

  it('disables every decision while a request is being handled', () => {
    const html = renderToStaticMarkup(
      <PermissionDecisionActions id="protocol" busy onAllow={vi.fn()} onDeny={vi.fn()} onSave={vi.fn()} />
    )
    expect(html.match(/<button[^>]+disabled=""/g)).toHaveLength(3)
    expect(html).toContain('aria-busy="true"')
  })
})
