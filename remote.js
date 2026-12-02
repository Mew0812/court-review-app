/* Google Drive automation for the preparation screen. Tokens stay in memory. */
(() => {
  const el = id => document.getElementById(id);
  const folderType = 'application/vnd.google-apps.folder';
  const api = 'https://www.googleapis.com/drive/v3';
  const uploads = 'https://www.googleapis.com/upload/drive/v3';
  const fields = 'id,name,parents,mimeType,ownedByMe,shared,size';
  const scope = 'https://www.googleapis.com/auth/drive.file';
  const idPattern = /^[\w-]{10,160}$/;
  const phases = {
    queued:'処理待ち', matching:'写真とJSONを対応付け中', detecting:'切り抜き範囲を検出中',
    combining:'結合JSONを作成中', complete:'処理完了', error:'エラー', cancelled:'キャンセル済み'
  };
  let token, expires = 0, busy = false, db, root = '', uploading = null;
  let jobs = [];
  let gis;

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
  const selected = () => jobs.find(job => job.name === el('remoteJobs').value);
  const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
  const hex = async buffer => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)),
    n => n.toString(16).padStart(2, '0')).join('');
  const show = text => { el('remoteState').textContent = text; };

  async function call(base, route, params, options = {}) {
    if (!token || Date.now() >= expires) throw Error('Google Driveに再接続してください。');
    const url = new URL(base + route);
    url.search = new URLSearchParams(params || {});
    let response;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        response = await fetch(url, { ...options, signal: AbortSignal.timeout(45000),
          headers: {Authorization: 'Bearer ' + token, ...options.headers} });
        if (![429, 500, 502, 503, 504].includes(response.status)) break;
      } catch (error) {
        if (attempt === 2) throw Error('通信を再開してから再試行してください。');
      }
      await new Promise(resolve => setTimeout(resolve, 700 * 2 ** attempt));
    }
    if (!response) throw Error('Google Driveの応答がありません。');
    if (response.status === 401) {
      token = null;
      throw Error('Google Driveの認証期限が切れました。再接続してください。');
    }
    if (!response.ok) {
      const error = Error('Google Driveとの通信に失敗しました（' + response.status + '）。');
      error.status = response.status;
      throw error;
    }
    return response;
  }
  const json = async (...args) => (await call(...args)).json();
  const media = async id => call(api, '/files/' + id, {alt:'media'});
  async function list(parent) {
    const files = [];
    let pageToken;
    do {
      const params = {q:"'" + parent + "' in parents and trashed = false",
        fields:'nextPageToken,files(' + fields + ')', pageSize:1000};
      if (pageToken) params.pageToken = pageToken;
      const page = await json(api, '/files', params);
      files.push(...page.files.filter(file => file.ownedByMe && !file.shared));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return files;
  }
  async function checkRoot(id) {
    if (!idPattern.test(id)) throw Error('専用フォルダIDを入力してください。');
    const rootFile = await json(api, '/files/' + id, {fields});
    if (!(rootFile.ownedByMe && !rootFile.shared && rootFile.mimeType === folderType &&
          rootFile.name === 'CourtCut Remote')) throw Error('本人所有の非共有の専用フォルダを指定してください。');
  }
  const object = value => new Blob([JSON.stringify(value)], {type:'application/json'});
  async function create(metadata, blob) {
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
      return await json(path, '/files', params, options);
    } catch (error) {
      if (error.status !== 409 || !metadata.id) throw error;
      const existing = await json(api, '/files/' + metadata.id, {fields});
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
    show(root ? 'Google Driveに接続しました。' : '専用フォルダを作成してください。');
  }
  async function ensureFolder() {
    if (root) {
      await checkRoot(root);
      return;
    }
    const folder = await create({name:'CourtCut Remote', mimeType:folderType});
    root = folder.id;
    el('remoteFolder').value = root;
    await write('config', {client:el('remoteClient').value.trim(), root});
    show('専用フォルダを作成しました。表示されたIDをWindows側に設定してください。');
  }
  function render(pick) {
    const menu = el('remoteJobs');
    const choice = pick || menu.value;
    menu.replaceChildren(...jobs.map(job => new Option(new Date(job.created).toLocaleString('ja-JP') +
      '　' + (phases[job.phase] || (job.phase === 'uploading' ? 'アップロード中' : job.phase)), job.name)));
    if (jobs.some(job => job.name === choice)) menu.value = choice;
  }
  async function submit() {
    await checkRoot(root);
    const originals = photos.map(photo => photo.file);
    const texts = [...el('remoteTexts').files];
    if (!originals.length || originals.some(file => !file) || !texts.length) {
      throw Error('原本写真と遠隔処理用の文字起こしJSONを選択してください。');
    }
    const files = [...originals, ...texts];
    if (originals.length > 500 || files.length > 550 ||
        files.some(file => !file.size || file.size > 50_000_000) ||
        files.reduce((sum, file) => sum + file.size, 0) > 512_000_000) throw Error('ファイル数または容量が上限を超えています。');
    const job = {name:'job-' + nonce(), root, created:Date.now(), phase:'uploading', attempt:'initial',
      assets:files.map((file, i) => ({file, name:file.name, size:file.size,
        key:i < originals.length ? 'photo-' + i : 'text-' + (i - originals.length)}))};
    jobs.unshift(job);
    await persist();
    render(job.name);
    await upload(job);
  }
  async function upload(job) {
    uploading = job;
    job.pauseUpload = false;
    try {
      await uploadFiles(job);
    } finally {
      uploading = null;
    }
  }
  async function uploadFiles(job) {
    await checkRoot(job.root);
    if (!job.ids) {
      const response = await json(api, '/files/generateIds', {count:job.assets.length+4, space:'drive'});
      job.ids = response.ids;
      await persist();
    }
    const [folder, control, ready, result, ...assetIds] = job.ids;
    await create({id:folder, name:job.name, parents:[job.root], mimeType:folderType});
    const manifest = [];
    for (const [i, asset] of job.assets.entries()) {
      if (job.pauseUpload) { show('アップロードを中止しました。再試行で再開できます。'); return; }
      show('アップロード中 ' + (i+1) + ' / ' + job.assets.length);
      const sha256 = await hex(await asset.file.arrayBuffer());
      await create({id:assetIds[i], name:asset.key, parents:[folder]}, asset.file);
      manifest.push({id:assetIds[i], key:asset.key, name:asset.name, size:asset.size, sha256});
    }
    await create({id:control, name:'control.json', mimeType:'application/json', parents:[folder]},
      object({attempt:job.attempt}));
    if (job.pauseUpload) { show('アップロードを中止しました。再試行で再開できます。'); return; }
    await create({id:ready, name:'request.json', mimeType:'application/json', parents:[folder]},
      object({version:1, job:job.name, control, result, files:manifest}));
    job.phase = 'queued';
    job.assets = job.assets.filter(asset => asset.key.startsWith('photo'));
    await persist();
    render(job.name);
    show('処理待ち');
  }
  async function control(job, value) {
    const file = job.ids?.[1];
    if (!file) throw Error('アップロードを完了してから操作してください。');
    await call(uploads, '/files/' + file, {uploadType:'media'}, {
      method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify(value)});
  }
  async function retry() {
    const job = selected();
    if (!job) return;
    if (job.phase === 'uploading') { await upload(job); return; }
    if (job.phase === 'complete') { await poll(true); return; }
    if (!job.retryAttempt && !['error','cancelled'].includes(job.phase)) return;
    if (!job.retryAttempt) {
      job.retryAttempt = nonce();
      await persist();
    }
    await retryControl(job);
  }
  async function retryControl(job) {
    await control(job, {attempt:job.retryAttempt});
    job.attempt = job.retryAttempt;
    delete job.retryAttempt;
    job.phase = 'queued';
    await persist();
    render(job.name);
    show('処理待ち');
  }
  async function cancel() {
    const job = selected();
    if (!job || !['queued','matching','detecting','combining'].includes(job.phase)) return;
    await control(job, {attempt:job.attempt, cancel:true});
    show('キャンセルを依頼しました。');
  }
  function validate(payload, assets) {
    const filenames = new Set(assets.map(asset => asset.name));
    const names = new Set();
    if (payload.version !== 1 || !Array.isArray(payload.photos) || payload.photos.length !== filenames.size) {
      throw Error('結合JSONと原本写真の件数が一致しません。');
    }
    for (const [i, photo] of payload.photos.entries()) {
      if (!filenames.has(photo.filename) || names.has(photo.filename) || photo.photoNumber !== i+1 ||
          !Array.isArray(photo.cases)) throw Error('結合JSONの写真の対応が正しくありません。');
      names.add(photo.filename);
      for (const row of photo.cases) {
        if (!row || cols.some(col => row[col] != null && typeof row[col] !== 'string')) throw Error('文字起こしの形式が不正です。');
        const item = newCase(cols.map(col => row[col] ?? ''));
        for (const [index, col] of cols.entries()) {
          if (row.crops?.[col] === undefined) {
            if (String(row[col] ?? '').trim() && !skipType(item, index)) throw Error('必要な切り抜き座標がありません。');
            continue;
          }
          const box = row.crops[col];
          if (!Array.isArray(box) || box.length !== 4 || box.some(n => !Number.isFinite(n) || n < 0 || n > 1) ||
              !box[2] || !box[3] || box[0]+box[2] > 1 || box[1]+box[3] > 1) throw Error('切り抜き座標が不正です。');
        }
      }
    }
  }
  async function useSaved(job, saved) {
    const previous = await read('lastReview');
    const originalFiles = photos.map(photo => photo.file);
    const snapshot = {data, crops, sources, moved};
    if (previous !== job.name) {
      if (!previous && data.some(photo => photo.cases.length) &&
          !confirm('現在の照合作業から遠隔処理の結果に切り替えますか？')) {
        throw Error('端末に結果を保存しました。「端末内の結果を開く」で切り替えられます。');
      }
      if (previous) await write('review:' + previous, snapshot);
      else if (data.some(photo => photo.cases.length)) {
        await write('review:manual', {...snapshot, originals:originalFiles});
      }
      const prior = await read('review:' + job.name);
      ({data, crops, sources, moved} = prior || {data:[], crops:[], sources:{}, moved:{}});
    }
    try {
      loadPhotoFiles(saved.assets.map(asset => asset.file));
      if (!await loadReviewJSON(new File([saved.raw], saved.result, {type:'application/json'}))) {
        throw Error('照合アプリに結果を読み込めませんでした。');
      }
      await write('lastReview', job.name);
    } catch (error) {
      ({data, crops, sources, moved} = snapshot);
      loadPhotoFiles(originalFiles);
      save(); saveCrops(); saveMoves(); saveSources();
      throw error;
    }
  }
  async function receive(job, status, files) {
    let saved = await read('result:' + job.name);
    if (!saved || saved.sha256 !== status.sha256) {
      show('受信中');
      const result = files.find(file => file.name === status.result);
      if (!result) throw Error('結合JSONを取得できません。再試行してください。');
      const bytes = await (await media(result.id)).arrayBuffer();
      if (await hex(bytes) !== status.sha256) throw Error('結合JSONの整合性を確認できません。');
      const raw = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
      validate(JSON.parse(raw), job.assets);
      saved = {raw, result:status.result, sha256:status.sha256, assets:job.assets};
      await write('result:' + job.name, saved);
    }
    if (!job.received) {
      if (job.deferReview) return;
      try {
        await useSaved(job, saved);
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
    show('処理完了。確認を開始できます。');
  }
  async function poll(force = false) {
    if (!token || !root || document.hidden || document.body.classList.contains('reviewMode') || (busy && !force)) return;
    if (!force) busy = true;
    try {
      const children = await list(root);
      const heartbeat = children.find(file => file.name === 'heartbeat.json');
      const connection = heartbeat ? await (await media(heartbeat.id)).json() : {};
      const stamp = connection.time || 0;
      const offlineAfter = Math.max(75, Math.min(300, Number(connection.interval) || 10) * 3);
      el('remotePC').textContent = (Date.now()/1000 - stamp < offlineAfter ? 'PC接続中' : 'PCオフライン') +
        (stamp ? ' ／ 最終接続 ' + new Date(stamp*1000).toLocaleString('ja-JP') : '');
      const job = selected();
      if (!job || job.root !== root || job.phase === 'uploading') return;
      if (job.retryAttempt) { await retryControl(job); return; }
      const folder = children.find(file => file.id === job.ids[0]);
      if (!folder && job.received) { show('処理完了。Google Driveの一時ファイルを削除済みです。'); return; }
      if (!folder) return;
      const files = await list(folder.id);
      const file = files.find(entry => entry.name === 'status.json');
      if (!file) { if (job.received) show('処理完了。一時ファイルの削除中です。'); return; }
      const status = await (await media(file.id)).json();
      if (status.attempt !== job.attempt) return;
      job.phase = status.phase;
      await persist();
      render(job.name);
      show((phases[status.phase] || '処理待ち') +
        (status.phase === 'detecting' && status.total ? ' ／ ' + status.total + '枚中' + status.done + '枚完了' : '') +
        (status.error ? ' ／ ' + status.error : ''));
      if (status.phase === 'complete') await receive(job, status, files);
    } finally {
      if (!force) busy = false;
    }
  }
  const errorText = error => show('エラー ／ ' + (error instanceof Error ? error.message : 'もう一度お試しください。'));
  const run = action => async () => {
    if (busy) return;
    busy = true;
    try { await action(); } catch (error) { errorText(error); }
    finally { busy = false; }
  };
  async function start() {
    db = await database();
    jobs = await read('jobs') || [];
    const config = await read('config') || {};
    root = config.root || '';
    el('remoteFolder').value = root;
    el('remoteClient').value = config.client || '';
    render();
    el('remoteConnect').onclick = run(connect);
    el('remoteCreate').onclick = run(ensureFolder);
    el('remoteSend').onclick = run(submit);
    el('remoteRetry').onclick = run(retry);
    el('remoteCancel').onclick = () => {
      if (uploading) {
        uploading.pauseUpload = true;
        show('アップロードを中止しています。');
      } else run(cancel)();
    };
    el('remoteJobs').onchange = () => poll().catch(errorText);
    el('remoteRestore').onclick = run(async () => {
      const job = selected();
      const saved = job && await read('result:' + job.name);
      if (!saved) throw Error('端末内に保存された結果がありません。');
      await useSaved(job, saved);
      job.deferReview = false;
      job.received = true;
      await persist();
    });
    el('remoteRestoreManual').onclick = run(async () => {
      const manual = await read('review:manual');
      if (!manual) throw Error('切り替え前の手動作業がありません。');
      const previous = await read('lastReview');
      if (previous) await write('review:' + previous, {data, crops, sources, moved});
      ({data, crops, sources, moved} = manual);
      loadPhotoFiles(manual.originals.filter(Boolean));
      save(); saveCrops(); saveMoves(); saveSources();
      await write('lastReview', null);
      show('切り替え前の手動作業を開きました。');
    });
    const check = () => poll().catch(errorText);
    setInterval(check, 10000);
    const lastReview = await read('lastReview');
    const saved = lastReview && await read('result:' + lastReview);
    document.addEventListener('courtcut-review-cleared', () => write('lastReview', null).catch(errorText));
    if (saved && !photos.length) {
      await useSaved({name:lastReview}, saved);
    }
  }
  start().catch(errorText);
})();
