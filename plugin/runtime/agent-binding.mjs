import path from 'node:path';
import {scanAgentArgv,optionValue as strictOptionValue} from './agent-argv.mjs';
const fail=(code,message)=>{throw Object.assign(Error(message),{code});};
export function optionValue(argv,flag){
  return strictOptionValue(argv,flag);
}
export function boundAgentArguments(argv,{parentThread,cwd}){
  const scanned=scanAgentArgv(argv);
  const result=[];
  for(const token of scanned.tokens){
    if(token.kind==='option'&&token.inline&&(token.name==='--cwd'||token.name==='--parent-thread')){
      if(token.missing)fail('INVALID_ARGUMENT','Invalid or repeated '+token.name);
      result.push(token.name,token.value);
    }else if(token.kind==='option'&&!token.inline&&token.valueIndex!==null){
      result.push(argv[token.index],argv[token.valueIndex]);
    }else if(token.kind==='option'){
      result.push(argv[token.index]);
    }else if(token.kind==='help'){
      result.push(token.raw);
    }else{
      result.push(token.value);
    }
  }
  const explicit=optionValue(result,'--parent-thread');
  if(parentThread&&explicit&&explicit!==parentThread)fail('PARENT_MISMATCH','父线程必须是当前会话绑定，不能覆盖为其他会话');
  const parent=parentThread||explicit;
  if(!parent)fail('PARENT_THREAD_REQUIRED','当前会话缺少父线程绑定；请重新打开会话，或显式提供 --parent-thread');
  const command=scanned.positionals[0]?.value,subcommand=scanned.positionals[1]?.value;
  if(command==='delegate'&&subcommand==='start'&&!scanned.help){
    const selected=optionValue(result,'--cwd');
    const key=value=>path.win32.resolve(value).replace(/[\\/]+$/,'').toLowerCase();
    if(selected&&(!path.win32.isAbsolute(selected)||key(selected)!==key(cwd)))fail('PROJECT_MISMATCH','Delegate into the selected project or its explicit managed worktree');
    if(!selected)result.push('--cwd',cwd);
    if(!explicit)result.push('--parent-thread',parent);
  }
  return {argv:result,parentThread:parent};
}
