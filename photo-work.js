(function(root){
  'use strict';
  const docket=value=>String(value??'').normalize('NFKC').replace(/\s+/gu,'');

  function plan(previous,next,rows,boxes,moved,position,columns){
    const result=[];
    for(const [i,row] of rows.entries()){
      const before=previous[i];
      const touched=columns.some((c,j)=>row.status[j]||row.values[j]!==String(before?.[c]??'')||
        row.frameChecks?.[j]?.length||row.manualCrops?.[j]||moved[`${position}:${i}:${j}`]?.some(v=>v!==0));
      if(!touched)continue;
      const key=docket(before?.E);
      const matches=next.map((item,index)=>({key:docket(item.E),index})).filter(item=>item.key===key);
      if(!key||matches.length!==1||previous.filter(item=>docket(item.E)===key).length!==1)return null;
      result.push([i,matches[0].index]);
    }
    return result;
  }

  function discardEntries(pending,transfers,known,names){
    const keys=new Set();
    for(const [key,record] of Object.entries(pending)){
      if(names.has(record.jobName)){keys.add(key);delete pending[key];}
    }
    for(const [key,batch] of Object.entries(transfers)){
      // Batches are scoped to one capture token. Never discard a mixed legacy batch.
      if(batch.entries.length && batch.entries.every(([,record])=>names.has(record.jobName))){
        batch.entries.forEach(([id])=>keys.add(id));
        delete transfers[key];
      }
    }
    for(const key of keys)delete known[key];
    return {pending,transfers,known};
  }

  const api={plan,discardEntries};
  if(typeof module==='object' && module.exports)module.exports=api;
  else root.DocStudioPhotoWork=api;
})(globalThis);
