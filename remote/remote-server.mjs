import {JsonWriter,readJsonLines,MAX_FRAME_BYTES} from './transport-streams.mjs';
import { mkdir, readFile, writeFile, rename, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { prepareWorkspace, resolveWorkspace } from './workspace-map.mjs';
import {checkForkSource,inheritMedia,pairForkTurns} from './fork-state.mjs';
import {createToolBridge} from './tool-bridge.mjs';
import {contextUpdate} from './context-delta.mjs';
import {contextNotice,validNoticeState} from './context-notice.mjs';
import {mergePromptCache} from './prompt-cache.mjs';
import {openSessionLease} from './session-lease.mjs';
const exec = promisify(execFile);

import {BRIDGE_PROTOCOL} from './bridge-protocol.mjs';
import {bridgeRoot,workspaceRoot,workspaceCommand,agentCommand,remoteConfig} from './remote-config.mjs';
const root = workspaceRoot;
const ingress = process.argv[2] === '--ssh-ingress'
  ? JSON.parse(process.argv[3])
  : {kind:'unknown',process:null};
import {loadClaudeAdapter} from './adapter-loader.mjs';
const {createHarnessAdapter,dependencyVersion,adapterSha256} = await loadClaudeAdapter();
const [dependencyMajor,dependencyMinor]=dependencyVersion.split('.').map(Number);
const nativeImageInput=dependencyMajor>0||(dependencyMajor===0&&dependencyMinor>=22);
const {version:bridgeVersion}=JSON.parse(await readFile(path.join(bridgeRoot,'bridge-manifest.json'),'utf8'));
const adapter = await createHarnessAdapter({ environment: { ...process.env, CODEXHOST_CLAUDE_COMMAND: path.join(bridgeRoot,'claude-windows') }, platform: 'linux', managedRemoteHost: false });
const sessions = new Map();
let streamClosing=false;
const output=new JsonWriter(process.stdout,{onError:()=>void closeStream(2)});
const send=value=>{try{output.send(value);}catch{void closeStream(2);}};
const fail = message => ({ ok: false, error: { code: 'unavailable', message, retryable: false } });
const limitedCapabilities = c => ({ ...c, history: { fork: c.history?.fork===true, forkAcrossCwd: false, rollbackLastTurn: false }, subagents: { observe: true, readTranscript: false } });
const bindings = new Map();
const leaseWorker=await openSessionLease({kind:'worker',pid:process.pid},()=>void closeStream(2));
let accountInspection=null;
async function inspectAccounts(params){
  if(accountInspection)return accountInspection;
  accountInspection=(async()=>{
    try{
      const input=params?.refresh?{refresh:true}:undefined;
      if(typeof adapter.inspectAccounts==='function'){
        const values=await (input?adapter.inspectAccounts(input):adapter.inspectAccounts());
        return Array.isArray(values)?values.filter(v=>v!==null&&typeof v==='object'):[];
      }
      const value=await (input?adapter.inspectAccount?.(input):adapter.inspectAccount?.());
      return value!==null&&typeof value==='object'?[value]:[];
    }finally{accountInspection=null;}
  })();
  return accountInspection;
}
async function inspectAccount(params){
  const list=await inspectAccounts(params);
  return list[0]??null;
}
async function cacheUsage(binding,usage){
  const previous=binding.promptCache;
  const merged=mergePromptCache(usage,previous);
  binding.promptCache=merged.indicator;
  if(binding.cacheFile&&JSON.stringify(previous)!==JSON.stringify(merged.indicator)){
    try{await saveJson(binding.cacheFile,{projectId:binding.projectId,indicator:merged.indicator});}catch{send({timing:{phase:'prompt-cache',status:'save-failed'}});}
  }
  return merged.usage;
}
const localPending = new Map();
const activeRequests=new Map();
let cancelledRequests=0;
let idleSince=new Date().toISOString();
function noteActivity(){
  if(activeRequests.size||cancelledRequests||localPending.size||sessions.size||openingSessions.size)idleSince=null;
  else idleSince??=new Date().toISOString();
}
const controlEpoch=randomUUID();let controlNo=0;
function assertOpening(binding){if(binding.openingState?.cancelled)throw Object.assign(new Error('Session open was cancelled; no late session was accepted'),{code:'OPEN_CANCELLED'});}
function duplexControl(binding,action,more,lane='control'){
  assertOpening(binding);
  if(localPending.size>=256)return Promise.reject(Object.assign(new Error('Too many local operations are pending; no operation was submitted'),{code:'LOCAL_CAPACITY'}));
  const controlId=randomUUID();
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{localPending.delete(controlId);noteActivity();reject(new Error('Local operation timed out; outcome unknown, no retry was sent'));},110000);
    localPending.set(controlId,{resolve,reject,timer});
    noteActivity();
    send({controlId,controlNo:++controlNo,controlEpoch,sessionId:binding.sessionId,lane,request:{action,...more}});
  });
}
const toolBridge=await createToolBridge(async(binding,request,internal)=>{
  if(!binding.duplexTools)throw new Error('This session has no persistent tool channel');
  const {action,...more}=request;
  // The tool call item already shows running work; extra chat text here is
  // noise and reads like delegation.
  const started=performance.now();
  try{const result=await duplexControl(binding,action,more,internal?'control':'tool');if(!internal)liveChange(binding,result);return result;}
  finally{send({timing:{phase:'tool-roundtrip',action,internal,ms:performance.now()-started}});}
});
async function saveJson(file,value){await mkdir(path.dirname(file),{recursive:true,mode:0o700});const temp=file+'.'+randomUUID()+'.tmp';await writeFile(temp,JSON.stringify(value),{mode:0o600});await rename(temp,file);}
function safeId(value){if(typeof value!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(value))throw new Error('Invalid native session/turn identity');return value;}
async function claimNativeSession(ref,binding,verifyOnly=false){
  if(!ref)return;
  const file=path.join(root,'.bridge-sessions',safeId(ref.nativeSessionId)+'.json');
  const saved=await readFile(file,'utf8').then(JSON.parse,e=>e.code==='ENOENT'?null:Promise.reject(e));
  if(saved && (saved.projectId!==binding.projectId||saved.remoteCwd!==binding.remoteCwd))throw new Error('Native Claude session belongs to a different Windows project; open a new chat in this project');
  if(saved?.mediaKey)binding.mediaKey=saved.mediaKey;
  if(saved&&!verifyOnly&&binding.parentThread&&saved.hasBoundThread!==true)await saveJson(file,{...saved,hasBoundThread:true});
  if(!saved&&!verifyOnly){
    await mkdir(path.dirname(file),{recursive:true,mode:0o700});
    try{await writeFile(file,JSON.stringify({projectId:binding.projectId,localCwd:binding.localCwd,remoteCwd:binding.remoteCwd,mediaKey:binding.mediaKey,hasBoundThread:Boolean(binding.parentThread)}),{flag:'wx',mode:0o600});}
    catch(e){if(e.code!=='EEXIST')throw e;await claimNativeSession(ref,binding);}
  }
  return Boolean(saved);
}
async function loadNoticeState(ref,binding){
  if(!ref)return;
  binding.noticeFile=path.join(root,'.bridge-notices',safeId(ref.nativeSessionId)+'.json');
  try{
    const saved=JSON.parse(await readFile(binding.noticeFile,'utf8'));
    if(saved.projectId===binding.projectId&&validNoticeState(saved))binding.noticeState=saved;
    else send({timing:{phase:'context-notice-state',status:'ignored-invalid-state'}});
  }catch(error){if(error.code!=='ENOENT')send({timing:{phase:'context-notice-state',status:'unreadable',code:error.code??'INVALID_JSON'}});}
}
async function acceptNotice(binding,notice){
  binding.noticeState=notice.state;
  if(notice.changed&&binding.noticeFile){
    try{await saveJson(binding.noticeFile,{...notice.state,projectId:binding.projectId});}
    catch(error){send({timing:{phase:'context-notice-state',status:'save-failed',code:error.code??'UNKNOWN'}});}
  }
}
async function localControl(binding, action, more={}) {
  const started=performance.now();
  try{
  assertOpening(binding);
  if(binding.duplexControl){const result=await duplexControl(binding,action,more);assertOpening(binding);return result;}
  const env={...process.env,WINDOWS_PROJECT_CWD:binding.localCwd,...(binding.projectId?{WINDOWS_PROJECT_ID:binding.projectId}:{}),WINDOWS_BRIDGE_SESSION:binding.sessionId};
  const {stdout}=await exec(workspaceCommand,['--internal',JSON.stringify({action,...more,parentThread:binding.parentThread})],{env,timeout:45000,maxBuffer:4*1024*1024});
  assertOpening(binding);return JSON.parse(stdout);
  }finally{send({timing:{phase:'control-roundtrip',action,ms:performance.now()-started,transport:binding.duplexControl?'persistent-ssh':'reverse-ssh'}});}
}
async function localMedia(binding,file){
  const env={...process.env,...binding.toolEnvironment,WINDOWS_PROJECT_CWD:binding.localCwd,WINDOWS_PROJECT_ID:binding.projectId,WINDOWS_BRIDGE_SESSION:binding.sessionId,WINDOWS_MEDIA_SESSION:binding.mediaKey};
  const {stdout}=await exec(workspaceCommand,[JSON.stringify({action:'media',path:file})],{env,timeout:90000,maxBuffer:2*1024*1024});return JSON.parse(stdout);
}
async function withTurnMedia(binding,command,context,attachments=[]){
  if(attachments.length)await localControl(binding,'attachments',{paths:attachments});
  const images=new Map();
  const fetched=new Array(attachments.length);
  let nextAttachment=0;
  await Promise.all(Array.from({length:Math.min(3,attachments.length)},async()=>{
    while(nextAttachment<attachments.length){
      const idx=nextAttachment++,file=attachments[idx];
      try{fetched[idx]=await localMedia(binding,file);}
      catch(error){
        send({timing:{phase:'attachment-cache',status:'unavailable',code:error.code??'UNKNOWN'}});
        fetched[idx]={source:file,files:[],note:'The attachment could not be cached. Its original path remains on Windows; use Windows workspace tools if access is needed.'};
      }
    }
  }));
  for(let media of fetched){
    const cached=media.kind==='image'&&media.files?.[0];
    // The native list uses single lines and a colon-space path separator.
    if(nativeImageInput&&cached&&path.isAbsolute(cached.path)&&!/[\x00-\x1f\x7f]|: /.test(cached.path)){
      if(!images.has(cached.sha256))images.set(cached.sha256,cached.path);
      // The adapter decides which candidates produce blocks, including on steer.
      media={...media,note:'Use the attached image block when available. Use native Read on the cached path only if its image block is unavailable. Identical SHA-256 values refer to the same image.'};
    }
    context.push('Explicitly attached local media:\n'+JSON.stringify(media));
  }
  // End the native attachment list before any project rules, hooks or user text.
  if(images.size)context.unshift('# Files mentioned by the user:\n\n'+
    [...images.values()].map(file=>'## '+path.basename(file)+': '+file+'\nImage attachment: true').join('\n\n'),'## My request:');
  return {...command,input:[{type:'text',text:context.join('\n\n')},...command.input]};
}
// Native Codex shows a file change where it happens in the turn; the host adds
// its own summary card at the end. Send the card as soon as the write returns.
function changeItemId(record){return record.id?'windows-change-'+record.id:'windows-'+createHash('sha256').update(JSON.stringify(record)).digest('hex').slice(0,24);}
function liveChange(binding,result){
  const data=result?.data;
  if(!binding.activeTurn||!data?.changeId||!data.change)return;
  const item={type:'fileChange',itemId:changeItemId({id:data.changeId}),changes:[data.change]};
  (binding.liveItems??=new Set()).add(item.itemId);
  emitItems(binding.sessionId,binding.activeTurn,[{item,outcome:{status:'succeeded'}}]);
}
function presentationItems(records,binding,turnId,shown=''){
  const items=[];
  for(const record of records){
    if(record.projectId!==binding.projectId)throw new Error('Artifact belongs to a different Windows project');
    if(record.kind==='change')items.push({type:'fileChange',itemId:changeItemId(record),changes:[record.change]});
  }
  const artifacts=[...new Map(records.filter(r=>r.kind==='artifact').map(r=>[r.artifact.path,r.artifact])).values()].filter(a=>!shown.includes(a.markdown));
  if(artifacts.length)items.push({type:'agentMessage',itemId:'windows-artifacts-'+turnId,phase:'commentary',text:artifacts.map(a=>a.markdown+(a.preview?'\n\n'+a.link:'')).join('\n\n')});
  return items.map(item=>({item,outcome:{status:'succeeded'}}));
}
function presentationFile(binding,ref){return path.join(binding.remoteCwd,'.bridge-presentation',safeId(ref.nativeSessionId),safeId(ref.nativeTurnKey)+'.json');}
function emitItems(sessionId,turnId,items){for(const snapshot of items){send({sessionId,output:{kind:'event',event:{type:'item.started',turnId,item:snapshot.item}}});send({sessionId,output:{kind:'event',event:{type:'item.completed',turnId,snapshot}}});}}
async function presentation(sessionId, output) {
  const binding=bindings.get(sessionId);
  if(!binding || output.kind!=='event')return;
  const event=output.event;
  // This is only a duplicate-preview hint, not conversation history. Native
  // history retains the complete answer even when this bounded tail rolls.
  if(event.type==='item.completed'&&event.turnId===binding.activeTurn&&event.snapshot.item.type==='agentMessage'){
    binding.displayedText=((binding.displayedText??'')+'\n'+event.snapshot.item.text).slice(-128*1024);
  }
  if(event.type!=='turn.completed')return;
  // Codex marks the last plain agent message of a succeeded turn as the final
  // answer. Trailing bridge text would demote Claude's answer, so only facts
  // the user must act on are added here.
  if(binding.cancelResult){const cancelled=await binding.cancelResult;delete binding.cancelResult;const stopped=cancelled.ok?cancelled.jobs.filter(j=>j.status==='cancelled').length:0;const text=!cancelled.ok?'本机任务可能仍在运行：'+cancelled.error:stopped?'已停止 '+stopped+' 个本机任务。':'';if(text)emitItems(sessionId,event.turnId,[{item:{type:'agentMessage',itemId:'windows-cancel-'+event.turnId,phase:'commentary',text},outcome:{status:'succeeded'}}]);}
  const file=event.nativeTurnRef?presentationFile(binding,event.nativeTurnRef):null;
  const extra={source:{localCwd:binding.localCwd,projectId:binding.projectId,sessionId:binding.sessionId,parentThread:binding.parentThread,remoteCwd:binding.remoteCwd,duplexControl:false,turnId:event.turnId},pending:true,items:[],displayedText:binding.displayedText??''};delete binding.displayedText;
  let records;
  if(binding.batchControls){
    try{
      if(file)await saveJson(file,extra);
      const finished=await localControl(binding,'finish-turn',{turnId:event.turnId,payload:{stop_hook_active:false}});
      if(finished.stopError)emitItems(sessionId,event.turnId,[{item:{type:'agentMessage',itemId:'windows-stop-hook-'+event.turnId,phase:'commentary',text:'本机 Stop hook 出错：'+finished.stopError},outcome:{status:'succeeded'}}]);
      records=finished.items;
    }catch(error){
      emitItems(sessionId,event.turnId,[{item:{type:'agentMessage',itemId:'windows-presentation-warning-'+event.turnId,phase:'commentary',text:'文件改动卡片未能同步：'+error.message+(file?'。重新打开会话后会补上。':'。')},outcome:{status:'succeeded'}}]);
      return;
    }
  }else{
    try{await localControl(binding,'lifecycle',{event:'Stop',payload:{stop_hook_active:false}});}catch(error){emitItems(sessionId,event.turnId,[{item:{type:'agentMessage',itemId:'windows-stop-hook-'+event.turnId,phase:'commentary',text:'本机 Stop hook 出错：'+error.message},outcome:{status:'succeeded'}}]);}
    try{
      if(file)await saveJson(file,extra);
      records=await localControl(binding,'events',{turnId:event.turnId});
    }catch(error){
      emitItems(sessionId,event.turnId,[{item:{type:'agentMessage',itemId:'windows-presentation-warning-'+event.turnId,phase:'commentary',text:'文件改动卡片未能同步：'+error.message+(file?'。重新打开会话后会补上。':'。')},outcome:{status:'succeeded'}}]);
      return;
    }
  }
  try{
    extra.items=presentationItems(records,binding,event.turnId,extra.displayedText);
    extra.pending=false;
    if(file)await saveJson(file,extra);
    // History replay keeps every card; the live turn skips cards already shown.
    const live=binding.liveItems??new Set();delete binding.liveItems;
    emitItems(sessionId,event.turnId,extra.items.filter(x=>!live.has(x.item.itemId)));
  }catch(error){
    // A display transport failure is not a failed model/Windows command. Keep
    // the native completion and a recoverable source pointer for history reads.
    // Never take the final-answer slot from Claude's reply.
    emitItems(sessionId,event.turnId,[{item:{type:'agentMessage',itemId:'windows-presentation-warning-'+event.turnId,phase:'commentary',text:'文件改动卡片未能同步：'+error.message+(file?'。重新打开会话后会补上。':'。')},outcome:{status:'succeeded'}}]);
  }
}
async function snapshotWithPresentation(s,binding,channelBinding=binding,signal){
  signal?.throwIfAborted();
  const result=await s.readSnapshot();
  signal?.throwIfAborted();
  if(!result.ok)return result;
  for(const turn of result.value.turns){
    const ref=turn.nativeTurnRef;
    if(!ref)continue;
    try{
      const file=presentationFile(binding,ref);
      const extra=JSON.parse(await readFile(file,{encoding:'utf8',signal}));
      signal?.throwIfAborted();
      if(extra.pending&&extra.source){
        if(extra.source.projectId!==binding.projectId)throw new Error('Presentation project mismatch');
        const records=channelBinding.duplexControl
          ?await localControl(channelBinding,'history-events',{sourceSessionId:extra.source.sessionId,turnId:extra.source.turnId})
          :await localControl(extra.source,'events',{turnId:extra.source.turnId});
        signal?.throwIfAborted();
        extra.items=presentationItems(records,binding,extra.source.turnId,extra.displayedText??'');
        extra.pending=false;
        await saveJson(file,extra);
      }
      const ids=new Set(turn.items.map(x=>x.item.itemId));
      turn.items.push(...extra.items.filter(x=>!ids.has(x.item.itemId)));
    }catch(e){
      signal?.throwIfAborted();
      if(e.code!=='ENOENT')return fail('Native history exists, but Windows presentation could not be recovered: '+e.message);
    }
  }
  return result;
}

const snapshotDigest=serialized=>createHash('sha256').update(serialized).digest('hex');
function conditionalSnapshot(result,condition){
  if(!condition||!result.ok||!Array.isArray(result.value?.turns))return result;
  const serialized=JSON.stringify(result);
  // The original RPC result can fit the 48 MiB worker pipe with no space
  // left for an encoding/digest envelope. It also exceeds the client cache.
  if(Buffer.byteLength(serialized)>MAX_FRAME_BYTES-512)return result;
  const digest=snapshotDigest(serialized);
  if(condition.digest===digest)return {snapshotEncoding:'unchanged',digest};
  const turns=result.value.turns,count=condition.turnCount;
  if(Number.isSafeInteger(count)&&count>0&&count<=turns.length&&
     condition.turnsDigest===snapshotDigest(JSON.stringify(turns.slice(0,count)))){
    // Preserve all current snapshot metadata, even when only the state changed.
    return {snapshotEncoding:'append',base:condition.digest,digest,
      result:{...result,value:{...result.value,turns:turns.slice(count)}}};
  }
  return {snapshotEncoding:'full',digest,result};
}

async function mergeColdPresentation(result,remoteCwd,signal){
  if(!result.ok)return result;
  for(const turn of result.value.turns){
    const ref=turn.nativeTurnRef;
    if(!ref)continue;
    try{
      const file=presentationFile({remoteCwd},ref);
      const extra=JSON.parse(await readFile(file,{encoding:'utf8',signal}));
      signal?.throwIfAborted();
      if(extra.pending){
        return {ok:false,error:{code:'unsupported',message:'Pending local presentation requires session open',retryable:false}};
      }
      if(Array.isArray(extra.items)&&extra.items.length){
        const ids=new Set(turn.items.map(x=>x.item.itemId));
        turn.items.push(...extra.items.filter(x=>!ids.has(x.item.itemId)));
      }
    }catch(e){
      signal?.throwIfAborted();
      if(e.code!=='ENOENT')return {ok:false,error:{code:'unsupported',message:'Windows presentation could not be read statelessly: '+e.message,retryable:false}};
    }
  }
  return result;
}
const COLD_UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
async function coldReadSnapshot(params,signal){
  signal?.throwIfAborted();
  const {nativeRef,workspace,conditionalSnapshot:condition}=params??{};
  if(!nativeRef||nativeRef.harnessId!=='claude-code'||typeof nativeRef.nativeSessionId!=='string'||!COLD_UUID.test(nativeRef.nativeSessionId)){
    return {ok:false,error:{code:'invalidRequest',message:'Claude Code Native Session reference is invalid',retryable:false}};
  }
  const nativeId=nativeRef.nativeSessionId;
  let resolved;
  try{resolved=await resolveWorkspace(workspace,root);}
  catch(error){return {ok:false,error:{code:'invalidRequest',message:error.message,retryable:false}};}
  if(!resolved)return {ok:false,error:{code:'sessionNotFound',message:'No VPS workspace mapping exists for this Windows project',retryable:false}};
  for(const [sid,binding] of bindings){
    if(binding.projectId===workspace?.projectId&&binding.remoteCwd===resolved.directory&&binding.nativeSessionId===nativeId){
      const active=sessions.get(sid);
      if(active){
        try{
          leaseWorker.assertHeld();
          binding.openingState.lease.assertHeld();
        }catch(error){
          return {ok:false,error:{code:'unavailable',message:error.message,retryable:true}};
        }
        const live=await snapshotWithPresentation(active,binding,binding,signal);
        signal?.throwIfAborted();
        return conditionalSnapshot(live,condition);
      }
    }
  }
  if(typeof adapter.readSnapshot!=='function'){
    return {ok:false,error:{code:'unsupported',message:'Upstream adapter does not support stateless history reads',retryable:false}};
  }
  let lease;
  try{
    leaseWorker.assertHeld();
    lease=await openSessionLease({kind:'open',id:nativeId});
  }catch(error){
    if(error.code==='SESSION_ARCHIVED')return {ok:false,error:{code:'sessionNotFound',message:error.message,retryable:false}};
    if(error.code==='SESSION_MANAGED')return {ok:false,error:{code:'sessionBusy',message:error.message,retryable:true}};
    return {ok:false,error:{code:'unavailable',message:error.message,retryable:true}};
  }
  try{
    signal?.throwIfAborted();
    const claimFile=path.join(root,'.bridge-sessions',nativeId+'.json');
    const saved=await readFile(claimFile,'utf8').then(JSON.parse,e=>e.code==='ENOENT'?null:Promise.reject(e));
    if(saved){
      if(saved.projectId!==workspace.projectId||saved.remoteCwd!==resolved.directory){
        return {ok:false,error:{code:'sessionNotFound',message:'Native Claude session belongs to a different Windows project',retryable:false}};
      }
    }else{
      try{await lease.send({kind:'verify',cwd:resolved.directory,strict:true});}
      catch(error){
        if(error.code==='PROJECT_MISMATCH')return {ok:false,error:{code:'sessionNotFound',message:error.message,retryable:false}};
        return {ok:false,error:{code:'unavailable',message:error.message,retryable:true}};
      }
    }
    const result=await adapter.readSnapshot({nativeRef,cwd:resolved.directory});
    signal?.throwIfAborted();
    const merged=await mergeColdPresentation(result,resolved.directory,signal);
    signal?.throwIfAborted();
    return conditionalSnapshot(merged,condition);
  }finally{
    lease.close();
  }
}
const openingSessions=new Map(),closingSessions=new Map();
async function releaseOpening(sessionId,opening){
  if(opening.releasing)return opening.releasing;
  opening.releasing=Promise.resolve().then(async()=>{
    try{if(opening.session)await opening.session.close();opening.lease?.close();openingSessions.delete(sessionId);noteActivity();send({sessionId,closed:true});}
    catch(error){opening.closeError=error.message;send({sessionId,closeError:error.message});throw error;}
    finally{opening.releasing=null;}
  });return opening.releasing;
}
async function observeVpsEnvironment(){
  const cleanTz=v=>typeof v==='string'&&/^[A-Za-z0-9_+./:-]{1,64}$/.test(v.trim())?v.trim():null;
  const cleanLocale=v=>typeof v==='string'&&/^[A-Za-z0-9_.@-]{1,64}$/.test(v.trim())?v.trim():null;
  const offsetMin=-new Date().getTimezoneOffset();
  const sign=offsetMin>=0?'+':'-',abs=Math.abs(offsetMin);
  const utcOffset=sign+String(Math.floor(abs/60)).padStart(2,'0')+String(abs%60).padStart(2,'0');
  let timezone=cleanTz(process.env.TZ);
  if(!timezone){
    const etc=await readFile('/etc/timezone','utf8').then(cleanTz,()=>null);
    const link=etc?null:await realpath('/etc/localtime').then(p=>{const i=p.indexOf('zoneinfo/');return i>=0?cleanTz(p.slice(i+9)):null;},()=>null);
    let intl=null;try{intl=cleanTz(Intl.DateTimeFormat().resolvedOptions().timeZone);}catch{}
    timezone=etc||link||intl;
  }
  const locale=cleanLocale(process.env.LC_ALL||process.env.LC_CTYPE||process.env.LANG);
  const warnings=[];
  if(timezone&&/^(?:Asia\/(?:Shanghai|Chongqing|Chungking|Harbin|Urumqi|Kashgar)|PRC)$/i.test(timezone))warnings.push('cn-timezone');
  if(locale&&/^zh_CN\b/i.test(locale))warnings.push('cn-locale');
  return {timezone,utcOffset,locale,warnings};
}
async function request(method, params, signal) {
  if(method==='health')return {protocol:BRIDGE_PROTOCOL,ingress,bridgeVersion,dependencyVersion,capabilities:['project-context','local-policy','local-hooks','media-cache','agent-context','job-recovery','native-fork','duplex-control','live-reverse-probe','duplex-tools','context-delta','local-mcp','account-usage','accounts','cold-snapshot','stop-background','batch-controls'],adapterSha256,vpsEnvironment:await observeVpsEnvironment()};
  if(method==='account')return inspectAccount(params);
  if(method==='accounts')return inspectAccounts(params);
  if(method==='cold-snapshot')return coldReadSnapshot(params,signal);
  if(method==='reverse-health'){
    const legacy=remoteConfig.legacy;if(!legacy?.enabled)return false;
    try{const {stdout}=await exec('ssh',['-T','-p',String(legacy.port),'-i',legacy.identity,'-o','BatchMode=yes','-o','IdentitiesOnly=yes','-o','StrictHostKeyChecking=yes','-o','UserKnownHostsFile='+legacy.knownHosts,'-o','ConnectTimeout=8',legacy.user+'@127.0.0.1','echo CODEXHOST_BRIDGE_READY'],{timeout:12000,maxBuffer:4096});return stdout.trim()==='CODEXHOST_BRIDGE_READY';}catch{return false;}
  }
  if (method === 'inspect') {
    const result = await adapter.inspect({ refresh: params?.refresh, purpose: params?.purpose });
    signal?.throwIfAborted();
    if (result.capabilities) result.capabilities = limitedCapabilities(result.capabilities);
    return result;
  }
  if (method === 'open') {
    const { sessionId, input, localCwd, parentThread } = params;
    if (sessions.has(sessionId)||openingSessions.has(sessionId)) throw new Error('Duplicate session handle');
    if(sessions.size+openingSessions.size>=64)return fail('This bridge connection already has 64 open sessions; close unused sessions before opening another');
    if (!['create', 'resume','fork'].includes(input.kind)) return fail('Only create, resume and native fork are supported by this bridge');
    const opening={cancelled:false,session:null,finished:false};openingSessions.set(sessionId,opening);
    let accepted=false;
    try{
    leaseWorker.assertHeld();
    const initialRef=input.kind==='resume'?input.nativeRef:input.kind==='fork'?input.sourceRef:null;
    opening.lease=await openSessionLease({kind:'open',...(initialRef?{id:safeId(initialRef.nativeSessionId)}:{})},()=>{if(!opening.finished||opening.session)void closeStream(2);});
    const binding={localCwd,sessionId,mediaKey:sessionId,openingState:opening,parentThread,prepareTurn:params.localFeatures?.includes('prepare-turn')===true,batchControls:params.localControl===true&&params.localFeatures?.includes('batch-controls')===true,duplexControl:params.localControl===true,duplexTools:params.localTools===true,...(params.workspace?.projectId?{projectId:params.workspace.projectId}:{})};
    let verified,environment;
    if(binding.batchControls){
      ({info:verified,environment}=await localControl(binding,'prepare-open',{resume:params.rebind===true}));
    }else{
      verified=await localControl(binding,'bind',{resume:params.rebind===true});
    }
    if(params.workspace && verified.projectId!==params.workspace.projectId)throw new Error('Windows/VPS project identity mismatch');
    const prepared=await prepareWorkspace(verified,root);
    const cwd=prepared.directory;
    Object.assign(binding,{projectId:verified.projectId,localCwd:verified.cwd,remoteCwd:cwd});
    let forkSource;
    if(input.kind==='fork'){
      if(input.sourceRef?.harnessId!=='claude-code')return fail('Fork source is not a Claude session');
      const sourceBinding=await readFile(path.join(root,'.bridge-sessions',safeId(input.sourceRef.nativeSessionId)+'.json'),'utf8').then(JSON.parse,e=>{if(e.code==='ENOENT')return null;throw e;});
      if(!sourceBinding||sourceBinding.projectId!==binding.projectId||sourceBinding.remoteCwd!==cwd)return fail('Fork source is not bound to this Windows project; cross-project fork is not supported');
      // Reading source history does not start a model or run any Windows lifecycle hook.
      const opened=await adapter.open({kind:'resume',nativeRef:input.sourceRef,cwd});if(!opened.ok)return opened;
      checkForkSource(input.sourceRef,input.checkpoint);
      try{const history=await snapshotWithPresentation(opened.value,sourceBinding,binding);if(!history.ok)return history;forkSource={binding:sourceBinding,turns:history.value.turns};}finally{await opened.value.close();}
    }
    if(!environment)environment=await localControl(binding,'environment');
    if(binding.duplexTools)binding.toolEnvironment=toolBridge.register(binding);
    const knownSession=input.kind==='resume'?await claimNativeSession(input.nativeRef,binding,true):false;
    if(input.kind==='resume'&&!knownSession&&initialRef)await opening.lease.send({kind:'verify',cwd});
    const result = await adapter.open({ ...input, ...(!input.permissionModeId&&environment.defaultMode?{permissionModeId:environment.defaultMode}:{}), cwd, environment: {
      WINDOWS_PROJECT_CWD: verified.cwd,
      WINDOWS_PROJECT_ID: verified.projectId,
      WINDOWS_BRIDGE_SESSION: sessionId,
      WINDOWS_MEDIA_SESSION: binding.mediaKey,
      ...binding.toolEnvironment,
      CODEXHOST_CLI_PATH: agentCommand,
      WINDOWS_BRIDGE_ROOT: bridgeRoot,
      ...(parentThread ? { WINDOWS_PARENT_THREAD_ID: parentThread } : {}),
    } });
    if (!result.ok)return result;
    const s = opening.session = result.value;
    await opening.lease.send({kind:'writer',id:s.nativeWriterRef? safeId(s.nativeWriterRef.nativeSessionId):undefined});
    assertOpening(binding);
    if(s.nativeWriterRef){
      binding.cacheFile=path.join(root,'.bridge-cache',safeId(s.nativeWriterRef.nativeSessionId)+'.json');
      const saved=await readFile(binding.cacheFile,'utf8').then(JSON.parse,()=>null).catch(()=>null);
      if(saved?.projectId===binding.projectId)binding.promptCache=saved.indicator;
    }
    const initialUsage=await cacheUsage(binding,s.initialUsage);
    if(forkSource){
      try{
        const derived=await s.readSnapshot();if(!derived.ok)return derived;
        const pairs=pairForkTurns(forkSource.turns,derived.value.turns);
        // Grant only media referenced by the Turns the official fork actually kept.
        await inheritMedia(root,forkSource.binding,pairs.map(pair=>pair.source),binding.mediaKey);
        for(const pair of pairs){
          const sourceFile=presentationFile(forkSource.binding,pair.source.nativeTurnRef);
          const extra=await readFile(sourceFile,'utf8').then(JSON.parse,e=>{if(e.code==='ENOENT')return null;throw e;});
          if(extra)await saveJson(presentationFile(binding,pair.derived.nativeTurnRef),{...extra,source:undefined,pending:false,inheritedFrom:pair.source.nativeTurnRef});
        }
      }catch(error){return fail('Native branch was created, but bridge inheritance failed for '+s.nativeWriterRef?.nativeSessionId+': '+error.message);}
    }
    binding.permissionMode=s.initialState?.effectivePermissionModeId??input.permissionModeId??environment.defaultMode??'default';
    if(binding.batchControls){
      binding.startContext=(await localControl(binding,'activate-open',{mode:binding.permissionMode,event:'SessionStart',payload:{source:input.kind==='fork'?'fork':input.kind==='resume'?'resume':'startup'}})).hooks;
    }else{
      await localControl(binding,'permission',{mode:binding.permissionMode});
      binding.startContext=await localControl(binding,'lifecycle',{event:'SessionStart',payload:{source:input.kind==='fork'?'fork':input.kind==='resume'?'resume':'startup'}});
    }
    if(input.kind==='resume'&&!knownSession){const history=await s.readSnapshot();if(!history.ok)return history;}
    await claimNativeSession(s.nativeWriterRef,binding);
    binding.nativeSessionId=s.nativeWriterRef?.nativeSessionId??s.initialState?.nativeRef?.nativeSessionId??null;
    await loadNoticeState(s.nativeWriterRef,binding);
    await opening.lease.send({kind:'ready'});
    assertOpening(binding);
    sessions.set(sessionId, s);
    bindings.set(sessionId,binding);
    accepted=true;
    void (async () => {
      try { for await (let output of s.outputs) {
        if(binding.nativeClosed)break;
        binding.processingOutput=(async()=>{
        if(output.kind==='event'){
          if(output.event.type==='session.state.changed'&&output.event.state?.nativeRef?.nativeSessionId){
            binding.nativeSessionId=output.event.state.nativeRef.nativeSessionId;
          }
          if(output.event.type==='turn.started'){
            if(output.event.turnId&&output.event.turnId!==binding.boundTurnId){
              try{await localControl(binding,'turn',{turnId:output.event.turnId});binding.boundTurnId=output.event.turnId;}
              catch{send({timing:{phase:'autonomous-turn-bind',status:'failed'}});}
            }
            binding.activeTurn=output.event.turnId;delete binding.displayedText;
          }
          if(output.event.type==='item.completed'&&output.event.snapshot.item.type==='contextCompaction')binding.contextState=null;
        }
        if(output.kind==='event'&&output.event.type==='session.usage.changed')output={...output,event:{...output.event,usage:await cacheUsage(binding,output.event.usage)}};
        await presentation(sessionId,output); send({ sessionId, output });
        if(output.kind==='event'&&output.event.type==='turn.completed'){binding.activeTurn=null;if(output.event.outcome.status!=='succeeded')binding.contextState=null;}
        // Host requires turn.started before every projected item, even notices.
        if(output.kind==='event'&&output.event.type==='turn.started'&&binding.contextNotice?.turnId===output.event.turnId){
          const notice=binding.contextNotice;delete binding.contextNotice;
          await acceptNotice(binding,notice);emitItems(sessionId,output.event.turnId,notice.items);
        }
        })();
        await binding.processingOutput;
      } }
      catch (error) { send({ sessionId, output: { kind: 'event', event: { type: 'session.faulted', error: fail(error.message).error } } }); }
      finally { send({ sessionId, ended: true }); }
    })();
    return { ok: true, value: { capabilities: limitedCapabilities(s.capabilities), initialState: s.initialState, initialUsage, nativeWriterRef: s.nativeWriterRef, remoteCwd: cwd, workspace:prepared.mapping,environment:{fingerprint:environment.fingerprint,warnings:environment.warnings,ruleFiles:environment.ruleFiles,capabilities:environment.capabilities} } };
    }finally{
      opening.finished=true;
      if(accepted)openingSessions.delete(sessionId);
      else{
        toolBridge.unregister(sessionId);sessions.delete(sessionId);bindings.delete(sessionId);
        await releaseOpening(sessionId,opening).catch(()=>{});
      }
    }
  }
  if(method==='close'){
    const opening=openingSessions.get(params?.sessionId);
    if(opening){opening.cancelled=true;if(opening.finished&&opening.closeError){await releaseOpening(params.sessionId,opening);return {closed:true};}return {closed:false,pending:true};}
    if(closingSessions.has(params?.sessionId))return closingSessions.get(params.sessionId);
  }
  const s = sessions.get(params?.sessionId);
  // A lost SSH transport destroys its handles. Closing an already released
  // handle must remain idempotent so Host can resume the durable native chat.
  if (!s) { if(method==='close')return {closed:true};throw Object.assign(new Error('Unknown session handle'),{delivery:'not-sent'}); }
  if(method!=='close')bindings.get(params.sessionId)?.openingState.lease.assertHeld();
  switch (method) {
    case 'background-status': return {busy:typeof s.hasBackgroundWork!=='function'||!!s.hasBackgroundWork()||!!bindings.get(params.sessionId)?.activeTurn};
    case 'stop-background': {
      const binding=bindings.get(params.sessionId);
      const nativeTask=typeof s.stopBackgroundWork==='function'?s.stopBackgroundWork():Promise.resolve({ok:true,value:undefined});
      const localTask=localControl(binding,'cancel-jobs',{excludeTurnId:binding.activeTurn??undefined});
      const [nativeRes,localRes]=await Promise.allSettled([nativeTask,localTask]);
      if(nativeRes.status==='rejected')return {ok:false,error:{code:'nativeFailure',message:nativeRes.reason?.message??String(nativeRes.reason),retryable:true}};
      if(nativeRes.value&&nativeRes.value.ok===false)return nativeRes.value;
      if(localRes.status==='rejected')return {ok:false,error:{code:'unavailable',message:localRes.reason?.message??String(localRes.reason),retryable:true}};
      return {ok:true,value:undefined};
    }
    case 'commands-list': {
      const listed=await s.commands?.list();if(!listed?.ok)return listed??fail('Native commands unavailable');
      return {...listed,value:{...listed.value,commands:listed.value.commands.filter(c=>c.id==='claude.compact')}};
    }
    case 'commands-execute': {
      if(params.command?.commandId!=='claude.compact')return fail('Only native compact is exposed for the Windows workspace');
      const binding=bindings.get(params.sessionId);await localControl(binding,'turn',{turnId:params.command.turnId});binding.boundTurnId=params.command.turnId;binding.contextState=null;
      return s.commands.execute(params.command);
    }
    case 'execute': {
      const binding=bindings.get(params.sessionId);let command=params.command;
      let submitted=false;
      const executeNative=async value=>{submitted=true;return await s.execute(value);};
      try{
      if(command.type==='turn.steer'){
        const reject=message=>({ok:false,error:{code:'invalidState',message,retryable:false}});
        if(binding.activeTurn!==command.turnId)return reject('追加指令目标不是当前活动轮次；未提交，也不会自动创建新轮次。');
        const capabilities=await (s.readCapabilities?.()??s.capabilities);
        if(capabilities.steer!==true)return reject('远端 Claude 当前未确认可接收运行中追加指令。');
        const prompt=command.input.filter(i=>i.type==='text').map(i=>i.text).join('\n');
        const {environment,hooks}=await localControl(binding,'prepare-steer',{turnId:command.turnId,prompt});
        const context=['Current workspace permission mode: '+binding.permissionMode,environment.text,...hooks.map(h=>h.hookSpecificOutput?.additionalContext??h.additionalContext??'')].filter(Boolean);
        command=await withTurnMedia(binding,command,context,params.attachments);
        if(binding.activeTurn!==command.turnId)return reject('准备追加指令时原轮次已结束；未提交，请确认后发送新消息。');
        // Native adapter performs the final active-turn/race check; never retry as turn.start.
        return await executeNative(command);
      }
      if(command.type==='turn.start'){
        const prompt=command.input.filter(i=>i.type==='text').map(i=>i.text).join('\n');
        let environment,hooks;
        if(binding.prepareTurn){({environment,hooks}=await localControl(binding,'prepare-turn',{turnId:command.turnId,prompt}));}
        else{await localControl(binding,'turn',{turnId:command.turnId});environment=await localControl(binding,'environment');hooks=await localControl(binding,'lifecycle',{event:'UserPromptSubmit',payload:{prompt}});}
        binding.boundTurnId=command.turnId;
        const update=contextUpdate(binding.contextState,environment);binding.pendingContext=update.state;
        send({timing:{phase:'context-injection',mode:update.mode,bytes:Buffer.byteLength(update.text),fullBytes:Buffer.byteLength(environment.text)}});
        const context=['Current workspace permission mode: '+binding.permissionMode,update.text,...[...(binding.startContext??[]),...hooks].map(h=>h.hookSpecificOutput?.additionalContext??h.additionalContext??'')];binding.startContext=[];
        const slash=prompt.match(/^\s*\/([\w-]+)(?:\s+([\s\S]*))?$/);
        if(slash){const item=environment.capabilities.find(c=>['skill','command'].includes(c.kind)&&c.name===slash[1]);if(item){const value=await localControl(binding,'capability-context',{id:item.id});context.push('User explicitly invoked '+item.id+':\n'+value.content.replaceAll('$ARGUMENTS',slash[2]??''));command={...command,input:[{type:'text',text:'Execute the explicitly invoked local capability '+item.id+'. Arguments: '+(slash[2]??'')}]};}}
        const pending=(environment.jobs??[]).filter(j=>['starting','queued','running','unresponsive','interrupted'].includes(j.status));
        if(pending.length)context.push('Existing local tasks; query these IDs, never resubmit uncertain work:\n'+JSON.stringify(pending.map(({requestId,status,cwd,startedAt})=>({requestId,status,cwd,startedAt}))));
        command=await withTurnMedia(binding,command,context,params.attachments);
        const notice=contextNotice(binding.noticeState,environment);
        binding.contextNotice={...notice,turnId:command.turnId,items:notice.text?[{item:{type:'agentMessage',itemId:'windows-context-'+command.turnId,phase:'commentary',text:notice.text},outcome:{status:'succeeded'}}]:[]};
      }
      if(command.type==='turn.cancel'){
        binding.cancelResult=localControl(binding,'cancel-jobs',{turnId:command.turnId}).then(jobs=>({ok:true,jobs}),error=>({ok:false,error:error.message}));
        const results=await Promise.allSettled([executeNative(command),binding.cancelResult.then(r=>{if(!r.ok)throw new Error(r.error);return r.jobs;})]);
        for(const r of results)if(r.status==='rejected')throw r.reason;
        return results[0].value;
      }
      let result;
      try{result=await executeNative(command);}
      catch(error){if(command.type==='turn.start'){binding.contextState=null;delete binding.pendingContext;delete binding.contextNotice;}throw error;}
      if(command.type==='turn.start'){binding.contextState=result.ok?binding.pendingContext:null;delete binding.pendingContext;}
      if(command.type==='turn.start'&&!result.ok)delete binding.contextNotice;
      if(command.type==='permissionMode.select'&&result.ok){binding.permissionMode=command.permissionModeId;binding.prefetchEpoch=(binding.prefetchEpoch??0)+1;binding.prefetch?.clear();await localControl(binding,'permission',{mode:command.permissionModeId});}
      return result;
      }catch(error){if(!submitted)error.delivery='not-sent';throw error;}
    }
    case 'snapshot': {
      const binding=bindings.get(params.sessionId);
      const result=await snapshotWithPresentation(s,binding,binding,signal);
      signal?.throwIfAborted();
      return conditionalSnapshot(result,params.conditionalSnapshot);
    }
    case 'capabilities': return limitedCapabilities(await (s.readCapabilities?.()??s.capabilities));
    case 'usage': await s.refreshUsage?.(); return null;
    case 'close': {
      const closing=Promise.resolve().then(async()=>{const binding=bindings.get(params.sessionId);try{await s.close();binding.nativeClosed=true;await binding.processingOutput?.catch(()=>{});await localControl(binding,'lifecycle',{event:'SessionEnd',payload:{reason:'closed'}});return {closed:true};}catch(error){if(!binding.nativeClosed)send({sessionId:params.sessionId,closeError:error.message});throw error;}finally{closingSessions.delete(params.sessionId);if(binding.nativeClosed){binding.openingState.lease.close();toolBridge.unregister(params.sessionId);sessions.delete(params.sessionId);bindings.delete(params.sessionId);send({sessionId:params.sessionId,closed:true});}}});
      closingSessions.set(params.sessionId,closing);return closing;
    }
    default: throw new Error('Unsupported bridge operation');
  }
}
readJsonLines(process.stdin,frame=>{
  if(typeof frame.relayStatusRequest==='string'&&Object.keys(frame).length===1){
    noteActivity();
    send({relayStatusReply:frame.relayStatusRequest,sessions:sessions.size+openingSessions.size,
      activeRequests:activeRequests.size+cancelledRequests+localPending.size,idleSince});
    return;
  }
  if(frame.cancelRequest!==undefined){
    const active=activeRequests.get(frame.cancelRequest);
    if(active){
      activeRequests.delete(frame.cancelRequest);cancelledRequests++;
      active.abandoned=true;
      active.controller?.abort();
    }
    return;
  }
  if(frame.controlId){send({controlAck:frame.controlId});const pending=localPending.get(frame.controlId);if(!pending)return;localPending.delete(frame.controlId);noteActivity();clearTimeout(pending.timer);if(frame.error)pending.reject(new Error(frame.error));else pending.resolve(frame.value);return;}
  const active={abandoned:false,controller:['inspect','snapshot','cold-snapshot'].includes(frame.method)?new AbortController():null};
  activeRequests.set(frame.id,active);
  noteActivity();
  // The relay owns the terminal cancellation reply. Writes keep running, but
  // a caller that gave up no longer needs their potentially large result.
  void request(frame.method,frame.params,active.controller?.signal).then(
    value=>{if(!active.abandoned)send({id:frame.id,value});},
    error=>{if(!active.abandoned)send({id:frame.id,error:{code:error.code??'REMOTE_OPERATION_FAILED',message:String(error.message),delivery:error.delivery??'unknown'}});}
  ).finally(()=>{if(active.abandoned)cancelledRequests--;else activeRequests.delete(frame.id);noteActivity();});
},{onError:error=>{process.stderr.write(error.code+'\n');void closeStream(2);},onEnd:()=>void closeStream(0)});
async function closeStream(code){
  if(streamClosing)return;streamClosing=true;
  for(const p of localPending.values()){clearTimeout(p.timer);p.reject(new Error('Local transport closed; outcome unknown, no replay was sent'));}localPending.clear();
  const timer=setTimeout(()=>process.exit(code),5000);timer.unref();
  try{await toolBridge.close();await adapter.close();}finally{output.dispose();process.exit(code);}
}
