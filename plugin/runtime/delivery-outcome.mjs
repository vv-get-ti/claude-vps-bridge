// Only evidence at the submitting boundary can prove non-delivery.
export const HARNESS_ERROR_CODES=new Set([
  'notInstalled','unavailable','authenticationRequired','configurationRequired',
  'credentialAccessRequired','rateLimited','quotaExhausted','sessionNotFound',
  'sessionBusy','checkpointNotFound','unsupported','invalidRequest','invalidState',
  'protocolError','processExited','nativeFailure','internalError',
]);
export function deliveryError(code,message,delivery='unknown'){
  return Object.assign(new Error(message),{code,delivery});
}
export function deliveryOutcome(error){
  return ['not-sent','refused'].includes(error?.delivery)?error.delivery:'unknown';
}
export function normalizeHarnessError(error,fallbackCode='unavailable'){
  const code=HARNESS_ERROR_CODES.has(error?.code)?error.code:fallbackCode;
  const rawMessage=typeof error?.message==='string'?error.message.trim():'';
  const message=rawMessage||'Bridge operation failed';
  const candidate=typeof error?.resetsAt==='string'?error.resetsAt.trim():'';
  const resetsAt=candidate&&candidate.length<=128&&!Number.isNaN(Date.parse(candidate))?candidate:undefined;
  return {code,message,retryable:error?.retryable===true,...(resetsAt?{resetsAt}:{})};
}
export function submissionFailure(error,{submitted=true}={}){
  if(submitted&&deliveryOutcome(error)==='unknown')throw error;
  return {ok:false,error:{...normalizeHarnessError(error),retryable:false}};
}
