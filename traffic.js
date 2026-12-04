/* Counts application HTTP bodies. No URLs, headers, tokens, or body text are stored. */
(() => {
  const encoder = new TextEncoder();
  const labels = {
    photo:'原本写真', transcript:'文字起こしJSON', drive:'Drive接続・フォルダ確認',
    heartbeat:'PC接続状況の定期取得', progress:'処理進捗の定期取得', control:'依頼・受信確認',
    result:'結合JSON', training:'目視確認済みデータ', sheet:'スプレッドシート'
  };
  const bytes = body => typeof body === 'string' ? encoder.encode(body).byteLength : body?.size || 0;
  const empty = () => ({up:0, down:0, uncertainUp:0, uncertain:0, files:0});
  const numeric = new Intl.NumberFormat('ja');
  const format = n => n >= 1000000 ? `${(n/1000000).toFixed(2)} MB` : n >= 1000 ?
    `${(n/1000).toFixed(2)} kB` : `${numeric.format(n)} B`;

  async function measure(context, body, response, save) {
    const attempted=bytes(body);
    const entry=empty();
    if (response?.ok) {
      entry.up=attempted;
      entry.files=context.fileBytes || 0;
    } else {
      entry.uncertainUp=attempted;
      entry.uncertain=1;
    }
    if (response) {
      try { entry.down=(await response.clone().arrayBuffer()).byteLength; }
      catch { if (response.ok) entry.uncertain=1; }
    }
    await save(context,entry);
  }

  function accumulate(state, {category, job}, delta) {
    const id=job?.name || 'common';
    const entry=state[id] ||= {created:job?.created || 0, count:job?.count || 0,
      retry:Boolean(job?.retry), parts:{}};
    const part=entry.parts[category] ||= empty();
    for (const key of Object.keys(delta)) part[key]+=delta[key];
    return state;
  }

  function details(entry) {
    const totals=empty();
    const items=[];
    for (const [key,label] of Object.entries(labels)) {
      const part=entry?.parts[key];
      if (!part) continue;
      const extra=part.files ? `（ファイル本体 ${format(part.files)}）` : '';
      items.push([label, `送信 ${format(part.up)}${extra} ／ 受信 ${format(part.down)}`]);
      for (const name of Object.keys(totals)) totals[name]+=part[name];
    }
    return {items,totals};
  }

  window.courtCutTraffic=Object.freeze({measure,accumulate,details,format});
})();
