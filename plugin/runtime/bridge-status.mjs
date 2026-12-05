import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {activationStatus,processAlive,readStamp} from './activation.mjs';
import {shellQuote} from './bridge-config.mjs';
import {SshRoutes,relayIdentity,routeFailureReason,routeObservation,validTime} from './ssh-routes.mjs';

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

function probeOnRoute(config,route,{spawnProcess,timeoutMs}){
  return new Promise((resolve,reject)=>{
    const started=performance.now();
    const command='python3 -B '+shellQuote(config.remoteRoot+'/ssh_ingress.py');
    const child=spawnProcess(config.sshExecutable,route.args(command,{connectTimeout:8}),{env:probeEnv(),windowsHide:true,stdio:['ignore','pipe','pipe']});
    let out='',err='',settled=false;
    const done=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);if(error)reject(error);else resolve(value);};
    const timer=setTimeout(()=>{try{child.kill();}catch{}done(Object.assign(new Error('SSH probe timed out'),{code:'ETIMEDOUT'}));},timeoutMs);
    child.stdout.on('data',d=>{if(out.length<16384)out+=d.toString('utf8');});
    child.stderr.on('data',d=>{if(err.length<8192)err+=d.toString('utf8');});
    child.once('error',error=>done(error));
    child.once('close',code=>{
      const rttMs=Math.max(1,Math.round(performance.now()-started));
      if(code!==0)return done(Object.assign(new Error(err.trim()||('SSH exited '+code)),{code:'SSH_UNAVAILABLE',stderr:err,rttMs}));
      try{
        const line=out.trim().split('\n').pop();
        const ingress=JSON.parse(line);
        if(!ingress||typeof ingress!=='object')throw new Error('Invalid ingress payload');
        done(null,{
          reachable:true,
          rttMs,
          route:{name:route.current.name,kind:route.current.proxy?.type??'direct',ingress:typeof ingress.kind==='string'?ingress.kind:'unknown'},
          checkedAt:new Date().toISOString(),
        });
      }catch(parseErr){
        done(Object.assign(new Error('Invalid VPS probe response'),{code:'SSH_UNAVAILABLE',cause:parseErr,rttMs}));
      }
    });
  });
}

export async function probeBridge(config,{spawnProcess=spawn,timeoutMs=18000}={}){
  const started=performance.now();
  const routes=new SshRoutes(config);
  try{
    return await routes.firstAvailable(route=>probeOnRoute(config,route,{spawnProcess,timeoutMs}),()=>true);
  }catch(error){
    const rttMs=Math.max(1,Math.round(performance.now()-started));
    const reason=routeFailureReason(error);
    return {
      reachable:false,
      rttMs,
      route:{name:routes.current?.name??null,kind:routes.current?.type??null,ingress:'unknown'},
      reason,
      checkedAt:new Date().toISOString(),
    };
  }
}
