// Actual consent UI and reporting API, synthetic reports only. Every transport is intercepted.
import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import {MemoryRouter, Route, Routes} from 'react-router-dom';
import {WalletContext} from '../../src/WalletContext.tsx';
import {AppThemeProvider} from '../../src/components/Theme.tsx';
import PrivacyDiagnosticsSettings, {PEACOCK_PRIVACY_POLICY_URL} from '../../src/components/PrivacyDiagnosticsSettings.tsx';
import {DIAGNOSTICS_ENABLED_STORAGE_KEY, flushDiagnostics, getDiagnosticsEnabled, reportDiagnosticEvent, setDiagnosticsEnabled} from '../../src/diagnostics.ts';

export async function runDiagnosticsUIQA({observe=async()=>{}}={}) {
  const checks=[];const check=(value,message)=>{if(!value)throw Error(message);checks.push(message);};
  const host=document.body.appendChild(document.createElement('main'));const root=createRoot(host);
  host.style.cssText='max-width:900px;margin:0 auto;padding:16px;box-sizing:border-box;';
  const pause=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  async function wait(test,message){const end=performance.now()+4000;while(performance.now()<end){if(test())return;await pause();}throw Error(message);}
  const originalFetch=globalThis.fetch, originalOpen=window.open;
  const originalSet=Storage.prototype.setItem, originalRemove=Storage.prototype.removeItem;
  const tauri=window.__TAURI_INTERNALS__, originalInvoke=tauri?.invoke;
  const requests=[],opened=[];let pending=false, pendingFetch,finishPending;
  globalThis.fetch=async(url,options)=>{
    if(url!=='https://usercom.babbage.systems/signals')throw Error('Unexpected diagnostic transport');
    requests.push({url,options});
    if(!pending)return new Response('{}',{status:200});
    pendingFetch={signal:options.signal};
    return new Promise((resolve,reject)=>{
      finishPending=()=>reject(new DOMException('Aborted','AbortError'));
      options.signal.addEventListener('abort',finishPending,{once:true});
      if(options.signal.aborted)finishPending();
    });
  };
  window.open=(url)=>{opened.push(String(url));return null;};
  if(tauri)tauri.invoke=async(command,args)=>{
    if(command==='plugin:opener|open_url'){opened.push(args.url);return;}
    return originalInvoke?.(command,args);
  };
  const checkbox=()=>host.querySelector('input[type="checkbox"]');
  const policy=()=>[...host.querySelectorAll('a')].find(link=>link.textContent==='Privacy information');
  const render=()=>root.render(h(MemoryRouter,{initialEntries:['/dashboard/settings']},h(WalletContext.Provider,{value:{settings:{theme:{mode:'light'}}}},h(AppThemeProvider,null,h(Routes,null,h(Route,{path:'/dashboard/settings',element:h(PrivacyDiagnosticsSettings)}),h(Route,{path:'/dashboard/feedback',element:h('h1',null,'Manual feedback fixture')}))))));
  async function reach(element,label){
    element.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});await pause();
    const rect=element.getBoundingClientRect();
    check(rect.width>=44&&rect.height>=44,label+' has a target of at least 44 by 44 pixels');
    check(rect.top>=0&&rect.bottom<=innerHeight&&rect.left>=0&&rect.right<=innerWidth,label+' can be scrolled fully into view');
    element.focus();check(document.activeElement===element,label+' receives keyboard focus');
  }
  try {
    check(localStorage.getItem(DIAGNOSTICS_ENABLED_STORAGE_KEY)===null,'A fresh device has no accepted diagnostics consent');
    render();await wait(()=>checkbox(),'The actual diagnostics settings render');
    check(!checkbox().checked&&!getDiagnosticsEnabled(),'Automatic diagnostics start off');
    check(host.textContent.includes('optional and off until you turn it on'),'The choice is explicitly optional');
    check(host.textContent.includes('not anonymous')&&host.textContent.includes('IP address'),'Installation correlation and connection visibility are disclosed');
    reportDiagnosticEvent('qa.off',{context:{durationMs:11}});await flushDiagnostics();
    check(requests.length===0,'No automatic report is posted before opt-in');
    check(localStorage.getItem('user-wallet:diagnostics-anonymous-id:v1')===null,'Opt-out does not create a persistent installation ID');
    await observe('default-off');

    checkbox().click();await wait(()=>checkbox().checked&&getDiagnosticsEnabled(),'The actual checkbox accepts a durable opt-in');
    reportDiagnosticEvent('qa.consent',{context:{durationMs:17,category:'network',privateKey:'synthetic-private-value',walletIdentity:'synthetic-wallet-value',transactionPayload:'synthetic-transaction-value',detail:'qa-person@example.invalid'}});
    await flushDiagnostics();
    check(requests.length===1,'One explicit flush posts the accepted opt-in batch');
    const posted=JSON.parse(requests[0].options.body),sample=posted.events.find(event=>event.name==='qa.consent');
    check(!!sample&&sample.context.durationMs===17,'A safe synthetic performance value reaches the reporting transport');
    check(sample.context.privateKey==='[redacted]'&&sample.context.walletIdentity==='[redacted]'&&sample.context.transactionPayload==='[redacted]','Private wallet context is redacted before transport');
    check(!requests[0].options.body.includes('synthetic-private-value')&&!requests[0].options.body.includes('qa-person@example.invalid'),'Synthetic secrets and contact text are absent from the post');
    check(requests[0].options.credentials==='omit'&&requests[0].options.referrerPolicy==='no-referrer','Reporting transport omits credentials and referrers');

    pending=true;reportDiagnosticEvent('qa.pending',{context:{durationMs:19}});const flush=flushDiagnostics();
    await wait(()=>pendingFetch,'An opted-in synthetic request is in flight');
    checkbox().click();await wait(()=>!checkbox().checked&&!getDiagnosticsEnabled(),'Turning the checkbox off stops automatic diagnostics');
    await flush;
    check(pendingFetch.signal.aborted,'Opt-out aborts the in-flight request');
    check(localStorage.getItem('user-wallet:diagnostics-queue:v2')===null&&localStorage.getItem('user-wallet:diagnostics-anonymous-id:v1')===null,'Opt-out removes queued reports and the installation ID');
    const beforeOff=requests.length;reportDiagnosticEvent('qa.after_off');await flushDiagnostics();
    check(requests.length===beforeOff,'Opt-out never retries or posts a later automatic event');
    pending=false;

    // A refused opt-in must remain off rather than implying an accepted choice.
    Storage.prototype.setItem=function(key,value){if(key===DIAGNOSTICS_ENABLED_STORAGE_KEY)throw new DOMException('Unavailable','QuotaExceededError');return originalSet.call(this,key,value);};
    checkbox().click();await wait(()=>host.querySelector('[role="alert"]'),'Storage refusal is reported inline');
    check(!checkbox().checked&&!getDiagnosticsEnabled(),'A refused opt-in remains off');
    check(host.textContent.includes('couldn’t save your choice')&&host.textContent.includes('Automatic diagnostics are off'),'Storage refusal explains the actual off state');
    check(requests.length===beforeOff,'A refused opt-in never posts diagnostics');
    Storage.prototype.setItem=originalSet;

    // The user must learn if an existing persisted opt-in cannot be removed.
    checkbox().click();await wait(()=>checkbox().checked,'A later successful opt-in clears the storage warning');
    await flushDiagnostics();
    Storage.prototype.setItem=function(key,value){if(key===DIAGNOSTICS_ENABLED_STORAGE_KEY)throw new DOMException('Unavailable','QuotaExceededError');return originalSet.call(this,key,value);};
    Storage.prototype.removeItem=function(key){if(key===DIAGNOSTICS_ENABLED_STORAGE_KEY)throw new DOMException('Unavailable','SecurityError');return originalRemove.call(this,key);};
    checkbox().click();await wait(()=>!checkbox().checked&&host.textContent.includes('off for this session'),'A non-durable opt-out warns that only the current session is off');
    check(!getDiagnosticsEnabled()&&localStorage.getItem(DIAGNOSTICS_ENABLED_STORAGE_KEY)==='true','Failed persistence never masks the surviving stored opt-in');
    check(host.textContent.includes('Check the setting after reopening'),'The warning explains how to recover after reopening');
    const afterFailedOff=requests.length;reportDiagnosticEvent('qa.failed_persistence');await flushDiagnostics();
    check(requests.length===afterFailedOff,'The current session still sends nothing after failed opt-out persistence');
    await observe('storage-warning');
    Storage.prototype.setItem=originalSet;Storage.prototype.removeItem=originalRemove;
    setDiagnosticsEnabled(false);await pause();

    document.documentElement.style.fontSize='200%';await pause();
    check(document.documentElement.scrollWidth<=innerWidth+1,'The settings have no horizontal spill at 200 percent text');
    checkbox().closest('label').scrollIntoView({block:'start'});await pause();await observe('large-text-choice');
    await reach(checkbox(),'The diagnostics checkbox');
    const privacy=policy();check(privacy?.getAttribute('href')===PEACOCK_PRIVACY_POLICY_URL,'Privacy information points to the shared policy');
    await reach(privacy,'Privacy information');await observe('large-text-policy');
    privacy.click();await wait(()=>opened.length===1,'The privacy link activates the external-opening helper');
    check(opened[0]===PEACOCK_PRIVACY_POLICY_URL,'The policy opening is intercepted with no external navigation');
    const feedback=[...host.querySelectorAll('a')].find(link=>link.textContent==='Send feedback');
    await reach(feedback,'Send feedback');feedback.click();await wait(()=>host.textContent.includes('Manual feedback fixture'),'Manual feedback remains a separate navigable action');
    check(!getDiagnosticsEnabled(),'Opening manual feedback does not opt into automatic diagnostics');
    return{passed:checks.length,checks,posts:requests.length,policyOpens:opened.length};
  } finally {
    Storage.prototype.setItem=originalSet;Storage.prototype.removeItem=originalRemove;
    try{setDiagnosticsEnabled(false);}catch{/* Best effort cleanup in this isolated QA context. */}
    finishPending?.();
    globalThis.fetch=originalFetch;window.open=originalOpen;if(tauri)tauri.invoke=originalInvoke;
    document.documentElement.style.fontSize='';root.unmount();host.remove();
  }
}
