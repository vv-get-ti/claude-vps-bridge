import net from 'node:net';
import {bridgeRoot} from './remote-config.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID,randomBytes,timingSafeEqual} from 'node:crypto';

const READ_ONLY_PREFETCH=new Set(['read','list','search','info','batch']);
const TRANSPORT_KEYS=new Set(['cwd','projectId','sessionId','parentThread','bridgeRequestId']);
const PREFETCH_TTL_MS=5000;
const MAX_PREFETCH_ENTRIES=32;

function canonicalize(value){
  if(Array.isArray(value))return value.map(canonicalize);
  if(!value||typeof value!=='object')return value;
  return Object.fromEntries(Object.keys(value).sort().filter(k=>value[k]!==undefined).map(k=>[k,canonicalize(value[k])]));
}
function prefetchKey(request){
  if(!request||typeof request!=='object'||!READ_ONLY_PREFETCH.has(request.action))return null;
  const stripped=Object.fromEntries(Object.entries(request).filter(([k,v])=>!TRANSPORT_KEYS.has(k)&&v!==undefined));
  return JSON.stringify(canonicalize(stripped));
}

// Private VPS Unix socket -> existing authenticated SSH channel -> bound Windows
// handler. The token selects one exact session, never a supplied filesystem cwd.
export async function createToolBridge(dispatch){
  const directory=path.join(bridgeRoot,'run');await fs.mkdir(directory,{recursive:true,mode:0o700});
  const socketPath=path.join(directory,'tools-'+randomUUID()+'.sock'),sessions=new Map();
  const server=net.createServer(socket=>{
    let buffer='',consumed=false;socket.on('error',()=>{});socket.setTimeout(120000,()=>socket.destroy());
    socket.on('data',chunk=>{if(consumed)return;buffer+=chunk;if(Buffer.byteLength(buffer)>48*1024*1024){socket.destroy();return;}if(!buffer.includes('\n'))return;consumed=true;
      void(async()=>{const message=JSON.parse(buffer.split('\n')[0]);const binding=sessions.get(message.sessionId),candidate=Buffer.from(String(message.token??''));
        if(!binding||candidate.length!==64||!timingSafeEqual(candidate,Buffer.from(binding.toolToken)))throw new Error('Unknown tool session or invalid authentication');
        if(!message.request||typeof message.request!=='object')throw new Error('Missing structured tool request');
        if('bridgeRequestId' in message.request)throw new Error('Tool request cannot supply internal bridgeRequestId');
        for(const [key,value] of Object.entries({cwd:binding.localCwd,projectId:binding.projectId,sessionId:binding.sessionId,parentThread:binding.parentThread}))if(key in message.request&&message.request[key]!==value)throw new Error('Tool request cannot override the bound '+key);
        if(message.internal&&!['preflight','environment','mcp'].includes(message.request.action))throw new Error('Unsupported tool control action');
        const internal=message.internal===true;
        const isPreflight=internal&&message.request.action==='preflight';
        const isReadOnlyPreflight=isPreflight&&READ_ONLY_PREFETCH.has(message.request.request?.action);
        const isMutatingMcp=internal&&message.request.action==='mcp'&&message.request.frame?.method==='tools/call';
        const mutatingCall=(!internal&&!READ_ONLY_PREFETCH.has(message.request.action))||(isPreflight&&!isReadOnlyPreflight)||isMutatingMcp;
        if(mutatingCall){
          binding.prefetchEpoch=(binding.prefetchEpoch??0)+1;
          binding.prefetch?.clear();
          binding.inFlightWrites=(binding.inFlightWrites??0)+1;
        }
        if(!internal&&READ_ONLY_PREFETCH.has(message.request.action)){
          const key=prefetchKey(message.request);
          const hit=key?binding.prefetch?.get(key):null;
          if(hit){
            binding.prefetch.delete(key);
            if(Date.now()<=hit.expiresAt&&hit.epoch===(binding.prefetchEpoch??0)&&(binding.inFlightWrites??0)===0)return hit.value;
          }
        }
        const startEpoch=binding.prefetchEpoch??0;
        let result;
        try{
          result=await dispatch(binding,message.request,internal);
        }finally{
          if(mutatingCall){
            binding.inFlightWrites=Math.max(0,(binding.inFlightWrites??1)-1);
            binding.prefetchEpoch=(binding.prefetchEpoch??0)+1;
            binding.prefetch?.clear();
          }
        }
        if(isPreflight&&result&&typeof result==='object'&&Object.hasOwn(result,'prefetched')){
          const {prefetched,...clean}=result;
          const key=prefetchKey(message.request.request);
          if(key&&prefetched!==undefined&&(binding.prefetchEpoch??0)===startEpoch&&(binding.inFlightWrites??0)===0){
            binding.prefetch??=new Map();
            const now=Date.now();
            for(const [k,v] of binding.prefetch)if(v.expiresAt<=now)binding.prefetch.delete(k);
            if(binding.prefetch.size>=MAX_PREFETCH_ENTRIES)binding.prefetch.delete(binding.prefetch.keys().next().value);
            binding.prefetch.set(key,{value:prefetched,expiresAt:now+PREFETCH_TTL_MS,epoch:startEpoch});
          }
          return clean;
        }
        return result;
      })().then(value=>socket.end(JSON.stringify({ok:true,value})+'\n'),error=>socket.end(JSON.stringify({ok:false,error:{code:error.code??'TOOL_BRIDGE_FAILED',message:error.message}})+'\n'));
    });
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socketPath,resolve);});await fs.chmod(socketPath,0o600);
  return {
    register(binding){binding.toolToken=randomBytes(32).toString('hex');binding.prefetch=new Map();sessions.set(binding.sessionId,binding);return {WINDOWS_TOOL_SOCKET:socketPath,WINDOWS_TOOL_TOKEN:binding.toolToken};},
    unregister(id){const b=sessions.get(id);b?.prefetch?.clear();sessions.delete(id);},
    async close(){server.close();await fs.unlink(socketPath).catch(()=>{});}
  };
}
