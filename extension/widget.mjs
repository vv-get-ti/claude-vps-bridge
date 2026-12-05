// Cross-platform floating connection status widget for Claude VPS Sessions (Desktop & Web).
// Runs in a Shadow DOM container without claiming any exclusive Desktop slot, so it coexists
// cleanly with sidebar-thread-tree and other sidebar extensions. Reads only local bridge status.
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
    title:'Claude VPS 连接状态',
    days:n=>n+' 天前',hours:n=>n+' 小时前',minutes:n=>n+' 分钟前',now:'刚刚',inMinutes:n=>n+' 分钟后',
    conn:{connected:'已连接',reconnecting:'正在重连',unavailable:'连接不可用',unknown:'未连接',stale:'新版本待生效'},
    short:{connected:'已连接',reconnecting:'重连中',unavailable:'不可用',unknown:'未连接',stale:'待生效'},
    unknownHint:'当前没有活动连接，或状态记录已过期。',
    staleHint:'已安装新版本，执行 codexhost stop 后重新打开 CodexHost 生效。',
    notReady:'尚未检测到已安装的 Claude VPS Bridge（或未配置桥接目录）。',
    route:(n,k)=>'当前线路：'+n+(k&&k!==n?'（'+k+'）':''),
    mismatch:'实际入口与预期线路不一致',
    switched:(a,b,r,w)=>'最近切换：'+(a||'?')+' → '+(b||'?')+(r?'（'+r+'）':'')+' · '+w,
    refresh:'刷新',refreshing:'刷新中…',hide:'隐藏挂件',close:'收起',
    dragHint:'可拖动位置；点击展开详情',
  },
  en:{
    title:'Claude VPS Connection',
    days:n=>n+' d ago',hours:n=>n+' h ago',minutes:n=>n+' min ago',now:'just now',inMinutes:n=>n+' min',
    conn:{connected:'Connected',reconnecting:'Reconnecting',unavailable:'Unavailable',unknown:'Idle',stale:'Update pending'},
    short:{connected:'Connected',reconnecting:'Reconnecting',unavailable:'Offline',unknown:'Idle',stale:'Pending'},
    unknownHint:'No active connection, or the local status record is stale.',
    staleHint:'A newer version is installed. Run codexhost stop and reopen CodexHost.',
    notReady:'Claude VPS Bridge was not found. Check the plugin directory in extension settings.',
    route:(n,k)=>'Route: '+n+(k&&k!==n?' ('+k+')':''),
    mismatch:'Observed ingress differs from the route',
    switched:(a,b,r,w)=>'Last switch: '+(a||'?')+' → '+(b||'?')+(r?' ('+r+')':'')+' · '+w,
    refresh:'Refresh',refreshing:'Refreshing…',hide:'Hide',close:'Collapse',
    dragHint:'Drag to move; click for details',
  },
};

const POLL_MS=500,STATUS_MS=15000,POS_KEY='cvb-vps-widget-pos-v1';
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

async function callBackend(backend,method,params,signal){
  const {jobId}=await backend.invoke('start',{method,params});
  let text='',offset=0;
  for(;;){
    if(signal?.aborted)throw new Error('aborted');
    const reply=await backend.invoke('poll',{jobId,offset});
    if(reply.state==='running'){await new Promise(resolve=>setTimeout(resolve,POLL_MS));continue;}
    if(reply.state==='failed')throw Object.assign(new Error(reply.error?.message||'failed'),{code:reply.error?.code});
    text+=reply.chunk;offset=reply.nextOffset;
    if(offset>=reply.total)return JSON.parse(text);
  }
}

function describeStatus(status,locale,unavailableReason){
  const t=TEXT[locale],reasons=REASONS[locale];
  if(!status){
    return {
      kind:'idle',
      pillText:'VPS · '+(unavailableReason?t.short.unavailable:t.short.unknown),
      label:unavailableReason?t.conn.unavailable:t.conn.unknown,
      details:[unavailableReason||t.unknownHint],
    };
  }
  const stale=status.activation?.state==='stale';
  const state=stale?'stale':status.connection?.state||'unknown';
  const kind={connected:'ok',reconnecting:'warn',unavailable:'bad',stale:'warn'}[state]||'idle';
  const route=status.route||{};
  const pillSuffix=state==='connected'&&route.name?route.name:(t.short[state]||t.short.unknown);
  const details=[];
  if(stale)details.push(t.staleHint);
  if(state==='unknown')details.push(t.unknownHint);
  if(route.name)details.push(t.route(route.name,route.kind));
  if(route.match===false)details.push(t.mismatch);
  const sw=route.lastSwitch;
  if(sw?.at&&Date.now()-Date.parse(sw.at)<86400000){
    details.push(t.switched(sw.from,sw.to,reasons[sw.reason]||sw.reason,ago(t,sw.at)));
  }
  return {kind,pillText:'VPS · '+pillSuffix,label:t.conn[state]||t.conn.unknown,details};
}

function readSavedPos(){
  try{
    const raw=localStorage.getItem(POS_KEY);
    if(!raw)return null;
    const pos=JSON.parse(raw);
    if(Number.isFinite(pos?.right)&&Number.isFinite(pos?.bottom))return pos;
  }catch{}
  return null;
}

function savePos(pos){
  try{localStorage.setItem(POS_KEY,JSON.stringify(pos));}catch{}
}

function el(tag,attrs,children){
  const node=document.createElement(tag);
  if(attrs)for(const [k,v] of Object.entries(attrs)){
    if(k==='class')node.className=v;
    else if(k==='on')for(const [ev,fn] of Object.entries(v))node.addEventListener(ev,fn);
    else if(v!==undefined&&v!==null&&v!==false)node.setAttribute(k,v===true?'':String(v));
  }
  if(children)for(const c of (Array.isArray(children)?children:[children])){
    if(c!==null&&c!==undefined&&c!==false)node.append(typeof c==='string'?document.createTextNode(c):c);
  }
  return node;
}

export async function mount(root,api){
  let locale=localeKey(api.locale||document.documentElement.lang||navigator.language);
  let scheme=api.colorScheme==='dark'?'dark':'light';
  let visible=true,expanded=false,polling=false,supported=null,status=null,errorText='',timer=null,stopped=false;
  let pos=readSavedPos()||{right:18,bottom:18};

  const wrap=el('div',{class:'cvbw','data-theme':scheme});
  root.replaceChildren(wrap);

  function applyPos(){
    const maxR=Math.max(12,(window.innerWidth||1280)-140);
    const maxB=Math.max(12,(window.innerHeight||800)-48);
    const r=Math.min(maxR,Math.max(12,Math.round(pos.right)));
    const b=Math.min(maxB,Math.max(12,Math.round(pos.bottom)));
    wrap.style.right=r+'px';
    wrap.style.bottom=b+'px';
  }

  function render(){
    wrap.dataset.theme=scheme;
    if(!visible){wrap.hidden=true;wrap.replaceChildren();return;}
    wrap.hidden=false;
    applyPos();
    const t=TEXT[locale];
    const view=describeStatus(status,locale,errorText);
    const nodes=[];

    if(expanded){
      const lines=view.details.map(line=>el('div',{class:'cvbw-line'},line));
      nodes.push(el('div',{class:'cvbw-card',role:'dialog','aria-label':t.title},[
        el('div',{class:'cvbw-head'},[
          el('div',{class:'cvbw-title-row'},[
            el('span',{class:'cvbw-dot cvbw-dot-'+view.kind}),
            el('span',{class:'cvbw-title'},t.title),
          ]),
          el('span',{class:'cvbw-badge cvbw-badge-'+view.kind},view.label),
        ]),
        el('div',{class:'cvbw-body'},lines),
        el('div',{class:'cvbw-actions'},[
          el('button',{type:'button',class:'cvbw-btn',disabled:polling,on:{click:()=>{void poll(true);}}},polling?t.refreshing:t.refresh),
          el('button',{type:'button',class:'cvbw-btn cvbw-btn-ghost',on:{click:()=>{void hideWidget();}}},t.hide),
          el('button',{type:'button',class:'cvbw-btn cvbw-btn-ghost',on:{click:()=>{expanded=false;render();}}},t.close),
        ]),
      ]));
    }

    let dragging=false,moved=false,startX=0,startY=0,origR=pos.right,origB=pos.bottom;
    const pill=el('button',{
      type:'button',
      class:'cvbw-pill cvbw-pill-'+view.kind,
      title:t.dragHint,
      'aria-expanded':String(expanded),
      'aria-label':view.label+' · '+view.pillText,
      on:{
        pointerdown(ev){
          if(ev.button!==0)return;
          dragging=true;moved=false;startX=ev.clientX;startY=ev.clientY;origR=pos.right;origB=pos.bottom;
          try{pill.setPointerCapture(ev.pointerId);}catch{}
        },
        pointermove(ev){
          if(!dragging)return;
          const dx=ev.clientX-startX,dy=ev.clientY-startY;
          if(!moved&&Math.hypot(dx,dy)<4)return;
          moved=true;
          pos={right:origR-dx,bottom:origB-dy};
          applyPos();
        },
        pointerup(ev){
          if(!dragging)return;
          dragging=false;
          try{pill.releasePointerCapture(ev.pointerId);}catch{}
          if(moved){savePos(pos);return;}
          expanded=!expanded;
          render();
          if(expanded)void poll(true);
        },
        pointercancel(){dragging=false;},
      },
    },[
      el('span',{class:'cvbw-dot cvbw-dot-'+view.kind}),
      el('span',{class:'cvbw-pill-text'},view.pillText),
    ]);
    nodes.push(pill);
    wrap.replaceChildren(...nodes);
  }

  async function hideWidget(){
    visible=false;expanded=false;clearTimeout(timer);timer=null;render();
    try{
      const current=await api.storage.get();
      await api.storage.set({...current,showStatusWidget:false});
    }catch{}
  }

  function schedule(){
    clearTimeout(timer);timer=null;
    if(stopped||!visible||api.signal?.aborted)return;
    timer=setTimeout(()=>{void poll(false);},STATUS_MS);
  }

  async function poll(force){
    if(stopped||!visible||api.signal?.aborted)return;
    if(!force&&document.hidden){schedule();return;}
    if(polling)return;
    polling=true;
    if(expanded)render();
    try{
      if(supported===null||force){
        const found=await api.backend.invoke('locate');
        if(!found?.exists){
          status=null;errorText=TEXT[locale].notReady;supported=false;
          return;
        }
        const info=await callBackend(api.backend,'info',{},api.signal);
        supported=new Set(info.ok?info.result.methods||[]:[]).has('bridge.status');
        errorText='';
      }
      if(supported){
        const reply=await callBackend(api.backend,'bridge.status',{},api.signal);
        if(reply.ok){status=reply.result;errorText='';}
        else{status=null;errorText=reply.error?.message||'';}
      }
    }catch(error){
      if(!api.signal?.aborted){status=null;errorText=error?.message||'';}
    }finally{
      polling=false;
      render();
      schedule();
    }
  }

  function applySettings(values){
    const nextVisible=values?.showStatusWidget!==false;
    const changed=nextVisible!==visible;
    visible=nextVisible;
    if(!visible){expanded=false;clearTimeout(timer);timer=null;render();return;}
    render();
    if(changed)void poll(true);
  }

  try{applySettings(await api.storage.get());}catch{render();}
  const unStorage=api.storage?.onChange?.(values=>applySettings(values));
  const unLocale=api.onLocaleChange?.(next=>{locale=localeKey(next);render();});
  const unScheme=api.onColorSchemeChange?.(next=>{scheme=next==='dark'?'dark':'light';render();});
  const onResize=()=>applyPos();
  const onVis=()=>{if(!document.hidden&&visible)void poll(false);};
  window.addEventListener('resize',onResize);
  document.addEventListener('visibilitychange',onVis);
  const onAbort=()=>{stopped=true;clearTimeout(timer);timer=null;};
  api.signal?.addEventListener?.('abort',onAbort,{once:true});

  if(visible)void poll(true);

  return ()=>{
    stopped=true;
    clearTimeout(timer);timer=null;
    unStorage?.();unLocale?.();unScheme?.();
    window.removeEventListener('resize',onResize);
    document.removeEventListener('visibilitychange',onVis);
    api.signal?.removeEventListener?.('abort',onAbort);
    root.replaceChildren();
  };
}
