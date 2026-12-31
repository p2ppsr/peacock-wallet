// Disposable data only. Exercises production workers, real browser IDB and crypto.
import { runPaymentReceiptQA } from './payment-receipts.mjs';
import { checkPaymentDraftRefresh, checkSavedDraftRecovery } from './payment-draft.mjs';
import { deleteDB } from 'idb';
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { WalletContext } from '../../src/WalletContext.tsx';
import WalletDataPortability from '../../src/components/WalletBackups/WalletDataPortability.tsx';
import { decryptBRC39, encryptBRC39 } from '@bsv/wallet-toolbox-client';
import { portabilityFixture } from '../../src/walletPortabilityFixture.ts';
import { canonicalArchiveJson } from '../../src/walletPortability.ts';
import { runPortabilityWorker } from '../../src/walletPortabilityClient.ts';
import { archiveDatasetDigest, verifiedArchiveDocument } from '../../src/walletPortabilityStore.ts';

// A mounted dialog is necessary here. Server rendering never opens the portal
// and checking the text alone misses results above the visible scroll area.
async function checkExportFeedback(check) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const wallet = {
    walletDataIdentity: 'disposable-backup-check',
    environment: { chain: 'ttn' },
    storageOperation: { busy: false },
    async getArchiveSource() {
      throw new Error('Simulated unavailable storage');
    },
  };
  async function waitFor(find) {
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
      const result = find();
      if (result) return result;
      await new Promise(requestAnimationFrame);
    }
    throw new Error('Expected the backup dialog to show the result of the last action');
  }
  const button = (scope, label) =>
    [...scope.querySelectorAll('button')].find((item) => item.textContent.trim() === label);
  try {
    root.render(
      h(MemoryRouter, null, h(WalletContext.Provider, { value: wallet }, h(WalletDataPortability)))
    );
    (await waitFor(() => button(host, 'Export wallet data'))).click();
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]'));
    const body = dialog.querySelector('.MuiDialogContent-root');
    body.style.maxHeight = '140px';
    const sync = button(body, 'Sync and prepare device copy');
    sync.scrollIntoView({ block: 'center' });
    if (!body.scrollTop) throw new Error('Expected the copy action below the fold');
    sync.click();
    const result = await waitFor(() => body.querySelector('[role="alert"]'));
    // Allow the result effect and the dialog's layout to settle.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const top = result.getBoundingClientRect().top;
    const viewport = body.getBoundingClientRect();
    check(
      top >= viewport.top && top + 40 <= viewport.bottom,
      'a failed export shows the warning without scrolling back to the top'
    );
  } finally {
    root.unmount();
    host.remove();
  }
}

export async function runWalletPortabilityQA(report) {
  const jobs = [],
    passed = [];
  const check = (value, label) => {
    if (!value) throw new Error(label);
    passed.push(label);
    report(`PASS: ${label}`);
  };
  const password = 'Public unfunded QA file passphrase';
  let ticks = 0;
  const ticker = setInterval(() => ticks++, 20);
  try {
    const document = portabilityFixture();
    const job = await runPortabilityWorker(
      {
        operation: 'import',
        file: new Blob([canonicalArchiveJson(document)]),
        fileName: 'UNFUNDED-QA.brc38.json',
        password: '',
      },
      report
    );
    jobs.push(job);
    check(job.summary.totalRecords === 13, 'worker restores all 13 categories into real IndexedDB');
    const source = {
      databaseName: job.databaseName,
      identityKey: job.summary.identityKey,
      chain: 'test',
      copiedFrom: 'Unfunded fixture',
    };
    const started = performance.now(),
      beforeTicks = ticks;
    const exported = await runPortabilityWorker(
      { operation: 'export', source, format: 'brc39', password },
      report
    );
    const elapsed = performance.now() - started;
    check(
      ticks > beforeTicks + 5,
      'UI event loop remains responsive during standard-strength encryption'
    );
    const decoded = await decryptBRC39(new Uint8Array(exported.bytes), password);
    check(
      (await archiveDatasetDigest(decoded)) === (await archiveDatasetDigest(document)),
      'Toolbox independently decrypts and verifies worker BRC-39 export'
    );
    const toolbox = await encryptBRC39(document, password);
    const imported = await runPortabilityWorker(
      {
        operation: 'import',
        file: new Blob([new Uint8Array(toolbox)]),
        fileName: 'UNFUNDED-QA.brc39',
        password,
      },
      report
    );
    jobs.push(imported);
    check(
      (await archiveDatasetDigest(await verifiedArchiveDocument(imported))) ===
        (await archiveDatasetDigest(document)),
      'worker decrypts Toolbox BRC-39 and verifies every restored record'
    );
    for (const phase of ['startup', 'export']) {
      const controller = new AbortController();
      const cancelled = runPortabilityWorker(
        { operation: 'export', source, format: 'brc39', password },
        () => controller.abort(),
        controller.signal
      );
      if (phase === 'startup') controller.abort();
      try {
        await cancelled;
        throw new Error('Cancellation did not reject');
      } catch (error) {
        check(
          error.code === 'cancelled',
          `cancellation during ${phase} stops before saving any file`
        );
      }
    }
    check(
      (await archiveDatasetDigest(await verifiedArchiveDocument(job))) ===
        (await archiveDatasetDigest(document)),
      'cancellation leaves the existing database unchanged'
    );
    await checkExportFeedback(check);
    await checkPaymentDraftRefresh(check);
    await checkSavedDraftRecovery(check);
    const receipt = await runPaymentReceiptQA();
    for (const message of receipt.checks) check(true, message);
    report(
      `METRIC: standard-strength encrypted export ${Math.round(elapsed)} ms; ${exported.bytes.byteLength} bytes; ${ticks} UI timer ticks`
    );
    return { passed };
  } finally {
    clearInterval(ticker);
    // Leave production/user journals untouched. Remove only this fixture's jobs.
    const { openDB } = await import('idb');
    const journal = await openDB('peacock-wallet-portability-v1');
    try {
      for (const job of jobs) {
        await deleteDB(job.databaseName);
        await journal.delete('jobs', job.id);
      }
    } finally {
      journal.close();
    }
  }
}
