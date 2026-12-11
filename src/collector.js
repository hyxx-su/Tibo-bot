import {readLimitedText} from './input.js';
import {publishedTimestamp} from './reset-time.js';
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

const independentTimeline='https://teapawt.org';
const timelineSources=['https://nitter.mie.foundation',independentTimeline];

async function readTimelineSource(baseUrl,cursor,author,{allowQuoteOnly=false,ignoreIncompleteBefore}={}) {
  const url=new URL(`/${author}/with_replies`,baseUrl);
  if(cursor)url.searchParams.set('cursor',cursor);
  const response=await fetch(url,{
    redirect:'manual',headers:{'User-Agent':'TiboBot/0.1 (+https://github.com/hyxx-su/Tibo-bot)'},
    signal:AbortSignal.timeout(9000),
  });
  if(!response.ok){
    const error=new Error('Post source unavailable: '+response.status);
    if(response.status===429)error.rateLimit=response.headers.get('Retry-After')??'';
    await response.body?.cancel();throw error;
  }
  const page=await parseTimelinePage(new Response(await readLimitedText(response,2*1024*1024)),author);
  const posts=[];
  for(const post of page.posts){
    // 브리핑에서는 직접 인용만 한 정상 글이 같은 페이지의 다른 기사 수집을 막지 않게 한다.
    const directQuote=allowQuoteOnly&&post.context?.some(source=>source.relation==='quote'&&source.via===post.id&&source.text.trim());
    if(post.date&&(post.text.trim()||post.hasMedia||directQuote)){
      posts.push(post);continue;
    }
    const published=post.date&&Number.isFinite(ignoreIncompleteBefore)?publishedTimestamp(post):null;
    // 분 단위로 표시된 글의 전체 분이 회차 범위 밖일 때만 빈 항목을 건너뛴다.
    if(published===null||published+60000>ignoreIncompleteBefore)throw new Error('Post source returned no complete post');
  }
  if(!posts.length)throw new Error('Post source returned no complete post');
  return {posts,nextCursor:page.nextCursor,source:baseUrl};
}

export async function collectTimelinePage(baseUrl=timelineSources[0],cursor=null,author=tibo,options={}) {
  if(!/^[a-z0-9_]{1,15}$/.test(author))throw new Error('Invalid X account');
  // 구 배포 설정으로 실행 중인 작업도 동일한 신규 경로를 사용한다.
  const configured=baseUrl.replace(/\/$/,'');
  const preferred=['https://x.noodl3.net','https://nitter.tiekoetter.is'].includes(configured)?timelineSources[0]:configured;
  if(!timelineSources.includes(preferred))throw new Error('Unapproved timeline source');
  const sources=[preferred,...timelineSources.filter(source=>source!==preferred)];
  const limits=[];
  for(const [index,source] of sources.entries()){
    try{return await readTimelineSource(source,cursor,author,options);}
    catch(error){
      const fallback=sources[index+1];
      if(error.rateLimit!==undefined)limits.push(error.rateLimit);
      if(!fallback){
        if(limits.length)error.sourceLimits=limits;
        throw error;
      }
      console.warn(JSON.stringify({event:'timeline-source-fallback',from:source,to:fallback}));
    }
  }
}

export async function compareTiboHead(page) {
  if(page.source===independentTimeline)return [];
  const visible=page.posts.filter(post=>!post.pinned);
  const oldest=visible.reduce((min,post)=>min===null||BigInt(post.id)<min?BigInt(post.id):min,null);
  const ids=new Set(visible.map(post=>post.id));
  const alternative=await readTimelineSource(independentTimeline,null,tibo);
  // 보조 경로의 첫 페이지만 비교한다. 주 경로의 페이지 커서와 기준점은 섞지 않는다.
  return alternative.posts.filter(post=>!post.pinned&&BigInt(post.id)>=(oldest??0n)&&!ids.has(post.id));
}

export async function collectLatestPost(baseUrl) {
  const {posts:[post]}=await collectTimelinePage(baseUrl);
  return post;
}
