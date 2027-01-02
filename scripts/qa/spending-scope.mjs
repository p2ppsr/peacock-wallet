// Actual spending-limit component, synthetic permissions only. No wallet/network.
import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import {WalletContext} from '../../src/WalletContext.tsx';
import {AppThemeProvider} from '../../src/components/Theme.tsx';
import SpendingAuthorizationList from '../../src/components/SpendingAuthorizationList.tsx';
import {currentFeeDecision, reviewFundedPermissionChanges} from '../../src/permissionFeeConsent.ts';

export async function runSpendingScopeQA({expectStale = false, observe = async () => {}} = {}) {
  const checks=[];const check=(value,message)=>{if(!value)throw Error(message);checks.push(message);};
  const host=document.body.appendChild(document.createElement('main'));const root=createRoot(host);
  const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  async function wait(read,message){const end=performance.now()+4000;while(performance.now()<end){if(read())return;await pause(10);}throw Error(message);}
  const token=(app,amount)=>({originator:app,txid:(amount===111?'11':amount===222?'22':'33').repeat(32),outputIndex:0,authorizedAmount:amount,expiry:0});
  const readCalls=[],revoked=[];
  let app='a.example',profile='profile-a',chain='ttn';
  const manager={listSpendingAuthorizations:async({originator})=>{readCalls.push(originator);return[token(originator,originator==='a.example'?111:222)];},
    querySpentSince:async()=>0,revokePermission:async selected=>{revoked.push(selected);}};
  let currentManager=manager;
  function render(){root.render(h(WalletContext.Provider,{value:{managers:{permissionsManager:currentManager},spendingRequests:[],settings:{currency:''},activeProfile:{id:profile,identityKey:profile},environment:{chain}}},h(AppThemeProvider,null,h(SpendingAuthorizationList,{app}))));}
  function limit(amount){return host.textContent.includes(`Monthly spending limit · ${amount}`);}
  const changed=originator=>window.dispatchEvent(new CustomEvent('spending-authorization-changed',{detail:{op:'grant',originator}}));
  async function revokeVisible(){const open=[...host.querySelectorAll('button')].find(button=>button.textContent==='Revoke');check(!!open,'The shown limit has a Revoke action');open.click();await wait(()=>document.querySelector('[role="dialog"]'),'Revocation asks for confirmation');const confirm=[...document.querySelector('[role="dialog"]').querySelectorAll('button')].find(button=>button.textContent==='Revoke');confirm.click();await wait(()=>revoked.length===1,'One confirmed revocation reaches its selected manager');}
  try{
    render();await wait(()=>limit(111),'App A initially shows its own limit');
    changed(app);await wait(()=>readCalls.length===2,'A grant refresh performs its first verification read');
    app='b.example';render();await wait(()=>limit(222),'App B shows its own limit after switching');
    await pause(220);
    const stale=limit(111);
    if(expectStale){check(stale,'Baseline reproduced: delayed A verification overwrites B');await revokeVisible();check(revoked[0].originator==='a.example','Baseline reproduced: B view revokes the wrong app A');return{baseline:true,checks,readCalls,revoked:revoked.map(x=>x.originator)};}
    check(limit(222)&&!stale,'A delayed retry cannot replace B’s displayed spending limit');
    await revokeVisible();check(revoked[0].originator==='b.example','Confirming Revoke targets only the visible app B');
    // Reuse the same mounted component for non-app scope changes. A retry
    // must stop before another read, even if the same manager stays installed.
    for (const transition of ['profile', 'network', 'manager']) {
      revoked.length=0;readCalls.length=0;app='a.example';profile='profile-a';chain='main';
      let amount=111;
      const scopedManager={listSpendingAuthorizations:async({originator})=>{readCalls.push(originator);return[token(originator,amount)];},querySpentSince:async()=>0,revokePermission:async selected=>{revoked.push(selected);}};
      currentManager=scopedManager;render();await wait(()=>limit(111),transition+' control starts on 111');
      changed(app);await wait(()=>readCalls.length===2,transition+' grant first verification read completes');
      if(transition==='profile')profile='profile-b';
      if(transition==='network')chain='test';
      if(transition==='manager')currentManager={...scopedManager};
      amount=333;render();await wait(()=>limit(333),transition+' scope shows current limit');
      await pause(220);
      check(readCalls.length===3,transition+' change cancels the sleeping retry before any stale wallet read');
      check(limit(333)&&!limit(111),transition+' change preserves the current displayed limit');
    }

    // A revocation already submitted for A may settle, but its continuation
    // cannot refresh A, close B's dialog, or dispatch an event into B's scope.
    revoked.length=0;readCalls.length=0;app='a.example';profile='profile-a';chain='ttn';
    let finishRevoke;const pendingRevoke=new Promise(resolve=>{finishRevoke=resolve;});
    currentManager={listSpendingAuthorizations:async({originator})=>{readCalls.push(originator);return[token(originator,originator==='a.example'?111:222)];},querySpentSince:async()=>0,revokePermission:async selected=>{revoked.push(selected);await pendingRevoke;}};
    render();await wait(()=>limit(111),'Post-revoke case starts on app A');
    const events=[];const onChange=event=>events.push(event.detail);window.addEventListener('spending-authorization-changed',onChange);
    try {
      await revokeVisible();
      app='b.example';render();await wait(()=>limit(222),'App B renders while A revoke response is pending');
      const before=readCalls.length;finishRevoke();await pause(220);
      check(readCalls.length===before,'A completed revoke cannot issue a stale refresh after switching to B');
      check(events.length===0,'A completed revoke cannot publish a stale event into B');
      check(limit(222)&&!limit(111),'A completed revoke leaves B’s limit unchanged');
    } finally {finishRevoke();window.removeEventListener('spending-authorization-changed',onChange);}
    // Exercise the actual funded-access consent wrapper. Switching apps must
    // cancel this component's pending approval before the underlying revoke.
    revoked.length=0;readCalls.length=0;app='a.example';profile='profile-a';chain='ttn';
    currentManager={listSpendingAuthorizations:async({originator})=>{readCalls.push(originator);return[token(originator,originator==='a.example'?111:222)];},
      querySpentSince:async()=>0,revokePermission:async selected=>{revoked.push(selected);},
      grantPermission:async()=>{},grantGroupedPermission:async()=>{},grantCounterpartyPermission:async()=>{},revokePermissions:async()=>[]};
    reviewFundedPermissionChanges(currentManager);
    render();await wait(()=>limit(111),'Owned consent case starts on app A');
    try {
      const open=[...host.querySelectorAll('button')].find(button=>button.textContent==='Revoke');
      open.click();await wait(()=>document.querySelector('[role="dialog"]'),'Owned revoke opens its confirmation');
      [...document.querySelector('[role="dialog"]').querySelectorAll('button')].find(button=>button.textContent==='Revoke').click();
      await wait(()=>currentFeeDecision()?.origin==='a.example','Real fee review waits for this app’s revoke approval');
      check(currentFeeDecision().manager===currentManager&&revoked.length===0,'Pending consent has not invoked the underlying revoke');
      app='b.example';render();await wait(()=>limit(222)&&currentFeeDecision()===null,'Switching apps cancels the owned fee approval');
      await pause(30);
      check(revoked.length===0,'Cancelled app A consent never reaches the underlying revoke');
      check(limit(222)&&!limit(111),'Cancelling app A consent preserves app B’s spending limit');
    } finally {currentFeeDecision()?.decide(false);}
    await observe(host);
    // An old PaperTrade limit is visible for removal only. Its spending history
    // must not be needed to revoke it, and removal must never open the editor.
    for (app of ['papertrade.metanet.app', 'staging-papertrade.metanet.app']) {
      revoked.length = 0;
      const saved = token(app, 333);
      currentManager = {
        listSpendingAuthorizations: async () => revoked.length ? [] : [saved],
        revokePermission: async selected => { revoked.push(selected); }
      };
      render();
      await wait(() => host.textContent.includes('Old monthly limit · 333 test sats'), app + ' identifies the old limit');
      check(host.textContent.includes('won’t use this limit') && !host.querySelector('input, [role="progressbar"]'),
        app + ' shows an inactive limit without an editor or spending meter');
      await revokeVisible();
      check(revoked[0] === saved, app + ' revokes only its own saved limit');
      await wait(() => host.textContent.includes('Monthly limits aren’t available'), app + ' confirms the old limit is gone');
      check(!host.querySelector('input, button'), app + ' does not offer a replacement limit');
      await wait(() => !document.querySelector('[role="dialog"]'), app + ' closes the confirmation');
    }
    app = 'papertrade.metanet.app.example';
    render();
    await wait(() => host.querySelector('input'), 'A different host can still set a limit');
    check(host.textContent.includes('Monthly limit ('), 'A similar hostname keeps its monthly limit editor');
    return{passed:checks.length,checks,readCalls,revoked:revoked.map(x=>x.originator)};
  }finally{currentFeeDecision()?.decide(false);root.unmount();host.remove();}
}
