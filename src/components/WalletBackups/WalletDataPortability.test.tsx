import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { StaticRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import WalletDataPortability from './WalletDataPortability';

vi.mock('../../WalletContext', async () => {
  const { createContext } = await import('react');
  return {
    WalletContext: createContext({
      activeProfile: { name: 'Travel' },
      environment: { chain: 'ttn' },
      walletDataIdentity: 'fixture',
      storageOperation: { busy: false },
    }),
  };
});

describe('wallet file scope and balance disclosure', () => {
  it('distinguishes the profile data from the keys needed to sign in', () => {
    const html = renderToStaticMarkup(
      <StaticRouter location="/dashboard/settings/backups">
        <WalletDataPortability />
      </StaticRouter>
    );
    expect(html).toContain('Portable wallet data — Travel');
    expect(html).toContain('Each file contains one profile.');
    expect(html).toContain('Keep your recovery keys separately.');
    expect(html).toContain('Account key recovery');
  });

  // The Node test runner does not mount MUI portals. Guard the disclosure order
  // in the review dialog independently of the identity and network match.
  it('puts a failed balance check before the identity details without claiming success', () => {
    const source = readFileSync(new URL('./WalletDataPortability.tsx', import.meta.url), 'utf8');
    const warning = source.indexOf('We couldn’t verify the balance in this file.');
    expect(warning).toBeGreaterThan(-1);
    expect(source.indexOf('<ArchivePreview summary={selected.summary}')).toBeGreaterThan(warning);
    expect(source).not.toContain("matching ? 'success'");
    expect(source).toContain("selected.summary.chain === 'main' ? 'sats' : 'test sats'");
  });
});
