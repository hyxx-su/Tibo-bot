import {readLimitedText} from './input.js';

const endpoint='https://codex-reset.com/api/timeline';
const snapshotAge=15*60000;
const observationWindow=30*60000;

function timestamp(value) {
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value))return NaN;
  return Date.parse(value);
}

export function parseResetTimeline(data,now=Date.now()) {
  const updated=timestamp(data?.updated_at);
  if(!Number.isFinite(updated)||Math.abs(now-updated)>snapshotAge||!Array.isArray(data.events)||
    !data.events.length||data.events.length>1000)throw new Error('Invalid reset timeline snapshot');
  if(data.filters&&(data.filters.group!=='all'||data.filters.preview!=null||data.filters.from!=null||data.filters.to!=null))
    throw new Error('Filtered reset timeline snapshot');

  const candidates=[],observations=[];
  for(const row of data.events){
    if(typeof row?.id!=='string'||typeof row.group!=='string'||typeof row.type!=='string'||
      typeof row.source!=='string'||typeof row.scope!=='string'||
      typeof row.confirmed!=='boolean'||typeof row.preview!=='boolean'||!Number.isFinite(timestamp(row.announced_at)))
      throw new Error('Invalid reset timeline row');
    if(row.preview||row.scope!=='global'||row.type!==row.group||!['reset','credits'].includes(row.group))continue;
    if(!/^\d{17,20}$/.test(row.id)||row.url!=='https://x.com/thsottiaux/status/'+row.id)continue;
    const type=row.group==='reset'?'regular':'banked';
    if(type==='banked'&&row.reset_kind!=='banked'&&row.banked_grant!==true)continue;
    const announced=timestamp(row.announced_at);
    if(announced>now+60000)throw new Error('Future reset timeline row');
    if(row.source==='operator-observed'){
      const observed=timestamp(row.observed_at);
      if(row.confirmed&&row.announcement_state==='announced'&&row.observation_result==='reset_observed'&&
        Number.isFinite(observed)&&observed<=now+60000)observations.push({id:row.id,type,observed});
      continue;
    }
    if(row.source!=='live'&&row.source!=='archive')continue;
    // 관측 시각이 원래 예고 글의 시각을 대신한 행은 완료 공지로 사용할 수 없다.
    const published=Number(BigInt(row.id)>>22n)+1288834974657;
    if(Math.abs(published-announced)>=1000)continue;
    const confirmed=row.confirmed&&(type==='regular'?row.announcement_state==='announced':
      row.banked_state==='available'||(row.banked_grant===true&&(!row.banked_state||row.banked_state==='unknown')));
    if(confirmed||(!row.confirmed&&row.source==='live'))candidates.push({row,type,announced,confirmed});
  }

  const events=new Map();
  for(const {row,type,announced,confirmed} of candidates){
    // 관측 행은 전날 예고 ID를 가리킬 수 있다. 최종 판별기는 완료 원문이 그 ID를 직접 인용했는지 확인한다.
    const observationPostIds=confirmed?[]:observations.filter(item=>item.type===type&&BigInt(item.id)<BigInt(row.id)&&
      Math.abs(item.observed-announced)<=observationWindow).map(item=>item.id);
    if(!confirmed&&!observationPostIds.length)continue;
    const key=`site:${type}:${row.id}`;
    if(!events.has(key)||confirmed)events.set(key,{key,id:row.id,type,sourceType:'timeline_x',
      announcedAt:new Date(announced).toISOString(),url:row.url,...(observationPostIds.length?{observationPostIds}:{})});
  }
  return [...events.values()];
}

export async function collectResetTimeline(now=Date.now()) {
  const response=await fetch(endpoint,{redirect:'manual',signal:AbortSignal.timeout(10000),
    headers:{'User-Agent':'TiboBot/0.1 (+https://github.com/hyxx-su/Tibo-bot)'}});
  if(!response.ok){
    await response.body?.cancel();
    const error=new Error('Reset timeline unavailable');
    if(response.status===429){
      const header=response.headers.get('Retry-After');
      const seconds=header&&/^\d+$/.test(header)?Number(header):Math.ceil((Date.parse(header)-now)/1000);
      error.retryAfter=Number.isFinite(seconds)?Math.min(86400,Math.max(60,seconds)):60;
    }
    throw error;
  }
  return parseResetTimeline(JSON.parse(await readLimitedText(response,1024*1024)),now);
}
