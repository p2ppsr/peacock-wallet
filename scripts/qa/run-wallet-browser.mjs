// Run the actual React wallet lifecycle and receipt recovery with installed packages.
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('../../', import.meta.url));
const requested = (process.env.WALLET_QA_BROWSERS || 'chromium').split(',').map(value => value.trim());
if (requested.some(value => !['chromium', 'webkit'].includes(value))) throw Error('Use chromium or webkit for WALLET_QA_BROWSERS.');
const playwright = await import(process.env.WALLET_QA_PLAYWRIGHT_MODULE || 'playwright');
const work = await mkdtemp(path.join(os.tmpdir(), 'peacock-browser-'));
const output = process.env.WALLET_QA_OUTPUT ? path.resolve(process.env.WALLET_QA_OUTPUT) : undefined;
const results = [];
let server;
try {
server = await createServer({
  configFile: false, root, cacheDir: path.join(work, 'vite-cache'),
  server: {host: '127.0.0.1', port: 0, hmr: false, fs: {allow: [root]}},
  esbuild: {jsx: 'automatic'},
  define: {'import.meta.env.VITE_WALLET_ENVIRONMENT': JSON.stringify('teratestnet')},
  resolve: {preserveSymlinks: true, dedupe: ['react', 'react-dom']}
});
const allModules = [
  ['payment-balance', '/scripts/qa/payment-balance.mjs', 'runPaymentBalanceQA'],
  ['greeter', '/scripts/qa/greeter.mjs', 'runGreeterQA'],
  ['narrow-greeter', '/scripts/qa/greeter.mjs', 'runGreeterQA'],
  ['ttn-overview', '/scripts/qa/ttn-overview.mjs', 'runTtnOverviewQA'],
  ['narrow-ttn-overview', '/scripts/qa/ttn-overview.mjs', 'runTtnOverviewQA'],
  ['wallet-backup-recovery', '/scripts/qa/wallet-backup-recovery.mjs', 'runWalletBackupRecoveryQA'],
  ['wallet-portability', '/scripts/qa/wallet-portability.mjs', 'runWalletPortabilityQA'],
  ['lifecycle', '/scripts/qa/session-lifecycle.mjs', 'runSessionLifecycleQA'],
  ['interrupted-logout', '/scripts/qa/session-lifecycle.mjs', 'runInterruptedLogoutQA'],
  ['spending-scope', '/scripts/qa/spending-scope.mjs', 'runSpendingScopeQA'],
  ['diagnostics-consent', '/scripts/qa/diagnostics-ui.mjs', 'runDiagnosticsUIQA'],
  ['narrow-diagnostics-consent', '/scripts/qa/diagnostics-ui.mjs', 'runDiagnosticsUIQA'],
  ['ecpm-permissions', '/scripts/qa/ecpm-permission-ui.mjs', 'runEcpmPermissionUIQA'],
  ['narrow-ecpm-permissions', '/scripts/qa/ecpm-permission-ui.mjs', 'runEcpmPermissionUIQA'],
  ['guarded-receipts', '/scripts/qa/receipt-session.mjs', 'runSessionReceiptQA'],
  ['narrow-receipts', '/scripts/qa/receipt-session.mjs', 'runSessionReceiptQA'],
  ['pending-refresh', '/scripts/qa/receipt-refresh.mjs', 'runPendingRefreshReceiptQA'],
  ['refresh-before-read', '/scripts/qa/receipt-refresh.mjs', 'runPendingRefreshReceiptQA'],
  ['activity-states', '/scripts/qa/activity-status.mjs', 'runActivityStatusQA'],
  ['papertrade-visit', '/scripts/qa/papertrade-visit.mjs', 'runPaperTradeVisitQA'],
  ['narrow-papertrade-visit', '/scripts/qa/papertrade-visit.mjs', 'runPaperTradeVisitQA'],
  ['todo-visit', '/scripts/qa/todo-visit.mjs', 'runTodoVisitQA'],
  ['narrow-todo-visit', '/scripts/qa/todo-visit.mjs', 'runTodoVisitQA'],
  ['socialcert-visit', '/scripts/qa/socialcert-visit.mjs', 'runSocialCertVisitQA'],
  ['narrow-socialcert-visit', '/scripts/qa/socialcert-visit.mjs', 'runSocialCertVisitQA'],
  ['recipient-privacy', '/scripts/qa/recipient-privacy.mjs', 'runRecipientPrivacyQA'],
  ['narrow-recipient-privacy', '/scripts/qa/recipient-privacy.mjs', 'runRecipientPrivacyQA']
];
const html = '<!doctype html><html lang="en"><head><title>Wallet lifecycle and recovery QA</title></head><body></body></html>';
const tauri = () => {
  localStorage.setItem('peacock:wallet-environment:v1', 'teratestnet');
  globalThis.__TAURI_INTERNALS__ = {transformCallback: () => 1, invoke: async () => 1};
  globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__ = {unregisterListener: () => {}};
};
  if (output) await mkdir(output, {recursive: true});
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
  for (const name of requested) {
    const browser = await playwright[name].launch({headless: true});
    try {
      for (const [journey, module, exported] of allModules) {
        // A persistent, throwaway profile is required to retain Blobs in
        // WebKit IndexedDB. Private browsing can reject the archive write.
        const viewport = {width: journey.startsWith('narrow-') ? 390 : 1100, height: 900};
        const context = journey === 'wallet-portability' && name === 'webkit'
          ? await playwright.webkit.launchPersistentContext(path.join(work, 'archive-profile'), {headless: true, viewport})
          : await browser.newContext({viewport});
        try {
          await context.addInitScript(tauri);
          const page = await context.newPage();
          const errors = [], blocked = [];
          page.on('pageerror', error => errors.push(error.message));
          await page.route('**/*', route => {
            const url = route.request().url();
            if (journey === 'wallet-portability' && url.startsWith('blob:' + origin + '/')) return route.continue();
            if (!url.startsWith(origin + '/')) { blocked.push(new URL(url).origin); return route.abort(); }
            if (new URL(url).pathname === '/wallet-qa') return route.fulfill({contentType: 'text/html', body: html});
            return route.continue();
          });
          if (output && ['guarded-receipts', 'narrow-receipts'].includes(journey)) {
            await page.exposeFunction('observeReceiptState', async state => {
              if (state === 'needs-details') await page.screenshot({path: path.join(output, `${name}-${journey}-needs-details.png`), fullPage: true});
            });
          }
          if (output && journey === 'payment-balance') {
            await page.exposeFunction('observeBalance', async state => {
              await page.screenshot({path: path.join(output, `${name}-balance-${state}.png`), clip: { x: 0, y: 0, width: 270, height: 255 }});
            });
          }
          if (output && journey === 'spending-scope') {
            await page.exposeFunction('observeSpendingState', async () => {
              await page.screenshot({path: path.join(output, `${name}-spending-current-scope.png`), fullPage: true});
            });
          }
          if (output && journey.endsWith('diagnostics-consent')) {
            await page.exposeFunction('observePrivacyState', async state => {
              await page.screenshot({path: path.join(output, `${name}-${journey}-${state}.png`), fullPage: true});
            });
          }
          if (output && journey.endsWith('ecpm-permissions')) {
            await page.exposeFunction('observeEcpmState', async state => {
              await page.screenshot({path: path.join(output, `${name}-${journey}-${state}.png`), fullPage: true});
            });
          }
          if (output && journey.endsWith('recipient-privacy')) {
            await page.exposeFunction('observeRecipientState', async state => {
              await page.screenshot({path: path.join(output, `${name}-${journey}-${state}.png`), fullPage: true});
            });
          }
          const visit = {
            'todo-visit': ['observeTodo', 'todoKey'],
            'papertrade-visit': ['observePaperTrade', 'paperTradeKey'],
            'socialcert-visit': ['observeSocialCert', 'socialCertKey']
          }[journey.replace(/^narrow-/, '')];
          if (visit) {
            await page.exposeFunction(visit[0], async state => {
              if (output) await page.screenshot({path: path.join(output, `${name}-${journey}-${state}.png`), animations: 'disabled'});
            });
            await page.exposeFunction(visit[1], key => page.keyboard.press(key));
          }
          if (journey.endsWith('greeter') || journey.endsWith('ttn-overview')) {
            const greeter = journey.endsWith('greeter');
            if (greeter && journey.startsWith('narrow-')) await page.setViewportSize({width: 320, height: 800});
            await page.exposeFunction(greeter ? 'observeGreeter' : 'observeTtnOverview', async state => {
              if (output) await page.screenshot({path: path.join(output, `${name}-${journey}-${state}.png`), fullPage: true, animations: 'disabled'});
            });
            await page.exposeFunction(greeter ? 'greeterKey' : 'ttnOverviewKey', key => page.keyboard.press(key));
          }
          await page.goto(origin + '/wallet-qa');
          const result = await page.evaluate(async ({module, exported, journey}) => {
            if (journey === 'greeter') localStorage.setItem('peacock:wallet-environment:v1', 'mainnet');
            const probe = (await import(module))[exported];
            if (journey === 'wallet-portability') return probe(() => {});
            return journey.endsWith('recipient-privacy') ? probe({observe: async state => globalThis.observeRecipientState?.(state)}) : journey.endsWith('diagnostics-consent') ? probe({observe: async state => globalThis.observePrivacyState?.(state)}) : journey.endsWith('ecpm-permissions') ? probe({observe: async (_host,state) => globalThis.observeEcpmState?.(state)}) : journey === 'spending-scope' ? probe({observe: async () => globalThis.observeSpendingState?.()}) : journey === 'refresh-before-read' ? probe(async () => {}, true) :
              ['guarded-receipts', 'narrow-receipts'].includes(journey) ? probe(async (_host, state) => globalThis.observeReceiptState?.(state)) : probe();
          }, {module, exported, journey});
          if (errors.length) throw Error(`${name} ${journey}: ${errors.join('; ')}`);
          results.push({browser: name, journey, result, pageErrors: errors, blockedOrigins: [...new Set(blocked)]});
          console.log(`PASS ${name}: ${journey}`);
        } finally { await context.close(); }
      }
    } finally { await browser.close(); }
  }
  const report = {browsers: requested, results};
  if (output) await writeFile(path.join(output, 'wallet-browser.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  try { await server?.close(); }
  finally { await rm(work, {recursive: true, force: true}); }
}
