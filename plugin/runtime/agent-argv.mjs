// Shared CodexHost CLI argument scanner matching upstream delegation-cli-options.ts.
const FREE_TEXT_OPTIONS=new Set(['--task','--task-name','--message','--content','--note']);
const BOOLEAN_SWITCH_OPTIONS=new Set(['--interrupt','--notice','--clear']);

export function normalizeThreadRef(value){
  if(typeof value!=='string'||!value)return null;
  if(value.startsWith('codex://threads/')){
    const rest=value.slice('codex://threads/'.length);
    return rest.split('?')[0]||null;
  }
  if(value.startsWith('thread://')){
    const [id,query]=value.slice('thread://'.length).split('?');
    if(!id)return null;
    if(query&&query!=='hostId=local')return value;
    return id;
  }
  return value;
}

export function consumesNextArgument(argument,next){
  if(typeof argument!=='string'||!argument.startsWith('--')||argument.includes('='))return false;
  if(BOOLEAN_SWITCH_OPTIONS.has(argument))return false;
  if(FREE_TEXT_OPTIONS.has(argument))return true;
  return next!==undefined&&!String(next).startsWith('--');
}

export function scanAgentArgv(argv){
  const tokens=[],positionals=[],options=new Map();
  let help=false;
  for(let index=0;index<argv.length;index++){
    const raw=argv[index];
    if(typeof raw!=='string')continue;
    if(raw==='--help'||raw==='-h'){
      help=true;
      tokens.push({kind:'help',index,raw});
      continue;
    }
    if(!raw.startsWith('--')){
      positionals.push({value:raw,index});
      tokens.push({kind:'positional',index,value:raw});
      continue;
    }
    const eq=raw.indexOf('=');
    const name=eq===-1?raw:raw.slice(0,eq);
    const start=index;
    let value,valueIndex=null,missing=false;
    if(eq!==-1){
      value=raw.slice(eq+1);
      if(!value&&!FREE_TEXT_OPTIONS.has(name))missing=true;
    }else if(BOOLEAN_SWITCH_OPTIONS.has(name)){
      value='true';
    }else if(consumesNextArgument(raw,argv[index+1])){
      value=argv[index+1];
      valueIndex=index+1;
      index+=1;
    }else{
      missing=true;
    }
    const entry={kind:'option',name,value,index:start,valueIndex,inline:eq!==-1,missing};
    tokens.push(entry);
    const list=options.get(name)??[];
    list.push(entry);
    options.set(name,list);
  }
  return {tokens,positionals,options,help};
}

export function hasHelpFlag(argv){
  return scanAgentArgv(argv).help;
}

export function optionValue(argv,flag,{allowEmpty=false}={}){
  const entries=scanAgentArgv(argv).options.get(flag)??[];
  if(entries.length>1||entries.some(e=>e.missing||(!allowEmpty&&!e.value)))throw Object.assign(Error('Invalid or repeated '+flag),{code:'INVALID_ARGUMENT'});
  return entries[0]?.value;
}

export function hasBooleanSwitch(argv,flag){
  const entries=scanAgentArgv(argv).options.get(flag)??[];
  if(!entries.length)return false;
  const last=entries[entries.length-1];
  if(last.missing)return false;
  return last.value!=='false';
}

export function firstThreadArg(argv){
  const {positionals}=scanAgentArgv(argv);
  if(positionals[0]?.value!=='thread'||positionals.length<3)return null;
  return normalizeThreadRef(positionals[2].value);
}
