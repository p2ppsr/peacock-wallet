// Real React route with disposable profile metadata. No wallet operations or network.
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { WalletContext } from '../../src/WalletContext.tsx';
import Transfer from '../../src/pages/Dashboard/Transfer/index.tsx';
import { PaymentInbox } from '../../src/pages/Dashboard/Transfer/paymentInbox.ts';
import { resolveWalletEnvironment } from '../../src/config.ts';

export async function checkPaymentDraftRefresh(check) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const identityA = '02' + '11'.repeat(32);
  const identityB = '03' + '22'.repeat(32);
  const recipient = '02' + '33'.repeat(32);
  const overrides = ['initializeConnection', 'listenForLivePayments', 'disconnectWebSocket'];
  const original = overrides.map((name) => PaymentInbox.prototype[name]);
  for (const name of overrides) PaymentInbox.prototype[name] = async () => {};
  let resolveIdentity;
  let paused = false;
  const wallet = {
    getPublicKey: async () =>
      paused
        ? await new Promise((resolve) => {
            resolveIdentity = resolve;
          })
        : { publicKey: identityA },
  };
  const permissionsManager = { underlying: wallet };
  let value = {
    managers: { permissionsManager, storageManager: {} },
    activeProfile: { identityKey: identityA },
    adminOriginator: 'disposable-draft-qa',
    settings: {},
    clients: {},
    environment: resolveWalletEnvironment('ttn'),
  };
  const wait = async (predicate) => {
    const end = performance.now() + 5000;
    while (performance.now() < end) {
      if (predicate()) return;
      await new Promise(requestAnimationFrame);
    }
    throw new Error('The transfer did not reach the expected draft state.');
  };
  const render = () =>
    root.render(
      h(
        MemoryRouter,
        { initialEntries: ['/dashboard/payments'] },
        h(WalletContext.Provider, { value }, h(Transfer))
      )
    );
  const inputs = () => {
    const recipient = host.querySelector(
      'input[placeholder="Name or identity key"],input[placeholder="Name, link or identity key"]'
    );
    const amount = [...host.querySelectorAll('input')].find(
      (input) => input.getAttribute('inputmode') === 'numeric'
    );
    return { recipient, amount };
  };
  const button = () =>
    [...host.querySelectorAll('button')].find((item) => item.textContent === 'Review and send');
  const enter = (input, text) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  try {
    render();
    await wait(() => inputs().recipient && inputs().amount && button());
    await new Promise((resolve) => setTimeout(resolve, 100));
    enter(inputs().recipient, recipient);
    enter(inputs().amount, '123');
    await wait(() => !button().disabled);
    button().click();
    await wait(() => document.querySelector('[role="dialog"]'));
    paused = true;
    value = { ...value, managers: { ...value.managers, storageManager: {} } };
    render();
    await wait(() => resolveIdentity);
    await wait(() => !document.querySelector('[role="dialog"]'));
    check(
      inputs().recipient.value === recipient && inputs().amount.value === '123',
      'same-profile storage refresh preserves the recipient and amount'
    );
    check(button().disabled, 'a storage refresh suspends sending while identity is checked');
    resolveIdentity({ publicKey: identityA });
    paused = false;
    await wait(() => !button().disabled);
    check(
      inputs().recipient.value === recipient && inputs().amount.value === '123',
      'identity readback restores sending without losing the draft'
    );
    button().click();
    await wait(() => document.querySelector('[role="dialog"]'));
    check(
      document.querySelector('[role="dialog"]').textContent.includes('123 test sats'),
      'a new review shows the retained amount after storage refresh'
    );
    value = {
      ...value,
      activeProfile: { identityKey: identityB },
      managers: {
        permissionsManager: {
          underlying: { getPublicKey: async () => ({ publicKey: identityB }) },
        },
        storageManager: {},
      },
    };
    render();
    await wait(() => inputs().recipient.value === '' && inputs().amount.value === '');
    check(
      !document.querySelector('[role="dialog"]'),
      'changing profiles clears the draft and the previous review'
    );
    enter(inputs().recipient, recipient);
    enter(inputs().amount, '124');
    await wait(() => !button().disabled);
    value = { ...value, environment: resolveWalletEnvironment('main') };
    render();
    await wait(() => inputs().recipient.value === '' && inputs().amount.value === '');
    check(button().disabled, 'changing networks clears the previous draft');
  } finally {
    root.unmount();
    host.remove();
    overrides.forEach((name, index) => {
      PaymentInbox.prototype[name] = original[index];
    });
  }
}
