import {shellQuote} from './bridge-config.mjs';
import {remoteAdminRequest} from './session-admin.mjs';

export async function remoteClaudeRequest(config,action,options={}){
  const mutating=action==='update';
  const confirmedVersion=typeof options.confirmedVersion==='string'?options.confirmedVersion:undefined;
  const command='python3 -B '+shellQuote(config.remoteRoot+'/claude_admin.py')+' '+shellQuote(config.remoteClaudeExecutable);
  const payload={action,...(confirmedVersion!==undefined?{confirmedVersion}:{})};
  try{
    return await remoteAdminRequest(config,command,payload,{timeoutMs:mutating?360000:45000,...options,mutating});
  }catch(error){
    const unknown=error.code==='RESULT_UNKNOWN';
    const code=unknown?'RESULT_UNKNOWN':'SSH_UNAVAILABLE';
    const message=unknown?'更新已提交，结果未确认。请重新检查 Claude Code 版本。':'无法连接 VPS 的 Claude Code 管理入口。';
    return {apiVersion:1,ok:false,error:{code,message,details:{}}};
  }
}

export function createClaudeInstallation(getConfig,remote=remoteClaudeRequest){
  return async function installation(action,confirmedVersion){
    if(!['check','update'].includes(action))throw Error('无效的 Claude Code 安装操作。');
    if(confirmedVersion!==undefined&&(action!=='update'||typeof confirmedVersion!=='string'||!confirmedVersion.trim()||confirmedVersion.length>128)){
      throw Error('无效的 Claude Code 确认版本。');
    }
    const reply=await remote(getConfig(),action,confirmedVersion!==undefined?{confirmedVersion}:undefined);
    if(!reply.ok)throw Object.assign(Error(reply.error.message),{code:reply.error.code});
    const {installed,latest,updateAvailable,method,canUpdate,confirmationRequired,messageCode,notice,output}=reply.result;
    const allowed=typeof canUpdate==='boolean'?canUpdate:method!=='unknown';
    return {currentVersion:installed,latestVersion:latest??'Unknown',updateAvailable,
      canUpdate:allowed,
      ...(confirmationRequired===true?{confirmationRequired:true}:{}),
      ...(latest===null?{latestVersionKind:'unknown'}:{}),
      ...(typeof messageCode==='string'&&messageCode?{messageCode}:{}),
      ...(notice&&typeof notice==='object'?{notice}:{}),
      ...(output?{message:output}:{})};
  };
}
