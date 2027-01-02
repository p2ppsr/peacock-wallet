// Real recipient entry with recording directory doubles; no network or wallet effects.
import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import {MemoryRouter} from 'react-router-dom';
import {WalletContext} from '../../src/WalletContext.tsx';
import Transfer from '../../src/pages/Dashboard/Transfer/index.tsx';
import {PaymentInbox} from '../../src/pages/Dashboard/Transfer/paymentInbox.ts';
import {resolveWalletEnvironment} from '../../src/config.ts';
import {AppThemeProvider} from '../../src/components/Theme.tsx';
import {checkPaymentDraftRefresh} from './payment-draft.mjs';

export async function runRecipientPrivacyQA({observe = async () => {}} = {}) {
  const checks = [], check = (ok, message) => {if (!ok) throw Error(message);checks.push(message);};
  await checkPaymentDraftRefresh(check);
  const host = document.body.appendChild(document.createElement('main'));
  const root = createRoot(host), identity = '02' + '11'.repeat(32), target = '03' + '22'.repeat(32);
  const original = {}, names = ['initializeConnection','listenForLivePayments','disconnectWebSocket','listForReview'];
  for (const name of names) {original[name] = PaymentInbox.prototype[name];PaymentInbox.prototype[name] = async () => name === 'listForReview' ? {payments:[],needsDetails:0,moreAvailable:false} : undefined;}
  let lookups = [], release;
  const value = {managers:{permissionsManager:{underlying:{getPublicKey:async()=>({publicKey:identity})}},storageManager:{}},
    activeProfile:{identityKey:identity},adminOriginator:'recipient-privacy-qa',settings:{},
    clients:{identity:{resolveByAttributes:async args=>{lookups.push(args.attributes.any);return await new Promise(resolve=>{release=resolve;});},resolveByIdentityKey:async()=>[]}},
    environment:resolveWalletEnvironment('ttn')};
  // The context uses clients.identityClient for the real route.
  value.clients.identityClient = value.clients.identity;
  const wait = async (read, message) => {const end=performance.now()+5000;while(performance.now()<end){if(read())return;await new Promise(requestAnimationFrame);}throw Error(message);};
  const recipient = () => [...host.querySelectorAll('label')].find(label => label.textContent === 'Recipient')?.control;
  const amount = () => [...host.querySelectorAll('input')].find(i=>i.getAttribute('inputmode')==='numeric');
  const enter = (node,text) => {Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(node,text);node.dispatchEvent(new Event('input',{bubbles:true}));};
  try {
    root.render(h(MemoryRouter,null,h(WalletContext.Provider,{value},h(AppThemeProvider,null,h(Transfer)))));
    await wait(()=>recipient()&&amount(),'Recipient form is available');
    const guidance = () => document.getElementById(recipient().getAttribute('aria-describedby'));
    check(guidance()?.textContent.includes('Search by name'), 'Recipient guidance is associated with the input');
    await observe('empty');
    enter(recipient(),'Alice');await wait(()=>lookups.length===1,'Normal name search starts');
    enter(amount(),'123');
    for(const [code,word] of [['epic-unsafe:2','EPIC'],['https://getmetanet.com/epic#epic-unsafe%3A2','EPIC'],['1color-ttn:1:never-transmit','1Color'],['{"format":"1color-ttn-v1","beef":"never-transmit"}','1Color']]) {
      enter(recipient(),code);
      await wait(()=>host.textContent.includes(word)&&recipient().value==='','Unsupported transfer shows safe advice');
      check(lookups.length===1,'Private '+word+' envelope never reaches directory search');
      check(amount().value==='','Private envelope clears an earlier payment amount');
      check(!host.textContent.includes('never-transmit'),'Private transfer content is not echoed');
      check([...host.querySelectorAll('button')].find(b=>b.textContent==='Review and send').disabled,'Private envelope cannot review a payment');
    }
    release([{identityKey:target,name:'Stale Alice'}]);await new Promise(r=>setTimeout(r,40));
    check(!host.textContent.includes('Stale Alice'),'Earlier delayed lookup cannot repopulate the rejected recipient');
    document.documentElement.style.fontSize = '200%';
    await wait(()=>host.textContent.includes('Here, use a name or identity key.'),'Larger text keeps recovery advice visible');
    check(document.documentElement.scrollWidth <= innerWidth + 1,'Recipient recovery has no horizontal overflow at 200% text');
    const recipientBox = recipient().getBoundingClientRect();
    check(recipientBox.height >= 24 && recipientBox.width > 100,'The recipient remains usable with larger text');
    recipient().focus();
    check(document.activeElement === recipient(),'A user can focus recipient entry after the rejected code');
    // Wait for the actual floating-label transitions before visual acceptance.
    await new Promise(resolve=>setTimeout(resolve,250));
    check(!recipient().placeholder && !host.querySelector('button[aria-label="Clear"]'), 'Empty recipient has no clipped placeholder or redundant clear button');
    check(guidance()?.getAttribute('role') === 'alert' && guidance().textContent.includes('1Color'), 'The rejection is announced and linked to the recipient field');
    await observe('unsupported');
    enter(recipient(),'Bob');await wait(()=>lookups.length===2,'Ordinary name entry remains available');
    check(!host.textContent.includes('Open this private code'),'Normal entry clears the old notice');
    check(guidance()?.textContent.includes('Search by name') && host.querySelector('button[aria-label="Clear"]'), 'Ordinary entry restores recipient guidance and the clear action');
    return {passed:checks.length,checks,lookupCount:lookups.length,writes:0};
  } finally {document.documentElement.style.fontSize = '';release?.([]);root.unmount();host.remove();for(const name of names)PaymentInbox.prototype[name]=original[name];}
}
