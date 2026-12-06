// Cross-platform floating connection status widget for Claude VPS Sessions (Desktop & Web).
// Zero-spawn passive status (< 1 ms in-process reads, near-zero CPU) + one-click live SSH
// RTT probe (bridge.probe), full-viewport smooth drag, quadrant auto-flip & 22px dot mode.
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
    title:'Claude VPS 状态',
    days:n=>n+' 天前',hours:n=>n+' 小时前',minutes:n=>n+' 分钟前',now:'刚刚',inMinutes:n=>n+' 分钟后',
    conn:{connected:'已连接',ready:'已就绪',reconnecting:'正在重连',unavailable:'连接不可用',unknown:'未检测',stale:'待重启生效'},
    short:{connected:'已连接',ready:'就绪',reconnecting:'重连中',unavailable:'不可用',unknown:'VPS',stale:'待生效'},
    readyHint:'插件已激活（待机中），点「立即测速」实时检测延迟与连通性。',
    unknownHint:'尚未记录活动连接，点「立即测速」验证 VPS 是否连通。',
    staleHint:'已安装新版本，执行 codexhost stop 后重新打开 CodexHost 生效。',
    notReady:'尚未检测到已安装的 Claude VPS Bridge（或未配置桥接目录）。',
    route:(n,k)=>'当前线路：'+n+(k&&k!==n?'（'+k+'）':''),
    latency:ms=>'实测延迟：'+ms+' ms',
    probedAt:w=>'检测于 '+w,
    probeFailed:r=>'连通失败'+(r?'（'+r+'）':''),
    mismatch:'实际入口与预期线路不一致',
    switched:(a,b,r,w)=>'最近切换：'+(a||'?')+' → '+(b||'?')+(r?'（'+r+'）':'')+' · '+w,
    probe:'立即测速',probing:'测速中…',miniOn:'缩成圆点',miniOff:'显示文字',hide:'隐藏',close:'收起',
    dragHint:'按住可拖动到任意位置；点击展开/测速',
  },
  en:{
    title:'Claude VPS Status',
    days:n=>n+' d ago',hours:n=>n+' h ago',minutes:n=>n+' min ago',now:'just now',inMinutes:n=>n+' min',
    conn:{connected:'Connected',ready:'Ready',reconnecting:'Reconnecting',unavailable:'Unavailable',unknown:'Idle',stale:'Update pending'},
    short:{connected:'Online',ready:'Ready',reconnecting:'Reconnecting',unavailable:'Offline',unknown:'VPS',stale:'Pending'},
    readyHint:'Plugin active in standby. Click "Test link" for live reachability & RTT.',
    unknownHint:'No active link recorded yet. Click "Test link" to check connectivity.',
    staleHint:'A newer version is installed. Run codexhost stop and reopen CodexHost.',
    notReady:'Claude VPS Bridge was not found. Check the plugin directory in extension settings.',
    route:(n,k)=>'Route: '+n+(k&&k!==n?' ('+k+')':''),
    latency:ms=>'Live RTT: '+ms+' ms',
    probedAt:w=>'Tested '+w,
    probeFailed:r=>'Unreachable'+(r?' ('+r+')':''),
    mismatch:'Observed ingress differs from the route',
    switched:(a,b,r,w)=>'Last switch: '+(a||'?')+' → '+(b||'?')+(r?' ('+r+')':'')+' · '+w,
    probe:'Test link',probing:'Testing…',miniOn:'Dot mode',miniOff:'Show label',hide:'Hide',close:'Close',
    dragHint:'Drag anywhere; click for details or test',
  },
};

const STATUS_MS=25000,EDGE=8,DEFAULT_EDGE=12;
const POS_KEY='cvb-vps-widget-pos-v3',LEGACY_POS_KEY='cvb-vps-widget-xy-v2',MINI_KEY='cvb-vps-widget-mini-v1';
const DEFAULT_ANCHOR={ax:'right',ox:DEFAULT_EDGE,ay:'bottom',oy:DEFAULT_EDGE};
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

async function callJob(backend,method,params,signal){
  const {jobId}=await backend.invoke('start',{method,params});
  let text='',offset=0,tries=0;
  for(;;){
    if(signal?.aborted)throw new Error('aborted');
    const reply=await backend.invoke('poll',{jobId,offset});
    if(reply.state==='running'){
      const delay=tries<4?80:tries<10?180:350;
      tries++;
      await new Promise(resolve=>setTimeout(resolve,delay));
      continue;
    }
    if(reply.state==='failed')throw Object.assign(new Error(reply.error?.message||'failed'),{code:reply.error?.code});
    text+=reply.chunk;offset=reply.nextOffset;
    if(offset>=reply.total)return JSON.parse(text);
  }
}

function describeStatus(status,locale,unavailableReason){
  const t=TEXT[locale],reasons=REASONS[locale];
  if(!status||status.found===false){
    return {
      kind:unavailableReason?'bad':'idle',
      pillText:'VPS',
      label:unavailableReason?t.conn.unavailable:t.conn.unknown,
      details:[unavailableReason||t.notReady],
    };
  }
  const stale=status.activation?.state==='stale';
  const state=stale?'stale':status.connection?.state||'unknown';
  const kind={connected:'ok',ready:'ready',reconnecting:'warn',unavailable:'bad',stale:'warn'}[state]||'idle';
  const route=status.route||{};
  const rttMs=status.connection?.rttMs;
  let pillText='VPS';
  if(state==='connected'&&Number.isFinite(rttMs))pillText=rttMs+' ms';
  else if(state==='connected'&&route.name)pillText=route.name;
  else if(state==='ready')pillText='VPS · '+t.short.ready;
  else if(state!=='unknown')pillText='VPS · '+(t.short[state]||t.short.unknown);
  const details=[];
  if(stale)details.push(t.staleHint);
  else if(state==='ready')details.push(t.readyHint);
  else if(state==='unknown')details.push(t.unknownHint);
  if(Number.isFinite(rttMs)&&state==='connected')details.push(t.latency(rttMs));
  if(status.probe?.reachable===false)details.push(t.probeFailed(reasons[status.probe.reason]||status.probe.reason));
  if(route.name)details.push(t.route(route.name,route.kind));
  if(route.match===false)details.push(t.mismatch);
  const sw=route.lastSwitch;
  if(sw?.at&&Date.now()-Date.parse(sw.at)<86400000){
    details.push(t.switched(sw.from,sw.to,reasons[sw.reason]||sw.reason,ago(t,sw.at)));
  }
  if(status.probe?.checkedAt)details.push(t.probedAt(ago(t,status.probe.checkedAt)));
  return {kind,pillText,label:t.conn[state]||t.conn.unknown,details};
}

function readSavedAnchor(){
  try{
    const raw=localStorage.getItem(POS_KEY);
    if(!raw)return null;
    const a=JSON.parse(raw);
    if((a?.ax==='left'||a?.ax==='right')&&(a?.ay==='top'||a?.ay==='bottom')
      &&Number.isFinite(a?.ox)&&Number.isFinite(a?.oy)){
      return {ax:a.ax,ox:Math.max(EDGE,Math.round(a.ox)),ay:a.ay,oy:Math.max(EDGE,Math.round(a.oy))};
    }
  }catch{}
  return null;
}
function readLegacyPos(){
  try{
    const raw=localStorage.getItem(LEGACY_POS_KEY);
    if(!raw)return null;
    const pos=JSON.parse(raw);
    if(Number.isFinite(pos?.x)&&Number.isFinite(pos?.y))return pos;
  }catch{}
  return null;
}
function saveAnchor(a){try{localStorage.setItem(POS_KEY,JSON.stringify(a));}catch{}}
function readMini(){try{return localStorage.getItem(MINI_KEY)==='1';}catch{return false;}}
function saveMini(flag){try{localStorage.setItem(MINI_KEY,flag?'1':'0');}catch{}}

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
  let visible=true,expanded=false,mini=readMini(),probing=false,status=null,errorText='',timer=null,stopped=false;
  let dragging=false,pendingRender=false,dragMoved=false,startX=0,startY=0,origX=0,origY=0;
  let pillEl=null,positioned=false;
  let currentXY={x:EDGE,y:EDGE};

  const wrap=el('div',{class:'cvbw','data-theme':scheme});
  root.replaceChildren(wrap);

  function readCssPx(node,prop){
    try{
      const val=Number.parseFloat(getComputedStyle(node).getPropertyValue(prop));
      return Number.isFinite(val)&&val>0?val:0;
    }catch{return 0;}
  }

  function viewport(){
    const w=window.innerWidth||0,h=window.innerHeight||0;
    return {w,h,valid:w>=120&&h>=120};
  }

  function pillSize(){
    const rect=pillEl?.getBoundingClientRect?.();
    if(rect&&rect.width>0&&rect.height>0)return {w:Math.ceil(rect.width),h:Math.ceil(rect.height)};
    return mini?{w:22,h:22}:{w:104,h:22};
  }

  function topSafeInset(){
    const docEl=document.documentElement;
    const fullscreen=Boolean(document.fullscreenElement||docEl?.hasAttribute?.('data-fullscreen'));
    let inset=0;
    if(!fullscreen){
      if(docEl){
        inset=Math.max(inset,readCssPx(docEl,'--dsh-frame-top-clearance'));
        if(docEl.hasAttribute('data-windows-titlebar')){
          inset=Math.max(inset,readCssPx(docEl,'--dsh-windows-titlebar-height')||36);
        }
        if(docEl.getAttribute('data-platform')==='darwin'){
          inset=Math.max(inset,48);
        }
      }
      const caption=document.getElementById('codexhost-win-caption');
      if(caption){
        const rect=caption.getBoundingClientRect?.();
        if(rect&&rect.height>0&&rect.bottom>0)inset=Math.max(inset,Math.ceil(rect.bottom));
      }
      const envBar=readCssPx(wrap,'scroll-padding-top');
      if(envBar>0)inset=Math.max(inset,Math.ceil(envBar));
      try{
        const wco=navigator.windowControlsOverlay;
        if(wco?.visible){
          const rect=wco.getTitlebarAreaRect?.();
          if(rect&&rect.height>0)inset=Math.max(inset,Math.ceil(rect.bottom||rect.height));
        }
      }catch{}
      if(api.hostTarget==='desktop'&&inset===0)inset=40;
    }
    return Math.ceil(inset)+EDGE;
  }

  function clampXY(rawX,rawY,vp,size){
    const minX=EDGE;
    const maxX=Math.max(minX,vp.w-size.w-EDGE);
    const minY=Math.min(topSafeInset(),Math.max(EDGE,vp.h-size.h-EDGE));
    const maxY=Math.max(minY,vp.h-size.h-EDGE);
    return {
      x:Math.min(maxX,Math.max(minX,Math.round(rawX))),
      y:Math.min(maxY,Math.max(minY,Math.round(rawY))),
    };
  }

  function anchorToXY(a,vp,size){
    const rawX=a.ax==='right'?vp.w-size.w-a.ox:a.ox;
    const rawY=a.ay==='bottom'?vp.h-size.h-a.oy:a.oy;
    return clampXY(rawX,rawY,vp,size);
  }

  function xyToAnchor(x,y,vp,size){
    const cx=x+size.w/2,cy=y+size.h/2;
    const ax=cx>=vp.w/2?'right':'left';
    const ay=cy>=vp.h/2?'bottom':'top';
    return {
      ax,
      ox:Math.max(EDGE,Math.round(ax==='right'?vp.w-size.w-x:x)),
      ay,
      oy:Math.max(EDGE,Math.round(ay==='bottom'?vp.h-size.h-y:y)),
    };
  }

  function initAnchor(){
    const saved=readSavedAnchor();
    if(saved)return saved;
    const legacy=readLegacyPos();
    if(legacy){
      const vp=viewport();
      const minTop=topSafeInset();
      if(vp.valid&&legacy.y>=minTop){
        const migrated=xyToAnchor(legacy.x,legacy.y,vp,pillSize());
        saveAnchor(migrated);
        return migrated;
      }
      // Rescue legacy coordinates that were trapped behind window titlebar/caption controls.
      saveAnchor(DEFAULT_ANCHOR);
      return {...DEFAULT_ANCHOR};
    }
    return {...DEFAULT_ANCHOR};
  }

  let anchor=initAnchor();

  function setPosition(xy,vp,size){
    currentXY=xy;
    positioned=true;
    wrap.style.left=xy.x+'px';
    wrap.style.top=xy.y+'px';
    wrap.dataset.vpos=xy.y+size.h/2<vp.h/2?'top':'bottom';
    wrap.dataset.hpos=xy.x+size.w/2<vp.w/2?'left':'right';
  }

  function applyPos(){
    if(document.hidden&&positioned)return;
    const vp=viewport();
    if(!vp.valid)return;
    const size=pillSize();
    setPosition(anchorToXY(anchor,vp,size),vp,size);
  }

  function finishDrag(persist){
    if(!dragging)return false;
    dragging=false;
    const moved=dragMoved;
    dragMoved=false;
    if(moved&&persist){
      const vp=viewport();
      if(vp.valid){
        anchor=xyToAnchor(currentXY.x,currentXY.y,vp,pillSize());
        saveAnchor(anchor);
      }
    }
    return moved;
  }

  function render(){
    if(dragging){pendingRender=true;return;}
    wrap.dataset.theme=scheme;
    if(!visible){wrap.hidden=true;wrap.replaceChildren();pillEl=null;return;}
    wrap.hidden=false;
    const t=TEXT[locale];
    const view=describeStatus(status,locale,errorText);
    const nodes=[];

    const pill=el('button',{
      type:'button',
      class:'cvbw-pill cvbw-pill-'+view.kind+(mini?' cvbw-pill-mini':''),
      title:[view.label,...view.details,t.dragHint].join('\n'),
      'aria-expanded':String(expanded),
      'aria-label':view.label+' · '+view.pillText,
      on:{
        pointerdown(ev){
          if(ev.button!==0)return;
          ev.preventDefault();
          dragging=true;dragMoved=false;startX=ev.clientX;startY=ev.clientY;origX=currentXY.x;origY=currentXY.y;
          try{pill.setPointerCapture(ev.pointerId);}catch{}
        },
        pointermove(ev){
          if(!dragging)return;
          const dx=ev.clientX-startX,dy=ev.clientY-startY;
          if(!dragMoved&&Math.hypot(dx,dy)<4)return;
          dragMoved=true;
          if(expanded){expanded=false;wrap.querySelector?.('.cvbw-card')?.remove?.();pill.setAttribute('aria-expanded','false');}
          const vp=viewport();
          if(!vp.valid)return;
          const size=pillSize();
          setPosition(clampXY(origX+dx,origY+dy,vp,size),vp,size);
        },
        pointerup(ev){
          if(!dragging)return;
          try{pill.releasePointerCapture(ev.pointerId);}catch{}
          const moved=finishDrag(true);
          if(moved){
            if(pendingRender){pendingRender=false;render();}
            return;
          }
          pendingRender=false;
          expanded=!expanded;
          render();
          if(expanded)void readStatus();
        },
        pointercancel(){
          if(!dragging)return;
          finishDrag(true);
          if(pendingRender){pendingRender=false;render();}
        },
        keydown(ev){
          if(ev.key==='Enter'||ev.key===' '){
            ev.preventDefault();
            expanded=!expanded;
            render();
            if(expanded)void readStatus();
          }
        },
      },
    },mini
      ?[el('span',{class:'cvbw-dot cvbw-dot-'+view.kind})]
      :[el('span',{class:'cvbw-dot cvbw-dot-'+view.kind}),el('span',{class:'cvbw-pill-text'},view.pillText)]
    );
    pillEl=pill;
    nodes.push(pill);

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
          el('button',{type:'button',class:'cvbw-btn cvbw-btn-primary',disabled:probing,on:{click:()=>{void runProbe();}}},probing?t.probing:t.probe),
          el('button',{type:'button',class:'cvbw-btn',on:{click:()=>{mini=!mini;saveMini(mini);render();}}},mini?t.miniOff:t.miniOn),
          el('button',{type:'button',class:'cvbw-btn cvbw-btn-ghost',on:{click:()=>{void hideWidget();}}},t.hide),
          el('button',{type:'button',class:'cvbw-btn cvbw-btn-ghost',on:{click:()=>{expanded=false;render();}}},t.close),
        ]),
      ]));
    }

    wrap.replaceChildren(...nodes);
    applyPos();
    if(typeof requestAnimationFrame==='function')requestAnimationFrame(()=>{if(!stopped&&visible&&!dragging)applyPos();});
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
    timer=setTimeout(()=>{void readStatus();},STATUS_MS);
  }

  // Zero-spawn < 1 ms status check; never starts node.exe in the background.
  async function readStatus(){
    if(stopped||!visible||api.signal?.aborted)return;
    if(document.hidden){schedule();return;}
    try{
      const next=await api.backend.invoke('status');
      status=next;
      errorText=next?.found===false?TEXT[locale].notReady:'';
    }catch(error){
      if(!api.signal?.aborted){status=null;errorText=error?.message||'';}
    }finally{
      render();
      schedule();
    }
  }

  async function runProbe(){
    if(probing||stopped||api.signal?.aborted)return;
    probing=true;render();
    try{
      await callJob(api.backend,'bridge.probe',{},api.signal);
    }catch(error){
      if(!api.signal?.aborted)errorText=error?.message||'';
    }finally{
      probing=false;
      await readStatus();
    }
  }

  function applySettings(values){
    const nextVisible=values?.showStatusWidget!==false;
    const changed=nextVisible!==visible;
    visible=nextVisible;
    if(!visible){expanded=false;clearTimeout(timer);timer=null;render();return;}
    render();
    if(changed)void readStatus();
  }

  try{applySettings(await api.storage.get());}catch{render();}
  const unStorage=api.storage?.onChange?.(values=>applySettings(values));
  const unLocale=api.onLocaleChange?.(next=>{locale=localeKey(next);render();});
  const unScheme=api.onColorSchemeChange?.(next=>{scheme=next==='dark'?'dark':'light';render();});
  const onResize=()=>{if(!dragging)applyPos();};
  const onVis=()=>{if(!document.hidden&&visible){applyPos();void readStatus();}};
  const onKeyDown=ev=>{if(ev.key==='Escape'&&expanded){expanded=false;render();}};
  const chromeObserver=typeof MutationObserver==='function'&&document.documentElement
    ?new MutationObserver(()=>{if(!dragging)applyPos();})
    :null;
  chromeObserver?.observe(document.documentElement,{attributes:true,attributeFilter:['style','data-windows-titlebar','data-fullscreen','data-platform']});
  window.addEventListener('resize',onResize);
  window.addEventListener('focus',onVis);
  document.addEventListener('visibilitychange',onVis);
  document.addEventListener('keydown',onKeyDown);
  const onAbort=()=>{stopped=true;clearTimeout(timer);timer=null;};
  api.signal?.addEventListener?.('abort',onAbort,{once:true});

  if(visible)void readStatus();

  return ()=>{
    stopped=true;
    clearTimeout(timer);timer=null;
    chromeObserver?.disconnect();
    unStorage?.();unLocale?.();unScheme?.();
    window.removeEventListener('resize',onResize);
    window.removeEventListener('focus',onVis);
    document.removeEventListener('visibilitychange',onVis);
    document.removeEventListener('keydown',onKeyDown);
    api.signal?.removeEventListener?.('abort',onAbort);
    root.replaceChildren();
  };
}
