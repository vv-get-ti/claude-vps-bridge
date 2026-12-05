import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {activationStatus,processAlive,readStamp} from './activation.mjs';
import {shellQuote} from './bridge-config.mjs';
import {SshRoutes,readPreferredRouteSync,savePreferredRoute,relayIdentity,routeFailureReason,routeObservation,validTime} from './ssh-routes.mjs';

const maxAgeMs=90000;
const versionPattern=/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/;
async function readRecord(directory,name){
  try{
    const file=path.join(directory,name),stat=await fs.lstat(file);
    if(stat.isFile()&&stat.nlink===1&&stat.size<=65536)return JSON.parse(await fs.readFile(file,'utf8'));
  }catch{}
  return null;
}

async function linkObservation(state,{now=Date.now(),isAlive=processAlive}={}){
  const [row,loaded]=await Promise.all([readRecord(state,'ssh-route.json'),readRecord(state,'loaded-install.json')]);
  const route=routeObservation({},row,isAlive);
  const last=Date.parse(route?.observedAt);
  const loadTime=Date.parse(loaded?.loadedAt);
  const fresh=route&&route.state!=='stopped'&&loaded?.pid===row.pid&&Number.isFinite(loadTime)&&
    last>=loadTime&&last<=now&&now-last<=maxAgeMs;
  return {row,route,fresh,loaded};
}

export async function bridgeStatus(directory,state,options){
  const [manifest,stamp,{row,route,fresh,loaded}]=await Promise.all([readRecord(directory,'manifest.json'),readStamp(directory),
    linkObservation(state,options)]);
  const activation=activationStatus(stamp,loaded,options?.isAlive);
  const states={connecting:'reconnecting',reconnecting:'reconnecting',connected:'connected',unavailable:'unavailable',closed:'unavailable'};
  const since=validTime(row?.since);
  return {
    pluginVersion:typeof manifest?.version==='string'&&manifest.version.length<=128&&versionPattern.test(manifest.version)?manifest.version:null,
    activation:{state:activation.status},
    connection:{state:fresh?states[route.state]:'unknown',since:fresh?(since&&since<=route.observedAt?since:route.observedAt):null,observedAt:route?.observedAt??null},
    route:{name:route?.route??null,kind:route?.routeType??null,ingress:route?.ingress.kind??'unknown',
      match:route?.consistency==='match'?true:route?.consistency==='mismatch'?false:null,
      lastSwitch:route?.lastSwitchAt?{from:route.lastSwitchFrom,to:route.lastSwitchTo,reason:route.lastSwitchDetail??route.lastSwitchReason,at:route.lastSwitchAt}:null},
  };
}

export async function currentRelay(state,options){
  const {row,route,fresh}=await linkObservation(state,options);
  const id=relayIdentity(row?.relayId),epoch=relayIdentity(row?.relayEpoch);
  return fresh&&route.state==='connected'&&id&&epoch?{id,epoch}:null;
}

function probeEnv(){
  const env={...process.env};
  for(const key of Object.keys(env))if(/ANTHROPIC|CLAUDE|CODEXHOST_RUNTIME|API_KEY|TOKEN|SECRET/i.test(key))delete env[key];
  if(process.platform==='win32'){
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

function probeSingleRoute(config,routeName,{spawnProcess,timeoutMs}){
  return new Promise(resolve=>{
    const single=new SshRoutes(config,{preferredRoute:routeName});
    const current=single.current;
    const kind=current.proxy?.type??'direct';
    const started=performance.now();
    // Prints ingress JSON as soon as SSH channel opens, then echoes PONG for
    // one stdin line so we measure BOTH cold SSH handshake (connectMs) and true
    // warm single round-trip latency (rttMs) over the live channel.
    const py="import sys,json;sys.path.insert(0,"+JSON.stringify(config.remoteRoot)+");import ssh_ingress;print(json.dumps(ssh_ingress.observe()),flush=True);sys.stdin.readline();print('PONG',flush=True)";
    const command='python3 -B -c '+shellQuote(py);
    let child;
    try{
      child=spawnProcess(config.sshExecutable,single.args(command,{connectTimeout:8}),{env:probeEnv(),windowsHide:true,stdio:['pipe','pipe','pipe']});
    }catch(error){
      return resolve({name:current.name,kind,reachable:false,connectMs:Math.max(1,Math.round(performance.now()-started)),rttMs:null,ingress:'unknown',reason:routeFailureReason(error)});
    }
    let out='',err='',settled=false,pingSentAt=0,connectMs=null,ingressKind='unknown';
    const finish=result=>{if(settled)return;settled=true;clearTimeout(timer);try{child.kill();}catch{}resolve(result);};
    const timer=setTimeout(()=>finish({name:current.name,kind,reachable:false,connectMs:Math.max(1,Math.round(performance.now()-started)),rttMs:null,ingress:'unknown',reason:'connection-timeout'}),timeoutMs);
    child.stdout.on('data',chunk=>{
      if(settled)return;
      out+=chunk.toString('utf8');
      const lines=out.split('\n');out=lines.pop();
      for(const raw of lines){
        const line=raw.trim();
        if(!line)continue;
        if(!pingSentAt){
          try{
            const parsed=JSON.parse(line);
            if(parsed&&typeof parsed==='object'){
              ingressKind=typeof parsed.kind==='string'?parsed.kind:'unknown';
              connectMs=Math.max(1,Math.round(performance.now()-started));
              pingSentAt=performance.now();
              child.stdin.write('PING\n');
              child.stdin.end();
            }
          }catch{}
        }else if(line==='PONG'){
          const rttMs=Math.max(1,Math.round(performance.now()-pingSentAt));
          return finish({name:current.name,kind,reachable:true,connectMs,rttMs,ingress:ingressKind});
        }
      }
    });
    child.stderr.on('data',d=>{if(err.length<8192)err+=d.toString('utf8');});
    child.stdin.on('error',()=>{});
    child.once('error',error=>finish({name:current.name,kind,reachable:false,connectMs:Math.max(1,Math.round(performance.now()-started)),rttMs:null,ingress:'unknown',reason:routeFailureReason(error)}));
    child.once('close',code=>{
      if(settled)return;
      if(code===0&&connectMs!==null){
        return finish({name:current.name,kind,reachable:true,connectMs,rttMs:pingSentAt?Math.max(1,Math.round(performance.now()-pingSentAt)):connectMs,ingress:ingressKind});
      }
      const reason=routeFailureReason(Object.assign(new Error(err.trim()||('SSH exited '+code)),{stderr:err}));
      finish({name:current.name,kind,reachable:false,connectMs:Math.max(1,Math.round(performance.now()-started)),rttMs:null,ingress:'unknown',reason});
    });
  });
}

export async function probeBridge(config,{stateDir=null,spawnProcess=spawn,timeoutMs=14000}={}){
  const routes=new SshRoutes(config,stateDir?{stateDir}:{});
  const preferred=routes.current.name;
  const all=await Promise.all(routes.routes.map(r=>probeSingleRoute(config,r.name,{spawnProcess,timeoutMs})));
  const reachableList=all.filter(r=>r.reachable);
  const fastest=reachableList.length?reachableList.reduce((a,b)=>((a.rttMs??a.connectMs)<=(b.rttMs??b.connectMs)?a:b)):null;
  const decorated=all.map(r=>({...r,preferred:r.name===preferred,fastest:Boolean(fastest&&r.name===fastest.name)}));
  const active=decorated.find(r=>r.preferred&&r.reachable)||fastest||decorated[0];
  return {
    reachable:Boolean(reachableList.length),
    rttMs:active?.reachable?active.rttMs:null,
    connectMs:active?.connectMs??null,
    route:{name:active?.name??null,kind:active?.kind??null,ingress:active?.ingress??'unknown'},
    preferredRoute:preferred,
    routes:decorated,
    reason:active?.reachable?null:(active?.reason??'connection-failed'),
    checkedAt:new Date().toISOString(),
  };
}

export async function selectPreferredRoute(config,stateDir,routeName){
  const routes=new SshRoutes(config);
  const valid=routes.routes.map(r=>({name:r.name,kind:r.proxy?.type??'direct'}));
  if(routeName&&!valid.some(r=>r.name===routeName)){
    throw Object.assign(new Error('未知的线路名称：'+routeName),{code:'INVALID_ARGUMENT'});
  }
  const saved=await savePreferredRoute(stateDir,routeName||null);
  const effective=saved||routes.routes[0].name;
  return {preferredRoute:effective,routes:valid.map(r=>({...r,preferred:r.name===effective}))};
}
