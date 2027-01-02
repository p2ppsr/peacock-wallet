// Real profile component and wallet effect guard with deferred, disposable storage.
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { AppThemeProvider } from '../../src/components/Theme.tsx';
import Profile from '../../src/components/Profile.tsx';
import { WalletContext } from '../../src/WalletContext.tsx';
import { guardWalletSessionEffects } from '../../src/walletSession.ts';
import { notifyWalletBalanceUpdated } from '../../src/walletBalanceEvents.ts';

const pause = () => new Promise(resolve => setTimeout(resolve, 30));
export async function runPaymentBalanceQA() {
  const host = document.body.appendChild(document.createElement('main'));
  host.style.width = '232px';
  const root = createRoot(host);
  const checks = [];
  const amount = () => host.querySelector('[aria-live="polite"]')?.textContent;
  const check = (ok, message) => {
    if (!ok) throw Error(message + ' ' + host.innerText);
    checks.push(message);
  };
  const wait = async (ok, message) => {
    const end = performance.now() + 3500;
    while (!ok() && performance.now() < end) await pause();
    check(ok(), message);
  };
  let available = 464, fail = false, sign;
  const wallet = {
    listOutputs: async () => {
      if (fail) throw Error('offline');
      return { totalOutputs: available, outputs: [] };
    },
    createAction: async () => {
      available = 0;
      return { signableTransaction: { reference: 'save' } };
    },
    signAction: () => new Promise(resolve => { sign = n => { available = n; resolve({ txid: '01'.repeat(32) }); }; }),
    abortAction: async () => { available = 452; return { aborted: true }; }
  };
  const guarded = guardWalletSessionEffects(wallet, () => {});
  const render = (open = false, owner = wallet) => {
    const value = {
      network: 'teratestnet', settings: {}, adminOriginator: 'internal.example', managers: { wallet: owner },
      spendingRequests: open ? [{}] : [], storageConfig: {}, storageOperation: {busy: false}
    };
    root.render(h(WalletContext.Provider, {value}, h(AppThemeProvider, null, h(Profile))));
  };
  const was = document.documentElement.style.fontSize;
  const samples = [];
  const observer = new MutationObserver(() => samples.push(amount()));
  observer.observe(host, {subtree: true, characterData: true, childList: true});
  try {
    render();
    await wait(() => amount() === '464 test sats', 'Ready balance');
    await guarded.createAction({});
    render(true);
    await pause();
    render();
    notifyWalletBalanceUpdated();
    await pause();
    await globalThis.observeBalance?.('reserved');
    check(amount() === 'Updating…', 'Closing approval must not expose reserved funds as a final balance.');
    const signing = guarded.signAction({reference: 'save'});
    window.dispatchEvent(new Event('focus'));
    notifyWalletBalanceUpdated();
    document.documentElement.style.fontSize = '200%';
    await pause();
    await globalThis.observeBalance?.('large');
    check(host.scrollWidth <= host.clientWidth + 1 && amount() === 'Updating…', 'Updating fits and survives focus at 200% text.');
    const controls = host.querySelectorAll('button');
    check(controls.length === 2 && controls[1].disabled, 'Disable idle refresh while the transaction is updating.');
    document.documentElement.style.fontSize = was;
    controls[0].click();
    await wait(() => amount() === '••••••', 'Hide balance during an update');
    sign(452);
    await signing;
    await pause();
    check(amount() === '••••••', 'An update cannot reveal a hidden balance');
    host.querySelector('[aria-label="Show balance"]').click();
    await wait(() => amount() === '452 test sats', 'Refresh the confirmed amount automatically');
    check(!samples.includes('0 test sats'), 'No transient zero was rendered.');
    await guarded.createAction({});
    await pause();
    await guarded.abortAction({reference:'save'});
    await wait(() => amount() === '452 test sats', 'Cancel releases the reservation');
    await guarded.createAction({});
    const pending = guarded.signAction({reference: 'save'});
    fail = true;
    sign(442);
    await pending;
    await wait(() => host.innerText.includes('Refresh') && host.innerText.includes('Last checked'), 'Failed refresh marks last observation');
    check(amount() === '452 test sats', 'Last observation is unchanged');
    await globalThis.observeBalance?.('failed');
    fail = false;
    host.querySelector('[aria-label="Refresh balance"]').click();
    await wait(() => amount() === '442 test sats', 'Refresh restores current balance');
    await guarded.createAction({});
    const last = guarded.signAction({reference: 'save'});
    render(false, {listOutputs: async () => ({totalOutputs: 0})});
    await wait(() => amount() === '0 test sats', 'A different wallet can genuinely be empty');
    sign(420);
    await last;
    await pause();
    check(amount() === '0 test sats', 'A retired completion cannot leak an earlier balance');
    return {checks, samples};
  } finally {
    observer.disconnect();
    document.documentElement.style.fontSize = was;
    root.unmount();
    host.remove();
  }
}
