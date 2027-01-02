// Mounted dialogs and installed Toolbox. Only the empty wallet, manifest and
// quoted action cost are fixtures. No transaction can be signed or submitted.
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { PaperTradePermissionsManager } from '../../src/paperTradeReadingPermissions.ts';
import { reviewFundedPermissionChanges } from '../../src/permissionFeeConsent.ts';
import { WalletContext } from '../../src/WalletContext.tsx';
import { UserContext } from '../../src/UserContext.tsx';
import { ExchangeRateContext } from '../../src/components/AmountDisplay/ExchangeRateContextProvider.tsx';
import { AppThemeProvider } from '../../src/components/Theme.tsx';
import GroupPermissionHandler from '../../src/components/GroupPermissionHandler/index.tsx';
import SpendingAuthorizationHandler from '../../src/components/SpendingAuthorizationHandler/index.tsx';

// p2ppsr/todo-ts 0d697162 frontend/public/manifest.json and taskWalletLabels.ts.
const basket = 'todo tokens';
const groupPermissions = {
  description: 'Use your wallet to save, read and complete private tasks.',
  protocolPermissions: [{ protocolID: [0, 'todo list'], counterparty: 'self',
    description: 'Encrypt your tasks and open them when you return.' }],
  basketAccess: [{ basket, description: 'Save tasks and read your task list.' }],
  certificateAccess: []
};
const reason = 'Save a ToDo task';
const lineItems = [
  { type: 'output', description: 'Save task and set aside deposit', satoshis: 1 },
  { type: 'fee', description: 'Network fee', satoshis: 1 },
  { type: 'output', description: 'Storage service charge', satoshis: 10 }
];

export async function runTodoVisitQA() {
  const checks = [];
  const check = (ok, message) => { if (!ok) throw Error(message); checks.push(message); };
  const host = document.body.appendChild(document.createElement('main'));
  const root = createRoot(host);
  const narrow = innerWidth < 600;
  const originator = narrow ? 'staging-todo.metanet.app' : 'todo.metanet.app';
  const sats = amount => amount + (narrow ? ' test ' : ' ') + (amount === 1 ? 'sat' : 'sats');
  let group, spending, groups = 0, individuals = 0, payments = 0, reads = 0, fundedChanges = 0;
  const manager = new PaperTradePermissionsManager({
    async listOutputs(args, caller) {
      check(args.basket === basket && caller === originator, 'Only the requested app and basket reach the wallet');
      reads++;
      return { outputs: [], totalOutputs: 0 };
    }
  }, 'wallet.internal', {
    differentiatePrivilegedOperations: true, seekGroupedPermission: true, seekBasketInsertionPermissions: true,
    seekBasketListingPermissions: true, seekSpendingPermissions: true
  }, async () => {
    const response = Response.json({
      metanet: { schemaVersion: 1, brcs: ['BRC-2', 'BRC-73', 'BRC-100', 'BRC-116'],
        repositoryUrl: 'https://github.com/p2ppsr/todo-ts', groupPermissions },
      babbage: { groupPermissions }
    });
    Object.defineProperty(response, 'url', { value: 'https://' + originator + '/manifest.json' });
    return response;
  });
  manager.findBasketToken = async () => undefined;
  manager.fetchManifestPermissions = async () => ({ groupPermissions: structuredClone(groupPermissions) });
  reviewFundedPermissionChanges(manager, async () => { fundedChanges++; throw Error('Unexpected saved access'); });
  const grants = [];
  const grant = manager.grantPermission.bind(manager);
  manager.grantPermission = async args => { grants.push(args); return grant(args); };
  const render = (profile = 'original') => {
    const wallet = {
      settings: { theme: { mode: narrow ? 'light' : 'dark' } },
      environment: { chain: narrow ? 'ttn' : 'main' },
      activeProfile: { id: profile, identityKey: profile },
      managers: { permissionsManager: manager },
      groupPermissionRequests: group ? [group] : [],
      spendingRequests: spending ? [spending] : [],
      advanceGroupQueue: id => { if (group?.requestID === id) { group = undefined; render(); } },
      advanceSpendingQueue: id => { if (spending?.requestID === id) { spending = undefined; render(); } }
    };
    const user = { groupPermissionModalOpen: !!group, spendingAuthorizationModalOpen: !!spending };
    const rates = { satoshisPerUSD: 1_000_000, fiatPerUSD: { USD: 1 } };
    root.render(h(WalletContext.Provider, { value: wallet },
      h(UserContext.Provider, { value: user }, h(ExchangeRateContext.Provider, { value: rates },
        h(AppThemeProvider, null, h(GroupPermissionHandler), h(SpendingAuthorizationHandler))))));
  };
  manager.bindCallback('onBasketAccessRequested', async request => {
    individuals++;
    await manager.denyPermission(request.requestID);
  });
  manager.bindCallback('onGroupedPermissionRequested', async request => {
    groups++;
    const permissions = request.permissions;
    check(permissions.basketAccess?.length === 1 && permissions.basketAccess[0].basket === basket &&
      !permissions.protocolPermissions?.length && !permissions.spendingAuthorization,
      'Toolbox requests only the task basket after filtering the level-zero protocol');
    const offer = await manager.prepareTodoVisitOffer(request.requestID, request.originator, permissions);
    if (!offer) throw Error('ToDo manifest was not accepted');
    group = { ...request, permissionsManager: manager, visitKind: 'todo', allowFreeVisit: offer.allow };
    render();
  });
  manager.bindCallback('onSpendingAuthorizationRequested', async request => {
    payments++;
    spending = { ...request, permissionsManager: manager, authorizationAmount: request.spending.satoshis,
      lineItems: request.spending.lineItems, description: request.reason, amountPreviouslyAuthorized: 0 };
    render();
  });

  const frame = () => new Promise(requestAnimationFrame);
  async function wait(test, message) {
    const end = performance.now() + 5000;
    while (performance.now() < end) { if (test()) return; await frame(); }
    throw Error(message);
  }
  const dialog = () => document.querySelector('[role="dialog"]');
  const button = label => [...dialog().querySelectorAll('button')].find(b => b.textContent === label);
  const open = async title => {
    await wait(() => dialog()?.textContent.includes(title), 'Expected ' + title);
    await wait(() => {
      for (let node = dialog(); node; node = node.parentElement) {
        if (Number(getComputedStyle(node).opacity) < 0.999) return false;
      }
      return !!dialog();
    }, 'Dialog did not finish appearing');
    check(document.getElementById(dialog().getAttribute('aria-labelledby'))?.textContent.includes(title), 'Accessible title matches ' + title);
    check(dialog().scrollWidth <= dialog().clientWidth + 1, 'No horizontal dialog overflow');
    check(dialog().textContent.includes(originator) && !/Save for|monthly limit|allow up to/i.test(dialog().textContent),
      'The domain is visible without an offer to save access or a monthly limit');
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
      return await Promise.race([operation.catch(error => error.code ?? error.message), new Promise(resolve => {
        timer = setTimeout(() => resolve('Caller did not settle'), 10000);
      })]);
    } finally { clearTimeout(timer); }
  }
  const read = () => outcome(manager.listOutputs({ basket, include: 'entire transactions', limit: 1000 }, originator));
  const pay = () => outcome(manager.ensureSpendingAuthorization({ originator, satoshis: 12, lineItems, reason }));
  try {
    let result = read();
    await open('Allow ToDo?');
    check(dialog().textContent.includes('Access is free for 5 minutes.') &&
      dialog().textContent.includes('ToDo can read and save tasks in this profile. You approve each task fee separately.'),
      'The free duration, task scope and separate payment decision are visible');
    await globalThis.observeTodo('free');
    (await reach('Don’t allow')).click();
    check(await result === 'ERR_PERMISSION_DENIED' && !reads && !individuals, 'Declining ends the read with no follow-up prompt');
    await close();

    result = read();
    await open('Allow ToDo?');
    (await reach('Ask each time')).click();
    check(await result === 'ERR_PERMISSION_DENIED' && individuals === 1 && !reads && !grants.length,
      'Ask each time still defers to an individual decision and respects its denial');
    await close();

    result = read();
    await open('Allow ToDo?');
    render('another');
    await wait(() => button('Close'), 'A profile switch ends the pending request');
    check(!button('Allow this visit') && !button('Ask each time') && dialog().textContent.includes('wallet changed'),
      'A different profile cannot accept the previous offer');
    (await reach('Close')).click();
    check(await result === 'ERR_PERMISSION_DENIED' && !reads, 'Closing a stale request rejects the original read');
    await close();

    document.documentElement.style.fontSize = '200%';
    result = read();
    await open('Allow ToDo?');
    await globalThis.observeTodo('free-large');
    await reach('Ask each time');
    const allow = await reach('Allow this visit');
    (await reach('Don’t allow')).focus();
    await globalThis.todoKey('Tab');
    check(document.activeElement === allow, 'Keyboard moves from decline to allow');
    await globalThis.todoKey('Enter');
    check((await result).totalOutputs === 0 && reads === 1, 'Allow completes the original list request');
    await close();
    check((await read()).totalOutputs === 0 && reads === 2, 'Repeat reading reaches the task list');
    check(await outcome(manager.ensureBasketAccess({ basket, originator, usageType: 'insertion', reason })) === true &&
      groups === 4 && individuals === 1 && !payments && !grants.length && !fundedChanges,
      'Reading and inserting need no new prompt, payment or saved permission during this visit');
    const other = narrow ? 'todo.metanet.app' : 'staging-todo.metanet.app';
    check(!await manager.hasBasketAccess({ originator: other, basket }) &&
      !await manager.hasBasketAccess({ originator, basket: 'other tasks' }),
      'This visit cannot read another site’s tasks or a different basket');

    result = pay();
    await open('Approve this ToDo payment?');
    check(dialog().textContent.includes(sats(12)) && dialog().textContent.includes(reason) &&
      dialog().textContent.includes('One payment only.'), 'Approval shows the action, all-in total and one-payment limit');
    check(button('Approve payment').getBoundingClientRect().bottom <= innerHeight, 'Payment approval is visible at 200% text');
    await globalThis.observeTodo('payment-large');
    (await reach('Show details')).click();
    await wait(() => button('Hide details'), 'Payment details open');
    const rows = [...dialog().querySelectorAll('li')];
    check(rows.length === lineItems.length && lineItems.every((item, i) =>
      rows[i].textContent.includes(item.description) && rows[i].textContent.includes(sats(item.satoshis))),
      'Itemization shows the deposit, network fee and storage charge with exact units');
    (await reach('Hide details')).click();
    (await reach('Don’t allow')).click();
    check(await result === 'ERR_PERMISSION_DENIED' && !grants.length, 'Declining the payment grants nothing');
    await close();

    document.documentElement.style.fontSize = '';
    result = pay();
    await open('Approve this ToDo payment?');
    await globalThis.observeTodo('payment');
    const approve = await reach('Approve payment');
    approve.click();
    approve.click();
    check(await result === true && grants.length === 1 && grants[0].ephemeral &&
      grants[0].amount === undefined && !fundedChanges, 'A double click authorizes only once and never creates a saved limit');
    await close();
    result = pay();
    await open('Approve this ToDo payment?');
    await globalThis.todoKey('Escape');
    check(await result === 'ERR_PERMISSION_DENIED' && payments === 3 && grants.length === 1 && !fundedChanges,
      'A later payment prompts again and Escape leaves the previous single grant unchanged');
    await close();
    return { passed: checks.length, checks, groups, individuals, reads, payments, grants: grants.length, fundedChanges };
  } finally {
    document.documentElement.style.fontSize = '';
    root.unmount();
    host.remove();
  }
}
