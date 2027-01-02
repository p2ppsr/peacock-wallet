import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { StaticRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { encodeWalletStorageSyncProgress } from '../../walletStorageRuntime';
import WalletDataPortability, { archiveProgressLabel } from './WalletDataPortability';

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
  it('keeps provider logs and intermediate completion messages out of the backup status', () => {
    for (const message of [
      'syncToWriter complete: 0 inserts, 0 updates',
      'File saved. Private provider detail',
      'wallet-storage-sync-progress:{invalid',
    ]) {
      expect(archiveProgressLabel(message)).toBe('Preparing your wallet data…');
    }
  });

  it('shows only the step number during a sync, even on its final page', () => {
    const message = encodeWalletStorageSyncProgress({
      phase: 'source:destination',
      stageName: 'provider detail',
      stageIndex: 2,
      stageCount: 3,
      stageOffset: 50,
      records: 0,
    });
    expect(archiveProgressLabel(message)).toBe('Syncing wallet data (step 3 of 3)…');
    expect(archiveProgressLabel('Protecting the file with your passphrase…')).toBe(
      'Encrypting your file…'
    );
  });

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
