import {readLimitedText} from './input.js';
import {publishedTimestamp} from './reset-time.js';
import {profilePost} from './tibo-feed.js';
import {parseRetryAfter} from './gemini-retry.js';
const tibo='thsottiaux';

function postReference(href) {
  const match=href?.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,20})(?:[#?]|$)/);
  return match?{author:match[1].toLowerCase(),id:match[2]}:null;
}

function contextSource(row,relation) {
  return {id:row.id,author:row.author,text:row.text,date:row.date,relation};
}

export async function parseTimelinePage(response,author=tibo) {
  const rows=[];
  let current;
  let nextCursor=null;
  let thread=null;
  let quote=null;
  const rewriter=new HTMLRewriter()
    .on('.thread-line',{element(el){thread=[];el.onEndTag(()=>{thread=null;});}})
    .on('.timeline-item',{element(el){quote=null;if(rows.length>=200)throw new Error('Too many source posts');current={author:el.getAttribute('data-username'),id:null,text:'',date:null};if(thread){current.thread=thread;thread.push(current);}rows.push(current);}})
    .on('.timeline-item > .tweet-link',{element(el){
      const reference=postReference(el.getAttribute('href'));
      if(current&&reference&&reference.author===current.author?.toLowerCase())Object.assign(current,reference);
    }})
    .on('.timeline-item .tweet-header .tweet-date a',{element(el){if(current&&!quote)current.date=el.getAttribute('title')?.slice(0,160);}})
    .on('.timeline-item .tweet-content',{text(chunk){if(current&&!quote){current.text+=chunk.text;if(current.text.length>16000)throw new Error('Source post too large');}}})
    .on('.timeline-item > .tweet-body > .quote',{element(el){
      quote={id:null,author:null,text:'',date:null};if(current)current.quoted=quote;
      el.onEndTag(()=>{quote=null;});
    }})
    .on('.timeline-item > .tweet-body > .quote > .quote-link',{element(el){
      const reference=postReference(el.getAttribute('href'));if(quote&&reference)Object.assign(quote,reference);
    }})
    .on('.timeline-item > .tweet-body > .quote .tweet-date a',{element(el){if(quote)quote.date=el.getAttribute('title')?.slice(0,160);}})
    .on('.timeline-item > .tweet-body > .quote .quote-text',{text(chunk){if(quote){quote.text+=chunk.text;if(quote.text.length>16000)throw new Error('Quoted post too large');}}})
    // 프로필·인용 카드의 이미지와 구분하여 해당 글에 직접 첨부된 미디어만 인정한다.
    .on('.timeline-item > .tweet-body > .attachments img, .timeline-item > .tweet-body > .attachments video',{element(el){
      if(current&&['src','poster','data-url'].some(name=>el.getAttribute(name)?.trim()))current.hasMedia=true;
    }})
    .on('.timeline-item > .tweet-body > .attachments video source[src]',{element(el){if(current&&el.getAttribute('src')?.trim())current.hasMedia=true;}})
    .on('.timeline-item .pinned',{element(){if(current)current.pinned=true;}})
    .on('.timeline-item .retweet-header',{element(){if(current)current.repost=true;}})
    .on('.show-more a',{element(el){
      const href=el.getAttribute('href');
      if(href){const cursor=new URL(href,'https://source.invalid').searchParams.get('cursor');if(cursor){if(cursor.length>2048)throw new Error('Source cursor too large');nextCursor=cursor;}}
    }});
  await rewriter.transform(response).text();
  const posts=rows.filter(row=>row.author===author&&row.id&&!row.repost).map(row=>{
    // 목록에서 인접한 글이 아니라 같은 스레드에 속한 앞선 글만 문맥으로 전달한다.
    const parents=(row.thread??[]).filter(other=>other!==row&&other.id&&!other.repost&&BigInt(other.id)<BigInt(row.id)).slice(-5);
    const context=parents.map(other=>contextSource(other,'thread'));
    const addQuote=(owner,relation)=>{
      const quoted=owner.quoted;
      if(!quoted?.id||BigInt(quoted.id)>=BigInt(owner.id)||!quoted.text.trim())return;
      const existing=context.findIndex(other=>other.id===quoted.id);if(existing!==-1)context.splice(existing,1);
      context.push({...contextSource(quoted,relation),via:owner.id});
    };
    // 직접 인용을 먼저 확보하고 남은 범위에서 답글 대상이 인용한 본문도 보충한다.
    addQuote(row,'quote');
    for(const parent of [...parents].reverse()){
      if(context.length>=8)break;
      addQuote(parent,'thread-quote');
    }
    const {thread:ignored,quoted:ignoredQuote,...post}=row;
    return context.length?{...post,context}:post;
  });
  return {posts,nextCursor};
}

export async function parseTimeline(response) {
  return (await parseTimelinePage(response)).posts;
}

export const profileTimeline='https://api.fxtwitter.com';
const independentTimeline='https://teapawt.org';
const timelineSources=['https://nitter.mie.foundation',independentTimeline];
const cursorPrefix='fx:';

const profileFeed='https://fxtwitter.com';

function feedText(value) {
  // FX의 CDATA에서 본문 문단만 읽는다. 인용 블록과 첨부 파일은 작성자의 발언이 아니다.
  const entities={amp:'&',quot:'"',lt:'<',gt:'>',apos:"'",'#39':"'",'#x27':"'"};
  return value.replace(/<br\s*\/?>/gi,'\n').replace(/<[^>]*>/g,'')
    .replace(/&(amp|quot|lt|gt|apos|#39|#x27);/g,(_,name)=>entities[name]).trim();
}

function feedPage(body,author) {
  const [head,...items]=body.split('<item>');
  if(!head.toLowerCase().includes('<link>'+profileFeed+'/'+author+'?with_replies=true</link>')||
    !body.trimEnd().endsWith('</channel></rss>')||items.length>200)throw new Error('Invalid profile feed');
  const posts=new Map();
  for(const item of items){
    const url=item.match(/<link>([^<]+)<\/link>/)?.[1];
    const match=url?.match(/^https:\/\/x\.com\/([a-z0-9_]{1,15})\/status\/(\d{17,20})$/i);
    if(match?.[1].toLowerCase()!==author)continue;
    const id=match[2],created=Date.parse(item.match(/<pubDate>([^<]+)<\/pubDate>/)?.[1]);
    const html=item.match(/<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/)?.[1];
    if(!html||!item.includes('<guid isPermaLink="true">'+url+'</guid>')||created>Date.now()+60000)throw new Error('Invalid profile entry');
    const text=feedText(html.match(/^<p>([\s\S]*?)<\/p>/)?.[1]??'');
    const quote=html.match(/<blockquote><a href="https:\/\/x\.com\/([a-z0-9_]{1,15})\/status\/(\d{17,20})">([\s\S]*?)<\/a>/i);
    const media=item.includes('<enclosure ')||html.includes('<img ');
    const post=profilePost({id,url,author:{screen_name:author},text,created_timestamp:created/1000,
      media:media?{all:[true]}:null,quote},author,id);
    if(!post)throw new Error('Post source returned no complete post');
    if(quote&&BigInt(quote[2])<BigInt(id)){
      const text=feedText(quote[3]);
      if(text&&text.length<=16000)post.context=[{id:quote[2],author:quote[1].toLowerCase(),text,relation:'quote',via:id,
        date:new Date(Number(BigInt(quote[2])>>22n)+1288834974657).toISOString()}];
    }
    posts.set(id,post);
  }
  return {posts:[...posts.values()].sort((a,b)=>BigInt(a.id)>BigInt(b.id)?-1:1),nextCursor:null};
}

function profilePage(payload,author,profileId) {
  if(payload?.code!==200||!Array.isArray(payload.results)||payload.results.length>200)throw new Error('Invalid profile timeline');
  const byId=new Map();
  const threads=new Set();
  for(const tweet of payload.results){
    if(tweet?.type!=='status'||tweet.reposted_by)continue;
    const handle=tweet.author?.screen_name?.toLowerCase();
    // 핸들이 변경되거나 다른 계정이 재사용한 경우 검증할 수 없는 다른 형식으로 우회하지 않는다.
    if(profileId&&(handle===author)!==(tweet.author?.id===profileId))
      throw Object.assign(new Error('Profile account mismatch'),{code:'profile_mismatch'});
    const post=profilePost(tweet,handle,tweet.id);
    if(!post){
      if(handle===author)throw new Error('Post source returned no complete post');
      continue;
    }
    if(Date.parse(post.date)>Date.now()+60000)throw new Error('Invalid profile time');
    byId.set(post.id,{tweet,post});
    const reply=tweet.replying_to;
    if(reply?.status&&reply.screen_name?.toLowerCase()===author&&/^\d{17,20}$/.test(reply.status)&&BigInt(reply.status)<BigInt(post.id))threads.add(reply.status);
  }
  const posts=[];
  for(const {tweet,post} of byId.values()){
    if(post.author!==author)continue;
    const context=[];
    const reply=tweet.replying_to;
    const parent=byId.get(reply?.status);
    if(parent&&parent.post.author===reply.screen_name?.toLowerCase()&&BigInt(parent.post.id)<BigInt(post.id)){
      context.push(contextSource(parent.post,'thread'));
    }
    for(const owner of [tweet,...(context.length?[parent.tweet]:[])]){
      const quote=owner.quote;
      if(!quote)continue;
      const source=profilePost(quote,quote.author?.screen_name?.toLowerCase(),quote.id);
      if(!source||!source.text.trim()||BigInt(source.id)>=BigInt(owner.id)||context.some(p=>p.id===source.id))continue;
      context.push({...contextSource(source,owner===tweet?'quote':'thread-quote'),via:owner.id});
    }
    // 묶음에 함께 온 원글도 수집하되, 오래된 답글 대상을 페이지의 끝으로 쓰지 않는다.
    if(threads.has(post.id))post.threadParent=true;
    if(context.length)post.context=context;
    posts.push(post);
  }
  posts.sort((a,b)=>BigInt(a.id)>BigInt(b.id)?-1:1);
  const cursor=payload.cursor?.bottom;
  if(cursor!=null&&(typeof cursor!=='string'||cursor.length>2048))throw new Error('Invalid profile cursor');
  return {posts,nextCursor:cursor?cursorPrefix+cursor:null};
}

async function readTimelineSource(baseUrl,cursor,author,{allowQuoteOnly=false,ignoreIncompleteBefore,profileId}={}) {
  const profile=baseUrl===profileTimeline,feed=baseUrl===profileFeed;
  const lookup=profileId?'id:'+profileId:author;
  const url=new URL(feed?'/'+author+'/feed.xml':profile?'/2/profile/'+lookup+'/statuses':'/'+author+'/with_replies',baseUrl);
  if(profile){
    url.searchParams.set('count','20');
    url.searchParams.set('with_replies','true');
  }
  if(feed)url.searchParams.set('with_replies','true');
  if(cursor&&!feed)url.searchParams.set('cursor',profile?cursor.slice(cursorPrefix.length):cursor);
  const response=await fetch(url,{
    redirect:'manual',headers:{'User-Agent':'TiboBot/0.1 (+https://github.com/hyxx-su/Tibo-bot)'},
    signal:AbortSignal.timeout(9000),
  });
  if(!response.ok){
    const error=new Error('Post source unavailable: '+response.status);
    if(response.status===429||response.status===503&&response.headers.has('Retry-After'))error.rateLimit=response.headers.get('Retry-After')??'';
    await response.body?.cancel();throw error;
  }
  const body=await readLimitedText(response,2*1024*1024);
  const page=feed?feedPage(body,author):profile?profilePage(JSON.parse(body),author,profileId):await parseTimelinePage(new Response(body),author);
  const posts=[];
  for(const post of page.posts){
    const directQuote=(allowQuoteOnly||profile||feed)&&post.context?.some(source=>source.relation==='quote'&&source.via===post.id&&source.text.trim());
    if(post.date&&(post.text.trim()||post.hasMedia||directQuote)){
      posts.push(post);continue;
    }
    const published=post.date&&Number.isFinite(ignoreIncompleteBefore)?publishedTimestamp(post):null;
    if(published===null||published+60000>ignoreIncompleteBefore)throw new Error('Post source returned no complete post');
  }
  if(!posts.length)throw new Error('Post source returned no complete post');
  return {posts,nextCursor:page.nextCursor,source:baseUrl,...(feed?{snapshot:true}:{})};
}

async function readSources(sources,cursor,author,options) {
  const {db}=options;
  const now=Date.now();
  // 이 키는 ISO 회차와 겹치지 않는다. 재시작·다른 계정의 큐도 같은 수집처의 대기 지시를 지킨다.
  const held=db?(await db.prepare("SELECT author,lease_until FROM news_source_leases WHERE day='timeline' AND lease_until>?").bind(now).all()).results:[];
  const limits=[];
  let failure;
  for(const source of sources){
    const provider=source===profileFeed?profileTimeline:source;
    const until=held.find(row=>row.author===provider)?.lease_until;
    if(until>now){limits.push(Math.ceil((until-now)/1000));continue;}
    try{
      // FX와 HTML의 커서는 서로 호환되지 않는다. 경로를 바꾸면 첫 장부터 ID로 병합한다.
      const compatible=!cursor||cursor.startsWith(cursorPrefix)===(source===profileTimeline);
      const page=await readTimelineSource(source,compatible?cursor:null,author,options);
      if(!cursor&&options.highWater&&page.posts.every(post=>BigInt(post.id)<BigInt(options.highWater)))
        throw new Error('Timeline is behind the last successful page');
      if(failure||limits.length)console.warn(JSON.stringify({event:'timeline-source-fallback',to:source}));
      return page;
    }catch(error){
      if(error.code==='profile_mismatch')throw error;
      failure=error;
      if(error.rateLimit===undefined)continue;
      // FX의 두 경로는 같은 대기를 공유한다. 보조 RSS의 헤더 없는 429에 HTML 미러의 5분을 적용하지 않는다.
      const delay=parseRetryAfter(error.rateLimit,Date.now(),7*86400)||(provider===profileTimeline?5:300);
      limits.push(delay);
      if(db)await db.prepare("INSERT INTO news_source_leases VALUES('timeline',?,?) ON CONFLICT(day,author) DO UPDATE SET lease_until=max(lease_until,excluded.lease_until)")
        .bind(provider,Date.now()+delay*1000).run();
      held.push({author:provider,lease_until:Date.now()+delay*1000});
    }
  }
  const error=failure??new Error('Post source unavailable: 429');
  if(limits.length)error.sourceLimits=limits;
  throw error;
}

export async function collectTimelinePage(baseUrl=timelineSources[0],cursor=null,author=tibo,options={}) {
  if(!/^[a-z0-9_]{1,15}$/.test(author))throw new Error('Invalid X account');
  if(options.profileId!==undefined&&(typeof options.profileId!=='string'||!/^[1-9]\d{0,19}$/.test(options.profileId)))throw new Error('Invalid X profile ID');
  const configured=baseUrl.replace(/\/$/,'');
  const preferred=['https://x.noodl3.net','https://nitter.tiekoetter.is'].includes(configured)?timelineSources[0]:configured;
  if(preferred!==profileTimeline&&!timelineSources.includes(preferred))throw new Error('Unapproved timeline source');
  const sources=[preferred,...timelineSources.filter(source=>source!==preferred)];
  if(preferred===profileTimeline&&!cursor)sources.splice(1,0,profileFeed);
  // 진행 중인 복구는 같은 경로부터 시도한다. 장애 시에만 다른 형식으로 처음부터 다시 읽는다.
  if(cursor&&!cursor.startsWith(cursorPrefix)&&preferred===profileTimeline)sources.push(sources.shift());
  return readSources(sources,cursor,author,options);
}

export async function compareTiboHead(page,db) {
  const visible=page.posts.filter(post=>!post.pinned&&!post.threadParent);
  if(!visible.length||page.source===independentTimeline)return {posts:[],candidateIds:[]};
  const oldest=visible.reduce((min,post)=>BigInt(post.id)<min?BigInt(post.id):min,BigInt(visible[0].id));
  const ids=new Set(visible.map(post=>post.id));
  // 기본 목록에서 이미 시도한 경로를 반복하지 않는다. 중간에 늦게 보이는 답글도 비교 대상이다.
  const sources=[independentTimeline];
  if(page.source===profileTimeline||page.source===profileFeed)sources.push(timelineSources[0]);
  if(page.source===profileTimeline)sources.push(profileFeed);
  const alternative=await readSources(sources,null,tibo,{db,highWater:oldest});
  const extra=alternative.posts.filter(post=>!post.pinned&&BigInt(post.id)>=oldest&&!ids.has(post.id));
  if(!alternative.snapshot)return {posts:extra,candidateIds:[]};
  // RSS에는 답글 대상이 없으므로 원문 대조를 거칠 최근 ID만 넘긴다.
  const now=Date.now();
  const candidateIds=extra.filter(post=>{
    const age=now-Date.parse(post.date);
    return age>=0&&age<=48*3600000;
  }).map(post=>post.id);
  return {posts:[],candidateIds};
}

export async function collectLatestPost(baseUrl,db,profileId) {
  const {posts:[post]}=await collectTimelinePage(baseUrl,null,tibo,{db,profileId});
  return post;
}
