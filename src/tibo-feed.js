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
export async function tiboFeedIds(now){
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

function source(tweet,author,id){
  if(!validId(id)||tweet?.id!==id||tweet.author?.screen_name?.toLowerCase()!==author||
    tweet.url?.toLowerCase()!=='https://x.com/'+author+'/status/'+id||tweet.reposted_by||
    typeof tweet.text!=='string'||!tweet.text.trim()||tweet.text.length>16000||
    !(Math.abs(postTime(id)-tweet.created_timestamp*1000)<1000))return null;
  return {id,author,text:tweet.text,date:new Date(postTime(id)).toISOString()};
}

function plain(text){
  return text.replace(/https?:\/\/\S+|pic\.twitter\.com\/\w+/g,'').replace(/\s+/g,' ').trim();
}

export async function verifiedTiboPost(id,signal){
  if(!validId(id))return null;
  const url=original(id);
  const embed=await json('https://publish.x.com/oembed?url='+encodeURIComponent(url)+'&omit_script=true',signal);
  if(embed?.url!==url||embed.author_url!=='https://x.com/'+account||typeof embed.html!=='string')return null;
  const body=embed.html.match(/<p\b[^>]*>(.*?)<\/p>/is)?.[1];
  if(!body)return null;
  const visible=plain(body.replace(/<br\s*\/?>/gi,' ').replace(/<[^>]*>/g,'')
    .replaceAll('&#39;',"'").replaceAll('&quot;','"').replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&'));
  const {tweet}=await json('https://api.fxtwitter.com/'+account+'/status/'+id,signal);
  const post=source(tweet,account,id);
  if(!post||!visible||/^RT @/i.test(post.text))return null;
  // X의 긴 글 미리보기는 첫 부분만 제공한다. 실제로 생략된 긴 글에만 접두 일치를 허용한다.
  const parent=tweet.replying_to?.toLowerCase(),parentId=tweet.replying_to_status;
  const reply=/^[a-z0-9_]{1,15}$/.test(parent??'')&&validId(parentId)&&BigInt(parentId)<BigInt(id);
  // X 기본 미리보기는 답글 앞의 수신자 핸들을 숨긴다. 실제 답글일 때만 비교에서 제외한다.
  const full=plain(reply&&!visible.startsWith('@')?post.text.replace(/^(?:@[a-z0-9_]{1,15}\s+)+/i,''):post.text);
  if(visible!==full&&!(tweet.is_note_tweet===true&&visible.length>=180&&visible.endsWith('…')&&full.startsWith(visible.slice(0,-1))))return null;
  const context=[];
  if(reply){
    const response=await json('https://api.fxtwitter.com/'+parent+'/status/'+parentId,signal).catch(()=>null);
    const current=source(response?.tweet,parent,parentId);
    if(current)context.push({...current,relation:'thread'});
  }
  const quote=tweet.quote,author=quote?.author?.screen_name?.toLowerCase();
  if(/^[a-z0-9_]{1,15}$/.test(author??'')&&validId(quote.id)&&BigInt(quote.id)<BigInt(id)&&quote.id!==parentId){
    const current=source(quote,author,quote.id);
    if(current)context.push({...current,relation:'quote',via:id});
  }
  return {...post,context};
}
