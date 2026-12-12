import {readLimitedText} from './input.js';

const account='thsottiaux';
const headers={'User-Agent':'TiboBot/0.1 (+https://github.com/hyxx-su/Tibo-bot)'};
const postTime=id=>Number(BigInt(id)>>22n)+1288834974657;
const validId=id=>typeof id==='string'&&/^[1-9]\d{16,19}$/.test(id);
const original=id=>'https://x.com/'+account+'/status/'+id;

async function json(url,signal){
  const response=await fetch(url,{headers,redirect:'manual',signal});
  if(!response.ok){
    await response.body?.cancel();
    throw new Error('Supplement unavailable');
  }
  return JSON.parse(await readLimitedText(response,512*1024));
}

// 피드는 누락 후보 ID를 찾는 데만 쓴다. 외부 분류와 본문은 알림 근거로 전달하지 않는다.
async function radarIds(now){
  const feed=await json('https://codex-reset.com/api/feed',AbortSignal.timeout(4000));
  const fetched=Date.parse(feed?.fetched_at);
  if(feed?.version!==1||feed.profile?.handle!==account||feed.stale!==false||!Number.isFinite(fetched)||
    Math.abs(now-fetched)>15*60000||!Array.isArray(feed.tweets)||!Array.isArray(feed.radar_context))
    throw new Error('Invalid Tibo snapshot');
  const ids=new Set();
  for(const item of [...feed.tweets,...feed.radar_context]){
    if(!validId(item?.id)||item.url!==original(item.id))continue;
    const at=postTime(item.id);
    if(at>now||now-at>48*3600000||!(Math.abs(at-Date.parse(item.at))<1000))continue;
    ids.add(item.id);
  }
  return [...ids].sort((a,b)=>postTime(b)-postTime(a)).slice(0,40);
}

async function resetIds(now){
  const status=await json('https://codex-resets.com/api/v1/status',AbortSignal.timeout(4000));
  const generated=Date.parse(status?.meta?.generated_at);
  if(status?.meta?.api_version!=='v1'||!Number.isFinite(generated)||Math.abs(now-generated)>15*60000||!status.data)
    throw new Error('Invalid reset status');
  return [status.data.scheduled_reset,status.data.latest_reset].filter(row=>{
    if(!validId(row?.id)||row.source?.type!=='x_post'||row.source.author!==account||row.source.url!==original(row.id))return false;
    const at=postTime(row.id);
    return at<=now&&now-at<=48*3600000&&Math.abs(at-Date.parse(row.announced_at))<1000;
  }).map(row=>row.id);
}

export async function tiboFeedIds(now){
  // 두 목록의 상태 판정은 사용하지 않는다. 예정과 완료는 실제 원문 분석을 거쳐 구분한다.
  const radar=await radarIds(now).catch(()=>null);
  const resets=await resetIds(now).catch(()=>null);
  if(!radar&&!resets)throw new Error('No valid Tibo snapshot');
  return [...new Set([...(resets??[]),...(radar??[])])];
}

export function profilePost(tweet,author,id){
  const media=Boolean(tweet?.media?.all?.length);
  if(!/^[a-z0-9_]{1,15}$/.test(author??'')||!validId(id)||tweet?.id!==id||tweet.author?.screen_name?.toLowerCase()!==author||
    tweet.url?.toLowerCase()!=='https://x.com/'+author+'/status/'+id||tweet.reposted_by||
    typeof tweet.text!=='string'||/^RT @/i.test(tweet.text)||(!tweet.text.trim()&&!media&&!tweet.quote)||tweet.text.length>16000||
    !(Math.abs(postTime(id)-tweet.created_timestamp*1000)<1000))return null;
  return {id,author,text:tweet.text,date:new Date(postTime(id)).toISOString(),...(media?{hasMedia:true}:{})};
}

function plain(text){
  return text.replace(/https?:\/\/\S+|pic\.twitter\.com\/\w+/g,'').replace(/\s+/g,' ').trim();
}

export async function verifiedTiboPost(id,signal,profileId){
  if(!validId(id))return null;
  const url=original(id);
  const embed=await json('https://publish.x.com/oembed?url='+encodeURIComponent(url)+'&omit_script=true',signal);
  if(embed?.url!==url||embed.author_url!=='https://x.com/'+account||typeof embed.html!=='string')return null;
  const body=embed.html.match(/<p\b[^>]*>(.*?)<\/p>/is)?.[1];
  if(!body)return null;
  const visible=plain(body.replace(/<br\s*\/?>/gi,' ').replace(/<[^>]*>/g,'')
    .replaceAll('&#39;',"'").replaceAll('&quot;','"').replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&'));
  const {tweet}=await json('https://api.fxtwitter.com/'+account+'/status/'+id,signal);
  if(profileId&&tweet?.author?.id!==profileId)return null;
  const post=profilePost(tweet,account,id);
  if(!post||!visible)return null;
  const parent=tweet.replying_to?.toLowerCase(),parentId=tweet.replying_to_status;
  const reply=/^[a-z0-9_]{1,15}$/.test(parent??'')&&validId(parentId)&&BigInt(parentId)<BigInt(id);
  // X 기본 미리보기는 답글 앞의 수신자 핸들을 숨긴다. 실제 답글일 때만 비교에서 제외한다.
  const full=plain(reply&&!visible.startsWith('@')?post.text.replace(/^(?:@[a-z0-9_]{1,15}\s+)+/i,''):post.text);
  // 긴 글은 X 미리보기가 명시적으로 생략된 경우에만 접두 일치를 허용한다.
  if(visible!==full&&!(tweet.is_note_tweet===true&&visible.length>=180&&visible.endsWith('…')&&full.startsWith(visible.slice(0,-1))))return null;
  const context=[];
  if(reply){
    const response=await json('https://api.fxtwitter.com/'+parent+'/status/'+parentId,signal).catch(()=>null);
    const current=profilePost(response?.tweet,parent,parentId);
    if(current?.text.trim())context.push({...current,relation:'thread'});
  }
  const quote=tweet.quote,author=quote?.author?.screen_name?.toLowerCase();
  if(/^[a-z0-9_]{1,15}$/.test(author??'')&&validId(quote.id)&&BigInt(quote.id)<BigInt(id)&&quote.id!==parentId){
    const current=profilePost(quote,author,quote.id);
    if(current?.text.trim())context.push({...current,relation:'quote',via:id});
  }
  return {...post,context};
}
