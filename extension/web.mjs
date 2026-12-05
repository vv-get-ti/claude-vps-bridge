// Web & Standalone Desktop Shell entry for Claude VPS Sessions.
// Registers a native right-sidebar workspace tab when the host provides it.
import {mount} from './page.mjs';

export function activate(api){
  if(!api.rightSidebar?.registerTab)return;
  const unregister=api.rightSidebar.registerTab({
    id:'vps-sessions',
    title:{en:'VPS Sessions','zh-CN':'VPS 会话'},
    description:{en:'Inspect VPS connection, relays, Claude Code version and sessions.','zh-CN':'查看 VPS 连接状态、relay、Claude Code 版本与会话。'},
    icon:api.assets?.url('images/icon.png'),
    showInGuide:true,
    pinInStrip:false,
    render(container,context){
      const listeners=new Set();
      const readLocale=()=>container.lang||document.documentElement.lang||navigator.language;
      let observer;
      if(typeof MutationObserver==='function'){
        observer=new MutationObserver(()=>{const next=readLocale();for(const cb of listeners)cb(next);});
        observer.observe(container,{attributes:true,attributeFilter:['lang']});
      }
      const dispose=mount(container,{
        backend:api.backend,
        assets:api.assets,
        colorScheme:api.colorScheme,
        onColorSchemeChange:api.onColorSchemeChange,
        signal:context.signal,
        locale:readLocale(),
        onLocaleChange(cb){listeners.add(cb);return ()=>listeners.delete(cb);},
      });
      return ()=>{observer?.disconnect();listeners.clear();return dispose?.();};
    },
  });
  return ()=>{unregister();};
}
