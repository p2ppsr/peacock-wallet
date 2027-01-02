import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

test('ordinary validation runs mounted lifecycle and recovery against installed dependencies', () => {
  const source = readFileSync(new URL('./run-wallet-browser.mjs', import.meta.url), 'utf8');
  const workflow = readFileSync(new URL('../../.github/workflows/validate.yml', import.meta.url), 'utf8');
  const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(packageJson.scripts['test:wallet-browser'], 'node scripts/qa/run-wallet-browser.mjs');
  assert.match(packageJson.devDependencies.playwright, /^\d+\.\d+\.\d+$/);
  for (const journey of [
    'wallet-backup-recovery.mjs', 'wallet-portability.mjs', 'launchPersistentContext',
    'greeter.mjs', 'narrow-greeter', 'ttn-overview.mjs', 'narrow-ttn-overview',
    'session-lifecycle.mjs', 'receipt-session.mjs', 'receipt-refresh.mjs', 'refresh-before-read',
    'activity-status.mjs', 'narrow-receipts', 'interrupted-logout', 'spending-scope.mjs',
    'ecpm-permission-ui.mjs', 'diagnostics-ui.mjs', 'recipient-privacy.mjs', 'narrow-recipient-privacy',
    'papertrade-visit.mjs', 'narrow-papertrade-visit'
  ]) assert.ok(source.includes(journey), journey);
  assert.ok(workflow.includes('npm run test:wallet-browser'));
  assert.ok(workflow.includes('playwright install --with-deps chromium webkit'));
  assert.ok(workflow.includes('WALLET_QA_BROWSERS: chromium,webkit'));
  assert.ok(workflow.includes('timeout-minutes: 5'));
  assert.ok(!workflow.includes('WALLET_QA_PLAYWRIGHT_MODULE'));
  assert.ok(!source.includes('alias:'));
  assert.ok(source.includes("'import.meta.env.VITE_WALLET_ENVIRONMENT': JSON.stringify('teratestnet')"));
  assert.ok(!source.includes('/Users/'));
  assert.ok(source.includes('await context.close()'));
  assert.ok(source.includes('await server?.close()'));
  assert.ok(source.includes("await rm(work, {recursive: true, force: true})"));
});
