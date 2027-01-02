// Mount the real provider, SimpleWalletManager, Wallet and permission manager.
// Uses a fresh empty local IndexedDB wallet, without network calls or money.
import { createElement as h, useContext, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { PrivateKey, WALLET_SESSION_PROTOCOL } from '@bsv/sdk';
import { SimpleWalletManager, WalletPermissionsManager } from '@bsv/wallet-toolbox-client';
import { WalletContext, WalletContextProvider } from '../../src/WalletContext.tsx';
import { UserContextProvider } from '../../src/UserContext.tsx';
import { WalletStorageIdb } from '../../src/walletStorageIdb.ts';
import { localWalletDatabaseName } from '../../src/walletStorageLocal.ts';
import { WALLET_STORAGE_CONFIG_KEY } from '../../src/walletStorageConfig.ts';

export async function runSessionLifecycleQA(interruptPrimaryChange = false) {
  const checks=[];
  const check=(value,message)=>{if(!value)throw Error(message);checks.push(message);};
  const host=document.body.appendChild(document.createElement('main'));const root=createRoot(host);
  const key=PrivateKey.fromHex('03');const identity=key.toPublicKey().toString();const storageIdentity='b'.repeat(64);
  const dbName=localWalletDatabaseName('ttn',identity,storageIdentity);
  const provider=new WalletStorageIdb({chain:'ttn',commissionSatoshis:0,feeModel:{model:'sat/kb',value:1}});provider.dbName=dbName;
  // The real provider may still finish a settings read after unmount. Track
  // only this synthetic database, so cleanup owns every fixture connection,
  // including a connection whose open request completes during teardown.
  const originalOpen=indexedDB.open.bind(indexedDB), ownedHandles=new Set();
  let disposing=false, primaryFailure;const databaseCleanup={ownedHandles:0,lateOpens:0,blockedEvents:0,deleted:false};
  indexedDB.open=(name,...args)=>{
    const request=originalOpen(name,...args);
    if(name===dbName)request.addEventListener('success',()=>{
      const db=request.result;ownedHandles.add(db);
      if(disposing){databaseCleanup.lateOpens++;db.close();}
    });
    return request;
  };

  let current,bridge,bridgeBindings=0,disposed=0;
  let mountedStorage,finishModuleConsent;const originalFetch=globalThis.fetch;const openedStores=new Set();
  const sessionCapture=[];
  function Probe(){const value=useContext(WalletContext);current=value;useEffect(()=>{value.setRecoveryKeySaver(()=>async()=>true);},[]);return h('p',null,value.managers?.walletManager?.authenticated?'Authenticated':'Starting');}
  const ready=async(wallet,inspector)=>{bridge={wallet,inspector};bridgeBindings++;sessionCapture.push(inspector.walletSessions);return()=>{disposed++;};};
  async function wait(test,message){const until=performance.now()+10000;while(performance.now()<until){const result=test();if(result)return result;await new Promise(requestAnimationFrame);}throw Error(message);}
  try{
    localStorage.setItem('peacock:wallet-environment:v1','teratestnet');
    const config={revision:0,backupMode:'profile',automaticBackups:false,primary:{kind:'local'},backups:[],localStorageIdentityKey:storageIdentity,lastSuccessfulSyncAt:{},updatedAt:new Date().toISOString()};
    localStorage.setItem(`${WALLET_STORAGE_CONFIG_KEY}.${identity}`,JSON.stringify({version:1,networks:{ttn:config}}));
    localStorage.setItem('peacock.device-backup-preferences.v1.ttn',JSON.stringify({backups:[],automatic:false}));
    localStorage.setItem(`peacock.wallet-storage-db.v1.ttn.${identity}`,JSON.stringify({name:dbName,storageIdentityKey:storageIdentity}));
    // Provision an isolated empty database so normal local-primary startup can inspect it.
    await provider.migrate('Synthetic session lifecycle',storageIdentity);
    await provider.findOrInsertUser(identity);
    await provider.destroy();
    root.render(h(UserContextProvider,null,h(WalletContextProvider,{onWalletReady:ready},h(Probe))));
    const manager=await wait(()=>current?.managers.walletManager,'Real SimpleWalletManager must mount');
    check(manager instanceof SimpleWalletManager,'Provider installs the real published SimpleWalletManager');
    await manager.providePrimaryKey(key.toArray('be',32));
    const {PrivilegedKeyManager}=await import('@bsv/wallet-toolbox-client');
    await manager.providePrivilegedKeyManager(new PrivilegedKeyManager(async()=>{throw Error('No privileged operation in read-only QA');}));
    await wait(()=>current.managers.permissionsManager&&current.activeProfile?.identityKey===identity&&bridge?.inspector.walletSessions,'Authenticated provider must publish its concrete PM and session registry');
    const initial=current.managers.permissionsManager;
    mountedStorage=current.managers.storageManager.getActive();openedStores.add(mountedStorage);
    const mountedStorageManager=current.managers.storageManager;
    check(initial instanceof WalletPermissionsManager,'Provider builds the actual published permission manager');
    check(manager.underlying===initial,'SDK retains exactly the same permission manager published by React');
    let adminRejected=false;try{await manager.getPublicKey({identityKey:true},current.adminOriginator);}catch(error){adminRejected=error.message.includes('External applications');}
    check(adminRejected,'SDK keeps its external admin-origin restriction while the provider uses its concrete internal PM');
    const pub=await initial.getPublicKey({identityKey:true},current.adminOriginator);
    check(pub.publicKey===identity,'SDK identity call succeeds through the installed guarded PM after React effects settle');
    await new Promise(resolve=>setTimeout(resolve,100));
    check(current.managers.permissionsManager===initial&&manager.underlying===initial,'No publication effect replaces the SimpleWalletManager permission layer');
    check((await manager.getNetwork({})).network==='testnet','SDK network call remains usable after the provider rerender');
    const registry=bridge.inspector.walletSessions;
    const session=registry.create({protocol:WALLET_SESSION_PROTOCOL,identityKey:identity,network:'testnet'},'lifecycle.example','https://lifecycle.example');
    const bound=registry.resolve(session.sessionToken,'lifecycle.example','https://lifecycle.example');
    check((await bound.getNetwork({},'lifecycle.example')).network==='testnet','Bound session and ordinary SDK calls share the current concrete wallet');
    // Settings and backup UI updates must not replace the same-profile PM.
    current.updateManagers({...current.managers});
    await new Promise(resolve=>setTimeout(resolve,100));
    check(current.managers.permissionsManager===initial&&manager.underlying===initial,'Same-profile manager-state rerenders preserve the SDK permission layer');
    check((await current.managers.permissionsManager.getPublicKey({identityKey:true},current.adminOriginator)).publicKey===identity,'Existing SDK calls continue after a same-profile rerender');
    // Exercise Ask each time through the actual provider adapter, not a bare
    // PM: its existing cooldown suppresses the second grouped broker visit.
    const feature=[2,'p ecpm lifecycle board'];
    globalThis.fetch=async input=>{
      if(String(input)==='http://localhost/manifest.json')return Response.json({metanet:{groupPermissions:{protocolPermissions:[
        {protocolID:feature,counterparty:'self',description:'Mask board data'},
        {protocolID:[2,'lifecycle transcript'],counterparty:'self',description:'Sign board data'}
      ]}}});
      return originalFetch(input);
    };
    const access=initial.getPublicKey({protocolID:[2,`p ecpm apply ${identity} lifecycle board`],keyID:'board',counterparty:'self'},'localhost:4242');
    const accessOutcome=access.then(value=>({value}),error=>({error}));
    await wait(()=>current.groupPermissionRequests.length===1,'An actual ECPM request opens its grouped permission review');
    const groupedRequest=current.groupPermissionRequests[0];
    check(groupedRequest.permissions.protocolPermissions.some(item=>item.protocolID[1]===feature[1]),'Grouped ECPM review names the canonical feature rather than a payload');
    await initial.dismissGroupedPermission(groupedRequest.requestID);
    current.advanceGroupQueue(groupedRequest.requestID);
    await wait(()=>current.protocolRequests.length===1,'Ask each time reaches the individual request without requiring saved access');
    check(current.groupPermissionRequests.length===0,'The existing provider cooldown prevents the second grouped broker from reopening its prompt');
    const individual=current.protocolRequests[0];
    check(individual.moduleDetails?.scheme==='ecpm'&&individual.protocolID===feature[1],'The individual review preserves ECPM feature metadata');
    await initial.grantPermission({requestID:individual.requestID,ephemeral:true});
    current.advanceProtocolQueue();
    const accessResult=await accessOutcome;
    check(!!accessResult.value?.publicKey&&!accessResult.error,'Allow once completes the original ECPM request through the published permission manager');
    if (!interruptPrimaryChange) {
      // Drive the actual provider and the installed Toolbox. All storage is
      // disposable. Only the permission checks run, never an action or payment.
      const todo = 'staging-todo.metanet.app';
      const todoURL = 'https://' + todo + '/manifest.json';
      const taskGroup = {
        description: 'Use your wallet to save, read and complete private tasks.',
        protocolPermissions: [{protocolID: [0, 'todo list'], counterparty: 'self',
          description: 'Encrypt your tasks and open them when you return.'}],
        basketAccess: [{basket: 'todo tokens', description: 'Save tasks and read your task list.'}],
        certificateAccess: []
      };
      globalThis.fetch = async input => {
        if (String(input?.url ?? input) !== todoURL) throw Error('Unexpected network request in ToDo review');
        const response = Response.json({metanet: {groupPermissions: taskGroup}, babbage: {groupPermissions: taskGroup}});
        Object.defineProperty(response, 'url', {value: todoURL});
        return response;
      };
      const accessTask = usageType => initial.ensureBasketAccess({originator: todo, basket: 'todo tokens', usageType});
      const tasks = accessTask('listing').catch(() => false);
      await wait(() => current.groupPermissionRequests.length === 1, 'ToDo opens a visit through the real wallet provider');
      const taskVisit = current.groupPermissionRequests[0];
      check(taskVisit.permissionsManager === initial && taskVisit.visitKind === 'todo' && taskVisit.allowFreeVisit,
        'Only the active TTN manager can offer the ToDo session');
      await taskVisit.allowFreeVisit();
      current.advanceGroupQueue(taskVisit.requestID);
      check(await tasks && await accessTask('insertion'), 'One ToDo visit releases both listing and insertion');
      await wait(() => current.groupPermissionRequests.length === 0, 'ToDo visit leaves no queued group');
      check(initial.listSessionPermissions().some(grant => grant.request.originator === todo && grant.request.type === 'basket'),
        'The ToDo visit is scoped to this published manager');
      const app='staging-papertrade.metanet.app';
      const url='https://'+app+'/manifest.json';
      const manifest={protocolPermissions:[
        {protocolID:[1,'identity key retrieval'],description:'Recognize this profile'},
        {protocolID:[2,'papertrade reader access'],counterparty:identity,description:'Read unlocked pages'},
        {protocolID:[2,'auth message signature'],counterparty:identity,description:'Connect securely'}
      ]};
      globalThis.fetch=async input=>{
        if(String(input?.url??input)!==url) throw Error('Unexpected network request in PaperTrade review');
        const response=Response.json({metanet:{groupPermissions:manifest}});
        Object.defineProperty(response,'url',{value:url});
        return response;
      };
      const reader=initial.getPublicKey({identityKey:true},app);
      const readerOutcome=reader.then(value=>({value}),error=>({error}));
      await wait(()=>current.groupPermissionRequests.length===1,'PaperTrade opens one free visit through the real wallet provider');
      const visit=current.groupPermissionRequests[0];
      check(visit.permissionsManager===initial&&visit.visitKind==='papertrade'&&visit.allowFreeVisit,'Offer belongs to the active wallet and has no saved-access fallback');
      const ask=()=>initial.ensureSpendingAuthorization({originator:app,satoshis:36});
      const decisions=Promise.allSettled([ask(),ask()]);
      await new Promise(resolve=>setTimeout(resolve,50));
      check(current.spendingRequests.length===0,'Payment decisions wait behind the open visit');
      await visit.allowFreeVisit();
      current.advanceGroupQueue(visit.requestID);
      check((await readerOutcome).value?.publicKey===identity,'One free visit releases the original identity request');
      await wait(()=>current.spendingRequests.length===2,'Both same-value payments require independent decisions');
      const [one,two]=current.spendingRequests;
      check(one.requestID!==two.requestID,'Payment prompts have distinct request IDs');
      await initial.grantPermission({requestID:one.requestID,ephemeral:true});
      current.advanceSpendingQueue(one.requestID);
      await initial.denyPermission(two.requestID);
      current.advanceSpendingQueue(two.requestID);
      const [approved,rejected]=await decisions;
      check(approved.status==='fulfilled'&&rejected.status==='rejected','One payment decision never authorizes the next payment');
      check((await initial.getPublicKey({identityKey:true},app)).publicKey===identity&&current.groupPermissionRequests.length===0&&current.protocolRequests.length===0,'Identity reuses the five-minute visit without an extra prompt');
    }
    globalThis.fetch=originalFetch;
    // The module can return a key result without entering a raw wallet method.
    // Its own generation must therefore expire while ordinary consent waits.
    const originalEnsure=initial.ensureProtocolPermission.bind(initial);
    let moduleConsentEntered;
    const moduleConsentStarted=new Promise(resolve=>{moduleConsentEntered=resolve;});
    const moduleConsent=new Promise(resolve=>{finishModuleConsent=resolve;});
    initial.ensureProtocolPermission=async()=>{moduleConsentEntered();await moduleConsent;return true;};
    const modulePending=initial.getPublicKey({protocolID:[2,`p ecpm apply ${identity} profile feature`],keyID:'profile feature',counterparty:'self'},'lifecycle.example');
    const moduleOutcome=modulePending.then(()=>({published:true}),error=>({published:false,error:error.message}));
    await moduleConsentStarted;
    if (interruptPrimaryChange) {
      // An on-disk handoff journal retires the access queue before a later
      // provider failure. No actual provider or payment is needed for this fault.
      await current.managers.storageManager.switchSession(async retire => {
        retire();
        throw Error('Synthetic failure after primary queue retirement');
      }).catch(() => {});
      localStorage.setItem('peacock:teratestnet:wallet:v1:session', 'fixture-session-marker');
      const receiptKey = `peacock:receipt-attempt:v1:ttn:${identity}:${'ab'.repeat(32)}.1`;
      localStorage.setItem(receiptKey, JSON.stringify({version:1, output:'ab'.repeat(32)+'.1', sender:identity, amount:25}));
      const retainedConfig = localStorage.getItem(`${WALLET_STORAGE_CONFIG_KEY}.${identity}`);
      await current.logout();
      check(localStorage.getItem('peacock:teratestnet:wallet:v1:session') === null, 'Logout clears the local session after an interrupted primary change');
      check(!manager.authenticated, 'Logout deauthenticates the old SDK manager after retirement');
      check(localStorage.getItem(receiptKey) !== null && localStorage.getItem(`${WALLET_STORAGE_CONFIG_KEY}.${identity}`) === retainedConfig, 'Logout preserves payment journals and wallet location recovery configuration');
      let oldWrite = 0, oldRestore = 0;
      try { await mountedStorageManager.runAsWriter(async () => { oldWrite++; }); } catch {}
      try { await mountedStorageManager.closeForRestore(async () => { oldRestore++; }); } catch {}
      check(oldWrite === 0 && oldRestore === 0, 'Retired manager stays closed to writes and restore after logout');
      await wait(() => current.managers.walletManager && current.managers.walletManager !== manager, 'A new unauthenticated manager is available after logout');
      const reopened = current.managers.walletManager;
      await reopened.providePrimaryKey(key.toArray('be',32));
      await reopened.providePrivilegedKeyManager(new PrivilegedKeyManager(async () => { throw Error('No privileged operation in read-only QA'); }));
      await wait(() => reopened.authenticated && current.managers.walletManager === reopened &&
        current.managers.permissionsManager === reopened.underlying && current.activeProfile?.identityKey === identity, 'Reopening authenticates a fresh manager for the retained wallet');
      check(current.managers.permissionsManager !== initial && reopened.underlying === current.managers.permissionsManager, 'Reopen installs a fresh permission manager without reviving the retired one');
      mountedStorage = current.managers.storageManager.getActive();openedStores.add(mountedStorage);
    } else await current.logout();
    if (!interruptPrimaryChange) check(initial.listSessionPermissions().length === 0, 'Logout clears the temporary ToDo permission');
    finishModuleConsent();
    const moduleResult=await moduleOutcome;
    check(!moduleResult.published&&moduleResult.error?.includes('wallet session changed'),'Logout refuses an ECPM result whose permission approval resumed in an older wallet generation');
    initial.ensureProtocolPermission=originalEnsure;
    let rejected=false;try{await bound.getNetwork({},'lifecycle.example');}catch(error){rejected=error.code==='WALLET_SESSION_CHANGED';}
    check(rejected,'Logout invalidates the former bound session without weakening its raw guard');
    let legacyRejected=false;try{await manager.getNetwork({});}catch{legacyRejected=true;}
    check(legacyRejected,'The former SDK manager cannot enter a logged-out wallet');
    return{passed:checks.length,checks,bridgeBindings,disposed,registryInstances:new Set(sessionCapture).size,databaseCleanup};
  }catch(error){primaryFailure=Error(error.message+'; checks='+checks.join(' | ')+'; state='+JSON.stringify({authenticated:current?.managers.walletManager?.authenticated,pm:!!current?.managers.permissionsManager,profile:current?.activeProfile,error:current?.walletStartupError,bridge:!!bridge,registry:!!bridge?.inspector?.walletSessions}));throw primaryFailure;}
  finally{
    disposing=true;finishModuleConsent?.();globalThis.fetch=originalFetch;
    try {
      root.unmount();host.remove();
      for(const store of openedStores)await store?.destroy?.();
      await provider.destroy();
      for(const db of ownedHandles)db.close();
      await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('Synthetic lifecycle database cleanup timed out')),2000);
        const request=indexedDB.deleteDatabase(dbName);
        request.onsuccess=()=>{clearTimeout(timer);databaseCleanup.deleted=true;resolve();};
        request.onerror=()=>{clearTimeout(timer);reject(request.error);};
        request.onblocked=()=>{databaseCleanup.blockedEvents++;for(const db of ownedHandles)db.close();};
      });
    } catch(cleanupFailure) {
      if(primaryFailure)throw Error(primaryFailure.message+'; cleanup='+cleanupFailure.message);
      throw cleanupFailure;
    } finally {
      host.remove();for(const db of ownedHandles)db.close();
      databaseCleanup.ownedHandles=ownedHandles.size;indexedDB.open=originalOpen;
    }
  }
}

export async function runInterruptedLogoutQA() { return runSessionLifecycleQA(true); }
