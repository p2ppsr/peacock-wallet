// The real Dashboard and old purchase links, with disposable balances only.
// No customer identity, Shop service, Stripe account, relay or signing wallet.
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AppThemeProvider } from '../../src/components/Theme.tsx';
import { UserContext } from '../../src/UserContext.tsx';
import { WalletContext } from '../../src/WalletContext.tsx';
import { BreakpointProvider } from '../../src/utils/useBreakpoints.tsx';
import { ACTIVE_WALLET_ENVIRONMENT, resolveWalletEnvironment } from '../../src/config.ts';
import Dashboard from '../../src/pages/Dashboard/index.tsx';
import {
  showSatoshiShopFundingModal, showSatoshiShopPurchaseHistoryModal, showSatoshiShopPendingTransactionsModal
} from '../../src/pages/Shop/shopModal.ts';

const pause = () => new Promise(resolve => setTimeout(resolve, 40));
async function wait(test, message) {
  const end = performance.now() + 5000;
  while (performance.now() < end) {
    if (test()) return;
    await pause();
  }
  throw Error(message);
}

function luminance(color) {
  const [r, g, b] = color.match(/[\d.]+/g).slice(0, 3).map(channel => {
    const v = Number(channel) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(foreground, background) {
  const a = luminance(foreground), b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export async function runTtnOverviewQA() {
  const checks = [];
  const check = (value, message) => { if (!value) throw Error(message); checks.push(message); };
  const host = document.body.appendChild(document.createElement('main'));
  const root = createRoot(host);
  const originalTheme = localStorage.getItem('userTheme');
  const originalSize = document.documentElement.style.fontSize;
  const compact = innerWidth <= 720;
  const historyKey = 'bgo_satoshi_shop_purchase_history_v1';
  const history = JSON.stringify([{ reference: 'synthetic-old-receipt', status: 'stripe-processing' }]);
  const queries = { xs: '(max-width: 500px)', sm: '(max-width: 720px)', md: '(max-width: 1024px)', or: '(orientation: portrait)' };
  const warning = () => host.querySelector('[role="status"].MuiAlert-standardWarning');
  const menu = () => host.querySelector('[aria-label="Open navigation"]');
  const selected = () => host.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
  const noCheckout = () => !/Buy sats|Satoshi Shop|Continue to purchase|pending purchases|Add sats with a card|synthetic-old-receipt/i.test(host.textContent);
  const render = async (chain, mode, entry) => {
    localStorage.setItem('userTheme', mode);
    const environment = resolveWalletEnvironment(chain);
    const value = {
      environment, network: environment.networkPreset, settings: {theme: {mode}}, clients: {},
      adminOriginator: 'overview.example', managers: {wallet: {listOutputs: async () => ({totalOutputs: 4750, outputs: []})}},
      storageConfig: {primary: {kind: 'local'}, backups: []}, storageOperation: {busy: false}
    };
    root.render(h(MemoryRouter, {key: chain + mode + entry, initialEntries: [entry]},
      h(UserContext.Provider, {value: {pageLoaded: true, appVersion: 'QA'}},
        h(WalletContext.Provider, {value}, h(AppThemeProvider, null,
          h(BreakpointProvider, {queries}, h(Routes, null,
            h(Route, {path: '/dashboard/*', element: h(Dashboard)}))))))));
    await pause();
    await wait(() => (!compact || menu()) && host.querySelector('h1')?.textContent ===
      (entry.endsWith('/home') ? 'Overview' : 'Payments'), 'Dashboard did not open ' + entry);
    // WebKit can start the drawer transition after the first layout.
    // Wait for actual layout completion instead of guessing the frame time.
    if (compact) {
      await wait(() => {
        const wrap = menu()?.closest('main > div');
        return wrap && Math.abs(wrap.getBoundingClientRect().left) <= 1;
      }, 'Compact navigation did not finish collapsing');
    }
    await pause();
  };
  const inspectWarning = label => {
    const banner = warning();
    check(banner?.textContent.includes('TerraTestNet') && banner.textContent.includes('no real value'), label + ' identifies test funds in words');
    const style = getComputedStyle(banner);
    const message = banner.querySelector('.MuiAlert-message');
    const icon = banner.querySelector('.MuiAlert-icon');
    const textContrast = contrast(getComputedStyle(message).color, style.backgroundColor);
    const iconContrast = contrast(getComputedStyle(icon).color, style.backgroundColor);
    check(style.backgroundImage === 'none' && textContrast >= 4.5 && iconContrast >= 3 && getComputedStyle(icon).opacity === '1',
      label + ' readable warning text and icon (' + textContrast.toFixed(1) + ':1)');
    const bounds = banner.getBoundingClientRect();
    check(bounds.left >= -1 && bounds.right <= innerWidth + 1 && bounds.top >= -1 && bounds.bottom <= innerHeight &&
      message.scrollWidth <= message.clientWidth + 1 && message.scrollHeight <= message.clientHeight + 1,
      label + ' warning wraps within the window without clipping: ' +
      JSON.stringify([innerWidth,innerHeight,bounds.left,bounds.right,bounds.top,bounds.bottom,
        message.scrollWidth,message.clientWidth,message.scrollHeight,message.clientHeight]));
    if (compact) check(menu().getBoundingClientRect().right <= icon.getBoundingClientRect().left,
      label + ' navigation control clears the warning');
  };

  try {
    check(localStorage.getItem(historyKey) === null, 'The test context starts empty');
    localStorage.setItem(historyKey, history);
    for (const mode of ['dark', 'light']) {
      await render('ttn', mode, '/dashboard/home');
      check(noCheckout(), mode + ' Overview has no purchase path');
      inspectWarning(mode);
      const appButton = [...host.querySelectorAll('button')].find(node => node.textContent.startsWith('Open apps'));
      const appStyle = getComputedStyle(appButton);
      const stops = appStyle.backgroundImage.match(/rgb\([^)]+\)/g) || [];
      check(stops.length >= 2 && stops.every(color => contrast(appStyle.color, color) >= 4.5),
        mode + ' Open apps has readable text across its gradient');
      if (!compact) check(host.textContent.includes('test sats'), 'The sidebar labels test funds');
      await globalThis.observeTtnOverview?.(mode);
      document.documentElement.style.fontSize = '200%';
      await pause();
      inspectWarning(mode + ' 200% text');
      document.documentElement.style.fontSize = originalSize;
      await pause();
    }

    const receive = [...host.querySelectorAll('button')].find(node => node.textContent.startsWith('Receive'));
    receive.scrollIntoView({block: 'center'});
    receive.focus();
    check(document.activeElement === receive && receive.getBoundingClientRect().height >= 44, 'Receive can be focused from Overview');
    if (globalThis.ttnOverviewKey) await globalThis.ttnOverviewKey('Enter');
    else receive.click();
    await wait(() => selected() === 'Receive', 'Receive did not open from Overview');
    check(noCheckout() && !host.textContent.includes('Card purchases'), 'Normal Receive does not advertise card funding');
    inspectWarning('Payments');

    for (const chain of ['ttn', 'main']) {
      await render(chain, 'dark', '/dashboard/home');
      check(noCheckout() && Boolean(warning()) === (chain === 'ttn'), chain + ' has the appropriate network notice and no hosted shop');
      for (const path of ['payments', 'transfer']) {
        await render(chain, 'dark', '/dashboard/' + path + '?tab=buy');
        check(selected() === 'Receive' && noCheckout() && host.querySelectorAll('[role="tab"]').length === 2,
          chain + ' stale ' + path + ' link has no payment or card action selected');
        check(host.textContent.includes(chain === 'ttn' ? 'Card purchases are unavailable on TerraTestNet' : 'keep your receipt'),
          chain + ' stale link explains what happened');
        if (path === 'transfer') await globalThis.observeTtnOverview?.(chain + '-old-link');
        host.querySelector('[role="tab"]').click();
        await wait(() => selected() === 'Send', 'Cannot leave legacy link');
        check(noCheckout() && !host.textContent.includes('Card purchases'), chain + ' returns to normal payments');
      }
    }
    check(ACTIVE_WALLET_ENVIRONMENT.chain === 'ttn', 'The isolated runtime is TerraTestNet');
    let reads = 0;
    const wallet = {getNetwork: async () => { reads++; return {network: 'mainnet'}; }};
    const custom = {satoshiShopUrl: 'https://shop.example.com', satoshiShopPubKey: 'synthetic'};
    for (const options of [undefined, custom]) {
      check(await showSatoshiShopFundingModal(wallet, 500, options) === 'cancel', 'TTN refuses funding without retry');
      await showSatoshiShopPendingTransactionsModal(wallet, options);
      await showSatoshiShopPurchaseHistoryModal(wallet, options);
    }
    check(!reads && !document.querySelector('script[src*="stripe.com"], .bgo-overlay') &&
      localStorage.getItem(historyKey) === history, 'No service initialization, history change or wallet access on TTN');
    return {checks, passed: checks.length};
  } finally {
    root.unmount();
    host.remove();
    document.documentElement.style.fontSize = originalSize;
    if (originalTheme === null) localStorage.removeItem('userTheme');
    else localStorage.setItem('userTheme', originalTheme);
    if (localStorage.getItem(historyKey) === history) localStorage.removeItem(historyKey);
  }
}
