// Actual React payment views with disposable records and controlled services.
// No real wallet, relay, signature, import, acknowledgement or broadcast is used.
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { PrivateKey } from '@bsv/sdk';
import { Wallet } from '@bsv/wallet-toolbox-client';
import { AppThemeProvider } from '../../src/components/Theme.tsx';
import { WalletContext } from '../../src/WalletContext.tsx';
import Transfer, { PaymentList } from '../../src/pages/Dashboard/Transfer/index.tsx';
import { PaymentInbox } from '../../src/pages/Dashboard/Transfer/paymentInbox.ts';
import { readReceiptAttempts, rememberReceiptAttempt } from '../../src/pages/Dashboard/Transfer/receiptAttempts.ts';
import { resolveWalletEnvironment } from '../../src/config.ts';

const owner = PrivateKey.fromHex('03').toPublicKey().toString();
const sender = PrivateKey.fromHex('02').toPublicKey().toString();
const attempt = { version: 1, output: 'ab'.repeat(32) + '.1', amount: 25, sender,
  derivationPrefix: 'cHJlZml4', derivationSuffix: 'c3VmZml4' };
const button = host => [...host.querySelectorAll('button')].find(item => /^Check(ing)? wallet record/.test(item.textContent));
const pause = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
async function wait(read, message) {
  const end = performance.now() + 5000;
  while (performance.now() < end) {
    const result = read();
    if (result) return result;
    await new Promise(requestAnimationFrame);
  }
  throw Error(message);
}

export async function runOfflineReceiptQA(observe = async () => {}, permissionsForWallet = wallet => ({ underlying: wallet })) {
  const checks = [];
  const check = (value, message) => { if (!value) throw Error(message); checks.push(message); };
  const host = document.body.appendChild(document.createElement('main'));
  let root = createRoot(host);
  let reads = 0, writes = 0;
  const original = {};
  const overrides = ['initializeConnection', 'listenForLivePayments', 'disconnectWebSocket', 'listForReview', 'acceptPayment', 'acceptReviewedPayment'];
  for (const name of overrides) original[name] = PaymentInbox.prototype[name];
  for (const name of overrides.slice(0, 3)) PaymentInbox.prototype[name] = async () => {};
  for (const name of overrides.slice(4)) PaymentInbox.prototype[name] = async () => { writes++; throw Error('Unexpected import'); };
  let relay = 'rejected';
  PaymentInbox.prototype.listForReview = async () => {
    if (relay === 'needs-details') return {payments: [], needsDetails: 1, moreAvailable: false};
    if (relay === 'stalled') return new Promise(() => {});
    throw Error('Disposable relay unavailable');
  };
  const seed = () => {
    if (!readReceiptAttempts(localStorage, owner, 'ttn').length) rememberReceiptAttempt(localStorage, owner, 'ttn', attempt);
  };
  const credit = { userId: 4, txid: 'ab'.repeat(32), vout: 1, satoshis: 25, senderIdentityKey: sender,
    derivationPrefix: attempt.derivationPrefix, derivationSuffix: attempt.derivationSuffix, spendable: false };
  const storage = {
    getAuth: async () => ({ userId: 4, identityKey: owner }),
    findOutputs: async () => { reads++; return [credit]; }
  };
  const wallet = Object.create(Wallet.prototype);
  Object.defineProperties(wallet, {
    identityKey: { value: owner }, chain: { value: 'ttn' }, storage: { value: storage },
    getPublicKey: { configurable: true, value: async () => ({ publicKey: owner }) },
    internalizeAction: { value: async () => { writes++; throw Error('Unexpected import'); } },
    createAction: { value: async () => { writes++; throw Error('Unexpected signature'); } },
    signAction: { value: async () => { writes++; throw Error('Unexpected signature'); } }
  });
  const value = { managers: { permissionsManager: permissionsForWallet(wallet), storageManager: storage },
    activeProfile: { identityKey: owner }, adminOriginator: 'disposable-receipt-qa', settings: {}, clients: {},
    environment: resolveWalletEnvironment('ttn') };
  const renderRoute = () => root.render(h(MemoryRouter, { initialEntries: ['/dashboard/payments?tab=receive'] },
    h(WalletContext.Provider, { value }, h(AppThemeProvider, null, h(Transfer)))));
  try {
    for (const mode of ['rejected', 'stalled']) {
      relay = mode;
      seed();
      renderRoute();
      const checkRecord = await wait(() => button(host) && !button(host).disabled && button(host), mode + ' relay must not disable saved wallet verification');
      if (mode === 'rejected') await wait(() => host.textContent.includes('Could not check for new payments'), 'Relay failure must remain visible');
      else await wait(() => host.querySelector('[aria-label="Updating incoming payments"]'), 'Stalled relay must remain visibly loading');
      check(!checkRecord.disabled, mode + ' relay: saved wallet verification is independently available after remount');
      await observe(host, mode + '-before');
      checkRecord.click();
      await wait(() => host.textContent.includes('No money moved this time.'), mode + ' relay must allow exact credit verification');
      check(readReceiptAttempts(localStorage, owner, 'ttn').length === 0 && reads > 0 && writes === 0,
        mode + ' relay: exact spent original verified without another import, signature or credit');
      await observe(host, mode + '-verified');
      root.unmount();
      root = createRoot(host);
    }

    relay = 'needs-details';
    renderRoute();
    await wait(() => host.textContent.includes('Payment needs details'), 'Unreadable original has a visible recovery state');
    check(!host.textContent.includes('No incoming payments yet.'), 'Unreadable original never becomes an empty-inbox claim');
    check(host.textContent.includes('Don’t ask them to pay again.') && !host.querySelector('[aria-label^="Accept "]'), 'Unreadable original offers reread advice without a payment import');
    [...host.querySelectorAll('button')].find(item => item.textContent === 'Refresh').click();
    await pause();
    check(host.textContent.includes('Payment needs details') && writes === 0, 'Refresh rereads incomplete originals without another import or payment');
    await observe(host, 'needs-details');
    root.unmount(); root = createRoot(host);

    seed();
    let finish;
    let checkCalls = 0;
    const pending = new Promise(resolve => { finish = resolve; });
    const scopeA = {}, scopeB = {};
    let props = { payments: [], credited: [], unchecked: [], onRefresh: async () => {},
      onAccept: async () => { writes++; }, onCheckReceipt: async () => { checkCalls++; return pending; },
      peerPay: null, loading: true, identityClient: null, chain: 'ttn', unavailable: true,
      onSendBack() {}, receiptOwner: owner, walletRecordReady: true, walletRecordScope: scopeA };
    const renderList = () => root.render(h(WalletContext.Provider, { value }, h(AppThemeProvider, null, h(PaymentList, props))));
    renderList();
    const checking = await wait(() => button(host) && !button(host).disabled && button(host), 'Read-only verification must not require a relay client');
    checking.click(); checking.click();
    await wait(() => checkCalls === 1, 'Double click starts exactly one wallet read');
    check(button(host).disabled, 'A pending wallet check disables duplicate checks');
    props = { ...props, walletRecordScope: scopeB, walletRecordReady: false };
    renderList();
    await pause();
    finish(true);
    await pause();
    check(readReceiptAttempts(localStorage, owner, 'ttn').length === 1 && !host.textContent.includes('No money moved this time.'),
      'A storage change during the wallet read retains the original journal without claiming receipt');
    check(button(host).disabled, 'An unverified replacement wallet cannot check the original record');
    props = { ...props, walletRecordReady: true, onCheckReceipt: async () => { checkCalls++; return false; } };
    renderList();
    await pause();
    (await wait(() => button(host) && !button(host).disabled && button(host), 'Restored wallet verification becomes available')).click();
    await wait(() => host.textContent.includes('Not yet verified'), 'Missing credit has clear recovery advice');
    check(readReceiptAttempts(localStorage, owner, 'ttn').length === 1 && writes === 0,
      'Missing local credit retains uncertainty without a second payment');
    await observe(host, 'missing-credit');
    root.unmount(); root = createRoot(host);
    props = { ...props, receiptOwner: sender, walletRecordReady: true };
    renderList(); await pause();
    check(!button(host) && !host.textContent.includes('Couldn’t confirm receipt'), 'Another owner cannot see the saved attempt after remount');
    root.unmount(); root = createRoot(host);
    props = { ...props, receiptOwner: owner, chain: 'main' };
    renderList(); await pause();
    check(!button(host) && !host.textContent.includes('Couldn’t confirm receipt'), 'Another chain cannot see the saved attempt after remount');
    return { checks, passed: checks.length, reads, writes, checkCalls };
  } finally {
    root.unmount(); host.remove();
    for (const name of overrides) PaymentInbox.prototype[name] = original[name];
  }
}
