// Node backend for the Claude VPS Sessions extension.
// Host kills a backend whose invoke exceeds 10 s and caps each reply at 2 MiB,
// while one SSH round trip to the VPS can take longer. Long bridge calls use
// the non-blocking start/poll job model, while local status & SWR cache reads
// run directly in-process (< 1 ms, zero child process spawn, near-zero CPU).
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

const API_VERSION=1;
// The bridge validates every request itself; this list only bounds what the UI may ask for.
const METHODS=new Set(['info','sessions.list','sessions.archive','sessions.restore','sessions.delete',
  'bridge.status','bridge.probe','bridge.route.select','storage.plan','storage.clean','relays.list','claude.status','claude.update']);
// Writes run one at a time and are never killed by a timeout.
const MUTATING=new Set(['sessions.archive','sessions.restore','sessions.delete','storage.clean','claude.update']);
const CACHEABLE=new Set(['info','sessions.list','claude.status','storage.plan','relays.list']);
const MAX_REQUEST_BYTES=1024*1024;      // admin.mjs reads at most 1 MiB
const MAX_OUTPUT_BYTES=64*1024*1024;
const CHUNK_CHARS=256*1024;             // stays under the 2 MiB IPC cap even when escaped
const READ_TIMEOUT_MS=5*60*1000;        // reads only; writes are never killed
const JOB_TTL_MS=10*60*1000;
const MAX_JOBS=16;
const MAX_CACHE_ENTRIES=12;
const LINK_FRESH_MS=90*1000;
const PROBE_FRESH_MS=5*60*1000;

function fail(code,message){return Object.assign(new Error(message),{code});}

function deriveDataRoot(extensionDir){
  if(process.env.CODEXHOST_DATA_DIR)return process.env.CODEXHOST_DATA_DIR;
  let dir=path.resolve(extensionDir);
  for(let i=0;i<6;i++){
    const parent=path.dirname(dir);
    const name=path.basename(dir);
    if(name==='host-extensions'||name==='desktop-extensions')return parent;
    if(parent===dir)break;
    dir=parent;
  }
  return path.resolve(extensionDir,'..','..');
}

function childEnv(){
  const env={...process.env,NODE_OPTIONS:undefined};
  if(process.platform==='win32'){
    // CodexHost's ExtensionBackendProcess uses a minimal env allow-list that omits
    // ProgramData/COMSPEC, which Windows OpenSSH (ssh.exe) requires to initialize.
    const sysRoot=env.SystemRoot||env.WINDIR||'C:\\Windows';
    const drive=env.SystemDrive||(path.win32.parse(sysRoot).root.replace(/\\$/,'')||'C:');
    env.SystemRoot??=sysRoot;
    env.WINDIR??=sysRoot;
    env.SystemDrive??=drive;
    env.ProgramData??=drive+'\\ProgramData';
    env.COMSPEC??=path.win32.join(sysRoot,'system32','cmd.exe');
  }
  return env;
}

function isPidAlive(pid){
  if(!Number.isSafeInteger(pid)||pid<1)return false;
  try{process.kill(pid,0);return true;}catch(error){return error.code==='EPERM';}
}

function validStamp(value){
  return typeof value?.transaction==='string'&&/^[0-9A-Za-z._-]{1,80}$/.test(value.transaction)?value.transaction:null;
}

function cacheKey(directory,method,params){
  const keys=Object.keys(params||{}).sort();
  return directory+'\0'+method+'\0'+JSON.stringify(keys.map(k=>[k,params[k]]));
}

export async function activate(ctx){
  const jobs=new Map();
  const fileCache=new Map();
  const responseCache=new Map();
  let mutation=null;
  let lastProbe=null;
  let lastDirectory=null;
  const dataRoot=deriveDataRoot(ctx.extensionDir);

  async function readJsonCached(file){
    try{
      const st=await fsp.lstat(file);
      if(!st.isFile()||st.nlink!==1||st.size>65536){fileCache.delete(file);return null;}
      const sig=st.mtimeMs+':'+st.size;
      const hit=fileCache.get(file);
      if(hit&&hit.sig===sig)return hit.value;
      const value=JSON.parse(await fsp.readFile(file,'utf8'));
      fileCache.set(file,{sig,value});
      return value;
    }catch{
      fileCache.delete(file);
      return null;
    }
  }

  async function locate(){
    const settings=await ctx.readSettings().catch(()=>({}));
    const configured=typeof settings?.pluginDir==='string'?settings.pluginDir.trim():'';
    const directory=configured||path.join(dataRoot,'plugins','claude-vps');
    if(lastDirectory&&lastDirectory!==directory){responseCache.clear();lastProbe=null;}
    lastDirectory=directory;
    const file=path.join(directory,'admin.mjs');
    return {directory,file,configured:Boolean(configured),exists:fs.statSync(file,{throwIfNoEntry:false})?.isFile()===true};
  }

  // Zero-spawn, < 1 ms local status reader combining install/activation stamps,
  // active SSH transport observation, and the latest explicit bridge.probe result.
  async function readLocalStatus(){
    const found=await locate();
    if(!found.exists){
      return {found:false,directory:found.directory,configured:found.configured};
    }
    const stateDir=path.join(found.directory,'runtime','state');
    const [manifest,stampDoc,loaded,row,prefDoc,cfgDoc]=await Promise.all([
      readJsonCached(path.join(found.directory,'manifest.json')),
      readJsonCached(path.join(found.directory,'install-stamp.json')),
      readJsonCached(path.join(stateDir,'loaded-install.json')),
      readJsonCached(path.join(stateDir,'ssh-route.json')),
      readJsonCached(path.join(stateDir,'preferred-route.json')),
      readJsonCached(path.join(found.directory,'bridge-config.json')),
    ]);
    const installed=validStamp(stampDoc);
    const hostAlive=Boolean(loaded&&isPidAlive(loaded.pid));
    const loadedStamp=validStamp(loaded);
    let activationState='unknown';
    if(!installed)activationState='unknown';
    else if(!hostAlive)activationState='not-loaded';
    else if(loadedStamp===installed)activationState='current';
    else activationState='stale';

    const now=Date.now();
    const observedMs=Date.parse(row?.observedAt);
    const loadMs=Date.parse(loaded?.loadedAt);
    const routeAlive=Boolean(row&&isPidAlive(row.pid));
    const fresh=Boolean(
      routeAlive&&row.state!=='stopped'&&hostAlive&&loaded.pid===row.pid&&
      Number.isFinite(loadMs)&&Number.isFinite(observedMs)&&
      observedMs>=loadMs&&observedMs<=now&&now-observedMs<=LINK_FRESH_MS
    );

    const stateMap={connecting:'reconnecting',reconnecting:'reconnecting',connected:'connected',unavailable:'unavailable',closed:'unavailable'};
    let connState=fresh?(stateMap[row.state]||'unknown'):'unknown';

    const probeAge=lastProbe?.checkedAt?now-Date.parse(lastProbe.checkedAt):Infinity;
    const probeFresh=Number.isFinite(probeAge)&&probeAge>=0&&probeAge<=PROBE_FRESH_MS;
    if(connState==='unknown'){
      if(probeFresh&&lastProbe.reachable)connState='connected';
      else if(probeFresh&&!lastProbe.reachable)connState='unavailable';
      else if(activationState==='current')connState='ready';
    }

    // Only expose safe route labels & types (never hostnames/IPs/ports).
    const configuredRoutes=Array.isArray(cfgDoc?.sshRoutes)&&cfgDoc.sshRoutes.length
      ?cfgDoc.sshRoutes.filter(r=>typeof r?.name==='string').map(r=>({name:r.name,kind:r.proxy?.type||'direct'}))
      :[{name:'default',kind:'direct'}];
    const preferredRoute=(typeof prefDoc?.route==='string'&&configuredRoutes.some(r=>r.name===prefDoc.route))
      ?prefDoc.route:configuredRoutes[0].name;
    const probeMap=new Map((lastProbe?.routes||[]).map(r=>[r.name,r]));
    const routes=configuredRoutes.map(r=>{
      const p=probeMap.get(r.name);
      return {
        name:r.name,kind:r.kind,preferred:r.name===preferredRoute,
        reachable:p?p.reachable:null,connectMs:p?.connectMs??null,rttMs:p?.rttMs??null,
        ingress:p?.ingress??null,fastest:Boolean(p?.fastest),reason:p?.reason??null,
      };
    });

    const ingressKind=row?.ingress?.kind??lastProbe?.route?.ingress??'unknown';
    const routeName=(fresh?row?.route:null)??(probeFresh?lastProbe?.route?.name:null)??preferredRoute??row?.route??null;
    const routeKind=(fresh?row?.routeType:null)??(probeFresh?lastProbe?.route?.kind:null)??configuredRoutes.find(r=>r.name===routeName)?.kind??row?.routeType??null;

    return {
      found:true,
      directory:found.directory,
      configured:found.configured,
      pluginVersion:typeof manifest?.version==='string'?manifest.version:null,
      activation:{state:activationState},
      connection:{
        state:connState,
        since:fresh?(row?.since||row?.observedAt||null):null,
        observedAt:row?.observedAt??null,
        rttMs:probeFresh&&lastProbe?.reachable?lastProbe.rttMs:null,
        connectMs:probeFresh&&lastProbe?.reachable?lastProbe.connectMs:null,
      },
      route:{
        name:routeName,
        kind:routeKind,
        ingress:ingressKind,
        match:row?.consistency==='match'?true:row?.consistency==='mismatch'?false:null,
        lastSwitch:row?.lastSwitchAt?{
          from:row.lastSwitchFrom,to:row.lastSwitchTo,
          reason:row.lastSwitchDetail??row.lastSwitchReason,at:row.lastSwitchAt,
        }:null,
      },
      preferredRoute,
      routes,
      probe:lastProbe,
    };
  }

  function prune(){
    const now=Date.now();
    for(const [id,job] of jobs)if(job.state!=='running'&&now-job.endedAt>JOB_TTL_MS)jobs.delete(id);
  }

  function storeCache(directory,method,params,response){
    if(MUTATING.has(method)){responseCache.clear();return;}
    if(method==='bridge.probe'&&response?.ok&&response.result){
      lastProbe=response.result;
      return;
    }
    if(method==='bridge.route.select'&&response?.ok&&response.result){
      fileCache.clear();
      if(lastProbe&&Array.isArray(lastProbe.routes)){
        const pref=response.result.preferredRoute;
        lastProbe={...lastProbe,preferredRoute:pref,routes:lastProbe.routes.map(r=>({...r,preferred:r.name===pref}))};
        const chosen=lastProbe.routes.find(r=>r.name===pref&&r.reachable);
        if(chosen)lastProbe={...lastProbe,rttMs:chosen.rttMs,connectMs:chosen.connectMs,route:{name:chosen.name,kind:chosen.kind,ingress:chosen.ingress}};
      }
      return;
    }
    if(!CACHEABLE.has(method)||!response?.ok)return;
    const key=cacheKey(directory,method,params);
    if(responseCache.size>=MAX_CACHE_ENTRIES)responseCache.delete(responseCache.keys().next().value);
    responseCache.set(key,{cachedAt:Date.now(),response});
  }

  function run(directory,file,request){
    const job={id:randomUUID(),method:request.method,state:'running',startedAt:Date.now(),endedAt:0,text:'',error:null};
    const child=spawn(process.execPath,[file],{cwd:path.dirname(file),stdio:['pipe','pipe','ignore'],windowsHide:true,env:childEnv()});
    const chunks=[];let size=0,overflow=false;
    const finish=(state,error=null)=>{
      if(job.state!=='running')return;
      clearTimeout(timer);
      job.state=state;job.error=error;job.endedAt=Date.now();job.child=null;
      if(mutation===job)mutation=null;
    };
    // Reads may be abandoned safely. A write keeps running until admin.mjs
    // reports, because killing it would only turn the outcome into unknown.
    const timer=MUTATING.has(request.method)?null:setTimeout(()=>{child.kill();finish('failed',{code:'TIMEOUT',message:'读取超时，请稍后重试。'});},READ_TIMEOUT_MS);
    child.stdout.on('data',chunk=>{
      size+=chunk.length;
      if(size>MAX_OUTPUT_BYTES){overflow=true;child.kill();return;}
      chunks.push(chunk);
    });
    child.on('error',error=>finish('failed',{code:'SPAWN_FAILED',message:'无法启动桥接管理入口：'+error.message}));
    child.on('close',()=>{
      if(overflow)return finish('failed',{code:'OUTPUT_TOO_LARGE',message:'管理入口返回的数据过大。'});
      const text=Buffer.concat(chunks).toString('utf8').trim();
      let response;try{response=JSON.parse(text);}catch{}
      if(response?.apiVersion!==API_VERSION||typeof response.ok!=='boolean')return finish('failed',{code:'BAD_RESPONSE',message:'管理入口没有返回有效结果。'});
      storeCache(directory,request.method,request.params,response);
      job.text=text;finish('done');
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify(request));
    job.child=child;
    return job;
  }

  ctx.handle('locate',async()=>{const found=await locate();return {directory:found.directory,configured:found.configured,exists:found.exists};});
  ctx.handle('status',async()=>readLocalStatus());
  ctx.handle('cached',async params=>{
    const method=params?.method,body=params?.params??{};
    if(!CACHEABLE.has(method)||body===null||typeof body!=='object'||Array.isArray(body))return null;
    const found=await locate();
    const hit=responseCache.get(cacheKey(found.directory,method,body));
    if(!hit)return null;
    const text=JSON.stringify(hit.response);
    if(Buffer.byteLength(text)>CHUNK_CHARS*2)return null;
    return {cachedAt:hit.cachedAt,response:hit.response};
  });

  ctx.handle('start',async params=>{
    prune();
    const method=params?.method,body=params?.params??{};
    if(!METHODS.has(method)||body===null||typeof body!=='object'||Array.isArray(body))throw fail('INVALID_ARGUMENT','请求无效。');
    if(MUTATING.has(method)&&mutation)throw fail('BUSY','另一项操作仍在进行，请等待它完成。');
    if([...jobs.values()].filter(job=>job.state==='running').length>=MAX_JOBS)throw fail('BUSY','进行中的请求过多，请稍后重试。');
    const request={apiVersion:API_VERSION,method,params:body};
    if(Buffer.byteLength(JSON.stringify(request))>MAX_REQUEST_BYTES)throw fail('INVALID_ARGUMENT','一次选择的会话过多。');
    const found=await locate();
    if(!found.exists)throw fail('BRIDGE_NOT_FOUND','找不到 Claude VPS Bridge 的管理入口：'+found.file+'。请安装 0.16.0 或更新版本，或在扩展设置中填写插件目录。');
    const job=run(found.directory,found.file,request);
    jobs.set(job.id,job);
    if(MUTATING.has(method))mutation=job;
    return {jobId:job.id};
  });

  ctx.handle('poll',async params=>{
    const job=jobs.get(params?.jobId);
    if(!job)throw fail('JOB_NOT_FOUND','请求记录已过期，请刷新列表。');
    if(job.state==='running')return {state:'running',method:job.method,elapsedMs:Date.now()-job.startedAt};
    if(job.state==='failed')return {state:'failed',method:job.method,error:job.error};
    const offset=Number.isSafeInteger(params?.offset)&&params.offset>=0?params.offset:0;
    const nextOffset=Math.min(job.text.length,offset+CHUNK_CHARS);
    const result={state:'done',method:job.method,total:job.text.length,offset,nextOffset,chunk:job.text.slice(offset,nextOffset)};
    if(nextOffset>=job.text.length)jobs.delete(job.id);
    return result;
  });

  return ()=>{
    for(const job of jobs.values())if(job.state==='running'&&!MUTATING.has(job.method))job.child?.kill();
    jobs.clear();fileCache.clear();responseCache.clear();
  };
}
