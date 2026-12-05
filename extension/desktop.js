// Claude VPS Sessions: Desktop sidebar connection status dot.
// The management page itself now ships via manifest.page (page.mjs) for both Desktop and Web.
(function(){
'use strict';
const REASONS={
  'zh-CN':{'dns-failed':'域名解析失败','connection-refused':'连接被拒绝','connection-timeout':'连接超时','network-unreachable':'网络不可达',
    'host-key-mismatch':'主机密钥不匹配','auth-failed':'认证失败','socks-failed':'SOCKS 代理失败','cloudflared-error':'cloudflared 出错',
    'proxy-closed':'代理连接关闭','closed-by-remote':'远端关闭连接','connection-failed':'连接失败',stalled:'连接停滞',unclassified:'未分类错误'},
  en:{'dns-failed':'DNS failed','connection-refused':'connection refused','connection-timeout':'connection timeout','network-unreachable':'network unreachable',
    'host-key-mismatch':'host key mismatch','auth-failed':'authentication failed','socks-failed':'SOCKS proxy failed','cloudflared-error':'cloudflared error',
    'proxy-closed':'proxy closed','closed-by-remote':'remote closed connection','connection-failed':'connection failed',stalled:'stalled',unclassified:'unclassified error'},
};
const TEXT={
  'zh-CN':{
    days:n=>n+' 天前',hours:n=>n+' 小时前',minutes:n=>n+' 分钟前',now:'刚刚',inMinutes:n=>n+' 分钟后',
    conn:{connected:'已连接',reconnecting:'正在重连',unavailable:'连接不可用',unknown:'连接状态未知',stale:'新版本待生效'},
    unknownConnHint:'当前没有活动连接，或状态记录已过期。',staleHint:'已安装新版本，执行 codexhost stop 后重新打开 CodexHost 生效。',
    route:(n,k)=>'线路 '+n+(k&&k!==n?'（'+k+'）':''),mismatch:'实际入口与线路不一致',
    switched:(a,b,r,w)=>'最近切换：'+(a||'?')+' → '+(b||'?')+(r?'（'+r+'）':'')+'，'+w,
  },
  en:{
    days:n=>n+' d ago',hours:n=>n+' h ago',minutes:n=>n+' min ago',now:'just now',inMinutes:n=>'in '+n+' min',
    conn:{connected:'Connected',reconnecting:'Reconnecting',unavailable:'Unavailable',unknown:'Connection unknown',stale:'Update pending'},
    unknownConnHint:'No active connection, or the status record is stale.',staleHint:'A newer version is installed. Run codexhost stop and reopen CodexHost.',
    route:(n,k)=>'Route '+n+(k&&k!==n?' ('+k+')':''),mismatch:'Observed ingress differs from the route',
    switched:(a,b,r,w)=>'Last switch: '+(a||'?')+' → '+(b||'?')+(r?' ('+r+')':'')+', '+w,
  },
};
const POLL_MS=600,STATUS_MS=15000,HARNESS='claude-vps';
const localeKey=value=>String(value||'').toLowerCase().startsWith('zh')?'zh-CN':'en';
function ago(t,iso){
  const ms=Date.now()-Date.parse(iso);
  if(!Number.isFinite(ms))return '-';
  if(ms<0)return t.inMinutes(Math.max(1,Math.round(-ms/60000)));
  if(ms<60000)return t.now;
  if(ms<3600000)return t.minutes(Math.floor(ms/60000));
  if(ms<86400000)return t.hours(Math.floor(ms/3600000));
  return t.days(Math.floor(ms/86400000));
}
async function call(backend,method,params,alive){
  const {jobId}=await backend.invoke('start',{method,params});
  let text='',offset=0;
  for(;;){
    if(!alive())throw new Error('disposed');
    const reply=await backend.invoke('poll',{jobId,offset});
    if(reply.state==='running'){await new Promise(resolve=>setTimeout(resolve,POLL_MS));continue;}
    if(reply.state==='failed')throw Object.assign(new Error(reply.error?.message||'failed'),{code:reply.error?.code});
    text+=reply.chunk;offset=reply.nextOffset;
    if(offset>=reply.total)return JSON.parse(text);
  }
}
function describeStatus(status,locale){
  if(!status)return null;
  const t=TEXT[locale],reasons=REASONS[locale];
  const stale=status.activation?.state==='stale';
  const state=stale?'stale':status.connection?.state||'unknown';
  const kind={connected:'ok',reconnecting:'warn',unavailable:'bad',stale:'warn'}[state]||'idle';
  const details=[];
  if(stale)details.push(t.staleHint);
  if(state==='unknown')details.push(t.unknownConnHint);
  const route=status.route||{};
  if(route.name)details.push(t.route(route.name,route.kind));
  if(route.match===false)details.push(t.mismatch);
  const sw=route.lastSwitch;
  if(sw?.at&&Date.now()-Date.parse(sw.at)<86400000)details.push(t.switched(sw.from,sw.to,reasons[sw.reason]||sw.reason,ago(t,sw.at)));
  return {kind,label:t.conn[state]||t.conn.unknown,details};
}
function startBadges(api){
  const locale=localeKey(document.documentElement.lang||navigator.language);
  const dots=new Map();
  let tree=null,rows=[],status=null,supported=null,timer=null,polling=false,stopped=false,polled=false;
  const alive=()=>!stopped;
  const relevant=()=>rows.filter(row=>row.isLocal&&row.threadId&&row.isConnected()&&tree?.nodes?.[row.threadId]?.harnessId===HARNESS);
  function paint(dot){
    const view=describeStatus(status,locale);
    dot.hidden=!view;
    if(!view)return;
    dot.className='cvb-dot cvb-dot-'+view.kind;
    dot.title=[view.label,...view.details].join('\n');
    dot.setAttribute('aria-label',view.label);
  }
  function sync(){
    if(stopped)return;
    const live=new Set();
    for(const row of supported===false?[]:relevant()){
      live.add(row.element);
      let dot=dots.get(row.element);
      if(!dot||!dot.isConnected){dot=document.createElement('span');dot.className='cvb-dot';dot.setAttribute('role','img');dot.hidden=true;api.dom.mount(dot,row.element,'append');dots.set(row.element,dot);}
      paint(dot);
    }
    for(const [element,dot] of dots)if(!live.has(element)){dot.remove();dots.delete(element);}
    schedule(live.size>0);
  }
  function schedule(needed){
    if(timer||polling||stopped||!needed||supported===false)return;
    timer=setTimeout(poll,polled?STATUS_MS:0);
  }
  async function poll(){
    timer=null;polled=true;
    if(stopped||document.hidden){if(!stopped)timer=setTimeout(poll,STATUS_MS);return;}
    polling=true;
    try{
      if(supported===null){
        const info=await call(api.backend,'info',{},alive);
        supported=new Set(info.ok?info.result.methods||[]:[]).has('bridge.status');
      }
      if(supported){const reply=await call(api.backend,'bridge.status',{},alive);status=reply.ok?reply.result:null;}
    }catch{status=null;}
    finally{polling=false;}
    sync();
  }
  const unTree=api.threads.watchTree(snapshot=>{tree=snapshot;sync();});
  const unRows=api.sidebar.observeRows(next=>{rows=next;sync();});
  return ()=>{stopped=true;clearTimeout(timer);unTree();unRows();for(const dot of dots.values())dot.remove();dots.clear();};
}
define({activate(api){
  const stopBadges=api.sidebar&&api.threads&&api.backend?startBadges(api):()=>{};
  return ()=>{stopBadges();};
}});
})();
