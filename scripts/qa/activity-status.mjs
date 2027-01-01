// Actual activity cards with synthetic recorded lifecycle states, no wallet calls.
import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import Action from '../../src/components/Action.tsx';
import {AppThemeProvider} from '../../src/components/Theme.tsx';
import {WalletContext} from '../../src/WalletContext.tsx';

export async function runActivityStatusQA(observe=async()=>{}) {
  const host=document.body.appendChild(document.createElement('main'));const root=createRoot(host);
  const checks=[];const check=(value,message)=>{if(!value)throw Error(message);checks.push(message);};
  const output={basket:'default',spendable:true,outputIndex:0,satoshis:31,outputDescription:'Original recipient output'};
  const statuses=[['failed','Failed'],['unprocessed','Processing'],['nosend','Held by wallet'],['unsigned','Unsigned'],['nonfinal','Not final'],['sending','Sending'],['unproven','Submitted']];
  const value={network:'teratestnet',settings:{currency:''}};
  try{
    const cards=statuses.map(([status])=>h('section',{'data-status':status,key:status},
      h(Action,{txid:'ab'.repeat(32),amount:status==='unproven'?-31:31,description:'Payment received',status,isOutgoing:status==='unproven',outputs:[output]})));
    root.render(h(WalletContext.Provider,{value},h(AppThemeProvider,null,h('div',null,...cards))));
    const until=performance.now()+5000;while(!host.querySelector('[data-status="failed"] [aria-controls]')){if(performance.now()>until)throw Error('Activity cards did not render');await new Promise(requestAnimationFrame);}
    for(const[status,label]of statuses){const card=host.querySelector(`[data-status="${status}"]`);const summary=card.querySelector('[aria-controls]');
      check(card.textContent.includes(label),status+' shows its actual recorded lifecycle state');
      check(!card.textContent.includes('Check receipt'),status+' does not invite an incorrect receipt acceptance');
      summary.click();await new Promise(resolve=>setTimeout(resolve,350));
      check(summary.getAttribute('aria-expanded')==='true',status+' details open from the activity entry');
      if(status==='unprocessed')check(card.textContent.includes('Don’t send again.'),'Processing retains explicit no-repeat advice');
      if(status==='nosend')check(card.textContent.includes('Saved without sending.'),'Held retains intentional no-send meaning');
      if(status==='unproven')check(card.textContent.includes('doesn’t show whether the recipient accepted'),'Submission does not claim recipient delivery');
      if(status==='failed')check(!card.textContent.includes('+31'),'Failed incoming projection never shows a credited plus amount');
    }
    await observe(host);
    return{passed:checks.length,checks};
  }finally{root.unmount();host.remove();}
}
