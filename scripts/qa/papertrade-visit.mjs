// Real permission manager and wallet dialogs, with an empty token inventory,
// a fixed reader manifest and no funded wallet or external network.
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { PaperTradePermissionsManager } from '../../src/paperTradeReadingPermissions.ts';
import { WalletContext } from '../../src/WalletContext.tsx';
import { UserContext } from '../../src/UserContext.tsx';
import { ExchangeRateContext } from '../../src/components/AmountDisplay/ExchangeRateContextProvider.tsx';
import { AppThemeProvider } from '../../src/components/Theme.tsx';
import GroupPermissionHandler from '../../src/components/GroupPermissionHandler/index.tsx';
import SpendingAuthorizationHandler from '../../src/components/SpendingAuthorizationHandler/index.tsx';

export async function runPaperTradeVisitQA() {
  const checks = [];
  const check = (ok, message) => { if (!ok) throw Error(message); checks.push(message); };
  const host = document.body.appendChild(document.createElement('main'));
  const root = createRoot(host);
  const narrow = innerWidth < 600;
  const originator = narrow ? 'staging-papertrade.metanet.app' : 'papertrade.metanet.app';
  const merchant = '02' + 'a'.repeat(64);
  const manifest = { protocolPermissions: [
    { protocolID: [1, 'identity key retrieval'] },
    { protocolID: [2, 'papertrade reader access'], counterparty: merchant },
    { protocolID: [2, 'auth message signature'], counterparty: merchant }
  ] };
  const manager = new PaperTradePermissionsManager({
    getPublicKey: async () => ({ publicKey: merchant })
  }, 'wallet.internal', { seekGroupedPermission: true }, async () => {
    const response = Response.json({ metanet: { groupPermissions: manifest } });
    Object.defineProperty(response, 'url', { value: 'https://' + originator + '/manifest.json' });
    return response;
  });
  manager.findProtocolToken = async () => undefined;
  manager.fetchManifestPermissions = async () => ({ groupPermissions: structuredClone(manifest) });
  const grants = [];
  const grant = manager.grantPermission.bind(manager);
  manager.grantPermission = async args => { grants.push(args); return grant(args); };
  let group, spending, groups = 0, individuals = 0, payments = 0, profile = 'original';
  let current = manager;
  const render = () => {
    const wallet = {
      settings: { theme: { mode: narrow ? 'light' : 'dark' } },
      environment: { chain: narrow ? 'ttn' : 'main' },
      activeProfile: { id: profile, identityKey: profile },
      managers: { permissionsManager: current },
      groupPermissionRequests: group ? [group] : [],
      spendingRequests: spending ? [spending] : [],
      advanceGroupQueue: id => { if (group?.requestID === id) { group = undefined; render(); } },
      advanceSpendingQueue: () => { spending = undefined; render(); }
    };
    const user = { groupPermissionModalOpen: !!group, spendingAuthorizationModalOpen: !!spending };
    const rates = { satoshisPerUSD: 1_000_000, fiatPerUSD: { USD: 1 } };
    root.render(h(WalletContext.Provider, { value: wallet },
      h(UserContext.Provider, { value: user }, h(ExchangeRateContext.Provider, { value: rates },
        h(AppThemeProvider, null, h(GroupPermissionHandler), h(SpendingAuthorizationHandler))))));
  };
  manager.bindCallback('onProtocolPermissionRequested', async request => {
    individuals++;
    await manager.denyPermission(request.requestID);
  });
  manager.bindCallback('onGroupedPermissionRequested', async request => {
    groups++;
    const offer = await manager.preparePaperTradeReadingOffer(request.requestID, originator, request.permissions);
    if (!offer) throw Error('Reader manifest was not accepted');
    group = { ...request, permissions: offer.reviewedPermissions, permissionsManager: manager,
      visitKind: 'papertrade', allowFreeVisit: offer.allow };
    render();
  });
  manager.bindCallback('onSpendingAuthorizationRequested', async request => {
    payments++;
    spending = { ...request, permissionsManager: manager,
      authorizationAmount: request.spending.satoshis, lineItems: request.spending.lineItems,
      description: request.reason, amountPreviouslyAuthorized: 0 };
    render();
  });

  const frame = () => new Promise(requestAnimationFrame);
  async function wait(test, message) {
    const end = performance.now() + 5000;
    while (performance.now() < end) { if (test()) return; await frame(); }
    throw Error(message);
  }
  const dialog = () => document.querySelector('[role="dialog"]');
  const button = label => [...(dialog()?.querySelectorAll('button') ?? [])].find(b => b.textContent === label);
  const open = async title => {
    await wait(() => dialog()?.textContent.includes(title), 'Expected ' + title);
    await wait(() => {
      for (let node = dialog(); node; node = node.parentElement) {
        if (Number(getComputedStyle(node).opacity) < 0.999) return false;
      }
      return !!dialog();
    }, 'Dialog did not finish appearing');
    check(document.getElementById(dialog().getAttribute('aria-labelledby'))?.textContent.includes(title), 'Dialog has its visible title as accessible name');
    check(dialog().scrollWidth <= dialog().clientWidth + 1, 'No horizontal dialog overflow');
    check(!/Save for|Ask each time|monthly limit|allow up to/i.test(dialog().textContent), 'No persistent choice or limit');
  };
  const close = () => wait(() => !dialog(), 'Decision closes the dialog');
  const reach = async label => {
    const target = button(label);
    check(target && !target.disabled, label + ' is actionable');
    target.scrollIntoView({ block: 'center', behavior: 'instant' });
    await frame();
    const box = target.getBoundingClientRect();
    check(box.height >= 44 && box.width >= 44 && box.left >= 0 && box.right <= innerWidth &&
      box.top >= 0 && box.bottom <= innerHeight && target.scrollWidth <= target.clientWidth + 1,
      label + ' fits and has a usable touch target');
    return target;
  };
  async function outcome(operation) {
    let timer;
    try {
      return await Promise.race([operation.catch(error => error.code), new Promise(resolve => {
        timer = setTimeout(() => resolve('Caller did not settle'), 10000);
      })]);
    } finally { clearTimeout(timer); }
  }
  const read = () => outcome(manager.getPublicKey({ identityKey: true }, originator).then(result => result.publicKey));
  const pay = () => outcome(manager.ensureSpendingAuthorization({ originator, satoshis: 36,
    lineItems: [{ type: 'output', description: 'Page 2', satoshis: 36 }], reason: 'Unlock PaperTrade page 2' }));
  try {
    let result = read();
    await open('Allow PaperTrade?');
    check(dialog().textContent.includes(originator) && dialog().textContent.includes('Profile access ends in 5 minutes. No charge.') &&
      dialog().textContent.includes('Each payment needs your approval.'), 'The origin, free duration and payment boundary are visible');
    await globalThis.observePaperTrade('free');
    (await reach('Don’t allow')).click();
    check(await result === 'ERR_PERMISSION_DENIED', 'Deny rejects the original read');
    await close();

    document.documentElement.style.fontSize = '200%';
    result = read();
    await open('Allow PaperTrade?');
    await globalThis.observePaperTrade('free-large');
    const allow = await reach('Allow this visit');
    (await reach('Don’t allow')).focus();
    await globalThis.paperTradeKey('Tab');
    check(document.activeElement === allow, 'Keyboard moves from decline to allow');
    await globalThis.paperTradeKey('Enter');
    check(await result === merchant, 'Allow completes the original read');
    await close();
    check(await read() === merchant && groups === 2 && individuals === 0 && payments === 0 && grants.length === 0,
      'Repeat reading reuses the free visit without saving access, payment or a second prompt');
    check(await outcome(manager.ensureProtocolPermission({ ...manifest.protocolPermissions[1], originator,
      privileged: false, usageType: 'signing', seekPermission: false })) === true, 'The reader proof is covered by the visit');

    result = pay();
    await open('Approve this PaperTrade payment?');
    check(dialog().textContent.includes(narrow ? '36 test sats' : '36 sats'), 'Payment shows the exact amount');
    check(dialog().textContent.includes('Unlock PaperTrade page 2') && dialog().textContent.includes('One payment only.'),
      'The page and the one-payment limit are visible');
    check(button('Approve payment').getBoundingClientRect().bottom <= innerHeight, 'Payment approval is fully visible before scrolling at 200% text');
    await globalThis.observePaperTrade('payment-large');
    (await reach('Show details')).click();
    await wait(() => dialog().textContent.includes('Page 2'), 'Details list the page from the payment request');
    (await reach('Hide details')).click();
    await reach('Approve payment');
    (await reach('Don’t allow')).click();
    check(await result === 'ERR_PERMISSION_DENIED' && grants.length === 0, 'Declining a payment grants nothing');
    await close();
    document.documentElement.style.fontSize = '';

    result = pay();
    await open('Approve this PaperTrade payment?');
    let otherDecisions = 0;
    const otherDecision = async () => { otherDecisions++; };
    current = { grantPermission: otherDecision, denyPermission: otherDecision };
    render();
    await wait(() => button('Close'), 'A wallet change ends the payment review');
    check(!button('Approve payment') && !dialog().querySelector('[data-testid="spending-prompt-spend"]'),
      'A replacement manager cannot approve a previous wallet’s payment');
    (await reach('Close')).click();
    check(await result === 'ERR_PERMISSION_DENIED' && otherDecisions === 0 && grants.length === 0,
      'Closing the stale payment denies only the original caller and grants nothing');
    await close();
    current = manager;

    result = pay();
    await open('Approve this PaperTrade payment?');
    await globalThis.observePaperTrade('payment');
    (await reach('Approve payment')).click();
    check(await result === true && payments === 3 && grants.length === 1 && grants[0].ephemeral &&
      grants[0].amount === undefined, 'Separate payment approval is once only');
    await close();

    manager.clearPaperTradeReading();
    result = read();
    await open('Allow PaperTrade?');
    await globalThis.paperTradeKey('Escape');
    check(await result === 'ERR_PERMISSION_DENIED', 'Escape rejects access after the visit ends');
    await close();
    for (const change of ['profile', 'manager']) {
      result = read();
      await open('Allow PaperTrade?');
      if (change === 'profile') profile = 'another';
      else current = {};
      render();
      await wait(() => button('Close'), 'Wallet change is explained');
      check(!button('Allow this visit') && dialog().textContent.includes('wallet changed'), 'A different ' + change + ' cannot accept this offer');
      (await reach('Close')).click();
      check(await result === 'ERR_PERMISSION_DENIED', 'Close settles the original caller through its own manager');
      await close();
    }
    return { passed: checks.length, checks, groups, individuals, payments, grants: grants.length };
  } finally {
    document.documentElement.style.fontSize = '';
    root.unmount();
    host.remove();
  }
}
