// Zero-I/O model reference migration matching the official Claude adapter.
const LEGACY_PREFIX='claude-model-v1.';

function sameRef(a,b){
  return a?.id===b?.id&&(a?.serviceTier??undefined)===(b?.serviceTier??undefined);
}
function findInCatalog(catalog,ref){
  for(const entry of catalog?.models??[]){
    if(sameRef(entry?.ref,ref))return entry.ref;
    if(sameRef(entry?.fastModel,ref))return entry.fastModel;
  }
  return undefined;
}
function compareFable(left,right){
  const length=Math.max(left.version.length,right.version.length);
  for(let i=0;i<length;i++){
    const a=left.version[i]??0n,b=right.version[i]??0n;
    if(a!==b)return a<b?-1:1;
  }
  const leftDate=left.date??Number.POSITIVE_INFINITY,rightDate=right.date??Number.POSITIVE_INFINITY;
  if(leftDate!==rightDate)return leftDate<rightDate?-1:1;
  return 0;
}

export function normalizeStoredModelRef(ref,catalog){
  if(!ref||typeof ref.id!=='string'||!Array.isArray(catalog?.models))return undefined;
  const direct=findInCatalog(catalog,ref);
  if(direct)return direct;
  if(ref.serviceTier)return undefined;
  let id=ref.id;
  if(id.startsWith(LEGACY_PREFIX)){
    const encoded=id.slice(LEGACY_PREFIX.length);
    const decoded=Buffer.from(encoded,'base64url').toString('utf8');
    if(Buffer.from(decoded).toString('base64url')!==encoded)return undefined;
    id=decoded;
    const matched=findInCatalog(catalog,{id});
    if(matched)return matched;
  }
  const alias=/^(?:claude-)?fable(?: *(\[1m\]))?$/iu.exec(id);
  if(!alias)return undefined;
  let best,tied=false;
  for(const entry of catalog.models){
    const candidateRef=entry?.ref;
    if(!candidateRef||candidateRef.serviceTier||typeof candidateRef.id!=='string')continue;
    const fable=/^claude-fable-(\d+(?:-\d+)*?)(?:-(\d{8}))?(?: *(\[1m\]))?$/iu.exec(candidateRef.id);
    const versionText=fable?.[1];
    if(!fable||!versionText||Boolean(fable[3])!==Boolean(alias[1]))continue;
    const candidate={ref:candidateRef,version:versionText.split('-').map(part=>BigInt(part)),date:fable[2]===undefined?undefined:Number(fable[2])};
    if(!best){best=candidate;continue;}
    const order=compareFable(candidate,best);
    if(order>0){best=candidate;tied=false;}
    else if(order===0){tied=true;}
  }
  return tied?undefined:best?.ref;
}
