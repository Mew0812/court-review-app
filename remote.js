/* Google Drive automation for the preparation screen. Tokens stay in memory. */
(review => {
  const el = id => document.getElementById(id);
  const folderType = 'application/vnd.google-apps.folder';
  const transferName = 'DocStudio Transfer';
  const api = 'https://www.googleapis.com/drive/v3';
  const uploads = 'https://www.googleapis.com/upload/drive/v3';
  const fields = 'id,name,parents,mimeType,ownedByMe,shared,size,modifiedTime';
  const scope = 'https://www.googleapis.com/auth/drive.file';
  const idPattern = /^[\w-]{10,160}$/;
  const phases = {
    uploading:'写真を送信中', queued:'PCで処理待ち',
    matching:'PCで処理中 ／ 写真とJSONを対応付け中',
    detecting:'PCで処理中 ／ 切り抜き範囲を検出中',
    dictionary:'辞書を取得中', transcribing:'文字起こし中',
    combining:'切り抜き・結合処理中',
    complete:'処理完了', error:'エラー', cancelled:'キャンセル済み'
  };
  const activePhases = ['queued', 'matching', 'detecting', 'dictionary', 'transcribing', 'combining'];
  let token, expires = 0, busy = false, activePoll, activeTraining, receiving = false, db, root = '';
  let jobs = [];
  let currentRequest = null;
  let gis;
  let confirmations = Promise.resolve();

  function database() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('courtcut-remote', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('state');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  const read = key => new Promise((resolve, reject) => {
    const request = db.transaction('state').objectStore('state').get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  let savedTime,queueCount,queueRoot,pcInfo;
  const refreshInfo=()=>el('appInfo')?.ontoggle?.();
  window.reviewDiagnostics=()=>{
    const seen=pcInfo?.root===root?pcInfo:null;
    return {saved:savedTime,queued:queueRoot===root?queueCount:null,
      pc:seen?.time,version:seen?.version,
      drive:!navigator.onLine?'オフライン':!token||Date.now()>=expires?'未接続':
        seen?.ok?'接続済み':'未確認'};
  };
  for(const event of ['online','offline','pageshow'])window.addEventListener(event,refreshInfo);
  const writeMany = (entries,verifyWorkspace) => new Promise((resolve, reject) => {
    const transaction = db.transaction('state', 'readwrite');
    const state=transaction.objectStore('state');
    let failure;
    const work=entries.find(([key])=>key==='workspace');
    const timestamp=work?.[1]?Date.now():null;
    const timer=work&&work[1]===undefined?setTimeout(()=>{
      try{transaction.abort();failure=Error('端末の保存領域の応答が遅いため消去を中止しました。')}catch{}
    },20000):null;
    transaction.oncomplete=()=>{
      clearTimeout(timer);
      resolve();
      if(work){savedTime=timestamp;queueMicrotask(refreshInfo)}
    };
    transaction.onerror=e=>{failure=e.target.error||transaction.error};
    transaction.onabort=()=>{clearTimeout(timer);reject(failure||transaction.error||new DOMException('中断','AbortError'))};
    try{for(const [key,value] of entries){
      if(value===undefined)state.delete(key);else state.put(value,key)
    }
    if(work)state.put(timestamp,'workspaceSavedAt');
    if(verifyWorkspace){
      const check=state.get('workspace');
      check.onsuccess=()=>{
        try{
          if(JSON.stringify(check.result)!==JSON.stringify(verifyWorkspace))
            throw new DOMException('保存結果不一致','ReadbackError');
        }catch(error){failure=error;transaction.abort()}
      };
    }
    }catch(e){failure=e;try{transaction.abort()}catch{}reject(e)}
  });
  const write = (key,value) => writeMany([[key,value]]);
  const persist = () => write('jobs', jobs);
  async function discarded(job){
    const keys=await read('discardedJobs') || [];
    return clearing || job.discarded || keys.includes(job.name) || keys.includes(job.reviewRoot);
  }
  const currentJob = () => jobs.find(job => job.name === currentRequest?.name);
  const visibleJob = () => currentRequest?.hidden ? undefined : currentJob();
  const reviewJob = job => job && jobs.find(item => item.name === (job.reviewRoot || job.name));
  const readResult = async name => {
    const saved=await read('result:'+name);
    if(saved && !saved.manual)return {...saved,assets:jobs.find(job=>job.name===name)?.assets || saved.assets || []};
    return saved;
  };
  function cachedResult(saved) {
    if(saved.manual)return saved;
    const {assets,...result}=saved;
    return result;
  }
  const batchJobs=owner=>owner?jobs.filter(j=>!j.discarded&&!j.skipRetry&&(j.reviewRoot||j.name)===owner.name):[];
  const pendingJob=j=>!j.received&&(activePhases.includes(j.phase)||['uploading','complete'].includes(j.phase));
  const wireAssets=j=>j.assets.slice(0,j.initialCount);
  let driveFault=false,quotaFull=false,quotaAt=0,quotaRoot='';
  async function checkCapacity(force=false){
    if(!token||Date.now()>=expires)return;
    if(!force&&quotaRoot===root&&Date.now()-quotaAt<60000)return;
    const folder=root;
    try{
      const {storageQuota:q}=await json(api,'/about',{fields:'storageQuota(limit,usage)'},{});
      if(root!==folder)return;
      quotaFull=Number(q?.limit)>0&&Number(q.usage)>=Number(q.limit);
      quotaAt=Date.now();quotaRoot=folder;
    }catch{quotaFull=false}
  }
  const capacityMessage='Googleの保存容量が不足しています。端末のデータは消去せず、Googleの空き容量を確保してください。';

  const photoPositions = job => job.positions || job.assets.slice(0,job.initialCount).map((_,i)=>i+1);
  const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
  const hex = async buffer => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)),
    n => n.toString(16).padStart(2, '0')).join('');
  const show = text => { el('remoteState').textContent = text; };
  const showJob = (job,text) => { if (job === visibleJob()) show(text); };
  async function showPhotoProgress(job, status={}, files=[], updated) {
    const owner=reviewJob(job);
    if(!owner?.assets||owner!==reviewJob(visibleJob())||job.skipRetry)return;
    if(files.length)job.available=photoPositions(job).filter((n,i)=>files.some(f=>f.id===job.partIds?.[i]&&f.name==='part-'+n+'.json'));
    const saved=await readResult(owner.name);
    if(owner!==reviewJob(visibleJob())||clearing)return;
    const payload=saved?JSON.parse(saved.raw):{};
    const received=new Set((payload.photos||[]).map(p=>p.photoNumber));
    const manual=new Set((payload.photos||[]).filter(p=>p.manualReview).map(p=>p.photoNumber));
    const errors=new Set((payload.remoteSummary?.failed||[]).map(p=>p.photoNumber));
    const labels=['未送信','送信中','PC処理待ち','PC処理中','結果受信待ち','受信済み','処理失敗','通信エラー'];
    const counts=labels.map(()=>0),byNumber=new Map();
    let latest=0;
    for(const j of batchJobs(owner).reverse()){
      for(const p of photoPositions(j))byNumber.set(p,j);
      latest=Math.max(latest,Date.parse(j.pcProgressAt)||0);
    }
    const entries=owner.assets.concat(review.photoFiles().slice(owner.assets.length).map(file=>({name:file.name})));
    const rows=entries.map((asset,index)=>{
      const p=index+1,j=byNumber.get(p);
      const retry=owner.pcRetry?.submitted&&owner.pcRetry.photos.some(a=>a.photoNumber===p);
      const state=(retry?owner.pcRetry.states:j?.photoStates)?.[p]?.state;
      const k=received.has(p)?5:!j?0:
        j.uploadError||j.partErrors?.[p]||(!j.received&&(driveFault||j.fetchError||quotaFull&&j.phase==='matching'))?7:
        j.phase==='uploading'?1:retry?(state==='processing'?3:2):
        state==='failed'||['error','cancelled'].includes(j.phase)||(errors.has(p)&&j.received)?6:
        j.available?.includes(p)||j.phase==='complete'||['returned','return_failed','success','manual'].includes(state)?4:
        ['processing','retrying'].includes(state)?3:2;
      counts[k]++;
      return {p,asset,label:labels[k]+(manual.has(p)?'（要確認）':''),detail:''};
    });
    const progress=el('remoteProgress'),summary=el('pcSummary');
    if(summary){
      summary.hidden=false;
      el('pcTotal').textContent=(counts[5]+counts[6])+' / '+entries.length+'枚';
      el('nOk').textContent=counts[5]-manual.size;el('nCheck').textContent=manual.size;el('nBad').textContent=counts[6];
    }
    progress.textContent=labels.map((label,i)=>label+' '+counts[i]+'枚').join(' ／ ')+
      (manual.size?' ／ 受信済みのうち要確認 '+manual.size+'枚':'')+
      (latest?' ／ PC進捗更新 '+new Date(latest).toLocaleTimeString('ja-JP'):'');
    progress.hidden=false;el('remoteRefresh').hidden=false;
    const details=el('remotePhotoProgress');
    if(details.dataset.job!==owner.name){details.open=false;details.dataset.job=owner.name;}
    details.hidden=false;
    el('remotePhotoStates').replaceChildren(...rows.map(({p,asset,label,detail})=>{
      const li=document.createElement('li');
      li.textContent=p+'枚目　'+asset.name+' ／ '+label+(detail?'（'+detail+'）':'');
      if(manual.has(p)&&received.has(p)){
        const b=document.createElement('button');b.type='button';b.className='secondary';
        const active=()=>activeSource===owner.name&&!!review.photoFiles()[p-1];
        b.textContent=li.textContent+(active()?' ／ '+review.manualReason(p-1):'');
        b.onclick=()=>{if(!active())return alert('該当する依頼の確認データを開いてください。');review.openManual(p-1)};
        li.replaceChildren(b);
      }
      return li;
    }));
  }
  function hidePhotoProgress(){
    if(!el('remoteProgress'))return;
    if(el('pcSummary'))el('pcSummary').hidden=true;el('remoteProgress').hidden=true;
    el('remotePhotoProgress').hidden=true;
    el('remotePhotoProgress').open=false;
    el('remoteRefresh').hidden=true;
  }
  const showDrive = text => {
    el('settingsDriveState').textContent = text;
    const feedback = el('remoteDriveMessage');
    feedback.textContent = text;
    feedback.hidden = !text || text === 'Google Driveに接続しました。';
  };
  if (!review) {
    show('エラー ／ 写真選択機能を読み込めませんでした。アプリを開き直してください。');
    return;
  }
  class RemoteError extends Error {}
  class ReviewDeferred extends RemoteError {}
  const collator = new Intl.Collator('ja', {numeric:true, sensitivity:'base'});
  const compareNames = (a,b) => collator.compare(a,b) || (a < b ? -1 : Number(a > b));
  const sameOrder = (a,b) => a.length === b.length && a.every((file,i) => file === b[i]);
  let photoOrder = [], textOrder = [], confirmedPairs = {};
  let inputType = '', combinedPending=false;
  const textContents = new WeakMap();
  let activeSource=null, restoring=false, workReady=false;
  let trainingConnection=null;
  let clearing=false, workWrites=Promise.resolve();
  let diagnosticWrites=Promise.resolve();

  async function boundPhoto(index,source,sourceName=activeSource) {
    const saved=sourceName && await readResult(sourceName);
    if(!saved || !source)return null;
    const payload=JSON.parse(saved.raw);
    const photo=saved.manual ? payload.photos[saved.indices?.indexOf(index)] :
      payload.photos.find(photo=>photo.photoNumber===index+1);
    if(!photo || await review.sourceId(photo)!==source)return null;
    return {saved,photo,job:jobs.find(job=>job.name===sourceName)};
  }

  function logImageDiagnostic(info) {
    const sourceName=activeSource;
    diagnosticWrites=diagnosticWrites.catch(()=>{}).then(async()=>{
      const {photo}=await boundPhoto(info.photoNumber-1,info.source,sourceName) || {};
      const imageId=/^phash64-v1:[0-9a-f]{16}$/.test(photo?.imageHash || '') ? photo.imageHash : '';
      const {photoNumber,present,bytes,coordinates,format,width,height,stage}=info;
      const record={photoNumber,imageId,present,bytes,coordinates,format,width,height,stage};
      const previous=await read('imageDiagnostics') || [];
      const records=previous.filter(item=>item.photoNumber!==photoNumber || item.imageId!==imageId || item.stage!==stage);
      await write('imageDiagnostics',[...records.slice(-49),record]);
    });
    diagnosticWrites.catch(workError);
  }

  async function requireImageConnection() {
    if(!token || Date.now()>=expires)await connect();
    const folder=root;
    await checkRoot(folder);
    const children=await list(folder);
    const heartbeat=children.find(file=>file.name==='heartbeat.json');
    const status=heartbeat ? await (await media(heartbeat.id)).json() : {};
    if(status.imageRecovery!==true)throw new RemoteError('PCで原本復元・診断の受信機能を確認できません。');
    return {folder,children};
  }

  async function repairPhoto(index,source,origin,file) {
    if(!workReady)throw new RemoteError('端末の作業データを復元中です。');
    const sourceName=activeSource;
    const bound=await boundPhoto(index,source,sourceName);
    const asset=bound?.saved.assets[index];
    const expected=bound?.job?.uploaded?.[asset?.key];
    if(!asset || !/^[a-f0-9]{64}$/.test(expected || '')){
      throw new RemoteError('元の送信時のハッシュが見つからず、原本の一致を確認できません。');
    }
    let transfer=[];
    if(origin==='drive'){
      const {folder,children}=await requireImageConnection();
      if(folder!==bound.job.root)throw new RemoteError('現在接続中のフォルダと元の処理依頼のフォルダが一致しません。');
      const requestName='image-request-'+expected+'.json';
      const request=children.find(item=>item.name===requestName);
      const response=children.find(item=>item.name==='image-restore-'+expected+'.bin');
      if(!response){
        if(children.some(item=>item.name==='image-unavailable-'+expected+'.json')){
          throw new RemoteError('PCに対応する原本が残っていません。同じ原本を選び直してください。');
        }
        if(!/^[a-f0-9]{64}$/.test(bound.photo.trainingToken || '')){
          throw new RemoteError('PC保存済み原本との対応を確認できません。同じ原本を選び直してください。');
        }
        if(!request)await create({name:requestName,parents:[folder],mimeType:'application/json'},
          object({version:1,sha256:expected,token:bound.photo.trainingToken}));
        throw new RemoteError('PCに取得を依頼しました。少し待ってから、もう一度「PCから原本を取得」を押してください。');
      }
      file=await (await media(response.id)).blob();
      transfer=[request,response].filter(Boolean).map(item=>({id:item.id}));
    }
    if(!await matches(file,asset,expected)){
      throw new RemoteError('原本のサイズまたはハッシュが一致しません。元の原本を選んでください。');
    }
    if(activeSource!==sourceName || review.snapshot().sources[index]!==source){
      throw new RemoteError('確認中の写真が切り替わりました。対象を開き直してください。');
    }
    const restored=new File([file],asset.name,{type:asset.file?.type || file.type});
    asset.file=restored;
    review.replaceOriginal(index,restored);
    syncPhotos();
    await saveWork(true);
    await persist();
    for(const {id} of transfer){
      try{await call(api,'/files/'+id,{}, {method:'DELETE'});}
      catch(error){if(error.status!==404)throw error;}
    }
    return restored;
  }

  // The first request owns the block. Child requests keep their own immutable wire IDs.
  const blockOwner=()=>jobs.find(j=>activeSource && j.name===activeSource&&!j.discarded) || reviewJob(currentJob());
  window.reviewBlockId=()=>activeSource;
  const hashes=new WeakMap();
  async function fingerprint(file){
    if(!hashes.has(file))hashes.set(file,await hex(await file.arrayBuffer()));
    return hashes.get(file);
  }
  async function addOriginals(selected){
    if(!workReady||blocked||restoring||clearing)throw Error('保存状態を確認してください。');
    const old=review.photoFiles(),owner=blockOwner(),known=new Set(),fresh=[];
    for(const [i,file] of old.entries()){
      const asset=owner?.assets?.[i];
      const id=owner?.uploaded?.[asset?.key];
      known.add(file?.size?await fingerprint(file):id);
    }
    for(const file of selected){
      const id=await fingerprint(file);
      if(!known.has(id)){known.add(id);fresh.push(file)}
    }
    if(!fresh.length)return review.toast('選択した写真はすべて追加済みです');
    if(old.length+fresh.length>500)throw Error('1ブロックの上限は500枚です。');
    if(!sameOrder(old,review.photoFiles())||clearing||restoring)throw Error('作業が変わりました。写真を選び直してください。');
    const duplicates=selected.length-fresh.length;
    review.loadPhotoFiles(old.concat(fresh),true,duplicates?fresh.length+'枚追加・重複'+duplicates+'枚を除外':null);
    syncPhotos();renderInputOrder();await saveWork(true,true);
    if(visibleJob()?.assets)await showPhotoProgress(visibleJob());
  }
  function unrequested(){
    const owner=blockOwner();
    if(owner&&!owner.assets)return 0;
    if(textOrder.length)return photoOrder.length;
    if(!owner && (activeSource||review.snapshot().data.some(p=>p.cases.length)))return 0;
    return Math.max(0,photoOrder.length-(owner?.assets?.length||0));
  }
  async function submitBatch(files){
    if(!await window.flushReview())throw Error('写真の保存を確認してください。');
    await checkCapacity(true);
    if(quotaFull)throw new RemoteError(capacityMessage);
    const owner=blockOwner();
    const interrupted=jobs.find(j=>owner&&(j.reviewRoot||j.name)===owner.name&&j.phase==='uploading'&&!j.skipRetry&&!j.discarded);
    if(interrupted){
      if(interrupted.root!==root)throw Error('元のDrive接続を確認してください。');
      currentRequest={name:interrupted.name,hidden:false};
      await write('currentRequest',currentRequest);
      try{await uploadFiles(interrupted)}
      catch(e){interrupted.uploadError=true;await persist();throw e}
      return;
    }
    if(!unrequested())return;
    if(owner?.pcRetry)throw new RemoteError('失敗写真の再処理の完了後に追加を依頼してください。');
    if(owner?.received&&!activeSource&&owner.outcome?.failed?.length===owner.assets.length){
      const saved=await readResult(owner.name);
      if(saved && !JSON.parse(saved.raw).photos.length && !review.snapshot().data.some(p=>p.cases.length)){
        activeSource=owner.name;
        review.setPendingRemote(owner.outcome.failed.map(x=>x.photoNumber));
        await saveWork(true,true);
        await write('lastReview',owner.name);
      }
    }
    if(owner&&((activeSource&&owner.name!==activeSource)||owner.root!==root||owner.mode!=='ocr'))
      throw Error('前の依頼の受信と接続先を確認してください。');
    const offset=owner?.assets?.length||0, names=new Set(), ids=[],batch=[];
    for(const [i,file] of files.entries()){
      if(i<offset){
        const id=await fingerprint(file);
        if(id!==owner.uploaded?.[owner.assets[i].key])throw Error('保存された原本の対応を確認してください。');
        continue;
      }
      ids.push(await fingerprint(file));
      let name=file.name;
      while(names.has(name.toLowerCase()))name=(i+1)+'-'+name;
      names.add(name.toLowerCase());
      batch.push(name===file.name?file:new File([file],name,{type:file.type,lastModified:file.lastModified}));
    }
    const meta=owner?{reviewRoot:owner.name,incremental:true,positions:batch.map((_,i)=>offset+i+1)}:{};
    await queueFiles(batch,[],JSON.stringify([owner?.name,ids]),{mode:'ocr',...meta});
  }

  function syncPhotos() {
    const files=review.photoFiles();
    if (!sameOrder(files,photoOrder)) photoOrder=files;
  }
  let blocked=false,needFiles=false,revision=0,remembered=[],metaKey='',lastSafe='',saving=0;
  const workError=e=>{
    el('diagnostic').textContent='補助処理を確認してください（'+(e?.name||'Error')+'）。作業保存の判定とは別です。';
  };
  function failWork(e,stage){
    blocked=true;
    const why=({QuotaExceededError:'このサイトの保存容量の上限に達しました。',AbortError:'保存処理が中断されました。',DataCloneError:'画像または作業情報を複製できません。',InvalidStateError:'保存先を利用できません。',NotReadableError:'保存したファイルを読み出せません。',TransactionInactiveError:'保存処理が途中で終了しました。'})[e?.name]||'保存結果を確認できません。';
    el('workSaveError').textContent=why+' '+stage+' / '+(e?.name||'Error')+'。画面を閉じずに再試行してください。';
    el('saveNotice').hidden=false;
    el('safeCount').textContent=lastSafe?'前回照合済み '+lastSafe:'保存済み件数は未確認です';
    for(const id of ['mainView','settingsView','reviewTop','photoPage','editor'])el(id).inert=true;
  }
  const tally=reviewState=>reviewState.data.reduce((sum,p)=>sum+(p.skippedAt?0:p.cases.reduce((n,c)=>n+c.status.filter((x,j)=>x>0&&!review.skipType(c,j,p)).length,0)),0)+'項目';
  const inputMeta=()=>JSON.stringify([inputType,confirmedPairs,combinedPending,textOrder.map(f=>[f.name,f.size,f.lastModified])]);
  function saveWork(inputs=false,verify=false,retry=false,change=null){
    if(inputs)needFiles=true;
    if(!workReady||restoring||clearing){
      if(verify)return Promise.reject(new DOMException('復元中','InvalidStateError'));
      return Promise.resolve();
    }
    const serial=++revision,source=activeSource;
    let stage='作業情報';
    const pending=workWrites.catch(()=>{}).then(async()=>{
      if(blocked&&!retry)throw new DOMException('未保存','AbortError');
      if(clearing||source!==activeSource) {
        if(verify)throw new DOMException('作業切替','AbortError');
        return;
      }
      if(source&&await discarded({name:source}))throw new DOMException('依頼切替','AbortError');
      if(source!==activeSource||clearing)throw new DOMException('対象変更','AbortError');
      const snapshot={source,review:structuredClone(review.snapshot())},entries=[['workspace',snapshot]];
      change?.stage(snapshot.review);
      const files=review.photoFiles(),meta=inputMeta(),changed=needFiles&&(!sameOrder(files,remembered)||meta!==metaKey||!sameOrder(textOrder,rememberedTexts));
      if(changed){
        stage='原本と作業情報';
        entries.push(['workspaceFiles',{files,texts:textOrder.slice(),type:inputType,pairs:structuredClone(confirmedPairs),combinedPending}]);
      }
      if(change)stage=change.frame?'切り抜き範囲の保存・照合':'再チェック解除の保存・照合';
      await writeMany(entries,change?snapshot:null);
      change?.commit(snapshot.review);scheduleFinal32();
      if(changed){remembered=files;rememberedTexts=entries[1][1].texts;metaKey=meta}
      if(serial===revision)needFiles=false;
      if(verify||retry){
        stage='保存後の読み戻し';
        // Release changes were read back inside the transaction so a mismatch could abort it.
        if(!change){
          const stored=await read('workspace');
          if(JSON.stringify(stored)!==JSON.stringify(snapshot))throw new DOMException('保存結果不一致','ReadbackError');
        }
        lastSafe=tally(snapshot.review);
        el('savedCount').textContent='保存照合済み '+lastSafe;
      }
    }).catch(e=>{if(!blocked||retry)failWork(e,stage);throw e});
    workWrites=pending;
    pending.catch(()=>{});
    return pending;
  }
  let rememberedTexts=[];
  window.flushReview=async(change=null)=>{
    if(!workReady||restoring||clearing||blocked)return false;
    try{await saveWork(false,true,false,change);return true}catch{return false}
  };
  window.reviewAvailable=()=>workReady&&!restoring&&!clearing&&!blocked;
  el('saveRetry').onclick=async()=>{
    el('saveRetry').disabled=true;
    try{
      if(!workReady)throw new DOMException('起動処理','InvalidStateError');
      await saveWork(true,true,true);
      blocked=false;
      el('saveNotice').hidden=true;
      for(const id of ['mainView','settingsView','reviewTop','photoPage','editor'])el(id).inert=false;
      review.render();updateSendButton();
      scheduleFinal32();await queueReviewSnapshot().catch(workError);
    }catch(e){if(!workReady)failWork(e,'復元中')}
    finally{el('saveRetry').disabled=false}
  };


  const attempts=new Map();
  const matches=async(f,asset,hash)=>{
    try{if(!f?.size||f.size!==asset?.size||!hash||await hex(await f.arrayBuffer())!==hash)return false;
      const url=URL.createObjectURL((await window.docStudioPreviewJPEG(f)).blob);
      try{const img=new Image();img.src=url;await img.decode();return img.naturalWidth>0}finally{URL.revokeObjectURL(url)}
    }catch{return false}
  };
  async function autoRepair(i,src){
    const key=activeSource+':'+i+':'+src;
    if(attempts.has(key)){const last=attempts.get(key);if(!last.finished)return last;if(Date.now()-last.finished<30000)return false}
    const work=(async()=>{
      const bound=await boundPhoto(i,src);
      if(!bound)return false;
      const {job,saved}=bound,asset=saved.assets[i],sha=job?.uploaded?.[asset?.key];
      if(!sha)return false;
      const current=()=>activeSource===job.name&&review.snapshot().sources[i]===src&&!clearing&&!blocked;
      for(const file of [asset.file,(await read('workspaceFiles').catch(()=>null))?.files?.[i]]){
        if(await matches(file,asset,sha)&&current()){
          review.replaceOriginal(i,new File([file],asset.name,{type:file.type}));
          syncPhotos();await saveWork(true,true);return true;
        }
      }
      if(!token||Date.now()>=expires||job.root!==root)return false;
      for(let pass=0;pass<3&&current();pass++){
        try{if(await repairPhoto(i,src,'drive'))return true}
        catch(e){if(!e.message.includes('PCに取得を依頼')||pass===2)break;
          await new Promise(resolve=>setTimeout(resolve,3000))}
      }
      const child=jobs.find(j=>j.incremental&&j.reviewRoot===job.name&&j.positions.includes(i+1));
      const id=child?child.ids?.[4+child.positions.indexOf(i+1)]:job.ids?.[4+i];
      if(current()&&id&&token&&Date.now()<expires){
        const f=await (await media(id)).blob();
        if(await matches(f,asset,sha)&&current())return Boolean(await repairPhoto(i,src,'file',f));
      }
      return false;
    })().catch(()=>false);
    attempts.set(key,work);work.finally(()=>{work.finished=Date.now()});return work
  }
  window.restoreLocalPhoto=autoRepair;
  window.canRestoreBatch=i=>{
    const job=jobs.find(j=>j.name===activeSource&&!j.discarded);
    return !!job?.uploaded?.[job.assets[i]?.key];
  };
  window.restoreBatch=async files=>{
    const source=activeSource,job=jobs.find(j=>j.name===source&&!j.discarded);
    if(!job||blocked||clearing||restoring)throw Error('処理依頼の照合が必要です');
    const pool=new Map(),changes=[],missing=[],refs=review.photoFiles();
    for(const f of files){try{const key=await hex(await f.arrayBuffer());if(!pool.has(key))pool.set(key,f)}catch{}}
    let matched=0;
    for(const [i,old] of refs.entries()){
      const asset=job.assets[i],sha=job.uploaded?.[asset?.key],candidate=pool.get(sha),src=review.snapshot().sources[i];
      if(candidate)matched++;
      if(await matches(old,asset,sha))continue;
      if(!src||!await matches(candidate,asset,sha)||!await boundPhoto(i,src,source)){
        missing.push(asset?.name||String(i+1));continue;
      }
      changes.push({i,src,file:new File([candidate],asset.name,{type:candidate.type})});
    }
    if(source!==activeSource||!sameOrder(refs,review.photoFiles())||clearing||blocked||restoring||
      changes.some(x=>review.snapshot().sources[x.i]!==x.src))throw Error('作業内容が変わりました。もう一度選択してください。');
    if(changes.length){
      for(const x of changes){job.assets[x.i].file=x.file;review.replaceOriginal(x.i,x.file)}
      syncPhotos();await saveWork(true,true);
      await persist().catch(workError);
      review.render();
    }
    return '一致 '+matched+'枚 ／ 復旧 '+changes.length+'枚 ／ 不足 '+missing.length+'枚 '+missing.join('、')
  };

  function readInput(file) {
    if (!textContents.has(file)) {
      textContents.set(file, (async () => {
        try {
          const payload = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
          if (payload?.version !== 1 || !Array.isArray(payload.photos) ||
              !payload.photos.length || payload.photos.length > 500) throw Error('version 1 の写真情報が必要です。');
          const combined = payload.photos.some(photo => photo?.cases?.some?.(row =>
            row && Object.hasOwn(row,'crops'))) || Object.hasOwn(payload,'remoteSummary');
          for (const photo of payload.photos) {
            if (!Array.isArray(photo?.cases) || (photo.filename !== undefined && typeof photo.filename !== 'string')) {
              throw Error('写真情報または事件データの形式が不正です。');
            }
            validateRows(photo.cases, combined, true);
          }
          return {type:combined ? 'combined' : 'transcript', payload};
        } catch (error) {
          const detail = /[ぁ-龯]/u.test(error.message) ? error.message : 'JSONの形式を確認してください。';
          throw new RemoteError(file.name + ' ／ ' + detail);
        }
      })());
    }
    return textContents.get(file);
  }
  const basename = name => (name || '').replaceAll('\\','/').split('/').pop().normalize('NFC').toLowerCase();
  async function pairing(originals, texts) {
    const documents = await Promise.all(texts.map(readInput));
    const entries = documents.flatMap(({payload},i) => payload.photos.map((item,index) =>
      ({filename:item.filename, file:texts[i].name, index, item})));
    const names=originals.map(photo=>basename(photo.name));
    const requested=entries.map((entry,index)=>{
      if (Object.hasOwn(confirmedPairs,index)) return confirmedPairs[index];
      const name=basename(entry.filename);
      const matches=names.flatMap((candidate,i)=>name && candidate===name?[i]:[]);
      return matches.length===1?matches[0]:null;
    });
    const rows=entries.map((entry,index)=>({...entry, position:requested[index],
      conflict:requested[index]!==null&&requested.filter(position=>position===requested[index]).length>1}));
    return {rows,documents,count:entries.length,
      resolved:rows.every(row=>Number.isInteger(row.position)&&originals[row.position]&&!row.conflict)};
  }

  function combinedIndices(entries, originals) {
    const names=originals.map(photo=>basename(photo.name));
    const indices=entries.map(entry=>names.indexOf(basename(entry.filename)));
    if (new Set(names).size!==names.length || indices.some(i=>i<0) || new Set(indices).size!==indices.length) {
      throw new RemoteError('結合JSONに対応する原本写真を設定で確認してください。');
    }
    return indices;
  }

  function renderInputOrder() {
    document.body.classList.toggle('combinedInput', combinedPending);
    el('photoCount').textContent=photoOrder.length?'原本写真 '+photoOrder.length+'枚':'';
    updateSendButton();
  }
  const inputKey = (originals, texts) => JSON.stringify([originals, texts].map(files =>
    files.map(file => [file.name, file.size, file.lastModified])));
  const pendingInputs = key => jobs.some(job =>
    job.root === root && job.inputKey === key && activePhases.includes(job.phase));
  window.guideRemote=()=>{
    const job=visibleJob(),owner=reviewJob(job);
    const pending=!!owner?.pcRetry?.submitted||batchJobs(owner).some(pendingJob);
    return {connected:!!token&&Date.now()<expires&&navigator.onLine,
      locked:busy||receiving||clearing||restoring,combined:combinedPending,pending,
      received:!!owner?.received&&owner.name===activeSource,
      quotaWarning:quotaFull&&quotaRoot===root?capacityMessage:'',hasBatch:!!owner,resumeUpload:job?.phase==='uploading',count:unrequested(),unprocessed:!!unrequested()||job?.phase==="uploading",
      failed:job?.phase==='error'||!!owner?.outcome?.failed?.length};
  };
  function updateSendButton() {
    el('remoteSend').disabled = busy || inputType === 'combined' || !photoOrder.length ||
      blocked || (!unrequested()&&currentJob()?.phase!=='uploading') || pendingInputs(inputKey(photoOrder, textOrder));
    el('photos').disabled = busy || receiving;

    const original = reviewJob(visibleJob());
    const retry = el('retryFailed');
    retry.hidden = !original?.outcome?.failed.length;
    retry.disabled=busy||receiving||batchJobs(original).some(pendingJob)||!!original?.pcRetry?.submitted;
    el('clear').disabled = busy || receiving || clearing;
    window.refreshGuide?.();
  }
  function outcome(payload) {
    const failed = (payload.remoteSummary?.failed || []).map(({photoNumber, reason}) => ({photoNumber, reason}));
    const manual=payload.photos.filter(photo=>photo.manualReview===true).length;
    return {total:payload.remoteSummary?.total ?? payload.photos.length, success:payload.photos.length-manual, manual, failed};
  }
  function showOutcome(job) {
    const result = reviewJob(job)?.outcome;
    if (!result) {
      if (job?.received) showJob(job,'処理完了');
      return;
    }
    showCounts(job, result);
    updateSendButton();
  }
  function showCounts(job,result) {
    const status = result.manual ? '手動確認が必要' : !result.success ? 'エラー' : result.failed.length ? '一部処理完了' : '処理完了';
    const counts = '送信：' + result.total + '枚 ／ 正常：' + result.success + '枚 ／ エラー：' + result.failed.length + '枚'+
      (result.manual ? ' ／ 手動確認：'+result.manual+'枚' : '');
    const numbers = result.failed.map(failure => failure.photoNumber).sort((a,b)=>a-b);
    showJob(job, [status, counts, ...(numbers.length ? ['エラー：' + numbers.join('、') + '枚目'] : [])].join('\n\n'));
  }
  function showFailure(job) {
    const prior = reviewJob(job)?.outcome;
    if (prior) {
      showCounts(job,prior);
      return;
    }
    const failed = job.assets.filter(asset => asset.key.startsWith('photo')).map((_,index) =>
      ({photoNumber:job.positions?.[index] ?? index+1}));
    showCounts(job,{total:failed.length,success:0,failed});
  }
  function recordJobError(job, source, message) {
    job.diagnostics ||= [];
    const text = String(message);
    if (!job.diagnostics.some(entry => entry.source === source && entry.message === text)) {
      job.diagnostics.push({source,message:text,time:Date.now()});
      return true;
    }
    return false;
  }
  async function logJobError(job, source, message) {
    if (recordJobError(job,source,message)) await persist();
  }

  async function call(base, route, params, options = {}) {
    if (!token || Date.now() >= expires) throw Error('Google Driveに再接続してください。');
    const url = new URL(base + route);
    url.search = new URLSearchParams(params || {});
    let response;
    for (let attempt = 0; attempt < 3; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 45000);
      try {
        response = await fetch(url, { ...options, signal: controller.signal,
          headers: {Authorization: 'Bearer ' + token, ...options.headers} });
        if (![429, 500, 502, 503, 504].includes(response.status)) break;
      } catch (error) {
        if (attempt === 2) {
          throw new RemoteError(controller.signal.aborted ?
            'Google Driveからの応答が時間内に届きませんでした。再試行してください。' :
            'Google Driveに通信できません。通信状態を確認して再試行してください。');
        }
      } finally {
        clearTimeout(timer);
      }
      await new Promise(resolve => setTimeout(resolve, 700 * 2 ** attempt));
    }
    if (!response) throw Error('Google Driveの応答がありません。');
    if (response.status === 401) {
      token = null;refreshInfo();
      throw Error('Google Driveの認証期限が切れました。再接続してください。');
    }
    if (!response.ok) {
      const messages = {
        400:'Google Driveが送受信の要求を受け付けませんでした。',
        403:'Google Driveがアクセスを拒否しました。同じGoogleアカウント、専用フォルダの権限、空き容量を確認してください。',
        404:'Google Driveで必要なファイルまたは専用フォルダが見つかりません。',
        429:'Google Driveの利用制限に達しました。少し待って再試行してください。'
      };
      if(response.status===403){
        const detail=await response.json().catch(()=>null);
        if(detail?.error?.errors?.some(e=>e.reason==='storageQuotaExceeded'))messages[403]='Googleの保存容量が不足しています。容量確保後に再開してください。';
      }
      const error = new RemoteError(
        (messages[response.status] || 'Google Driveのサーバーとの通信に失敗しました。') + '（HTTP ' + response.status + '）');
      error.status = response.status;
      throw error;
    }
    return response;
  }
  const json = async (...args) => (await call(...args)).json();
  const media = async (id) => call(api, '/files/' + id, {alt:'media'}, {});
  async function list(parent) {
    const files = [];
    let pageToken;
    do {
      const params = {q:"'" + parent + "' in parents and trashed = false",
        fields:'nextPageToken,files(' + fields + ')', pageSize:1000};
      if (pageToken) params.pageToken = pageToken;
      const page = await json(api, '/files', params, {});
      files.push(...(page.files || []).filter(file => file.ownedByMe && !file.shared));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return files;
  }
  async function checkRoot(id) {
    if (!idPattern.test(id)) throw Error('専用フォルダIDを入力してください。');
    const rootFile = await json(api, '/files/' + id, {fields}, {});
    if (!(rootFile.ownedByMe && !rootFile.shared && rootFile.mimeType === folderType &&
          [transferName,'CourtCut Remote'].includes(rootFile.name))) throw Error('本人所有の非共有の専用フォルダを指定してください。');
  }
  const object = value => new Blob([JSON.stringify(value)], {type:'application/json'});
  async function create(metadata, blob) {
    let path = api, params = {fields}, options = {method:'POST'};
    if (blob) {
      const boundary = 'docstudio_' + nonce();
      options.headers = {'Content-Type':'multipart/related; boundary=' + boundary};
      options.body = new Blob([
        '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n',
        JSON.stringify(metadata), '\r\n--' + boundary + '\r\nContent-Type: application/octet-stream\r\n\r\n',
        blob, '\r\n--' + boundary + '--'
      ]);
      params.uploadType = 'multipart';
      path = uploads;
    } else {
      options.headers = {'Content-Type':'application/json'};
      options.body = JSON.stringify(metadata);
    }
    try {
      return await json(path, '/files', params, options);
    } catch (error) {
      if (error.status !== 409 || !metadata.id) throw error;
      const existing = await json(api, '/files/' + metadata.id, {fields}, {});
      if (!(existing.ownedByMe && !existing.shared && existing.name === metadata.name &&
            (!metadata.parents || existing.parents?.includes(metadata.parents[0])))) throw error;
      return existing;
    }
  }
  async function connect() {
    const client = el('remoteClient').value.trim();
    if (!client.endsWith('.apps.googleusercontent.com')) throw Error('Web用OAuthクライアントIDを入力してください。');
    if (!gis) gis = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.onload = resolve;
      script.onerror = () => reject(Error('Googleのログイン画面を読み込めませんでした。'));
      document.head.append(script);
    }).catch(error => { gis = null; throw error; });
    await gis;
    const response = await new Promise((resolve, reject) => {
      google.accounts.oauth2.initTokenClient({client_id:client, scope, callback:resolve,
        error_callback:() => reject(Error('Google Driveへの接続が完了しませんでした。'))
      }).requestAccessToken();
    });
    if (!response.access_token) throw Error('Google Driveへの接続が完了しませんでした。');
    token = response.access_token;
    expires = Date.now() + (Number(response.expires_in) - 30) * 1000;
    root = el('remoteFolder').value.trim();
    if (root) await checkRoot(root);
    await write('config', {client, root});
    showDrive(root ? 'Google Driveに接続しました。' : '専用フォルダを作成してください。');
    const job=currentJob();
    if(job?.root===root && job.phase==='uploading' && !job.discarded)await uploadFiles(job);
  }
  async function ensureFolder() {
    if (root) {
      await checkRoot(root);
      showDrive('設定済みの専用フォルダを使用できます。');
      return;
    }
    const folder = await create({name:transferName, mimeType:folderType});
    root = folder.id;
    el('remoteFolder').value = root;
    await write('config', {client:el('remoteClient').value.trim(), root});
    showDrive('専用フォルダを作成しました。表示されたIDをWindows側に設定してください。');
  }
  async function submit() {
    syncPhotos();
    const originals = photoOrder;
    const texts = textOrder;
    if (inputType === 'combined') throw new RemoteError('結合JSONは「確認を開始」から開けます。');
    if (!originals.length) throw new RemoteError('原本写真が未選択です。「写真を追加」で選んでください。');
    if (originals.some(file => !/\.(?:jpe?g|png|hei[cf])$/i.test(file.name))) {
      throw new RemoteError('原本写真はJPEG、PNG、HEIC、HEIFのいずれかを選んでください。');
    }
    if (texts.some(file => !/\.json$/i.test(file.name))) {
      throw new RemoteError('文字起こしには拡張子が .json のファイルを選んでください。');
    }
    if (texts.length && blockOwner())throw Error('追加処理では写真だけを選択してください。');
    if (texts.length && [originals, texts].some(files => new Set(files.map(file => file.name.toLowerCase())).size !== files.length)) {
      throw new RemoteError('同名の写真またはJSONが含まれています。名前を区別してから選び直してください。');
    }
    if (!texts.length) {
      await submitBatch(originals);
      return;
    }
    const result = await pairing(originals,texts);
    if (originals !== photoOrder || texts !== textOrder) {
      throw new RemoteError('確認中にファイルの選択が変わりました。順番を確認し、もう一度処理を依頼してください。');
    }
    if (!result.resolved || result.count!==originals.length) {
      throw new RemoteError('保存済みJSONと原本の対応を確認できません。');
    }
    const ordered=[...result.rows].sort((a,b)=>a.position-b.position);
    if(result.rows.every((row,index)=>row.position===index)) {
      await queueFiles(originals,texts,inputKey(originals,texts));
      return;
    }
    const metadata=Object.assign({},...result.documents.map(doc=>doc.payload).reverse());
    const payload={...metadata,photos:ordered.map(row=>row.item)};
    const matched=new File([JSON.stringify(payload)],'matched-transcript.json',{type:'application/json'});
    await queueFiles(originals,[matched],inputKey(originals,texts));

  }
  async function queueFiles(originals, texts, key, retry = {}) {
    const files = [...originals, ...texts];
    if (originals.length > 500 || files.length > 550 ||
        files.some(file => !file.size || file.size > 50_000_000) ||
        files.reduce((sum, file) => sum + file.size, 0) > 512_000_000) throw new RemoteError('ファイル数または容量が上限を超えています。');
    if (pendingInputs(key)) throw new RemoteError('同じ写真とJSONの依頼はすでに処理中です。');
    show((texts.length ? '送信中' : '写真を送信中') + ' ／ Google Driveを確認しています。');
    await checkRoot(root);
    let job = jobs.find(item => item.root === root && item.inputKey === key && item.phase === 'uploading');
    if (!job) {
      job = {name:'job-' + nonce(), root, created:Date.now(), phase:'uploading', attempt:'initial',
        inputKey:key, ...retry,
        assets:files.map((file, i) => ({file, name:file.name, size:file.size,
          key:i < originals.length ? 'photo-' + i : 'text-' + (i - originals.length)}))};
      if(job.incremental){
        const parent=reviewJob(job);
        const hashes=await Promise.all(job.assets.map(a=>fingerprint(a.file)));
        if(parent.assets.length+1!==job.positions[0])throw Error('依頼の順序を確認してください。');
        parent.initialCount??=parent.assets.length;
        for(const [i,asset] of job.assets.entries()){
          const key='photo-'+parent.assets.length;
          parent.assets.push({...asset,key});
          parent.uploaded[key]=hashes[i];
        }
      }
      jobs.unshift(job);
    }
    delete job.uploadError;
    const next=job.skipRetry?null:{name:job.name,hidden:false};
    try{
      await writeMany(next?[['jobs',jobs],['currentRequest',next]]:[['jobs',jobs]]);
      if(next)currentRequest=next;
    }catch(e){
      failWork(e,'処理依頼の保存');
      jobs=await read('jobs')||[];
      throw e;
    }
    if(job.reviewRoot && !job.skipRetry && activeSource===job.reviewRoot)review.setStreamPending(true);
    try {
      await uploadFiles(job);
    } catch (error) {
      if (job.phase === 'uploading') {
        job.uploadError = true;
        if(job.skipRetry && activeSource===job.reviewRoot)review.setRetryStatus(job.positions[0]-1,'再処理の送信失敗');
        await persist();
      }
      await logJobError(job,'upload',error.message);
      showJob(job,phases.error);
    }
  }
  async function retrySkipped(index){
    if(!review.photoIsSkipped(index))return;
    const owner=jobs.find(job=>job.name===activeSource && !job.discarded);
    const saved=owner&&await readResult(owner.name);
    const previous=saved&&JSON.parse(saved.raw).photos.find(photo=>photo.photoNumber===index+1);
    const asset=saved?.assets[index];
    const file=review.photoFiles()[index];
    if(!owner || !previous || !asset || !file || root!==owner.root)
      throw new RemoteError('現在のPC依頼と原本を照合できません。');
    const hash=await hex(await file.arrayBuffer());
    if(hash!==owner.uploaded?.[asset.key])throw new RemoteError('再処理する原本が元の依頼と一致しません。');
    if(!token||Date.now()>=expires)await connect();
    review.setRetryStatus(index,'再処理中');
    try{
      await queueFiles([asset.file],[],'skipped:'+owner.name+':'+(index+1),
        {reviewRoot:owner.name,positions:[index+1],skipRetry:true,mode:'ocr'});
    }catch(error){review.setRetryStatus(index,'再処理の送信失敗');throw error;}
  }

  async function useSkippedRetry(index){
    if(!review.photoIsSkipped(index))return;
    const owner=jobs.find(job=>job.name===activeSource && !job.discarded);
    const retry=owner&&jobs.find(job=>job.reviewRoot===owner.name && job.skipRetry && job.received && !job.applied && job.positions[0]===index+1);
    const [saved,returned]=await Promise.all([owner&&readResult(owner.name),retry&&readResult(retry.name)]);
    if(!saved||!returned)throw new RemoteError('端末に再処理結果がありません。');
    if(saved.partial||!saved.sha256)throw new RemoteError('元の依頼の最終結果を受信してから、再処理結果を使ってください。');
    const original=JSON.parse(saved.raw), next=JSON.parse(returned.raw).photos[0];
    const i=original.photos.findIndex(photo=>photo.photoNumber===index+1);
    if(i<0||!next||next.photoNumber!==index+1)throw new RemoteError('再処理結果の写真番号が一致しません。');
    const snapshot=structuredClone(review.snapshot());
    restoring=true;
    try{
      if(!await review.applySkippedRetry(index,original.photos[i],next))return;
      original.photos[i]={...next,trainingJob:retry.name};
      await workWrites.catch(()=>{});
      retry.applied=true;
      await writeMany([
        ['result:'+owner.name,cachedResult({...saved,raw:JSON.stringify(original)})],
        ['workspace',structuredClone({source:owner.name,review:review.snapshot()})],['jobs',jobs]
      ]);
    }catch(error){delete retry.applied;review.restore(snapshot);review.saveState();review.renderSkippedPhotos();throw error;}
    finally{restoring=false;}
  }

  async function restoreSkippedRetries(){
    const source=activeSource;
    const seen=new Set();
    for(const job of jobs.filter(item=>item.skipRetry && item.reviewRoot===source && !item.discarded)){
      const index=job.positions[0]-1;
      if(seen.has(index)||!review.photoIsSkipped(index))continue;
      seen.add(index);
      if(job.applied)continue;
      const saved=job.received&&await readResult(job.name);
      if(source!==activeSource||clearing)return;
      const status=saved ? JSON.parse(saved.raw).photos.length ? '再処理結果あり' : '再処理に失敗しました' :
        job.uploadError || ['error','cancelled'].includes(job.phase) ? '再処理に失敗しました' : '再処理中';
      review.setRetryStatus(index,status);
    }
  }

  async function retryFailed() {
    const original = reviewJob(visibleJob());
    const saved = original && await readResult(original.name);
    if (!saved) throw new RemoteError('端末に再処理用の写真と文字起こしがありません。');
    const failures = JSON.parse(saved.raw).remoteSummary?.failed || [];
    if (!failures.length) return;
    const positions = failures.map(failure => failure.photoNumber);
    if(positions.some(n=>jobs.some(j=>j.incremental&&j.reviewRoot===original.name&&j.positions.includes(n)))){
      // The PC archives each batch separately. Explicit retry may upload only failed originals.
      const selected=positions.map(n=>saved.assets[n-1]);
      for(const asset of selected)if(!asset?.file||await fingerprint(asset.file)!==original.uploaded?.[asset.key])
        throw new RemoteError('再処理する原本を確認してください。');
      return queueFiles(selected.map(a=>a.file),[],'failed:'+original.name+':'+positions.join(','),
        {reviewRoot:original.name,positions,mode:'ocr',failedBatch:true});
    }
    if (original.mode === 'ocr' || (original.photoProgress===1 && original.photoStates)) {
      if (!token || Date.now() >= expires) await connect();
      const photos=positions.map(photoNumber=>({
        photoNumber,sha256:original.uploaded?.[saved.assets[photoNumber-1]?.key]
      }));
      if (photos.some(photo=>!/^[a-f0-9]{64}$/.test(photo.sha256 || ''))) {
        throw new RemoteError('再処理する原本の識別情報を確認できません。');
      }
      await checkRoot(original.root);
      original.pcRetry ||= {attempt:nonce(),photos,mode:original.mode==='ocr' ? 'ocr' : 'transcript',manualReview:1};
      await persist();
      const {attempt}=original.pcRetry;
      const name='retry-request-'+original.name+'-'+attempt+'.json';
      if (!(await list(original.root)).some(file=>file.name===name)) {
        await create({name,parents:[original.root],mimeType:'application/json'},
          object({version:1,job:original.name,...original.pcRetry}));
      }
      original.pcRetry.submitted=true;
      await persist();
      showJob(visibleJob(),'失敗した写真の再処理をPCに依頼しました。');
      return;
    }
    const files = positions.map(number => saved.assets[number-1]?.file);
    if (files.some(file => !file)) throw new RemoteError('端末から失敗した写真を読み出せません。');
    const transcript = new File([JSON.stringify({version:1, photos:failures.map(failure => failure.transcript)})],
      'retry.json', {type:'application/json'});
    await queueFiles(files, [transcript], 'retry:' + original.name + ':' + positions.join(','),
      {reviewRoot:original.name, positions});
  }
  async function restoreTerminal(job) {
    if (job.reviewRoot) return;
    const owner=reviewJob(job);
    const saved=owner && await readResult(owner.name);
    if (!saved || saved.partial || !saved.sha256 || batchJobs(owner).some(j=>j!==owner&&pendingJob(j))) return;
    const payload=JSON.parse(saved.raw);
    validate(payload,saved.assets);
    owner.outcome=outcome(payload);
    owner.received=true;
    owner.phase='complete';
    if (activeSource===owner.name) {
      review.setPendingRemote(owner.outcome.failed.map(item=>item.photoNumber));
      review.setStreamPending(false);
      await saveWork();
    }
    await persist();
    return saved;
  }
  async function receivePCRetries(job, children) {
    if (!job || (job.mode!=='ocr' && !job.pcRetry)) return;
    const pending=job.pcRetry;
    if (pending) {
      const info=children.find(entry=>entry.name==='retry-progress-'+job.name+'-'+pending.attempt+'.json');
      if (info && (!info.modifiedTime || pending.updated!==info.modifiedTime)) {
        try {
          const status=await (await media(info.id)).json();
          if(status.job===job.name && status.attempt===pending.attempt){
            pending.states=status.photoStates;
            pending.updated=info.modifiedTime;
            await persist();
          }
        } catch(error) { await logJobError(job,'retry-progress',error.message).catch(workError); }
      }
    }
    const prefix='retry-result-'+job.name+'-';
    for (const file of children.filter(entry=>entry.name.startsWith(prefix) &&
      /^[a-f0-9]{32}\.json$/.test(entry.name.slice(prefix.length)))) {
      const attempt=file.name.slice(prefix.length,-5);
      const saved=await readResult(job.name);
      if (!saved || saved.partial || !saved.sha256) continue;
      const packet=await (await media(file.id)).json();
      if (packet.version!==1 || packet.job!==job.name || packet.attempt!==attempt ||
          !Array.isArray(packet.photos) || !packet.photos.length) throw new RemoteError('再処理結果の依頼を確認できません。');
      const positions=packet.photos.map(photo=>photo.photoNumber);
      const assets=positions.map(n=>Number.isInteger(n) && saved.assets[n-1]);
      if (new Set(positions).size!==positions.length || assets.some((asset,i)=>!asset ||
        !/^[a-f0-9]{64}$/.test(packet.photos[i].sha256 || '') ||
        job.uploaded?.[asset.key]!==packet.photos[i].sha256)) {
        throw new RemoteError('再処理結果が送信した原本と一致しません。');
      }
      validate(packet.result,assets,positions);
      const before=JSON.parse(saved.raw);
      for (const photo of packet.result.photos) {
        const existing=before.photos.find(item=>item.photoNumber===photo.photoNumber);
        if (existing && await review.sourceId(existing)!==await review.sourceId(photo)) {
          throw new RemoteError('保存済みの確認結果と再処理結果が競合しています。');
        }
      }
      const combined=await mergeRetry({reviewRoot:job.name},{raw:JSON.stringify(packet.result)});
      job.outcome=outcome(JSON.parse(combined.raw));
      await appendResult(job,combined,false);
      if (job.pcRetry?.attempt===attempt) delete job.pcRetry;
      await persist();
      const request=children.find(entry=>entry.name==='retry-request-'+job.name+'-'+attempt+'.json');
      const progress=children.find(entry=>entry.name==='retry-progress-'+job.name+'-'+attempt+'.json');
      for (const entry of [request,progress,file]) {
        if (!entry) continue;
        try { await call(api,'/files/'+entry.id,{}, {method:'DELETE'}); }
        catch(error) { if (error.status!==404) throw error; }
      }
      showOutcome(job);
      await showPhotoProgress(job);
    }
  }
  async function uploadFiles(job) {
    show((job.mode === 'ocr' ? '写真を送信中' : '送信中') + ' ／ 転送ファイルを準備しています。');
    await checkRoot(job.root);
    if (!job.ids) {
      const response = await json(api, '/files/generateIds', {count:job.assets.length+4, space:'drive'}, {});
      job.ids = response.ids;
      await persist();
    }
    if (!job.partIds) {
      const count=job.assets.filter(asset=>asset.key.startsWith('photo-')).length;
      const response=await json(api,'/files/generateIds',{count,space:'drive'}, {});
      job.partIds=response.ids;
      await persist();
    }
    const [folder, control, ready, result, ...assetIds] = job.ids;
    // A lost response to request.json must not start another OCR job.
    if(job.submitting){
      let packet;
      try{packet=await (await media(ready)).json()}
      catch(e){if(e.status!==404)throw e}
      if(packet!==undefined){
        if(packet?.job!==job.name||packet.control!==control||packet.result!==result||
          JSON.stringify(packet.positions)!==JSON.stringify(job.positions)||
          JSON.stringify(packet.parts)!==JSON.stringify(job.partIds)||
          packet.files?.length!==job.assets.length||job.assets.some((a,i)=>
            packet.files[i]?.id!==assetIds[i]||packet.files[i].key!==a.key||
            !job.uploaded?.[a.key]||packet.files[i].sha256!==job.uploaded[a.key]))
          throw new RemoteError('送信済み依頼の照合に失敗しました。再送を保留します。');
        return queued(job);
      }
    }
    await create({id:folder, name:job.name, parents:[job.root], mimeType:folderType},undefined);
    const manifest = [];
    job.uploaded ||= {};
    for (const [i, asset] of job.assets.entries()) {
      showJob(job,'送信中 ／ ' + (i+1) + ' / ' + job.assets.length + ' ファイル');
      let sha256=job.uploaded[asset.key];
      if(!sha256){
        sha256=await fingerprint(asset.file);
        let present=false;
        if(job.inFlight===asset.key){
          try{
            const prior=await media(assetIds[i]);
            if(await hex(await prior.arrayBuffer())!==sha256)throw new RemoteError('転送済み原本が一致しません。');
            present=true;
          }catch(e){if(e.status!==404)throw e}
        }
        if(!present){
          job.inFlight=asset.key;await persist();
          await create({id:assetIds[i], name:asset.key, parents:[folder]}, asset.file);
        }
        delete job.inFlight;
        job.uploaded[asset.key]=sha256;
        await persist();
      }
      manifest.push({id:assetIds[i], key:asset.key, name:asset.name, size:asset.size, sha256});
    }
    await create({id:control, name:'control.json', mimeType:'application/json', parents:[folder]},
      object({attempt:job.attempt}));
    job.photoProgress=1;job.submitting=true;await persist();
    await create({id:ready, name:'request.json', mimeType:'application/json', parents:[folder]},
      object({version:1, job:job.name, control, result, files:manifest, positions:job.positions, mode:job.mode,
        parts:job.partIds, photoProgress:job.photoProgress,manualReview:1}));
    await queued(job);
  }
  async function queued(job){
    delete job.submitting;delete job.uploadError;
    job.phase = 'queued';
    job.assets = job.assets.filter(asset => asset.key.startsWith('photo'));
    await persist();
    showJob(job,phases.queued);
  }
  async function control(job, value) {
    const file = job.ids?.[1];
    if (!file) throw Error('アップロードを完了してから操作してください。');
    await call(uploads, '/files/' + file, {uploadType:'media'}, {
      method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify(value)});
  }
  async function retryControl(job) {
    await control(job, {attempt:job.retryAttempt});
    job.attempt = job.retryAttempt;
    delete job.retryAttempt;
    job.phase = 'queued';
    await persist();
    showJob(job,phases.queued);
  }
  function validateRows(cases, combined, allowObject = false, allowMissing = false) {
    for (const row of cases) {
      if (!row || typeof row !== 'object' || Array.isArray(row) ||
          review.columns.some(col => row[col] != null && typeof row[col] !== 'string')) {
        throw Error('文字起こしの形式が不正です。');
      }
      if (row.crops !== undefined && (!row.crops || typeof row.crops !== 'object' || Array.isArray(row.crops))) {
        throw Error('切り抜き座標の形式が不正です。');
      }
      if(row.cropErrors!==undefined && (!row.cropErrors || typeof row.cropErrors!=='object' ||
          Array.isArray(row.cropErrors) || Object.entries(row.cropErrors).some(([field,codes])=>
            !review.columns.includes(field) || row.crops?.[field]!==undefined ||
            !Array.isArray(codes) || !codes.length || codes.some(code=>typeof code!=='string'||!/^[a-z_]{1,32}$/.test(code))))) {
        throw Error('切り抜きエラーの形式が不正です。');
      }
      if (!combined) continue;
      for (const [index, col] of review.columns.entries()) {
        const source = row.crops?.[col];
        if (source === undefined) {
          if (!allowMissing && review.requiredCrop(row,index,cases) && !row.cropErrors?.[col]) throw Error('必要な切り抜き座標がありません。');
          continue;
        }
        const box = allowObject && source && !Array.isArray(source)
          ? [source.x,source.y,source.width,source.height] : source;
        if (!Array.isArray(box) || box.length !== 4 || box.some(n => !Number.isFinite(n) || n < 0 || n > 1) ||
            !box[2] || !box[3] || box[0]+box[2] > 1 || box[1]+box[3] > 1) throw Error('切り抜き座標が不正です。');
      }
    }
  }
  function validate(payload, assets, positions = assets.map((_, i) => i+1)) {
    const expected = new Map(assets.map((asset, index) => [positions[index], asset.name]));
    const summary = payload.remoteSummary;
    const failures = summary ? summary.failed : [];
    if (payload.version !== 1 || !Array.isArray(payload.photos) || !Array.isArray(failures) ||
        (summary && summary.total !== expected.size) || payload.photos.length + failures.length !== expected.size) {
      throw Error('結合JSONと原本写真の件数が一致しません。');
    }
    for (const failure of failures) {
      if (!expected.delete(failure?.photoNumber) || typeof failure.reason !== 'string' ||
          !Array.isArray(failure.transcript?.cases)) throw Error('失敗した写真と文字起こしの対応が不正です。');
    }
    for (const photo of payload.photos) {
      if (expected.get(photo.photoNumber) !== photo.filename || !expected.delete(photo.photoNumber) ||
          !Array.isArray(photo.cases)) throw Error('結合JSONの写真の対応が正しくありません。');
      validateRows(photo.cases,true,false,photo.manualReview===true);
      if(photo.layoutCandidates!==undefined){
        const candidates=photo.layoutCandidates;
        if(photo.manualReview!==true || !Array.isArray(candidates) || candidates.length>12)
          throw Error('帳票候補の形式が不正です。');
        for(const candidate of candidates){
          if(!Array.isArray(candidate?.box)||candidate.box.length!==4||
             candidate.box.some(n=>!Number.isFinite(n)||n<0)||!candidate.box[2]||!candidate.box[3]||
             candidate.box[0]+candidate.box[2]>1.000001||candidate.box[1]+candidate.box[3]>1.000001||
             !Array.isArray(candidate.cases)||candidate.cases.length>500||candidate.rowCount!==candidate.cases.length){
            throw Error('帳票候補の範囲を確認できません。');
          }
          if(candidate.id!==undefined && !/^[a-f0-9]{24}$/.test(candidate.id))
            throw Error('帳票候補の識別情報が不正です。');
          validateRows(candidate.cases,true,false,true);
        }
      }
    }
  }
  async function mergeRetry(job, saved) {
    const key = 'result:' + job.reviewRoot;
    const original = await readResult(job.reviewRoot);
    if (!original) throw new RemoteError('再処理結果の反映に必要な元の依頼が端末にありません。');
    const payload = JSON.parse(original.raw);
    const retried = JSON.parse(saved.raw);
    payload.remoteSummary ||= {total:original.assets.length,failed:[]};
    const photos = new Map(payload.photos.map(photo => [photo.photoNumber, photo]));
    const failures = new Map(payload.remoteSummary.failed.map(failure => [failure.photoNumber, failure]));
    if(job.incremental){
      payload.remoteSummary.total=original.assets.length;
      for(const position of job.positions)if(!photos.has(position))failures.set(position,null);
    }
    for (const photo of retried.photos) {
      if(job.incremental||job.failedBatch)photo.trainingJob=job.name;
      if (!failures.has(photo.photoNumber)) continue;
      photos.set(photo.photoNumber, photo);
      failures.delete(photo.photoNumber);
    }
    for (const failure of retried.remoteSummary.failed) {
      if (failures.has(failure.photoNumber)) failures.set(failure.photoNumber, failure);
    }
    payload.photos = [...photos.values()].sort((a,b) => a.photoNumber-b.photoNumber);
    payload.remoteSummary.failed = [...failures.values()].sort((a,b) => a.photoNumber-b.photoNumber);
    validate(payload, original.assets);
    const combined = {...original, partial:false,raw:JSON.stringify(payload)};
    await write(key, cachedResult(combined));
    return combined;
  }
  async function useSaved(job, saved) {
    if(await discarded(job))return;
    const previous = await read('lastReview');
    const originalFiles = review.photoFiles();
    const snapshot = review.snapshot();
    const payload = JSON.parse(saved.raw);
    const originals = saved.assets.map(asset => asset.file);
    if(!saved.manual && job===blockOwner() && originalFiles.length>=originals.length){
      for(const [i,asset] of saved.assets.entries()){
        if(job.uploaded?.[asset.key] && await fingerprint(originalFiles[i])!==job.uploaded[asset.key])throw Error('原本が異なるため取り込みを保留しました。');
        originals[i]=originalFiles[i];
      }
    }
    if(!saved.manual && job===blockOwner() && originalFiles.length>originals.length)
      originals.push(...originalFiles.slice(originals.length));
    const indices = saved.manual ? saved.indices || combinedIndices(payload.photos,originals) :
      payload.photos.map(photo=>photo.photoNumber-1);
    let state = snapshot;
    if (previous !== job.name) {
      const hasCases = snapshot.data.some(photo => photo.cases.length);
      if (!previous && hasCases &&
          !saved.manual && !confirm('現在の照合作業から遠隔処理の結果に切り替えますか？')) {
        throw new ReviewDeferred('端末に結果を保存しました。現在の照合作業を続けます。');
      }
      if (previous) await write('review:' + previous, snapshot);
      else if (hasCases) {
        await write('review:manual', {...snapshot, originals:originalFiles});
      }
      state = await read('review:' + job.name);
    }
    restoring=true;
    try {
      if (saved.manual) {
        const byPhoto = Array(originals.length);
        indices.forEach((index,i) => { byPhoto[index] = payload.photos[i]; });
        review.restore(await review.retainMatchingState(state || snapshot,byPhoto));
      } else if (previous !== job.name) review.restore(state);
      review.loadPhotoFiles(originals);
      if (!await review.loadReviewJSON(new File([saved.raw], saved.result, {type:'application/json'}),indices)) {
        throw Error('照合アプリに結果を読み込めませんでした。');
      }
      review.setPendingRemote(saved.manual ? saved.pending : outcome(payload).failed.map(failure => failure.photoNumber));
      if (saved.manual) await write('result:' + job.name,saved);
      activeSource=job.name;
      await write('lastReview', job.name);
    } catch (error) {
      review.restore(snapshot);
      review.loadPhotoFiles(originalFiles);
      review.saveState();
      throw error;
    } finally {
      restoring=false;
      syncPhotos();
      renderInputOrder();
    }
    await saveWork(true);
    await restoreSkippedRetries();
  }

  async function appendResult(job, saved, waiting, photo) {
    const owner=reviewJob(job);
    if (!owner || await discarded(owner)) return;
    if (activeSource!==owner.name) {
      if(owner!==reviewJob(visibleJob())||job.deferReview||document.body.classList.contains('reviewMode'))throw new ReviewDeferred('結果を端末に保存しました。準備画面で受信を再開します。');
      try { await useSaved(owner,saved); }
      catch(error) {
        if(!(error instanceof ReviewDeferred))throw error;
        job.deferReview=true;
        await persist();
        return;
      }
    } else {
      const payload=photo ? {version:1,photos:[photo]} : JSON.parse(saved.raw);
      if(job.incremental||job.failedBatch)payload.photos=payload.photos.filter(p=>job.positions.includes(p.photoNumber));
      const loaded=await review.loadReviewJSON(new File([JSON.stringify(payload)],saved.result,
        {type:'application/json'}),payload.photos.map(photo=>photo.photoNumber-1),true);
      if(!loaded)throw new RemoteError('写真の確認項目を追加できませんでした。');
      review.setPendingRemote(outcome(JSON.parse(saved.raw)).failed.map(item=>item.photoNumber));
    }
    review.setStreamPending(waiting);
    await saveWork();
  }

  async function receiveParts(job, files) {
    if (!job.partIds?.length || job.skipRetry || job.received || await discarded(job)) return;
    const positions=photoPositions(job);
    const owner=reviewJob(job);
    if(!owner || owner!==blockOwner() || await discarded(owner))return;
    const target='result:'+owner.name, receipt='parts:'+job.name;
    const received=await read(receipt) || {};
    for(const [i,position] of positions.entries()) {
      const part=files.find(file=>file.id===job.partIds[i]&&file.name===`part-${position}.json`);
      if(!part || (received[position]===part.id && !job.partErrors?.[position]))continue;
      try {
        let saved=await read(target);
        const payload=saved ? JSON.parse(saved.raw) :
          {version:1,photos:[],remoteSummary:{total:owner.assets.length,failed:[]}};
        const existing=payload.photos.find(photo=>photo.photoNumber===position);
        let photo=existing;
        if(received[position]!==part.id){
          const packet=await (await media(part.id)).json();
          const asset=job.assets[i];
          const bound=packet.originalSHA256!==undefined || (job.photoProgress===1 && job.photoStates);
          if(packet.job!==job.name || packet.attempt!==job.attempt || packet.photo?.photoNumber!==position ||
             (bound && (!/^[a-f0-9]{64}$/.test(packet.originalSHA256) ||
               packet.originalSHA256!==job.uploaded?.[asset.key]))){
            throw new RemoteError('受信した写真結果と送信した依頼・原本が一致しません。');
          }
          validate({version:1,photos:[packet.photo]},[asset],[position]);
          if(existing && await review.sourceId(existing)!==await review.sourceId(packet.photo)) {
            throw new RemoteError('保存済みの写真結果と受信内容が一致しません。');
          }
          photo=existing || packet.photo;
          if(job.incremental||job.failedBatch){photo.trainingJob=job.name;payload.remoteSummary.total=owner.assets.length}
          if(!existing)payload.photos.push(photo);
          payload.remoteSummary.failed=payload.remoteSummary.failed.filter(failure=>failure.photoNumber!==position);
          saved={...saved,raw:JSON.stringify(payload),result:'写真別結果.json',assets:owner.assets,partial:true};
          await writeMany([[target,cachedResult(saved)],[receipt,{...received,[position]:part.id}]]);
          received[position]=part.id;
        }
        await appendResult(job,{...saved,assets:owner.assets},true,photo);
        if(job.partErrors?.[position]){
          delete job.partErrors[position];
          await persist();
        }
      } catch(error){
        job.partErrors ||= {};
        const message=error.message || error.name;
        if(job.partErrors[position]!==message){
          job.partErrors[position]=message;
          await logJobError(job,'part:'+position,message).catch(workError);
        }
      }
    }
  }

  // A durable, non-training channel. Rebuild from the last saved workspace,
  // including panel choices and corrections which never create training pairs.
  let auditTimer=0;
  function scheduleFinal32(){
    if(auditTimer||!activeSource||clearing)return;
    auditTimer=setTimeout(()=>{
      auditTimer=0;
      syncFinal32().catch(()=>{syncFault=root;wakeTraining()});
    },1800);
  }
  async function syncFinal32(){
    if(!db||!activeSource||restoring||clearing||!workReady)return;
    await workWrites;
    return trainingUpdate(async()=>{
      const source=activeSource;
      const job=jobs.find(j=>j.name===source&&j.mode==='ocr');
      if(!job||!source)return;
      const workspace=await read('workspace');
      if(workspace?.source!==source)return;
      const state=workspace.review, saved=await readResult(source);
      if(!saved||saved.manual)return;
      const raw=JSON.parse(saved.raw).photos;
      const pending=await read('trainingPending')||{}, known=await read('trainingKnown')||{};
      const confirmed=await read('trainingConfirmed')||{};
      let dirty=false,unbound=false;
      for(const photo of raw){
        const token=photo.trainingToken, pi=photo.photoNumber-1,p=state.data[pi];
        if(!token||!p||(p.panelChoiceRequired&&!p.selectedPanel)||!p.cases?.length)continue;
        const hash=job.uploaded?.[job.assets?.[pi]?.key];
        if((p.selectedPanel&&!photo.layoutCandidates?.some(z=>z.id===p.selectedPanel))||!/^[a-f0-9]{64}$/.test(token)||!/^[a-f0-9]{64}$/.test(hash||'')||await review.sourceId(photo)!==state.sources[pi]){
          unbound=true;continue;
        }
        function add(slot,body){
          const key=token+':final32:'+slot,prior=known[key];
          const signature=JSON.stringify(body);
          if(prior?.signature===signature&&(pending[key]||confirmed[key]?.observedAt===prior.at))return;
          const at=Math.max(Date.now(),(prior?.at||0)+1,(confirmed[key]?.observedAt||0)+1);
          pending[key]={root:job.root,jobName:job.name,token,item:{action:'final32',slot,originalSHA256:hash,observedAt:at,...body}};
          known[key]={signature,at};dirty=true;
        }
        const panel=p.selectedPanel||null;
        add('photo',{panel,count:p.cases.length,skipped:p.skippedAt||0,actual:p.actualCount??null,pcFill:!!p.pcFill});
        p.cases.forEach((r,i)=>review.columns.forEach((col,j)=>{
          if(r.draftInput?.field===j)return;
          const status=r.status[j],manual=r.manualCrops?.[j]||null,frame=r.frameChecks?.[j]?.at(-1);
          const slot=i+':'+col;
          if(!status&&!r.reviewTimes?.[j]&&!manual&&!frame&&!r.removedAt&&!r.addedManually&&!known[token+':final32:'+slot])return;
          const details38=window.variant38&&(r.measured38?.[j]||frame?.measured38||r.textEdits?.[j]?.some(e=>['variant38','choice42'].includes(e.method)))?window.variant38(r,j):undefined;
          add(slot,{panel,status,text:r.values[j],...(details38?{variant38:details38}:{}),at:r.reviewTimes?.[j]||0,removed:r.removedAt||0,added:!!r.addedManually,
            override:j===2&&r.numberApproval?.value===r.values[j]&&status===1,
            context:r.reviewContext||null,crop:state.crops?.[pi]?.cases?.[i]?.[j]||null,manual,
            offset:state.moved?.[pi+':'+i+':'+j]||null,frameAt:frame?.at||0,frameAccepted:!!frame?.accepted});
        }));
      }
      if(activeSource!==source||clearing)return;
      if(dirty){await writeMany([['trainingPending',pending],['trainingKnown',known]]);wakeTraining()}
      if(unbound)throw Error('原本との照合待ちです。端末の入力を残してください。');
    });
  }



  async function queueReview(details, source=activeSource) {
    if (!db || !source || clearing) return;
    const job = jobs.find(item => item.name === source && item.mode === 'ocr');
    const saved = job && await read('result:' + source);
    if (!saved) return;
    const photos = new Map(JSON.parse(saved.raw).photos.map(photo => [photo.photoNumber, photo]));
    const records = await read('trainingPending') || {};
    const known = await read('trainingKnown') || {};
    const identities = new Map();
    let changed=false;
    for (const detail of details) {
      const photo=photos.get(detail.photo+1);
      if (detail.skipped || !photo?.trainingToken || !/^[a-f0-9]{64}$/.test(photo.trainingToken)) continue;
      if (!identities.has(photo)) identities.set(photo,await review.sourceId(photo));
      if (identities.get(photo)!==detail.source) continue;
      if(detail.skip){
        const hash=job.uploaded?.[job.assets[detail.photo]?.key];
        if(!/^[a-f0-9]{64}$/.test(hash||''))continue;
        const prefix=photo.trainingToken+':skip';
        if(known[prefix]===detail.observedAt)continue;
        // A skipped photo's queued item confirmations are replaced by crop-improvement observations.
        for(const [key,record] of Object.entries(records))if(record.token===photo.trainingToken&&record.item.action!=='final32'){delete records[key];delete known[key];}
        const envelope={observedAt:detail.observedAt,originalSHA256:hash,job:photo.trainingJob||job.name,
          photoNumber:photo.photoNumber,filename:photo.filename};
        records[prefix]={root:job.root,jobName:job.name,token:photo.trainingToken,item:{...envelope,action:'photo-skip'}};
        for(const field of detail.changes){
          const old=photo.cases[field.row]?.[field.field];
          if(field.text===String(old??'')&&!field.replacement)continue;
          const key=`${prefix}:${field.row}:${field.field}`;
          records[key]={root:job.root,jobName:job.name,token:photo.trainingToken,
            item:{...envelope,...field,action:'photo-skip-field'}};
        }
        known[prefix]=detail.observedAt;
        changed=true;
        continue;
      }
      if(review.photoIsSkipped(detail.photo))continue;
      if(detail.panelId){
        if(photo.manualReview!==true || !photo.layoutCandidates?.some(panel=>panel.id===detail.panelId))continue;
        const key=photo.trainingToken+':panel';
        const signature=JSON.stringify([detail.panelId,detail.rows]);
        if(known[key]===signature)continue;
        records[key]={root:job.root,token:photo.trainingToken,jobName:job.name,
          item:{action:'panel-selection',panelId:detail.panelId,rows:detail.rows,observedAt:detail.observedAt}};
        known[key]=signature;
        changed=true;
        continue;
      }
      // A frame approval supplies no label and must not create a training pair.
      if(detail.frameOnly&&!detail.numberOverride){
        const edit=detail.regionEdit;
        const hash=job.uploaded?.[job.assets[detail.photo]?.key];
        const row=photo.cases?.[detail.row];
        const base=row?.crops?.[detail.field]??null;
        if(!row||!edit?.changed||edit.reset||!edit.accepted||edit.training!==false||
           !Number.isSafeInteger(edit.at)||!Array.isArray(edit.after)||!Array.isArray(edit.before)||
           JSON.stringify(edit.before)===JSON.stringify(edit.after)||
           JSON.stringify(base)!==JSON.stringify(detail.crop)||!/^[a-f0-9]{64}$/.test(hash||''))continue;
        const key=[photo.trainingToken,detail.row,detail.field,'region',edit.at].join(':');
        if(known[key])continue;
        const item={action:'region-only',originalSHA256:hash,row:detail.row,field:detail.field,
                    crop:base,previewCrop:edit.after,observedAt:edit.at};
        records[key]={root:job.root,token:photo.trainingToken,jobName:job.name,item};
        known[key]=edit.at;
        changed=true;
        continue;
      }
      const base=photo.cases[detail.row]?.crops?.[detail.field] ?? null;
      if(detail.variantUsed&&!detail.issue)detail.issue='preview_unavailable';
      if(detail.numberOverride)detail.issue="number_override";
      const confirmed=detail.status===1 && !detail.issue && base &&
        JSON.stringify(base)===JSON.stringify(detail.crop) && detail.text.trim();
      const key=[photo.trainingToken,detail.row,detail.field].join(':');
      const issue=detail.issue || (!base?'no_region':null);
      const previewCrop=issue==='crop_moved' ? detail.previewCrop || null : null;
      const referenceText=detail.numberOverride?detail.text:issue && detail.status===1 ? detail.text.trim().slice(0,400) : '';
      const manual=photo.manualReview===true;
      const signature=manual ? JSON.stringify(['manual',detail.status,detail.previewCrop,detail.text,!!detail.numberOverride]) :
        JSON.stringify([2,detail.status,issue,confirmed?detail.text:null,previewCrop,referenceText]);
      if (known[key]===signature || (detail.status===0 && !known[key])) continue;
      const item={row:detail.row,field:detail.field,crop:base,observedAt:detail.observedAt,reviewStatus:detail.status};
      if (manual) Object.assign(item,{action:'manual-region',numberOverride:!!detail.numberOverride,text:detail.numberOverride?detail.text:detail.text.trim().slice(0,400),
                                     previewCrop:detail.previewCrop||detail.crop||null});
      else if (confirmed) Object.assign(item,{confirmed:true,text:detail.text});
      else Object.assign(item,{action:'revoke',issue,previewCrop,referenceText:referenceText||null});
      records[key]={root:job.root,token:photo.trainingToken,jobName:job.name,item};
      known[key]=signature;
      changed=true;
    }
    if(changed){await writeMany([['trainingPending',records],['trainingKnown',known]]);wakeTraining();}
  }

  function queueReviewSnapshot(snapshot) {
    const source=activeSource;
    const items=(snapshot || review.trainingReview()).filter(item=>item.status!==0||item.regionEdit);
    return trainingUpdate(()=>queueReview(items,source));
  }

  function trainingUpdate(update) {
    confirmations=confirmations.catch(()=>{}).then(update);
    return confirmations;
  }

  async function trainingStatus(connection) {
    if (connection) trainingConnection = connection;
    const [pending,transfers,confirmed,history]=await Promise.all(
      ['trainingPending','trainingTransfers','trainingConfirmed','trainingHistory'].map(read));
    const transfersForFolder=Object.values(transfers || {}).filter(batch=>batch.root===root);
    const records=Object.entries(pending || {}).filter(([,record])=>record.root===root);
    const uploaded = new Map(transfersForFolder.filter(batch=>batch.sentAt && !batch.savedAt)
      .flatMap(batch=>batch.entries.map(([key,record])=>[key,record.item.observedAt])));
    const waiting=records.filter(([key,record])=>uploaded.get(key)===record.item.observedAt).length;
    const receipts=Object.entries(confirmed||{}).filter(([k,r])=>r.root===root&&!pending?.[k]);
    const saved=receipts.filter(([k])=>!k.includes(':final32:')).length;
    const total=receipts.filter(([k])=>k.includes(':final32:')&&!k.endsWith(':photo')).length;
    if(el('finalSaved32'))el('finalSaved32').textContent=total;
    const date=value=>value ? new Date(value).toLocaleString('ja-JP') : '—';
    const current=history?.[root] || {};
    const enabled=trainingConnection?.root===root ? trainingConnection.enabled : null;
    const protocol=trainingConnection?.root===root && trainingConnection.protocol===2;
    el('trainingEnabled').textContent=enabled===null?'PCへの接続確認後に表示します':enabled?'有効':'無効';
    queueRoot=root;queueCount=records.length-waiting;
    el('trainingQueued').textContent=queueCount;refreshInfo();
    el('trainingWaiting').textContent=waiting;
    el('trainingSaved').textContent=saved;
    const failures=transfersForFolder.filter(b=>!b.savedAt&&b.error&&b.entries.some(([k,r])=>pending?.[k]?.item.observedAt===r.item.observedAt)).length;
    el('trainingErrors').textContent=failures+(syncFault===root&&records.length&&!failures?1:0);
    el('trainingPast').textContent=current.errors || 0;
    el('trainingLastSend').textContent=date(current.lastSentAt);
    el('trainingLastSave').textContent=date(current.lastSavedAt);
    el('trainingHint').textContent=enabled && !protocol?'PCの更新後に自動送信を再開します。':
      !token?'Google Driveへ接続すると送信を再開します。':'';
  }

  async function updateTrainingHistory(folder, changes) {
    const history=await read('trainingHistory') || {};
    const old=history[folder] || {};
    history[folder]={...old,...changes,...(changes.errors ? {errors:(old.errors || 0)+changes.errors} : {})};
    await write('trainingHistory',history);
  }

  async function sendConfirmations(children, allowUpload, allowFinal=false) {
    await confirmations.catch(()=>{});
    const folder=root;
    const files=new Map(children.filter(f=>f.ownedByMe && !f.shared && f.mimeType==='application/json')
      .map(f=>[f.name,f]));
    const batches=await read('trainingTransfers') || {};
    const getBatchName=hash=>'review-v2-'+hash+'.json';
    const getAckName=hash=>'review-ack-'+hash+'.json';
    for (const [hash,batch] of Object.entries(batches)) {
      if (batch.root!==folder || root!==folder) continue;
      const ackFile=files.get(getAckName(hash));
      const problem=files.get('review-problem-'+hash+'.json');
      if (!ackFile && problem && !batch.error && !batch.savedAt) {
        const report=await (await media(problem.id)).json();
        if (report.version===2 && report.sha256===hash && ['storage','invalid'].includes(report.reason)) {
          batch.error=report.reason;
          await trainingUpdate(async()=>{
            const history=await read('trainingHistory') || {};
            const old=history[folder] || {};
            history[folder]={...old,errors:(old.errors || 0)+1};
            await writeMany([['trainingTransfers',batches],['trainingHistory',history]]);
          });
          el('trainingMessage').textContent=report.reason==='storage'?'PCで学習データを保存できませんでした。自動で再試行します。':
            'PCがこの学習データと元のOCR記録を照合できませんでした。端末に保持しています。';
        }
      }
      if (!batch.sentAt && files.has(getBatchName(hash))) {
        batch.sentAt=Date.now();
        await write('trainingTransfers',batches);
        await trainingUpdate(()=>updateTrainingHistory(folder,{lastSentAt:batch.sentAt}));
      }
      if (!batch.savedAt && ackFile) {
        const ack=await (await media(ackFile.id)).json();
        if (ack.version!==2 || ack.sha256!==hash || !Number.isSafeInteger(ack.savedAt) || ack.savedAt<=0) {
          throw new RemoteError('PCの学習データ保存確認を検証できませんでした。');
        }
        await trainingUpdate(async()=>{
          const pending=await read('trainingPending') || {};
          const confirmed=await read('trainingConfirmed') || {};
          for (const [key,record] of batch.entries) {
            const timestamp=record.item.observedAt;
            if (pending[key]?.item.observedAt===timestamp) delete pending[key];
            if ((confirmed[key]?.observedAt || 0)<=timestamp) {
              confirmed[key]={root:folder,observedAt:timestamp};
            }
          }
          batch.savedAt=ack.savedAt;
          // Release the reviewed text from the transfer only after the receipt is durable in IndexedDB.
          batch.entries=[];
          delete batch.body;
          const history=await read('trainingHistory') || {};
          const old=history[folder] || {};
          history[folder]={...old,lastSavedAt:Math.max(old.lastSavedAt || 0,ack.savedAt)};
          await writeMany([['trainingPending',pending],['trainingConfirmed',confirmed],
            ['trainingTransfers',batches],['trainingHistory',history]]);
        });
      }
      if (batch.savedAt && !files.has(getBatchName(hash))) {
        if(ackFile) {
          try { await call(api,'/files/'+ackFile.id,{}, {method:'DELETE'}); }
          catch(error){if(error.status!==404)throw error;}
        }
        delete batches[hash];
        await write('trainingTransfers',batches);
      }
    }
    if (!allowUpload || root!==folder || clearing) return;
    let checked=false;
    for (let count=0;count<8;count++) {
      if (root!==folder || clearing) return;
      const unsent=Object.entries(batches).find(([hash,batch])=>batch.root===folder && !batch.savedAt &&
        (allowFinal||batch.entries[0]?.[1]?.item?.action!=="final32") && !files.has(getBatchName(hash)) && (!batch.sentAt || Date.now()-batch.sentAt>60000));
      let hash,batch;
      if (unsent) {
        [hash,batch]=unsent;
      } else {
        const assigned=new Set(Object.values(batches).flatMap(b=>b.entries.map(([key,record])=>
          JSON.stringify([key,record.item.observedAt]))));
        const records=Object.entries(await read('trainingPending') || {}).filter(([key,record])=>
          record.root===folder && (allowFinal||record.item.action!=="final32") && !assigned.has(JSON.stringify([key,record.item.observedAt])));
        if (!records.length) return;
        const first=records[0][1], token=first.token;
        const entries=records.filter(([,record])=>record.token===token && (record.item.action==='final32')===(first.item.action==='final32') &&
          (record.item.action==='region-only')===(first.item.action==='region-only') &&
          (record.item.action==='panel-selection')===(first.item.action==='panel-selection')).slice(0,100);
        while(entries.length>1&&new TextEncoder().encode(JSON.stringify(entries)).length>230000)entries.pop();
        batch={root:folder,entries,body:JSON.stringify({version:2,token,fields:entries.map(([,r])=>r.item)})};
        hash=await hex(new TextEncoder().encode(batch.body));
        batches[hash]=batch;
        await write('trainingTransfers',batches);
      }
      const name=getBatchName(hash);
      if (!checked) {
        await checkRoot(folder);
        checked=true;
      }
      if (!batch.driveId) {
        const response=await json(api,'/files/generateIds',{count:1,space:'drive'},{});
        batch.driveId=response.ids?.[0];
        if (!idPattern.test(batch.driveId || '')) throw new RemoteError('学習データの転送IDを取得できませんでした。');
        await write('trainingTransfers',batches);
      }
      // If Drive deleted the transaction after a receipt, a fresh listing will show the receipt.
      // A retry uses the same Drive ID to survive a lost POST response.
      try {
        const sent=await create({id:batch.driveId,name,parents:[folder],mimeType:'application/json'},
          new Blob([batch.body],{type:'application/json'}));
        files.set(name,sent);
      } catch(error) {
        // A previously used ID can be gone if the server already saved the content.
        // Retry with a fresh ID on the next poll only after checking for the receipt again.
        if (error.status===404) { delete batch.driveId; await write('trainingTransfers',batches); }
        throw error;
      }
      batch.sentAt=Date.now();
      await write('trainingTransfers',batches);
      await trainingUpdate(()=>updateTrainingHistory(folder,{lastSentAt:batch.sentAt}));
    }
  }
  async function checkCombinedOriginals(entries, originals, indices) {
    for (const [i,entry] of entries.entries()) {
      if (entry.originalSHA256 === undefined) continue;
      if (!/^[a-f0-9]{64}$/.test(entry.originalSHA256) ||
          await hex(await originals[indices[i]].arrayBuffer()) !== entry.originalSHA256) {
        throw new RemoteError('結合JSONと原本写真のハッシュが一致しません。元の写真を選び直してください。');
      }
    }
  }

  async function openCombined(startReview) {
    const originals = photoOrder, texts = textOrder;
    if (!originals.length) throw new RemoteError('「写真を追加」で結合JSONに対応する原本写真を選んでください。');
    const result = await pairing(originals,texts);
    if (originals !== photoOrder || texts !== textOrder) throw new RemoteError('選択が変わりました。写真との対応を確認し直してください。');
    if(!result.resolved)throw new RemoteError('保存済み結合JSONと原本の対応を確認できません。');
    const entries = result.rows.map(row=>row.item);
    const indices = result.rows.map(row=>row.position);
    await checkCombinedOriginals(entries,originals,indices);
    const stable = [...entries].sort((a,b) => compareNames(basename(a.filename),basename(b.filename)));
    const name = 'manual-' + await hex(new TextEncoder().encode(JSON.stringify([stable,indices,originals.map(file=>[file.name,file.size,file.lastModified])])));
    if (originals !== photoOrder || texts !== textOrder) throw new RemoteError('選択が変わりました。写真との対応を確認し直してください。');
    let offset = 0;
    const pending = result.documents.flatMap(({payload}) => {
      const failed = payload.remoteSummary?.failed;
      const positions = Array.isArray(failed) ? failed.map(photo => photo?.photoNumber)
        .filter(n => Number.isInteger(n) && n > 0 && n <= 500).map(n => offset+n) : [];
      offset += payload.photos.length + positions.length;
      return positions;
    });
    const saved = {raw:JSON.stringify({version:1,photos:entries}), result:texts[0].name, manual:true, pending, inputs:texts, indices,
      assets:originals.map(file=>({file,name:file.name}))};
    await useSaved({name},saved);
    combinedPending=false;
    renderInputOrder();
    await saveWork(true);
    startReview();
  }
  // Keep wire responses immutable. Aggregate only the slots belonging to this request.
  async function combineBatch(job,saved){
    const owner=reviewJob(job);
    if(owner!==blockOwner()||await discarded(job))throw Error('作業が切り替わりました。');
    const current=await readResult(owner.name);
    const payload=current?JSON.parse(current.raw):{version:1,photos:[]};
    const photos=new Map(payload.photos.map(p=>[p.photoNumber,p]));
    const failed=new Map((payload.remoteSummary?.failed||[]).map(p=>[p.photoNumber,p]));
    const result=JSON.parse(saved.raw);
    validate(result,wireAssets(job),photoPositions(job));
    for(const p of result.photos){
      const previous=photos.get(p.photoNumber);
      if(previous&&await review.sourceId(previous)!==await review.sourceId(p))throw Error('保存済みの写真結果と一致しません。');
      if(job.incremental)p.trainingJob=job.name;
      photos.set(p.photoNumber,p);failed.delete(p.photoNumber);
    }
    for(const p of result.remoteSummary?.failed||[]){
      if(photos.has(p.photoNumber))throw Error('受信済みの写真と失敗情報が競合しています。');
      failed.set(p.photoNumber,p);
    }
    payload.photos=[...photos.values()].sort((a,b)=>a.photoNumber-b.photoNumber);
    payload.remoteSummary={total:owner.assets.length,failed:[...failed.values()]};
    const partial=photos.size+failed.size!==owner.assets.length||batchJobs(owner).some(j=>j!==job&&pendingJob(j));
    if(!partial)validate(payload,owner.assets);
    const combined={...saved,raw:JSON.stringify(payload),partial,assets:owner.assets,sha256:job===owner?saved.sha256:current?.sha256};
    await write('result:'+owner.name,cachedResult(combined));
    return combined;
  }
  async function receive(job, status, files) {
    if(await discarded(job))return;
    if(job.incremental){
      const parent=reviewJob(job);
      if(!parent||parent!==blockOwner()||job.positions.some((p,i)=>{
        const key=parent.assets[p-1]?.key,hash=job.uploaded?.[job.assets[i]?.key];
        return !key||!hash||hash!==parent.uploaded?.[key];
      }))throw Error('追加依頼と原本の対応を確認してください。');
    }
    const batch=job.incremental||(!job.reviewRoot&&job.mode==='ocr');
    const wire=wireAssets(job),numbers=photoPositions(job);
    if(batch&&job.received){
      if(job.finalHash&&job.finalHash!==status.sha256)throw new RemoteError('受信済みの結果が変更されています。');
      return control(job,{attempt:job.attempt,ack:status.sha256});
    }
    let saved = batch?await read('wire:'+job.name):await readResult(job.name);
    if (!saved || saved.sha256 !== status.sha256) {
      showJob(job,'結果を受信中');
      const result = files.find(file => file.name === status.result);
      if (!result) throw Error('結合JSONを取得できません。再試行してください。');
      const bytes = await (await media(result.id)).arrayBuffer();
      if (await hex(bytes) !== status.sha256) throw Error('結合JSONの整合性を確認できません。');
      const raw = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        throw new RemoteError('受信した結合JSONの形式が不正です。');
      }
      validate(payload,wire,numbers);
      if(await discarded(job))return;
      const previous=batch?await read('result:'+reviewJob(job).name):job.skipRetry ? null : saved?.partial ? saved : job.reviewRoot && await read('result:'+job.reviewRoot);
      if(previous){
        const current=new Map(payload.photos.map(photo=>[photo.photoNumber,photo]));
        for(const photo of JSON.parse(previous.raw).photos){
          if(!numbers.includes(photo.photoNumber))continue;
          const final=current.get(photo.photoNumber);
          if(!final || await review.sourceId(photo)!==await review.sourceId(final)){
            throw new RemoteError('写真ごとの結果と最終結果が一致しません。');
          }
        }
      }
      saved = {raw, result:status.result, sha256:status.sha256, assets:job.assets};
      await write((batch?'wire:':'result:')+job.name,cachedResult(saved));
    }
    if(await discarded(job))return;
    if(job.skipRetry){
      const result=JSON.parse(saved.raw);
      job.received=true;
      await persist();
      if(activeSource===job.reviewRoot)review.setRetryStatus(job.positions[0]-1,
        result.photos.length?'再処理結果あり':'再処理に失敗しました');
      await saveWork();
      try{await control(job,{attempt:job.attempt,ack:status.sha256});}
      catch(error){if(error.status!==404)throw error;}
      return;
    }
    if (!job.received) {
      for (const {photoNumber,reason} of outcome(JSON.parse(saved.raw)).failed) {
        recordJobError(job,'photo:'+photoNumber,reason);
      }
      const reviewTarget = reviewJob(job);
      const combined=batch?await combineBatch(job,saved):job.reviewRoot?await mergeRetry(job,saved):saved;
      reviewTarget.outcome = outcome(JSON.parse(combined.raw));
      try {
        if(batch&&reviewTarget!==blockOwner())throw new RemoteError('別の作業の結果を保留しました。');
        if ((reviewTarget.outcome.success || reviewTarget.outcome.manual) &&
            (batch||activeSource===reviewTarget.name || (!job.deferReview && job === visibleJob()))) {
          await appendResult(job,combined,batchJobs(reviewTarget).some(j=>j!==job&&pendingJob(j)));
        }
      } catch (error) {
        if(!batch)job.deferReview = true;
        await persist();
        throw error;
      }
      if(batch&&activeSource===reviewTarget.name&&!await window.flushReview())throw Error('端末保存を確認できないため受領通知を保留しました。');
      job.received=true;job.finalHash=status.sha256;
      delete job.partErrors;
      try{await persist()}catch(error){job.received=false;throw error}
    }
    try {
      await control(job, {attempt:job.attempt, ack:status.sha256});
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    showOutcome(job);
  }
  let syncFault=null, syncTimer=0;
  function wakeTraining(){
    if(syncTimer||clearing||restoring||!root)return;
    const folder=root;
    syncTimer=setTimeout(async()=>{
      syncTimer=0;
      if(folder!==root||clearing||restoring||document.hidden||!token||Date.now()>=expires)return;
      try {
        await confirmations;
        if(activeTraining)await activeTraining;
        if(folder!==root||clearing||restoring)return;
        const records=await read('trainingPending')||{};
        if(Object.values(records).some(v=>v.root===folder))await poll();
      }catch(e){syncFault=folder;await trainingStatus().catch(workError)}
    },2400);
  }
  async function poll(followUp=false) {
    if(restoring)return;
    if(blocked||window.reviewSaving||el("recheckDialog").open||el("editor").open||!el("photoPage").hidden)return;
    if(!workReady || !root || document.hidden || busy || clearing)return;
    if(!token || Date.now()>=expires){
      el('remotePC').textContent='Drive再接続待ち';
      window.refreshGuide?.();
      return;
    }
    if (activePoll) {
      if (followUp) {
        await activePoll.catch(()=>{});
        await poll();
      }
      return;
    }
    activePoll=pollDrive();
    try { await activePoll; }
    finally { activePoll=null; }
  }
  async function pollDrive() {
    const job = currentJob();
    let connectionRead=false;
    try {
      const children = await list(root);driveFault=false;
      if(batchJobs(reviewJob(job)).some(pendingJob))await checkCapacity();
      const heartbeat = children.find(file => file.name === 'heartbeat.json');
      const connection = heartbeat ? await (await media(heartbeat.id)).json() : {};
      connectionRead=true;
      const stamp = connection.time || 0;
      const version=connection.windowsVersion;
      pcInfo={root,ok:true,time:stamp*1000,version:typeof version==='string'&&/^\d{4}\.\d{1,2}\.\d{1,2}\.\d{1,4}$/.test(version)?version:null};
      refreshInfo();
      const offlineAfter = Math.max(75, Math.min(300, Number(connection.interval) || 10) * 3);
      el('remotePC').textContent = Date.now()/1000 - stamp < offlineAfter ? 'PC接続中' : 'PCオフライン';
      el('remoteLastConnection').textContent = stamp ? '最終接続 ' + new Date(stamp*1000).toLocaleString('ja-JP') : '';
      const trainingFolder=root;
      const trainingState={root:trainingFolder,enabled:typeof connection.training==='boolean'?connection.training:null,
        protocol:connection.trainingProtocol};
      if(!activeTraining && trainingFolder && !clearing && !restoring){
        activeTraining=sendConfirmations(children,connection.training===true && connection.trainingProtocol===2,connection.finalReview32===true)
          .then(()=>{if(root===trainingFolder){syncFault=null;el('trainingMessage').textContent=''}})
          .catch(async error=>{
            syncFault=trainingFolder;await trainingUpdate(()=>updateTrainingHistory(trainingFolder,{errors:1}));
            el('trainingMessage').textContent=error.message || '学習データの送受信に失敗しました。';
          }).then(()=>trainingStatus(trainingState)).catch(workError).finally(()=>{activeTraining=null;});
      }
      const pending = jobs.filter(item => item !== job && !item.discarded && item.root === root &&
        (pendingJob(item) || (item.phase === 'complete' &&
          children.some(file => file.id === item.ids?.[0]))));
      for (const item of [job,...pending]) {
        if (busy || clearing) break;
        if (item?.root === root && !item.discarded && item.phase !== 'uploading') await pollJob(item,children);
      }
      if(job&&!busy&&!clearing&&batchJobs(reviewJob(job)).some(pendingJob)){
        await showPhotoProgress(job).catch(workError);
        if(quotaFull)show(capacityMessage);
        else if(batchJobs(reviewJob(job)).some(j=>j.fetchError||Object.keys(j.partErrors||{}).length))
          show('一部の結果を再取得しています。ほかの写真の受信を続けます。');
        else if(job.received)show('ほかの依頼の結果を待っています。');
      }
      if (job && !busy && !clearing) {
        receiving=true;
        updateSendButton();
        try { await receivePCRetries(reviewJob(job),children); }
        catch(error) { await logJobError(job,'retry',error.message); }
        finally { receiving=false; }
      }
    } catch(error) {
      driveFault=true;if(visibleJob())await showPhotoProgress(visibleJob()).catch(workError);
      if(!connectionRead){if(pcInfo)pcInfo.ok=false;refreshInfo()}
      if(!connectionRead)el('remotePC').textContent='PC接続状況を取得できません';
      throw error;
    } finally {
      updateSendButton();
    }
  }
  async function pollJob(job, children) {
    try {
      if(await discarded(job))return;
      if (job.retryAttempt) { await retryControl(job); return; }
      const folder = children.find(file => file.id === job.ids[0]);
      if (!folder) {
        if ((job.received && reviewJob(job)?.outcome) || await restoreTerminal(job)) {
          showOutcome(job); await showPhotoProgress(job); return;
        }
        job.fetchError=true;showJob(job,'処理依頼の結果を取得できません。Driveに再接続して受信状況を更新してください。');
        return;
      }
      const files = await list(folder.id);job.fetchError=false;
      if(job.discarded)return;
      const file = files.find(entry => entry.name === 'status.json');
      if (!file) {
        if(!busy&&!job.received&&job.partIds?.length){
          receiving=true;updateSendButton();
          try{await receiveParts(job,files)}finally{receiving=false}
        }
        if (job.received) showOutcome(job);
        else if (job.phase === 'queued') showJob(job,phases.queued);
        await showPhotoProgress(job).catch(workError);
        return;
      }
      let status;
      try{status=await (await media(file.id)).json()}
      catch(error){
        if(!busy&&!clearing&&!blocked&&job.partIds?.length){
          receiving=true;updateSendButton();
          try{await receiveParts(job,files)}finally{receiving=false}
        }
        throw error;
      }
      if (status.attempt !== job.attempt || busy) return;
      if (job.received && status.phase!=='complete') {
        showOutcome(job);
        await showPhotoProgress(job).catch(workError);
        return;
      }
      if (job.phase!==status.phase || (file.modifiedTime && file.modifiedTime!==job.pcProgressAt)) {
        job.phase = status.phase;
        job.pcProgressAt=file.modifiedTime || job.pcProgressAt;
        job.photoStates=status.photoStates || {};
        await persist();
      }
      if (busy) return;
      if (status.phase!=='complete') showJob(job,(phases[status.phase] || phases.queued) +
        (['detecting','transcribing'].includes(status.phase) && status.total ?
          '（' + status.done + ' / ' + status.total + '枚処理済み）' : ''));
      await showPhotoProgress(job,status,files,file.modifiedTime).catch(workError);
      if(status.phase!=='complete' && status.phase!=='error' && status.phase!=='cancelled') {
        receiving=true;
        updateSendButton();
        try {await receiveParts(job,files);} finally {receiving=false;}
        if(activeSource===reviewJob(job)?.name)review.setStreamPending(true);
      }
      if (status.phase === 'complete') {
        receiving = true;
        updateSendButton();
        try {
          try{await receive(job,status,files)}
          catch(error){
            if(!job.received&&!blocked&&!clearing)await receiveParts(job,files);
            throw error;
          }
        } finally {
          receiving = false;
        }
      } else if (status.phase === 'error') {
        if(job.skipRetry && activeSource===job.reviewRoot)review.setRetryStatus(job.positions[0]-1,'再処理に失敗しました');
        if(activeSource===reviewJob(job)?.name)review.setStreamPending(batchJobs(reviewJob(job)).some(pendingJob));
        if (status.error) await logJobError(job,'pc',status.error);
        showFailure(job);
      }
      await showPhotoProgress(job,status,files,file.modifiedTime).catch(workError);
    } catch (error) {
      job.fetchError=true;
      await showPhotoProgress(job).catch(workError);
      await logJobError(job,'receive',error.message).catch(workError);
      if (job.received) showOutcome(job);
      else if(job===visibleJob())errorText(error,text=>show('結果の受信を再試行します。\n'+text));
    }
  }
  function errorText(error, showMessage = show) {
    let message='通信・保存状態を確認してください（'+(error?.name||'Error')+'）。';
    if (error instanceof RemoteError || /^[\u3000-\u9fff]/u.test(error?.message || '')) message = error.message;
    if (error?.name === 'QuotaExceededError') message = '端末の保存容量が不足しています。空き容量を確保して再試行してください。';
    if (error?.name === 'NotReadableError') message = '選択したファイルを読み取れません。選び直して再試行してください。';
    showMessage('エラー ／ ' + message);
  }
  const run = (action, onError = errorText) => async () => {
    if(busy)return;
    if(receiving){
      if(action!==submit)return;
      const batch=currentJob(),files=photoOrder;
      await activePoll?.catch(()=>{});
      if(busy||receiving||clearing||currentJob()!==batch||files!==photoOrder)return;
    }
    busy = true;
    updateSendButton();
    try { await action(); } catch (error) { onError(error); }
    finally { busy = false; updateSendButton(); }
  };
  async function start() {
    db = await database();
    savedTime=await read('workspaceSavedAt');
    el('openSettings').addEventListener('click', () => trainingStatus().catch(workError));
    el('trainingSend').onclick=async()=>{
      try {
        await syncFinal32();await queueReviewSnapshot();
        if (!token) await connect();
        await poll(true);
        await activeTraining;
        await trainingStatus();
      } catch(error) { el('trainingMessage').textContent=error.message; }
    };
    document.addEventListener('courtcut-review-field',({detail}) => {
      const source=activeSource;
      confirmations=confirmations.catch(() => {}).then(() => queueReview([detail],source));
      confirmations.catch(error=>errorText(error,showDrive));
    });
    const resumeFinal=()=>{if(!document.hidden){scheduleFinal32();wakeTraining()}};
    window.addEventListener('online',resumeFinal);
    window.addEventListener('pageshow',resumeFinal);
    document.addEventListener('visibilitychange',resumeFinal);
    window.courtCutCheckTrainingBeforeClear=async()=>{
      if (!workReady) throw new RemoteError('作業データの復元中です。');
      await syncFinal32();await queueReviewSnapshot();
      const [pending,transfers]=await Promise.all([read('trainingPending'),read('trainingTransfers')]);
      return Object.keys(pending || {}).length>0 ||
        Object.values(transfers || {}).some(batch=>!batch.savedAt && batch.entries.length);
    };
    window.courtCutSendSheetTraining=async items=>{
      const note=el('sheetTrainingStatus');
      const showNote=message=>{ note.textContent=message; note.hidden=!message; };
      const sendError=error=>{
        showNote('学習データの送信状況は設定画面で確認してください。');
        el('trainingMessage').textContent=error.message || '学習データを送信できませんでした。';
      };
      try {
        await syncFinal32();await queueReviewSnapshot(items);
        const pendingForFolder=async()=>Object.values(await read('trainingPending') || {}).some(record=>record.root===root);
        if (!await pendingForFolder()) { showNote(''); return; }
        if (!token) { showNote('学習データは送信待ちです。Google Driveに接続すると再開します。'); return; }
        showNote('学習データも送信しています。');
        poll(true).then(async()=>showNote(await pendingForFolder() ?
          '学習データはPCへの保存確認まで保持します。詳しくは「学習データの送信状況」で確認できます。' :
          '学習データのPCへの保存を確認しました。')).catch(sendError);
      } catch(error) {
        sendError(error);
      }
    };
    const discarded=new Set(await read('discardedJobs') || []);
    jobs = (await read('jobs') || []).filter(job=>!job.discarded && !discarded.has(job.name) && !discarded.has(job.reviewRoot));
    const config = await read('config') || {};
    root = config.root || '';
    el('remoteFolder').value = root;
    el('remoteClient').value = config.client || '';
    const lastReview = await read('lastReview');
    const previous = await read('currentRequest');
    const migrated = jobs.find(job => !job.skipRetry && job.root === root &&
      (activePhases.includes(job.phase) || (lastReview && (job.reviewRoot || job.name) === lastReview)));
    currentRequest = (previous && jobs.some(job=>job.name===previous.name) ? previous : null) ||
      (migrated && {name:migrated.name,hidden:false}) || null;
    const showDriveError = error => errorText(error, showDrive);
    const refreshResult=async()=>{
      if(!token || Date.now()>=expires)await connect();
      await poll(true);
    };
    if(el('remoteRefresh'))el('remoteRefresh').onclick=run(refreshResult,error=>errorText(error,show));
    el('remoteConnect').onclick = run(async()=>{await connect(); await poll(true);}, showDriveError);
    el('remoteCreate').onclick = run(ensureFolder, showDriveError);
    el('remoteSend').onclick = run(submit);
    el('retryFailed').onclick = run(retryFailed);
    const startReview = el('startReview').onclick;
    const startCombined = run(() => openCombined(startReview));
    el('startReview').onclick = async () => {
      if (busy || receiving) return;
      if (combinedPending) return startCombined();
      const job=visibleJob(), owner=reviewJob(job);
      if(owner && activeSource!==owner.name){
        const saved=await readResult(owner.name);
        if(saved && JSON.parse(saved.raw).photos.length){
          try{
            await useSaved(owner,saved);
            review.setStreamPending(activePhases.includes(job.phase));
            await saveWork(true);
          }catch(error){errorText(error);return;}
        }
      }
      startReview();
      updateSendButton();
    };
    el('exitReview').addEventListener('click', updateSendButton);
    el('exitReview').addEventListener('click', wakeTraining);
    el('photos').onchange=e=>{
      const files=Array.from(e.target.files||[]);
      e.target.value='';
      if(files.length)return run(()=>addOriginals(files))();
    };
    const check = () => poll().catch(error => errorText(error,showDrive));
    setInterval(check, 10000);
    document.addEventListener('visibilitychange', check);
    for(const name of ['pageshow','offline','online'])window.addEventListener(name,()=>window.refreshGuide?.());
    window.addEventListener('pageshow', check);
    window.addEventListener('online', check);
    window.docStudioImageDiagnostic=logImageDiagnostic;
    const workspace=await read('workspace');
    const inputs=await read('workspaceFiles');
    const saved = lastReview && !discarded.has(lastReview) && await readResult(lastReview);
    restoring=true;
    if(inputs && workspace && !discarded.has(workspace.source)){
      textOrder=inputs.texts;inputType=inputs.type;confirmedPairs=inputs.pairs;
      combinedPending=Boolean(inputs.combinedPending);
      activeSource=workspace.source;
      lastSafe=tally(workspace.review);
      el('savedCount').textContent='保存照合済み '+lastSafe;
      remembered=inputs.files;rememberedTexts=textOrder;metaKey=inputMeta();
      review.restore(workspace.review);
      review.loadPhotoFiles(inputs.files,true);
      const owner=jobs.find(job=>job.name===activeSource);
      const cached=owner && await readResult(owner.name);
      if(cached){
        const payload=JSON.parse(cached.raw);
        const indices=cached.manual?cached.indices:payload.photos.map(photo=>photo.photoNumber-1);
        await review.loadReviewJSON(new File([cached.raw],cached.result),indices,true);
        review.setPendingRemote(outcome(payload).failed.map(item=>item.photoNumber));
        review.setStreamPending(batchJobs(owner).some(pendingJob));
      }
    } else if (saved) {
      await useSaved({name:lastReview}, saved);
      if(saved.manual&&saved.inputs?.length){inputType='combined';textOrder=[...saved.inputs];}
    }
    restoring=false;
    workReady=true;
    await restoreSkippedRetries();
    if (visibleJob()) {
      await restoreTerminal(visibleJob()).catch(workError);
      showOutcome(visibleJob());
      await showPhotoProgress(visibleJob()).catch(workError);
    }
    window.docStudioRepairPhoto=repairPhoto;
    el('openSettings').addEventListener('click',()=>{
      const line=el('imageCoverageDiagnostic');
      if(!line || !review.coverage)return;
      const c=review.coverage();
      line.textContent='確認対象 '+(c.slots-c.company-c.criminal)+'項目 ／ 規則による除外 '+(c.company+c.criminal)+
        '項目（会社 '+c.company+'、刑事 '+c.criminal+'） ／ 文字がある欄の座標なし '+c.missing+'項目';
    });
    if(el('sendImageDiagnostics'))el('sendImageDiagnostics').onclick=async()=>{
      const notice=el('imageDiagnosticStatus');
      try{
        await diagnosticWrites.catch(()=>{});
        const saved=await read('imageDiagnostics') || [];
        const {folder,children}=await requireImageConnection();
        const blob=object({version:1,items:saved,coverage:review.coverage()});
        const filename='image-diagnostic-'+await hex(await blob.arrayBuffer())+'.json';
        if(!children.some(file=>file.name===filename)){
          await create({name:filename,parents:[folder],mimeType:'application/json'},blob);
        }
        notice.textContent='診断情報をPCへの受信待ちにしました。';
      }catch(error){notice.textContent=error.message;}
    };
    document.addEventListener('courtcut-work-changed',()=>{if(!blocked)saveWork().catch(()=>{})});
    window.courtCutClearWork=clearWork;
    window.courtCutRetrySkipped=index=>run(()=>retrySkipped(index))();
    window.courtCutUseSkipRetry=index=>run(()=>useSkippedRetry(index),error=>alert(error.message))();
    if(!inputs&&saved)await saveWork(true);
    scheduleFinal32();await queueReviewSnapshot().catch(error=>errorText(error,showDrive));
    const job = visibleJob();
    if(job && job.phase!=='uploading')await showPhotoProgress(job);
    if (job?.received) showOutcome(job);
    else if (job?.phase === 'error') showFailure(job);
    else if (job) showJob(job,job.uploadError ? phases.error : phases[job.phase] || phases.queued);
    else if (currentRequest?.hidden) show('');
    syncPhotos();
    renderInputOrder();
  }

  async function clearWork(){
    if(!workReady || busy || clearing)throw new RemoteError('処理中です。完了後にもう一度お試しください。');
    const wait=async(task,stage)=>{
      let timer;
      try{
        return await Promise.race([task,new Promise((_,reject)=>{
          timer=setTimeout(()=>reject(Error(stage+'が完了しません。消去せずに中止しました。')),15000);
        })]);
      }finally{clearTimeout(timer)}
    };
    if(blocked||restoring||receiving||backupBusy)throw Error('保存・復元の状態を確認してください。');
    await wait(workWrites,'作業の保存');
    clearing=true;
    try{
      await wait(Promise.allSettled([activePoll,activeTraining]),'Google Drive通信');
      await wait(Promise.all([confirmations,workWrites]),'作業の保存');
      if(blocked||busy||receiving||restoring)throw Error('処理中です。完了後に再試行してください。');
      const current=reviewJob(currentJob());
      const roots=new Set([activeSource,current?.name,currentRequest?.name].filter(Boolean));
      const removed=jobs.filter(job=>roots.has(job.reviewRoot||job.name));
      const names=new Set([...roots,...removed.map(job=>job.name)]);
      const [pending,transfers,known,previous]=await wait(Promise.all(['trainingPending','trainingTransfers','trainingKnown','discardedJobs'].map(read)),'端末データの読み込み');
      const clean=window.DocStudioPhotoWork.discardEntries(pending||{},transfers||{},known||{},names);
      const keys=new Set(['workspace','workspaceFiles','review:manual','preRecovery','recoveredPending']);
      for(const name of names)for(const prefix of ['result:','wire:','parts:','review:'])keys.add(prefix+name);
      const kept=jobs.filter(job=>!job.discarded&&!names.has(job.name));
      await writeMany([...Array.from(keys,key=>[key,undefined]),['jobs',kept],['lastReview',null],['currentRequest',null],
        ['discardedJobs',[...new Set([...(previous||[]),...names])]],['trainingPending',clean.pending],
        ['trainingTransfers',clean.transfers],['trainingKnown',clean.known]]);
      for(const job of removed)job.discarded=true;
      remembered=[];rememberedTexts=[];metaKey='';needFiles=false;lastSafe='';
      el('savedCount').textContent='';
      queueCount=undefined;
      jobs=kept; activeSource=null; currentRequest=null;
      textOrder=[];inputType='';confirmedPairs={};combinedPending=false;
      review.resetInputs();
      syncPhotos();show('');hidePhotoProgress();renderInputOrder();
    }
    finally{clearing=false;updateSendButton();}
  }

  // Local recovery package. Never serialize job objects, tokens, original files or wire envelopes.
  const copySafe=value=>JSON.parse(JSON.stringify(value,(k,v)=>{
    if(/secret|token|password|credential|authorization|cookie|apiKey|__proto__|constructor|prototype/i.test(k)||v instanceof Blob)return;
    return v;
  }));
  const digest=v=>hex(new TextEncoder().encode(JSON.stringify(v)));
  const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const requireBackup=(ok,why)=>{if(!ok)throw Error(why)};
  const digestKey='docstudio.local-backups.v1';
  let lastExport='',backupBusy=false;
  const info=s=>{for(const id of ['backupInfo','emergencyInfo'])el(id).textContent=s};
  function registry(){try{return JSON.parse(localStorage.getItem(digestKey)||'[]')}catch{return []}}
  async function identify(state,source,strict){
    const files=review.photoFiles(),j=jobs.find(x=>x.name===source&&!x.discarded);
    const rows=[];
    for(let i=0;i<state.data.length;i++){
      const f=files[i],asset=j?.assets?.[i],expected=j?.uploaded?.[asset?.key];
      let hash=expected||null;
      if(strict||!hash){
        try{hash=await hex(await f.arrayBuffer())}
        catch{if(strict)throw Error((i+1)+'枚目の原本を再選択してください')}
        if(strict&&expected)requireBackup(hash===expected,'原本ハッシュが一致しません');
      }
      rows.push({number:i+1,name:asset?.name||f?.name,hash,source:state.sources[i]});
    }
    return rows
  }
  async function captureBackup(){
    const state=copySafe(review.snapshot()),job=activeSource,at=new Date().toISOString();
    requireBackup(workReady&&state.data.length&&!clearing&&!restoring,'復元中または作業データがありません');
    const body={version:1,app:'DocStudio Review',job,at,state,photos:await identify(state,job,false),
      requests:jobs.filter(j=>job&&(j.reviewRoot||j.name)===job&&!j.discarded).map(j=>({id:j.name,positions:photoPositions(j),phase:j.phase,received:!!j.received})),
      ocr:null,pending:null,updates:copySafe(review.trainingReview())};
    try{
      const [result,pending,transfers]=await Promise.race([Promise.all([readResult(job),read('trainingPending'),read('trainingTransfers')]),new Promise((_,reject)=>setTimeout(reject,5000))]);
      const raw=JSON.parse(result.raw).photos;
      body.ocr=raw.map(x=>({number:x.photoNumber,rows:x.cases.map(c=>['C','D','E','F','G'].map(k=>c[k]??''))}));
      const pendingRows=Object.values(pending||{}).concat(Object.values(transfers||{}).filter(t=>!t.savedAt).flatMap(t=>t.entries.map(e=>e[1])));
      body.pending=[];
      for(const r of pendingRows){
        if(r.jobName!==job)continue;
        const photo=raw.find(x=>x.trainingToken&&x.trainingToken===r.token);
        if(!photo){body.pending=null;break}
        const rec={photo:photo.photoNumber,item:copySafe(r.item)};
        if(!body.pending.some(x=>eq(x,rec)))body.pending.push(rec);
      }
    }catch{}
    requireBackup(job===activeSource,'依頼が変わったため再度保存してください');
    const hash=await digest(body);
    lastExport=hash;
    try{localStorage.setItem(digestKey,JSON.stringify([...registry(),{hash,job}]))}catch{}
    const blob=new Blob([JSON.stringify({body,hash})],{type:'application/json'});
    const link=document.createElement('a');link.download='DocStudio-'+at.replace(/[:.]/g,'-')+'.json';
    link.href=URL.createObjectURL(blob);link.click();setTimeout(()=>URL.revokeObjectURL(link.href),60000);
    info('保存先で「このiPhone内」を選び、保存後にファイルを照合してください。PCの原本保管は未確認です。'+
      (body.pending===null||!body.ocr?'保存庫の一部を読み出せず、画面の作業内容を優先しました。':''));
  }
  async function inspectPackage(file,apply){
    requireBackup(file&&file.size<=64*1024*1024,'ファイルを確認してください');
    const {body:b,hash}=JSON.parse(await file.text());
    requireBackup(b?.version===1&&b.app==='DocStudio Review'&&await digest(b)===hash,'形式または内容が一致しません');
    const known=registry(),entry=known.find(x=>x.hash===hash);
    requireBackup(entry||hash===lastExport,'この端末で書き出した記録がありません。別ファイルとして保管してください');
    const time=new Date().toLocaleString('ja-JP');
    if(entry){entry.checked=time;try{localStorage.setItem(digestKey,JSON.stringify(known))}catch{}}
    if(!apply)return info('保存ファイル照合済み '+time+' ／ '+tally(b.state));
    requireBackup(window.reviewAvailable()&&!receiving&&!busy&&!window.reviewSaving&&!b.state.streamPending&&activeSource&&activeSource===b.job,'同じ依頼を開き、受信と保存の完了後に復元してください');
    const prev=structuredClone(review.snapshot()),source=activeSource,next=b.state;
    const currentFiles=review.photoFiles();
    requireBackup(eq(prev.moved,next.moved)||!Object.keys(prev.moved).length,'以前の枠調整と競合しています');
    requireBackup(eq(prev.arrival,next.arrival)&&eq(prev.pendingRemote,next.pendingRemote),'受信状態が異なります');
    const same=()=>sameOrder(currentFiles,review.photoFiles())&&source===activeSource&&!clearing&&!blocked&&!receiving&&!busy&&!restoring&&eq(prev,review.snapshot());
    requireBackup(!prev.streamPending&&eq(b.photos,await identify(prev,source,true))&&b.photos.every(x=>x.hash&&x.source)&&eq(prev.sources,next.sources),'写真順・原本・認識結果が一致しません');
    let conflicts=0;
    for(const [i,p] of prev.data.entries()){
      const q=next.data[i];
      requireBackup(p.cases.length===q.cases.length&&eq(p.selectedPanel,q.selectedPanel)&&eq(prev.crops[i],next.crops[i]),'帳票・行数・元座標が異なるため保留しました');
      if((p.skippedAt||p.manualComplete)&&!eq(p,q))conflicts++;
      if(!eq(p.rowHistory||[],q.rowHistory||[]))conflicts++;
      for(const [k,c] of p.cases.entries()){
        const n=q.cases[k];
        if((c.removedAt||n.removedAt)&&!eq(c,n))conflicts++;
        requireBackup(!!c.addedManually===!!n.addedManually&&eq(c.reviewContext,n.reviewContext)&&(!c.addedManually||eq(c,n)),'手動行または事件の対応が不明です');
        for(let j=0;j<5;j++){
          const edited=c.frameChecks?.[j]?.length||c.status[j]||c.manualCrops?.[j]||c.reviewTimes?.[j]||c.originalChecks?.[j]!=null;
          const oldText=b.ocr?.find(x=>x.number===i+1)?.rows[k]?.[j];
          if(((edited||c.values[j]!==oldText)&&c.values[j]!==n.values[j])||
            (edited&&(!eq(c.frameChecks?.[j]??null,n.frameChecks?.[j]??null)||c.status[j]!==n.status[j]||!eq(c.manualCrops?.[j]??null,n.manualCrops?.[j]??null))))conflicts++;
        }
      }
    }
    requireBackup(!conflicts,'現在の編集と競合 '+conflicts+'件。上書きしていません。');
    requireBackup(same(),'作業が変わりました。再照合してください');
    if(!confirm('作成 '+b.at+'\n'+b.photos.length+'枚 ／ '+tally(prev)+' → '+tally(next)+'\n変更前を端末に保存し、確認内容を復元しますか？'))return;
    await workWrites;
    requireBackup(same(),'作業が変わりました');
    await swapRecovery(prev,next,source,b.pending);
  }
  async function swapRecovery(prev,next,source,pending){
    requireBackup(!activePoll&&!activeTraining&&!restoring&&!busy&&!receiving&&!clearing&&!blocked&&!window.reviewSaving&&source===activeSource&&eq(review.snapshot(),prev),'通信・保存が終わってからやり直してください');
    restoring=true;el('settingsView').inert=true;
    const copy={source,review:{...next,reviewing:false}};
    let wrote=false;
    try{
      const archive=await read('recoveredPending')||[];
      if(pending?.length)archive.push({source,pending});
      await writeMany([['preRecovery',{source,review:prev,after:copy.review}],['recoveredPending',archive],['workspace',copy]]);
      wrote=true;
      requireBackup(eq(await read('workspace'),copy),'読み戻し失敗');
      review.restore(copy.review);review.render();lastSafe=tally(copy.review);
      el('savedCount').textContent='保存照合済み '+lastSafe;
      info('復元済み '+lastSafe+'。改善データは退避し、自動送信していません。');
      el('undoBackup').hidden=false;
    }catch(e){
      if(wrote){try{await write('workspace',{source,review:prev});review.restore(prev);review.render()}catch(error){failWork(error,'復元前に戻す')}}
      throw e
    }finally{restoring=false;if(!blocked)el('settingsView').inert=false}
  }
  async function backupTask(fn){
    if(backupBusy)return;
    backupBusy=true;info('照合中…');
    try{await fn()}catch(e){info(e.name==='Error'?e.message:'処理を完了できません（'+e.name+'）')}finally{backupBusy=false}
  }
  for(const id of ['saveBackup','saveEmergency'])el(id).onclick=()=>backupTask(captureBackup);
  for(const id of ['checkBackup','checkEmergency','importBackup'])el(id).onclick=()=>{
    const input=el('backupFile');input.value='';input.onchange=()=>input.files[0]&&backupTask(()=>inspectPackage(input.files[0],id==='importBackup'));input.click()
  };
  el('undoBackup').onclick=()=>backupTask(async()=>{
    await workWrites;
    const old=await read('preRecovery'),now=structuredClone(review.snapshot());
    requireBackup(old&&activeSource===old.source&&eq({...now,reviewing:false},{...old.after,reviewing:false}),'復元後に作業が変わったため上書きできません');
    if(confirm('直前の復元を取り消しますか？'))await swapRecovery(now,old.review,activeSource,null)
  });
  el('openSettings').addEventListener('click',async()=>{
    const checked=registry().filter(x=>x.job===activeSource&&x.checked).at(-1);
    if(checked)info('保存ファイル照合済み '+checked.checked);
    el('undoBackup').hidden=(await read('preRecovery').catch(()=>null))?.source!==activeSource
  });


  start().catch(e=>{if(!workReady){failWork(e,'端末データの復元');el('saveRetry').hidden=true;el('workSaveError').textContent='復元できません（'+e.name+'）。確認作業を停止しました。端末データは消去しないでください。'}else errorText(e)});
})(window.courtCutReview);
