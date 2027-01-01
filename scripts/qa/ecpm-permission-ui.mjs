// Actual permission dialogs with synthetic requests. No wallet, network or money.
import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import {MemoryRouter} from 'react-router-dom';
import {WalletContext} from '../../src/WalletContext.tsx';
import {UserContext} from '../../src/UserContext.tsx';
import {AppThemeProvider} from '../../src/components/Theme.tsx';
import ProtocolPermissionHandler from '../../src/components/ProtocolPermissionHandler/index.tsx';
import GroupPermissionHandler from '../../src/components/GroupPermissionHandler/index.tsx';

export async function runEcpmPermissionUIQA({observe=async()=>{}}={}) {
  const checks=[];const check=(value,message)=>{if(!value)throw Error(message);checks.push(message);};
  const host=document.body.appendChild(document.createElement('main'));const root=createRoot(host);
  let denied=0,advanced=0,granted=0,groupDenied=0,dismissed=0,groupAdvanced=0;const grantCalls=[];
  const manager={denyPermission:()=>{denied++;},grantPermission:async args=>{grantCalls.push(args);granted++;},denyGroupedPermission:async()=>{groupDenied++;},dismissGroupedPermission:async()=>{dismissed++;},grantGroupedPermission:async()=>{granted++;}};
  const feature='shared board for the international customer onboarding and account recovery experience';
  const request={requestID:'ecpm-ui',originator:'builder-with-a-long-name.example',protocolID:`p ecpm ${feature}`,protocolSecurityLevel:1,type:'protocol',description:'Technical request description',moduleDetails:{scheme:'ecpm',operation:'apply',point:'02'+'a'.repeat(64),keyID:'board key'}};
  const context={managers:{permissionsManager:manager},protocolRequests:[request],advanceProtocolQueue:()=>{advanced++;},settings:{currency:''},environment:{chain:'ttn'},network:'testnet',clients:{},spendingRequests:[]};
  const user={protocolAccessModalOpen:true,groupPermissionModalOpen:false};
  const pause=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  async function wait(test,message){const end=performance.now()+4000;while(performance.now()<end){if(test())return;await pause();}throw Error(message);}
  const render=(value=context,userValue=user,component=ProtocolPermissionHandler)=>root.render(h(MemoryRouter,null,h(WalletContext.Provider,{value},h(UserContext.Provider,{value:userValue},h(AppThemeProvider,null,h(component))))));
  const dialog=()=>document.querySelector('[role="dialog"]');
  async function readyDialog(){
    await wait(()=>{
      const paper=dialog();if(!paper)return false;
      for(let node=paper;node&&node!==document.body;node=node.parentElement){
        if(Number(getComputedStyle(node).opacity)<0.999)return false;
        if(node.getAnimations().some(animation=>animation.playState==='running'))return false;
      }
      return true;
    },'Permission dialog finishes its entrance transition');
    await pause();
  }
  async function reachDecision(id,label){
    const button=document.querySelector(`[data-testid="${id}"]`);
    check(!!button&&!button.disabled,label+' is available');
    button.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});await pause();
    const rect=button.getBoundingClientRect();
    check(rect.width>=44&&rect.height>=44,label+' has a touch target of at least 44 by 44 pixels at 200 percent text');
    check(rect.top>=0&&rect.bottom<=innerHeight&&rect.left>=0&&rect.right<=innerWidth,label+' can be scrolled fully into view at 200 percent text');
    button.focus();await pause();
    check(document.activeElement===button&&button.tabIndex===0,label+' receives keyboard focus');
    return button;
  }

  try {
    render();await wait(()=>dialog()?.textContent.includes('Use data masking'),'Canonical ECPM feature prompt renders');
    check(dialog().textContent.includes(feature),'The original app feature remains visible');
    check(dialog().textContent.includes('This grants no payment permission.'),'Data access stays separate from payment approval');
    check(dialog().textContent.includes('Allow once')&&dialog().textContent.includes('Save for future requests'),'Once and saved access choices remain explicit');
    check(dialog().scrollWidth<=dialog().clientWidth+1,'Long app and feature labels stay inside the dialog');
    document.documentElement.style.fontSize='200%';await readyDialog();
    check(dialog().scrollWidth<=dialog().clientWidth+1,'The permission prompt has no horizontal spill at 200 percent text');
    dialog().scrollTop=0;await pause();
    await observe(dialog(),'protocol-large-text-summary');
    const deny=await reachDecision('protocol-permission-deny','Don’t allow');
    const allow=document.querySelector('[data-testid="protocol-permission-allow"]');
    check(!!(deny.compareDocumentPosition(allow)&Node.DOCUMENT_POSITION_FOLLOWING),'Deny precedes Allow once in the keyboard order');
    await observe(dialog(),'protocol-large-text-decisions');
    deny.click();await wait(()=>denied===1,'Deny settles the original request at 200 percent text');
    check(granted===0&&advanced===1,'Deny advances without granting or saving access');
    render({...context,protocolRequests:[{...request,requestID:'ecpm-allow-large-text'}]});await readyDialog();
    const approve=await reachDecision('protocol-permission-allow','Allow once');
    await observe(dialog(),'protocol-large-text-allow');
    approve.click();await wait(()=>granted===1&&advanced===2,'Allow once completes the new request at 200 percent text');
    check(grantCalls[0].ephemeral===true,'Allow once grants only this request and does not save access');
    document.documentElement.style.fontSize='';
    render({...context,protocolRequests:[{...request,requestID:'ecpm-close'}]});await readyDialog();
    dialog().dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true}));
    await wait(()=>denied===2,'Closing the protocol prompt refuses the original request');
    check(granted===1&&advanced===3,'Closing the protocol prompt never adds a grant');


    for(const [protocol,title]of[['admin label apply invoices','Add transaction labels'],['admin label list invoices','Read labeled history'],['action label invoices','Label access: apply and read']]){
      render({...context,protocolRequests:[{...request,requestID:protocol,protocolID:protocol}]});await wait(()=>dialog()?.textContent.includes(title),'Action-label scope renders: '+title);
      check(dialog().textContent.includes(title),'The label prompt distinguishes '+title);
      if(protocol.includes(' apply '))check(dialog().textContent.includes('does not allow reading wallet history'),'Applying a label does not imply permission to read history');
      if(protocol.includes(' list '))check(dialog().textContent.includes('matching activity from other apps'),'History reads disclose their broader matching activity');
    }

    const group={requestID:'ecpm-group',originator:request.originator,permissions:{protocolPermissions:[{protocolID:[1,`p ecpm ${feature}`],description:'Technical details'},{protocolID:[1,'admin label list invoices']}],basketAccess:[],certificateAccess:[]}};
    const groupContext={...context,groupPermissionRequests:[group],advanceGroupQueue:()=>{groupAdvanced++;}};
    render(groupContext,{...user,protocolAccessModalOpen:false,groupPermissionModalOpen:true},GroupPermissionHandler);
    await wait(()=>dialog()?.textContent.includes('Use data masking:'),'Grouped feature summary renders');
    check(dialog().textContent.includes('Read labeled history: invoices'),'Grouped request preserves the label-read scope');
    check(dialog().textContent.includes('Data masking grants no payment permission'),'Grouped access still separates payment authority');
    await readyDialog();await observe(dialog(),'group');
    document.querySelector('[data-testid="group-permission-deny"]').click();await wait(()=>groupDenied===1,'Grouped Deny refuses the original request');
    check(granted===1&&dismissed===0&&groupAdvanced===1,'Grouped denial never saves access or continues to individual prompts');
    render({...groupContext,groupPermissionRequests:[{...group,requestID:'ecpm-group-close'}]},{...user,protocolAccessModalOpen:false,groupPermissionModalOpen:true},GroupPermissionHandler);await pause();
    dialog().dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true}));
    await wait(()=>groupDenied===2,'Closing the grouped prompt declines it');
    check(granted===1&&dismissed===0&&groupAdvanced===2,'Closing grouped access never saves or falls back to individual prompts');

    return{passed:checks.length,checks,denied,granted,groupDenied};
  } finally {document.documentElement.style.fontSize='';root.unmount();host.remove();}
}
