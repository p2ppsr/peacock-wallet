// Real PaymentList, synthetic original credit and stalled relay. No real services.
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { LockingScript, PrivateKey, Transaction, UnlockingScript } from '@bsv/sdk';
import { WalletContext } from '../../src/WalletContext.tsx';
import { AppThemeProvider } from '../../src/components/Theme.tsx';
import { PaymentList } from '../../src/pages/Dashboard/Transfer/index.tsx';
import { readReceiptAttempts, verifyReceiptAttempt } from '../../src/pages/Dashboard/Transfer/receiptAttempts.ts';

export async function runPendingRefreshReceiptQA(observe = async () => {}, refreshFirst = false) {
  const checks = [];
  const check = (condition, message) => { if (!condition) throw Error(message); checks.push(message); };
  const host = document.body.appendChild(document.createElement('main'));
  const root = createRoot(host);
  const owner = PrivateKey.fromHex('03').toPublicKey().toString();
  const sender = PrivateKey.fromHex('02').toPublicKey().toString();
  const source = new Transaction();
  source.addOutput({lockingScript: LockingScript.fromHex('51'), satoshis:60});
  const tx = new Transaction();
  tx.addInput({sourceTransaction:source, sourceOutputIndex:0, unlockingScript:new UnlockingScript([])});
  tx.addOutput({lockingScript:LockingScript.fromHex('51'), satoshis:25});
  tx.addOutput({lockingScript:LockingScript.fromHex('51'), satoshis:25});
  const payment = {messageId:'original',sender,token:{amount:25,outputIndex:1,transaction:tx.toAtomicBEEF(),
    customInstructions:{derivationPrefix:'cHJlZml4',derivationSuffix:'c3VmZml4'}}};
  const other = {...payment,messageId:'other',token:{...payment.token,outputIndex:0}};
  let acceptCalls=0, credits=0, walletReads=0, pendingRefresh=false, refreshCalls=0, finishRefresh;
  let finishRead;
  const refresh = new Promise(resolve => {finishRefresh=resolve;});
  const read = new Promise(resolve => {finishRead=resolve;});
  const rows=[];
  const storage={getAuth:async()=>({userId:4,identityKey:owner}),findOutputs:async()=>{walletReads++;await read;return rows;}};
  const walletScope={};
  const acceptButtons=()=>[...host.querySelectorAll('button')].filter(button=>/^Accept /.test(button.getAttribute('aria-label')||''));
  const recordButton=()=>[...host.querySelectorAll('button')].find(button=>/^Check(ing)? wallet record/.test(button.textContent));
  async function wait(predicate,message){const end=performance.now()+5000;while(performance.now()<end){const result=predicate();if(result)return result;await new Promise(requestAnimationFrame);}throw Error(message);}
  const props={payments:[payment,other],credited:[],unchecked:[],peerPay:{},loading:false,unavailable:false,
    identityClient:null,chain:'ttn',receiptOwner:owner,walletRecordReady:true,walletRecordScope:walletScope,
    onSendBack(){},onAccept:async candidate=>{
      acceptCalls++;credits++;
      rows.push({userId:4,txid:tx.id('hex'),vout:candidate.token.outputIndex,satoshis:25,senderIdentityKey:sender,
        ...candidate.token.customInstructions,spendable:false});
      throw Error('Synthetic lost import reply');
    },onRefresh:async()=>{refreshCalls++;pendingRefresh=true;await refresh;pendingRefresh=false;},
    onCheckReceipt:attempt=>verifyReceiptAttempt({storage,isCurrent:()=>true},owner,attempt)};
  try{
    root.render(h(WalletContext.Provider,{value:{settings:{}}},h(AppThemeProvider,null,h(PaymentList,props))));
    (await wait(()=>acceptButtons()[0]&&!acceptButtons()[0].disabled&&acceptButtons()[0],'Original payment must be actionable')).click();
    await wait(()=>pendingRefresh&&host.textContent.includes('Couldn’t confirm receipt'),'Uncertain import must retain its original journal while refresh remains pending');
    check(acceptCalls===1&&credits===1&&readReceiptAttempts(localStorage,owner,'ttn').length===1,'One uncertain import saves one original receipt before the relay refresh settles');
    const record=await wait(()=>recordButton()&&!recordButton().disabled&&recordButton(),'Wallet check must be enabled on the SAME screen while relay refresh is still pending');
    check(pendingRefresh,'Wallet record verification does not wait for relay refresh');
    check(host.textContent.includes('You can check the saved payment now.') && host.querySelector('[aria-label="Updating incoming payments"]'), 'Relay refresh progress explains that saved-wallet recovery is available');
    check(acceptButtons().length===1&&acceptButtons()[0].disabled,'A separate refresh guard prevents another import while relay refresh is pending');
    await observe(host,'pending-refresh');
    record.click();record.click();
    await wait(()=>walletReads===1,'One wallet read must begin');
    check(recordButton().disabled,'A running wallet check prevents duplicate reads');
    if (refreshFirst) {
      finishRefresh();
      await wait(()=>!pendingRefresh,'Relay refresh settles before the local read');
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      check(recordButton().disabled && acceptButtons()[0].disabled, 'Refresh completion cannot unlock a still-running wallet check or another import');
    }
    finishRead();
    await wait(()=>host.textContent.includes('No money moved this time.'),'Original credit must be independently verified while relay is still pending');
    check((refreshFirst || pendingRefresh)&&walletReads===1&&acceptCalls===1&&credits===1&&refreshCalls===1,
      'Same-mount recovery performs one wallet read and one accept with no second credit while relay remains pending');
    check(readReceiptAttempts(localStorage,owner,'ttn').length===0&&!recordButton(),'Exact original credit clears only its saved uncertainty');
    if (!refreshFirst) check(acceptButtons().length===1&&acceptButtons()[0].disabled,'Verifying a credit does not lift the refresh guard for a different payment');
    await observe(host,'verified-refresh-pending');
    finishRefresh();
    await wait(()=>!pendingRefresh&&acceptButtons()[0]&&!acceptButtons()[0].disabled,'Other payments become reviewable after inbox refresh settles');
    check(acceptCalls===1&&credits===1,'Completing refresh never retries the original payment');
    return {passed:checks.length,checks,walletReads,acceptCalls,credits,refreshCalls};
  }finally{finishRead?.();finishRefresh?.();root.unmount();host.remove();}
}
