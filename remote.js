/* Google Drive automation for the preparation screen. Tokens stay in memory. */
(review => {
  const el = id => document.getElementById(id);
  const folderType = 'application/vnd.google-apps.folder';
  const api = 'https://www.googleapis.com/drive/v3';
  const uploads = 'https://www.googleapis.com/upload/drive/v3';
  const fields = 'id,name,parents,mimeType,ownedByMe,shared,size';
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
  let token, expires = 0, busy = false, polling = false, receiving = false, db, root = '';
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
  const write = (key, value) => new Promise((resolve, reject) => {
    const transaction = db.transaction('state', 'readwrite');
    transaction.objectStore('state').put(value, key);
    transaction.oncomplete = resolve;
    transaction.onabort = transaction.onerror = () => reject(transaction.error);
  });
  const persist = () => write('jobs', jobs);
  const traffic = window.courtCutTraffic;
  const context = (category,job,fileBytes) => ({category,fileBytes,job:job && {
    name:job.name, created:job.created, retry:job.reviewRoot,
    count:job.assets?.filter(asset => asset.key.startsWith('photo-')).length || 0
  }});
  function recordTraffic(scope, delta) {
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('state','readwrite');
      const store = transaction.objectStore('state');
      const request = store.get('traffic');
      request.onsuccess = () => store.put(traffic.accumulate(request.result || {},scope,delta),'traffic');
      transaction.oncomplete = resolve;
      transaction.onabort = transaction.onerror = () => reject(transaction.error);
    });
  }
  function track(scope, body, response) {
    if (!traffic || !db) return;
    traffic.measure(scope,body,response,recordTraffic).then(() => {
      if (!el('settingsView').hidden) return renderTraffic();
    }).catch(() => {
      el('trafficError').hidden=false;
    });
  }
  async function renderTraffic() {
    const state = await read('traffic') || {};
    const menu = el('trafficJob');
    const selected=menu.value;
    const ids=Object.keys(state).filter(id => id !== 'common').sort((a,b) => state[b].created-state[a].created);
    const options=ids.map(id => {
      const item=state[id];
      const date=new Date(item.created).toLocaleString('ja-JP',{hour12:false});
      return new Option(`${date} ／ ${item.count}枚${item.retry?'（再処理）':''}`,id);
    });
    menu.replaceChildren(...options,new Option('アプリ共通・依頼を特定できない通信','common'));
    menu.value=selected && (selected==='common' || ids.includes(selected)) ? selected : ids[0] || 'common';
    const {items,totals}=traffic.details(state[menu.value]);
    const size=traffic.format;
    el('trafficTotals').textContent= items.length ?
      `送信 ${size(totals.up)} ／ 受信 ${size(totals.down)} ／ 合計 ${size(totals.up+totals.down)}` : '記録はまだありません。';
    el('trafficDetails').replaceChildren(...items.flatMap(([label,value]) => {
      const term=document.createElement('dt'), description=document.createElement('dd');
      term.textContent=label;
      description.textContent=value;
      return [term,description];
    }));
    el('trafficUncertain').textContent=totals.uncertain ?
      `計測できなかった通信 ${totals.uncertain}件（不明な送信本文の上限 ${size(totals.uncertainUp)}）。` : '';
  }
  async function recordSheet({sources,up,down,ok}) {
    const name = await read('lastReview');
    const candidate = jobs.find(job => job.name === name);
    const saved=candidate && await read('result:' + name);
    const eligible = new Set(saved ? await Promise.all(JSON.parse(saved.raw).photos.map(review.sourceId)) : []);
    const job = sources.length && sources.every(source => eligible.has(source)) ? candidate : undefined;
    await recordTraffic(context('sheet',job), ok && down !== null ? {up,down} :
      {up:ok?up:0,down:down || 0,uncertain:1,uncertainUp:ok?0:up});
    if (!el('settingsView').hidden) await renderTraffic();
  }
  const currentJob = () => jobs.find(job => job.name === currentRequest?.name);
  const visibleJob = () => currentRequest?.hidden ? undefined : currentJob();
  const reviewJob = job => job && jobs.find(item => item.name === (job.reviewRoot || job.name));
  const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
  const hex = async buffer => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)),
    n => n.toString(16).padStart(2, '0')).join('');
  const show = text => { el('remoteState').textContent = text; };
  const showJob = (job,text) => { if (job === visibleJob()) show(text); };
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
  const collator = new Intl.Collator('ja', {numeric:true, sensitivity:'base'});
  const compareNames = (a,b) => collator.compare(a,b) || (a < b ? -1 : Number(a > b));
  const nameOrder = files => [...files].sort((a,b) => compareNames(a.name,b.name));
  const sortModes = ['manual','asc','desc'];
  const orderSetting = (name, fallback) => {
    try {
      const value = localStorage.getItem('court-review-order-' + name);
      return sortModes.includes(value) ? value : fallback;
    } catch { return fallback; }
  };
  const sorted = (files,mode) => mode === 'manual' ? [...files] :
    mode === 'asc' ? nameOrder(files) : nameOrder(files).reverse();
  let photoMode = orderSetting('photos','manual'), textMode = orderSetting('json','asc');
  const sameOrder = (a,b) => a.length === b.length && a.every((file,i) => file === b[i]);
  let loadedPhotos = [], photoOrder = [], textOrder = [];
  let inputType = '', selecting = false;
  const textContents = new WeakMap();

  function syncPhotos() {
    const current = review.photoFiles();
    if (!sameOrder(current, loadedPhotos)) {
      loadedPhotos = current;
      photoOrder = sorted(current,photoMode);
    }
  }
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
    if (inputType === 'combined') {
      const matches = combinedIndices(entries.map(entry=>entry.item), originals);
      const rows = entries.map((entry,index) => ({...entry, position:matches[index], photo:originals[matches[index]].name}));
      rows.sort((a,b) => a.position - b.position);
      return {rows, documents, count:entries.length};
    }
    const photoNames = new Set(originals.map(photo => basename(photo.name)));
    const rows = entries.map((entry,index) => {
      const name = basename(entry.filename);
      const matches = name && name === basename(originals[index]?.name);
      return {...entry, photo:originals[index]?.name, matches, conflict:!matches && photoNames.has(name)};
    });
    return {rows, count:entries.length, conflicts:rows.filter(row => row.conflict).length,
      unverified:rows.filter(row => !row.matches).length};
  }
  function combinedIndices(entries, originals) {
    const names = new Map();
    for (const [index,photo] of originals.entries()) {
      const name = basename(photo.name);
      if (names.has(name)) throw new RemoteError('同名の原本写真が複数あります。名前を区別して選び直してください。');
      names.set(name,index);
    }
    const used = new Set();
    return entries.map(photo => {
      const name = basename(photo.filename);
      if (!name || !names.has(name)) throw new RemoteError('結合JSONに対応する原本写真がありません（' +
        (photo.filename || 'ファイル名なし') + '）。原本のファイル名を確認してください。');
      if (used.has(name)) throw new RemoteError('複数の写真情報が同じ原本を指しています（' + photo.filename + '）。');
      used.add(name);
      return names.get(name);
    });
  }
  const countMessage = (photos, count) => '原本写真 ' + photos + '枚 ／ JSON内の写真情報 ' + count + '件';

  async function showPairing(originals, texts) {
    const status = el('remotePairStatus');
    const preview = el('remotePairing');
    preview.hidden = true;
    el('remotePairRows').replaceChildren();
    status.textContent = originals.length && texts.length ? '写真とJSONの対応を確認中…' : '';
    if (!originals.length || !texts.length) return;
    try {
      const result = await pairing(originals,texts);
      if (originals !== photoOrder || texts !== textOrder) return;
      status.textContent = inputType === 'combined' ? result.count + '枚の原本と対応しました。確認を開始できます。' :
        countMessage(originals.length,result.count) +
        (result.count !== originals.length ? '。件数が一致していません。' :
          result.conflicts ? '。別の位置に同名の写真があります。順番を確認してください。' :
          result.unverified ? '。名前が異なる組み合わせを確認してください。' : '。');
      el('remotePairRows').replaceChildren(...result.rows.map(row => {
        const item = document.createElement('li');
        item.textContent = (row.photo || '原本なし') + ' → ' + row.file + ' 内の ' +
          (row.index+1) + '枚目' + (row.filename ? '（' + row.filename + '）' : '') +
          (row.conflict ? ' ／ 原本一覧の別の位置に同名の写真あり' : '');
        if (row.conflict) item.dataset.nameConflict = '';
        return item;
      }));
      preview.hidden = false;
    } catch (error) {
      if (originals === photoOrder && texts === textOrder) status.textContent = error.message;
    }
  }

  function reorder(list, from, to, setter, focus) {
    if (orderLocked() || from === to || to < 0 || to >= list.length) return;
    const ordered = [...list];
    ordered.splice(to,0,ordered.splice(from,1)[0]);
    setter(ordered);
    renderInputOrder();
    if (focus) focus.children[to].firstElementChild.focus();
  }
  function renderOrderList(container, files, previews, setter) {
    const scroll = container.scrollTop;
    container.replaceChildren(...files.map((file,index) => {
      const row = document.createElement('li');
      row.className = 'orderRow';
      const button = document.createElement('button');
      button.className = 'secondary orderItem';
      button.type = 'button';
      const number = document.createElement('span');
      number.textContent = String(index+1);
      button.append(number);
      if (previews?.has(file)) {
        const image = document.createElement('img');
        image.src = previews.get(file);
        image.alt = '';
        image.loading = 'lazy';
        image.draggable = false;
        button.append(image);
      }
      const name = document.createElement('span');
      name.textContent = file.name;
      button.append(name);
      row.append(button);
      if (files.length > 1) {
        button.onkeydown = event => {
          if (button.disabled || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
          event.preventDefault();
          reorder(files,index,index+(event.key === 'ArrowUp' ? -1 : 1),setter,container);
        };
        enableOrderDrag(button,row,container,index,to => reorder(files,index,to,setter));
      }
      return row;
    }));
    container.scrollTop = scroll;
  }
  function enableOrderDrag(button, row, list, from, drop) {
    let pointer, startX, startY, y, timer, frame, target, dragging = false, scrolling = false;
    const clearLine = () => target?.classList.remove('insertBefore','insertAfter');
    function placeLine() {
      const rows = Array.from(list.children);
      const next = rows.find(item => y <= item.getBoundingClientRect().bottom) || rows.at(-1);
      if (next !== target) {
        clearLine();
        target = next;
        if (target !== row) target.classList.add(rows.indexOf(target) < from ? 'insertBefore' : 'insertAfter');
      }
    }
    function step() {
      const bounds = list.getBoundingClientRect();
      if (y < bounds.top+24) list.scrollTop -= 10;
      else if (y > bounds.bottom-24) list.scrollTop += 10;
      placeLine();
      frame = requestAnimationFrame(step);
    }
    const finish = (event, commit) => {
      if (pointer !== event.pointerId) return;
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      if (dragging && commit) {
        y = event.clientY;
        placeLine();
      }
      clearLine();
      row.classList.remove('dragging');
      const to = dragging && commit ? Array.from(list.children).indexOf(target) : -1;
      pointer = undefined;
      target = undefined;
      dragging = scrolling = false;
      if (to >= 0) drop(to);
    };
    button.oncontextmenu = event => event.preventDefault();
    button.onpointerdown = event => {
      if (!event.isPrimary || event.button !== 0 || orderLocked() || button.disabled) return;
      pointer = event.pointerId;
      startX = event.clientX;
      startY = y = event.clientY;
      button.setPointerCapture(pointer);
      timer = setTimeout(() => {
        dragging = true;
        row.classList.add('dragging');
        step();
      }, 325);
    };
    button.onpointermove = event => {
      if (event.pointerId !== pointer) return;
      if (!dragging && Math.hypot(event.clientX-startX,event.clientY-startY) > 12) {
        clearTimeout(timer);
        scrolling = event.pointerType === 'touch';
      }
      if (scrolling) {
        const top = list.scrollTop;
        const dy = y-event.clientY;
        list.scrollTop += dy;
        if (list.scrollTop === top) window.scrollBy(0,dy);
      }
      y = event.clientY;
    };
    button.onpointerup = event => finish(event,true);
    button.onpointercancel = button.onlostpointercapture = event => finish(event,false);
  }
  function renderInputOrder() {
    document.body.classList[inputType === 'combined' ? 'add' : 'remove']('combinedInput');
    renderOrderList(el('remoteTextOrder'),textOrder,null,files => { textOrder = files; });
    renderOrderList(el('remotePhotoOrder'),photoOrder,review.photoPreviews(),files => { photoOrder = files; });
    el('remoteTextsTitle').textContent = 'JSON（' + textOrder.length + '件）';
    el('remotePhotoTitle').textContent = '写真（' + photoOrder.length + '枚）';
    el('remoteTextsNames').textContent = inputType === 'combined' ? '結合JSON' :
      inputType === 'transcript' ? '文字起こしのみのJSON' : '';
    showPairing(photoOrder,textOrder);
    updateSendButton();
  }
  const inputKey = (originals, texts) => JSON.stringify([originals, texts].map(files =>
    files.map(file => [file.name, file.size, file.lastModified])));
  const pendingInputs = key => jobs.some(job =>
    job.root === root && job.inputKey === key && activePhases.includes(job.phase));
  function orderLocked() {
    return busy || receiving || selecting || document.body.classList.contains('reviewMode') ||
      jobs.some(job => job.root === root && activePhases.includes(job.phase));
  }
  function updateSendButton() {
    el('remoteSend').disabled = busy || receiving || selecting || inputType === 'combined' || !photoOrder.length ||
      pendingInputs(inputKey(photoOrder, textOrder));
    el('remoteChooseTexts').disabled = busy || receiving || selecting;
    el('photos').disabled = busy || receiving;
    el('startReview').disabled = busy || receiving || selecting;
    const locked = orderLocked();
    for (const [select,list,mode] of [['remoteSortTexts','remoteTextOrder',textMode],
                                     ['remoteSortPhotos','remotePhotoOrder',photoMode]]) {
      el(select).disabled = locked;
      el(select).value = mode;
      for (const row of el(list).children) row.firstElementChild.disabled = locked || mode !== 'manual';
    }
    const original = reviewJob(visibleJob());
    const retry = el('retryFailed');
    retry.hidden = !original?.outcome?.failed.length;
    retry.disabled = busy || receiving || jobs.some(job => job.reviewRoot === original?.name &&
      activePhases.includes(job.phase));
    el('clear').disabled = busy || receiving;
  }
  function outcome(payload) {
    const failed = (payload.remoteSummary?.failed || []).map(({photoNumber, reason}) => ({photoNumber, reason}));
    return {total:payload.remoteSummary?.total ?? payload.photos.length, success:payload.photos.length, failed};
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
    const status = !result.success ? 'エラー' : result.failed.length ? '一部処理完了' : '処理完了';
    const counts = '送信：' + result.total + '枚 ／ 正常：' + result.success + '枚 ／ エラー：' + result.failed.length + '枚';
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

  async function call(base, route, params, options = {}, scope = context('drive')) {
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
        track(scope,options.body,response);
        if (![429, 500, 502, 503, 504].includes(response.status)) break;
      } catch (error) {
        track(scope,options.body,null);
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
      token = null;
      throw Error('Google Driveの認証期限が切れました。再接続してください。');
    }
    if (!response.ok) {
      const messages = {
        400:'Google Driveが送受信の要求を受け付けませんでした。',
        403:'Google Driveがアクセスを拒否しました。同じGoogleアカウント、専用フォルダの権限、空き容量を確認してください。',
        404:'Google Driveで必要なファイルまたは専用フォルダが見つかりません。',
        429:'Google Driveの利用制限に達しました。少し待って再試行してください。'
      };
      const error = new RemoteError(
        (messages[response.status] || 'Google Driveのサーバーとの通信に失敗しました。') + '（HTTP ' + response.status + '）');
      error.status = response.status;
      throw error;
    }
    return response;
  }
  const json = async (...args) => (await call(...args)).json();
  const media = async (id,scope) => call(api, '/files/' + id, {alt:'media'}, {},scope);
  async function list(parent,scope) {
    const files = [];
    let pageToken;
    do {
      const params = {q:"'" + parent + "' in parents and trashed = false",
        fields:'nextPageToken,files(' + fields + ')', pageSize:1000};
      if (pageToken) params.pageToken = pageToken;
      const page = await json(api, '/files', params, {},scope);
      files.push(...(page.files || []).filter(file => file.ownedByMe && !file.shared));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return files;
  }
  async function checkRoot(id,scope) {
    if (!idPattern.test(id)) throw Error('専用フォルダIDを入力してください。');
    const rootFile = await json(api, '/files/' + id, {fields}, {},scope);
    if (!(rootFile.ownedByMe && !rootFile.shared && rootFile.mimeType === folderType &&
          rootFile.name === 'CourtCut Remote')) throw Error('本人所有の非共有の専用フォルダを指定してください。');
  }
  const object = value => new Blob([JSON.stringify(value)], {type:'application/json'});
  async function create(metadata, blob, scope) {
    let path = api, params = {fields}, options = {method:'POST'};
    if (blob) {
      const boundary = 'courtcut_' + nonce();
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
      return await json(path, '/files', params, options,scope);
    } catch (error) {
      if (error.status !== 409 || !metadata.id) throw error;
      const existing = await json(api, '/files/' + metadata.id, {fields}, {},scope);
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
  }
  async function ensureFolder() {
    if (root) {
      await checkRoot(root);
      showDrive('設定済みの専用フォルダを使用できます。');
      return;
    }
    const folder = await create({name:'CourtCut Remote', mimeType:folderType});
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
    if ([originals, texts].some(files => new Set(files.map(file => file.name.toLowerCase())).size !== files.length)) {
      throw new RemoteError('同名の写真またはJSONが含まれています。名前を区別してから選び直してください。');
    }
    if (!texts.length) {
      await queueFiles(originals, [], inputKey(originals, []), {mode:'ocr'});
      return;
    }
    const result = await pairing(originals,texts);
    if (originals !== photoOrder || texts !== textOrder) {
      throw new RemoteError('確認中にファイルの選択が変わりました。順番を確認し、もう一度処理を依頼してください。');
    }
    const counts = countMessage(originals.length,result.count);
    if (result.count !== originals.length) throw new RemoteError('写真の件数が一致しません。' + counts + '。');
    el('remotePairing').open = true;
    const warning = result.conflicts ? '\n別の位置に同名の写真があります。' :
      result.unverified ? '\nファイル名が一致しない、またはJSONに写真名がない組み合わせがあります。' : '';
    if (!confirm(counts + warning + '\n画面に表示した順番で写真とJSONを対応付けて送信しますか？')) {
      show('送信を取りやめました。写真とJSONの対応を確認してください。');
      return;
    }
    await queueFiles(originals, texts, inputKey(originals, texts));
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
      jobs.unshift(job);
    }
    delete job.uploadError;
    await persist();
    currentRequest = {name:job.name,hidden:false};
    await write('currentRequest',currentRequest);
    try {
      await uploadFiles(job);
    } catch (error) {
      if (job.phase === 'uploading') {
        job.uploadError = true;
        await persist();
      }
      await logJobError(job,'upload',error.message);
      showJob(job,phases.error);
    }
  }
  async function retryFailed() {
    const original = reviewJob(visibleJob());
    const saved = original && await read('result:' + original.name);
    if (!saved) throw new RemoteError('端末に再処理用の写真と文字起こしがありません。');
    const failures = JSON.parse(saved.raw).remoteSummary?.failed || [];
    if (!failures.length) return;
    const positions = failures.map(failure => failure.photoNumber);
    const files = positions.map(number => saved.assets[number-1]?.file);
    if (files.some(file => !file)) throw new RemoteError('端末から失敗した写真を読み出せません。');
    if (original.mode === 'ocr') {
      await queueFiles(files, [], 'retry:' + original.name + ':' + positions.join(','),
        {reviewRoot:original.name, positions,mode:'ocr'});
      return;
    }
    const transcript = new File([JSON.stringify({version:1, photos:failures.map(failure => failure.transcript)})],
      'retry.json', {type:'application/json'});
    await queueFiles(files, [transcript], 'retry:' + original.name + ':' + positions.join(','),
      {reviewRoot:original.name, positions});
  }
  async function uploadFiles(job) {
    show((job.mode === 'ocr' ? '写真を送信中' : '送信中') + ' ／ 転送ファイルを準備しています。');
    const setup=context('control',job);
    await checkRoot(job.root,setup);
    if (!job.ids) {
      const response = await json(api, '/files/generateIds', {count:job.assets.length+4, space:'drive'}, {},setup);
      job.ids = response.ids;
      await persist();
    }
    const [folder, control, ready, result, ...assetIds] = job.ids;
    await create({id:folder, name:job.name, parents:[job.root], mimeType:folderType},undefined,setup);
    const manifest = [];
    for (const [i, asset] of job.assets.entries()) {
      showJob(job,'送信中 ／ ' + (i+1) + ' / ' + job.assets.length + ' ファイル');
      const sha256 = await hex(await asset.file.arrayBuffer());
      await create({id:assetIds[i], name:asset.key, parents:[folder]}, asset.file,
        context(asset.key.startsWith('photo-') ? 'photo' : 'transcript',job,asset.file.size));
      manifest.push({id:assetIds[i], key:asset.key, name:asset.name, size:asset.size, sha256});
    }
    await create({id:control, name:'control.json', mimeType:'application/json', parents:[folder]},
      object({attempt:job.attempt}),setup);
    await create({id:ready, name:'request.json', mimeType:'application/json', parents:[folder]},
      object({version:1, job:job.name, control, result, files:manifest, positions:job.positions, mode:job.mode}),setup);
    job.phase = 'queued';
    job.assets = job.assets.filter(asset => asset.key.startsWith('photo'));
    await persist();
    showJob(job,phases.queued);
  }
  async function control(job, value) {
    const file = job.ids?.[1];
    if (!file) throw Error('アップロードを完了してから操作してください。');
    await call(uploads, '/files/' + file, {uploadType:'media'}, {
      method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify(value)},context('control',job));
  }
  async function retryControl(job) {
    await control(job, {attempt:job.retryAttempt});
    job.attempt = job.retryAttempt;
    delete job.retryAttempt;
    job.phase = 'queued';
    await persist();
    showJob(job,phases.queued);
  }
  function validateRows(cases, combined, allowObject = false) {
    for (const row of cases) {
      if (!row || typeof row !== 'object' || Array.isArray(row) ||
          review.columns.some(col => row[col] != null && typeof row[col] !== 'string')) {
        throw Error('文字起こしの形式が不正です。');
      }
      if (row.crops !== undefined && (!row.crops || typeof row.crops !== 'object' || Array.isArray(row.crops))) {
        throw Error('切り抜き座標の形式が不正です。');
      }
      if (!combined) continue;
      for (const [index, col] of review.columns.entries()) {
        const source = row.crops?.[col];
        if (source === undefined) {
          if (review.requiredCrop(row,index)) throw Error('必要な切り抜き座標がありません。');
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
      validateRows(photo.cases,true);
    }
  }
  async function mergeRetry(job, saved) {
    const key = 'result:' + job.reviewRoot;
    const original = await read(key);
    if (!original) throw new RemoteError('再処理結果の反映に必要な元の依頼が端末にありません。');
    const payload = JSON.parse(original.raw);
    const retried = JSON.parse(saved.raw);
    const photos = new Map(payload.photos.map(photo => [photo.photoNumber, photo]));
    const failures = new Map(payload.remoteSummary.failed.map(failure => [failure.photoNumber, failure]));
    for (const photo of retried.photos) {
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
    const combined = {...original, raw:JSON.stringify(payload)};
    await write(key, combined);
    return combined;
  }
  async function useSaved(job, saved) {
    const previous = await read('lastReview');
    const originalFiles = review.photoFiles();
    const snapshot = review.snapshot();
    const payload = JSON.parse(saved.raw);
    const originals = saved.assets.map(asset => asset.file);
    const indices = saved.manual ? combinedIndices(payload.photos,originals) : undefined;
    let state = snapshot;
    if (previous !== job.name) {
      const hasCases = snapshot.data.some(photo => photo.cases.length);
      if (!previous && hasCases &&
          !saved.manual && !confirm('現在の照合作業から遠隔処理の結果に切り替えますか？')) {
        throw Error('端末に結果を保存しました。現在の照合作業を続けます。');
      }
      if (previous) await write('review:' + previous, snapshot);
      else if (hasCases) {
        await write('review:manual', {...snapshot, originals:originalFiles});
      }
      state = await read('review:' + job.name);
    }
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
      await write('lastReview', job.name);
    } catch (error) {
      review.restore(snapshot);
      review.loadPhotoFiles(originalFiles);
      review.saveState();
      throw error;
    } finally {
      syncPhotos();
      renderInputOrder();
    }
  }

  async function rememberConfirmation(detail) {
    if (!db) return;
    const name = await read('lastReview');
    const job = jobs.find(item => item.name === name && item.mode === 'ocr');
    const saved = job && await read('result:' + name);
    if (!saved) return;
    const photo = JSON.parse(saved.raw).photos.find(item => item.photoNumber === detail.photo+1);
    if (!photo?.trainingToken || !/^[a-f0-9]{64}$/.test(photo.trainingToken) ||
        await review.sourceId(photo) !== detail.source) return;
    const base = photo.cases[detail.row]?.crops?.[detail.field];
    const records = await read('trainingPending') || {};
    const known = await read('trainingKnown') || {};
    const key = [photo.trainingToken,detail.row,detail.field].join(':');
    if (!detail.confirmed || !base || JSON.stringify(base) !== JSON.stringify(detail.crop) || !detail.text.trim()) {
      if (known[key] && base) {
        records[key] = {root:job.root,token:photo.trainingToken,jobName:job.name,
          item:{row:detail.row,field:detail.field,action:'revoke',crop:base,observedAt:detail.observedAt}};
        await write('trainingPending',records);
      }
      return;
    }
    records[key] = {root:job.root, token:photo.trainingToken,jobName:job.name,
      item:{row:detail.row,field:detail.field,text:detail.text,confirmed:true,crop:base,observedAt:detail.observedAt}};
    await write('trainingPending',records);
    known[key]=true;
    await write('trainingKnown',known);
  }

  async function sendConfirmations(children) {
    await confirmations;
    const pending = await read('trainingPending') || {};
    const active = Object.entries(pending).filter(([,record]) => record.root === root);
    if (!active.length) return;
    const token = active[0][1].token;
    const selected = active.filter(([,record]) => record.token === token).slice(0,100);
    const ownerName = selected[0][1].jobName;
    const job = selected.every(([,record]) => record.jobName===ownerName) ? jobs.find(item => item.name===ownerName) : undefined;
    const scope=context('training',job);
    await checkRoot(root,scope);
    const blob = object({version:1,token,fields:selected.map(([,record]) => record.item)});
    const name = 'review-' + await hex(await blob.arrayBuffer()) + '.json';
    if (!children.some(f => f.name === name && f.ownedByMe && !f.shared)) {
      await create({name,parents:[root],mimeType:'application/json'},blob,scope);
    }
    // The drive transfer is durable now. The PC deletes it only after its own durable receipt.
    confirmations = confirmations.catch(() => {}).then(async () => {
      const latest = await read('trainingPending') || {};
      for (const [key,value] of selected) if (JSON.stringify(latest[key]) === JSON.stringify(value)) delete latest[key];
      await write('trainingPending',latest);
    });
    await confirmations;
  }
  async function openCombined(startReview) {
    const originals = photoOrder, texts = textOrder;
    if (!originals.length) throw new RemoteError('「写真を追加」で結合JSONに対応する原本写真を選んでください。');
    const result = await pairing(originals,texts);
    if (originals !== photoOrder || texts !== textOrder) throw new RemoteError('選択が変わりました。写真との対応を確認し直してください。');
    const entries = result.documents.flatMap(({payload}) => payload.photos);
    const stable = [...entries].sort((a,b) => compareNames(basename(a.filename),basename(b.filename)));
    const name = 'manual-' + await hex(new TextEncoder().encode(JSON.stringify(stable)));
    if (originals !== photoOrder || texts !== textOrder) throw new RemoteError('選択が変わりました。写真との対応を確認し直してください。');
    let offset = 0;
    const pending = result.documents.flatMap(({payload}) => {
      const failed = payload.remoteSummary?.failed;
      const positions = Array.isArray(failed) ? failed.map(photo => photo?.photoNumber)
        .filter(n => Number.isInteger(n) && n > 0 && n <= 500).map(n => offset+n) : [];
      offset += payload.photos.length + positions.length;
      return positions;
    });
    const saved = {raw:JSON.stringify({version:1,photos:entries}), result:texts[0].name, manual:true, pending, inputs:texts,
      assets:originals.map(file=>({file,name:file.name}))};
    await useSaved({name},saved);
    startReview();
  }
  async function receive(job, status, files) {
    let saved = await read('result:' + job.name);
    if (!saved || saved.sha256 !== status.sha256) {
      showJob(job,'結果を受信中');
      const result = files.find(file => file.name === status.result);
      if (!result) throw Error('結合JSONを取得できません。再試行してください。');
      const bytes = await (await media(result.id,context('result',job))).arrayBuffer();
      if (await hex(bytes) !== status.sha256) throw Error('結合JSONの整合性を確認できません。');
      const raw = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        throw new RemoteError('受信した結合JSONの形式が不正です。');
      }
      validate(payload, job.assets, job.positions);
      saved = {raw, result:status.result, sha256:status.sha256, assets:job.assets};
      await write('result:' + job.name, saved);
    }
    if (!job.received) {
      for (const {photoNumber,reason} of outcome(JSON.parse(saved.raw)).failed) {
        recordJobError(job,'photo:'+photoNumber,reason);
      }
      const reviewTarget = reviewJob(job);
      const combined = job.reviewRoot ? await mergeRetry(job, saved) : saved;
      reviewTarget.outcome = outcome(JSON.parse(combined.raw));
      try {
        if (reviewTarget.outcome.success && !job.deferReview && job === visibleJob()) {
          await useSaved(reviewTarget, combined);
        }
      } catch (error) {
        job.deferReview = true;
        await persist();
        throw error;
      }
      job.received = true;
      await persist();
    }
    try {
      await control(job, {attempt:job.attempt, ack:status.sha256});
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    showOutcome(job);
  }
  async function poll() {
    if (!token || !root || document.hidden || document.body.classList.contains('reviewMode') ||
        polling || busy) return;
    polling = true;
    const job = currentJob();
    try {
      const connectionScope=context('heartbeat');
      const children = await list(root,connectionScope);
      const heartbeat = children.find(file => file.name === 'heartbeat.json');
      const connection = heartbeat ? await (await media(heartbeat.id,connectionScope)).json() : {};
      const stamp = connection.time || 0;
      const offlineAfter = Math.max(75, Math.min(300, Number(connection.interval) || 10) * 3);
      el('remotePC').textContent = Date.now()/1000 - stamp < offlineAfter ? 'PC接続中' : 'PCオフライン';
      el('remoteLastConnection').textContent = stamp ? '最終接続 ' + new Date(stamp*1000).toLocaleString('ja-JP') : '';
      const pending = jobs.filter(item => item !== job && item.root === root &&
        (activePhases.includes(item.phase) || (item.phase === 'complete' &&
          children.some(file => file.id === item.ids?.[0]))));
      for (const item of [job,...pending]) {
        if (busy || document.body.classList.contains('reviewMode')) break;
        if (item?.root === root && item.phase !== 'uploading') await pollJob(item,children);
      }
      if (connection.training === true && Date.now()/1000 - stamp < offlineAfter) {
        await sendConfirmations(children);
      }
    } finally {
      polling = false;
      updateSendButton();
    }
  }
  async function pollJob(job, children) {
    try {
      if (job.retryAttempt) { await retryControl(job); return; }
      const folder = children.find(file => file.id === job.ids[0]);
      if (!folder && job.received) { showOutcome(job); return; }
      if (!folder) return;
      const scope=context('progress',job);
      const files = await list(folder.id,scope);
      const file = files.find(entry => entry.name === 'status.json');
      if (!file) {
        if (job.received) showOutcome(job);
        else if (job.phase === 'queued') showJob(job,phases.queued);
        return;
      }
      const status = await (await media(file.id,scope)).json();
      if (status.attempt !== job.attempt || busy) return;
      job.phase = status.phase;
      await persist();
      if (busy) return;
      if (status.phase === 'complete') {
        receiving = true;
        updateSendButton();
        try {
          await receive(job, status, files);
        } finally {
          receiving = false;
        }
      } else if (status.phase === 'error') {
        if (status.error) await logJobError(job,'pc',status.error);
        showFailure(job);
      } else showJob(job,(phases[status.phase] || phases.queued) +
        (['detecting','transcribing'].includes(status.phase) && status.total ? '（' + status.done + '／' + status.total + '枚）' : ''));
    } catch (error) {
      await logJobError(job,'receive',error.message);
      if (job.received) showOutcome(job);
      else showJob(job,phases.error);
    }
  }
  function errorText(error, showMessage = show) {
    let message = '処理を続けられませんでした。写真とJSONの選択、通信状態を確認して再試行してください。';
    if (error instanceof RemoteError || /^[\u3000-\u9fff]/u.test(error?.message || '')) message = error.message;
    if (error?.name === 'QuotaExceededError') message = '端末の保存容量が不足しています。空き容量を確保して再試行してください。';
    if (error?.name === 'NotReadableError') message = '選択したファイルを読み取れません。選び直して再試行してください。';
    showMessage('エラー ／ ' + message);
  }
  const run = (action, onError = errorText) => async () => {
    if (busy || receiving) return;
    busy = true;
    updateSendButton();
    try { await action(); } catch (error) { onError(error); }
    finally { busy = false; updateSendButton(); }
  };
  async function selectInputs(files) {
    if (!files.length || selecting || busy || receiving) return;
    selecting = true;
    updateSendButton();
    try {
      const documents = await Promise.all(files.map(readInput));
      const type = documents[0].type;
      if (documents.some(doc => doc.type !== type)) {
        throw new RemoteError('文字起こしのみのJSONと結合JSONが混在しています。同じ種類のファイルを選び直してください。');
      }
      if (documents.reduce((sum,doc) => sum+doc.payload.photos.length,0) > 500) {
        throw new RemoteError('一度に読み込める写真情報は500件までです。');
      }
      inputType = type;
      textOrder = sorted(files,textMode);
      renderInputOrder();
    } catch (error) {
      const message = '読み込みを中止しました。' + error.message;
      el('remoteTextsNames').textContent = (inputType ? el('remoteTextsNames').textContent.split(' ／ ')[0] + ' ／ ' : '') + message;
    } finally {
      selecting = false;
      updateSendButton();
    }
  }
  function setupOrder(title,list,select,key,apply) {
    el(title).onclick = () => {
      const opening = el(list).hidden;
      el(list).hidden = !opening;
      el(title).setAttribute('aria-expanded',String(opening));
    };
    el(select).onchange = event => {
      const value = event.target.value;
      if (orderLocked() || !sortModes.includes(value)) {
        updateSendButton();
        return;
      }
      apply(value);
      try { localStorage.setItem('court-review-order-' + key,value); } catch { /* Keep the session preference. */ }
      renderInputOrder();
    };
  }
  async function start() {
    db = await database();
    const trafficError = () => { el('trafficError').hidden=false; };
    el('openSettings').addEventListener('click', () => renderTraffic().catch(trafficError));
    el('trafficJob').addEventListener('change', () => renderTraffic().catch(trafficError));
    document.addEventListener('courtcut-sheet-traffic',({detail}) => {
      if (traffic) recordSheet(detail).catch(trafficError);
    });
    document.addEventListener('courtcut-review-field',({detail}) => {
      confirmations=confirmations.catch(() => {}).then(() => rememberConfirmation(detail));
    });
    jobs = await read('jobs') || [];
    const config = await read('config') || {};
    root = config.root || '';
    el('remoteFolder').value = root;
    el('remoteClient').value = config.client || '';
    const lastReview = await read('lastReview');
    const previous = await read('currentRequest');
    const migrated = jobs.find(job => job.root === root &&
      (activePhases.includes(job.phase) || (lastReview && (job.reviewRoot || job.name) === lastReview)));
    currentRequest = previous || (migrated && {name:migrated.name,hidden:false}) || null;
    const showDriveError = error => errorText(error, showDrive);
    el('remoteConnect').onclick = run(connect, showDriveError);
    el('remoteCreate').onclick = run(ensureFolder, showDriveError);
    el('remoteSend').onclick = run(submit);
    el('retryFailed').onclick = run(retryFailed);
    const startReview = el('startReview').onclick;
    const startCombined = run(() => openCombined(startReview), error => errorText(error, text => {
      el('remotePairStatus').textContent = text;
    }));
    el('startReview').onclick = () => {
      if (busy || receiving || selecting) return;
      if (inputType === 'combined') return startCombined();
      startReview();
      updateSendButton();
    };
    el('exitReview').addEventListener('click', updateSendButton);
    el('photos').addEventListener('change', () => { syncPhotos(); renderInputOrder(); });
    el('remoteChooseTexts').onclick = () => el('remoteTexts').click();
    el('remoteTexts').addEventListener('change', () => {
      const files = Array.from(el('remoteTexts').files || []);
      el('remoteTexts').value = '';
      return selectInputs(files);
    });
    setupOrder('remoteTextsTitle','remoteTextOrder','remoteSortTexts','json',mode => {
      textMode = mode;
      textOrder = sorted(textOrder,mode);
    });
    setupOrder('remotePhotoTitle','remotePhotoOrder','remoteSortPhotos','photos',mode => {
      photoMode = mode;
      photoOrder = sorted(photoOrder,mode);
    });
    const check = () => poll().catch(error => errorText(error,showDrive));
    setInterval(check, 10000);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('pageshow', check);
    const saved = lastReview && await read('result:' + lastReview);
    document.addEventListener('courtcut-review-cleared', () => {
      if (currentRequest) currentRequest = {...currentRequest,hidden:true};
      show('');
      updateSendButton();
      Promise.all([write('lastReview',null),write('currentRequest',currentRequest)])
        .catch(error => console.error('照合画面の状態を保存できませんでした。',error));
    });
    if (saved && !review.photoFiles().length) {
      await useSaved({name:lastReview}, saved);
      if (saved.manual && saved.inputs?.length && !textOrder.length) {
        inputType = 'combined';
        textOrder = sorted(saved.inputs,textMode);
      }
    }
    const job = visibleJob();
    if (job?.received) showOutcome(job);
    else if (job?.phase === 'error') showFailure(job);
    else if (job) showJob(job,job.uploadError ? phases.error : phases[job.phase] || phases.queued);
    else if (currentRequest?.hidden) show('');
    syncPhotos();
    renderInputOrder();
  }
  start().catch(errorText);
})(window.courtCutReview);
