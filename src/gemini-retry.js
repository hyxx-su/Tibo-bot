import {readLimitedText} from './input.js';

export function parseRetryAfter(value,now=Date.now(),maxSeconds=86400) {
  if(typeof value!=='string'&&typeof value!=='number')return 0;
  const text=String(value).trim();
  if(/^\d+(?:\.\d+)?$/.test(text)){
    const seconds=Math.ceil(Number(text));
    return Number.isSafeInteger(seconds)?Math.min(maxSeconds,seconds):0;
  }
  // Date.parse는 음수와 지수 표기 등도 날짜로 해석하므로 HTTP 날짜의 요일을 확인한다.
  if(!/^(?:Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)[, ]/i.test(text))return 0;
  const seconds=(Date.parse(text)-now)/1000;
  return Number.isFinite(seconds)?Math.min(maxSeconds,Math.max(0,Math.ceil(seconds))):0;
}

export async function geminiRetryAfter(response,maxSeconds=86400) {
  const now=Date.now();
  let delay=parseRetryAfter(response.headers.get('Retry-After'),now,maxSeconds);
  try{
    if(response.status===429||response.status===503){
      const payload=JSON.parse(await readLimitedText(response,16384));
      const details=payload?.error?.details;
      for(const detail of Array.isArray(details)?details:[]){
        if(detail?.['@type']!=='type.googleapis.com/google.rpc.RetryInfo'||typeof detail.retryDelay!=='string')continue;
        const duration=/^(\d+(?:\.\d{1,9})?)s$/.exec(detail.retryDelay);
        if(duration)delay=Math.max(delay,parseRetryAfter(duration[1],now,maxSeconds));
      }
    }else{
      await response.body?.cancel();
    }
  }catch{
    // 본문이 손상되거나 읽기 제한을 넘어도 원래 HTTP 상태와 헤더 대기값은 유효하다.
  }
  return delay;
}
