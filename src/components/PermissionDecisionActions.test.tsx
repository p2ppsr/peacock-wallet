import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { PermissionDecisionActions } from './PermissionDecisionActions'

vi.mock('../WalletContext', () => ({ WalletContext: {} }))

describe('Permission decisions', () => {
  it('gives the two immediate choices equal space and keeps saving on a separate row', () => {
    const html = renderToStaticMarkup(
      <PermissionDecisionActions id="group-permission" allowId="group-permission-ask" allowLabel="Ask each time"
        saveId="group-permission-allow" saveLabel="Save selected access…"
        onAllow={vi.fn()} onDeny={vi.fn()} onSave={vi.fn()} />
    )
    expect(html).toContain('repeat(auto-fit, minmax(min(100%, 11rem), 1fr))')
    expect(html).toContain('min-height:44px')
    expect(html).toContain('word-break:normal')
    expect(html).toMatch(/group-permission-deny[^>]*>Don’t allow[\s\S]*group-permission-ask[^>]*>Ask each time<\/button><\/div>/)
    expect(html).toMatch(/MuiButton-fullWidth[^>]*group-permission-allow[^>]*>Save selected access…/)
  })

  it('disables every decision while a request is being handled', () => {
    const html = renderToStaticMarkup(
      <PermissionDecisionActions id="protocol" busy onAllow={vi.fn()} onDeny={vi.fn()} onSave={vi.fn()} />
    )
    expect(html.match(/<button[^>]+disabled=""/g)).toHaveLength(3)
    expect(html).toContain('aria-busy="true"')
  })
})
