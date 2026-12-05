import {scanAgentArgv,optionValue} from './agent-argv.mjs';

export async function executeAgentCli(argv,run){
  const scanned=scanAgentArgv(argv);
  const help=scanned.help;
  const format=optionValue(argv,'--format')??'json';
  if(!['json','compact','text'].includes(format))throw Object.assign(new Error('--format must be json, compact or text'),{code:'INVALID_ARGUMENT'});
  const command=scanned.positionals[0]?.value,subcommand=scanned.positionals[1]?.value;
  const tracked=!help&&(command==='delegate'&&subcommand==='start'||command==='thread'&&['send','read','wait'].includes(subcommand));
  let actual=argv;
  // json and compact are both JSON carrying thread and status; only text must be
  // replaced. Keeping compact avoids returning a full Thread export to the model.
  if(tracked&&format==='text'){
    const skip=new Set();
    for(const entry of scanned.options.get('--format')??[]){
      skip.add(entry.index);
      if(entry.valueIndex!==null)skip.add(entry.valueIndex);
    }
    actual=argv.filter((_,index)=>!skip.has(index));
    actual.push('--format','json');
  }
  // run rejects on a nonzero exit. A presentation choice cannot change admission.
  const {stdout}=await run(actual);
  if(help||!tracked&&format==='text')return {text:stdout};
  try{return JSON.parse(stdout);}
  catch(error){
    if(!tracked)return {text:stdout};
    throw error;
  }
}
