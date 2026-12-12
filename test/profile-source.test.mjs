import test from 'node:test';
import assert from 'node:assert/strict';
import {Miniflare,Log,LogLevel} from 'miniflare';
import {readFile} from 'node:fs/promises';
import {collectTimelinePage,compareTiboHead,profileTimeline} from '../src/collector.js';

const at=Date.UTC(2025,3,2,14);
const tweet=(n,author='desk',text='A new feature')=>{
  const time=at+n*1000;
  const id=String(BigInt(time-1288834974657)<<22n);
  return {type:'status',author:{screen_name:author},text,id,url:'https://x.com/'+author+'/status/'+id,created_timestamp:time/1000};
};
const json=(rows,cursor)=>Response.json({code:200,results:rows,cursor:{bottom:cursor}});
const read=(cursor=null,options={})=>collectTimelinePage(profileTimeline,cursor,'desk',options);

test('프로필에서 직접 작성한 글만 한 번씩 수집하고 본문과 답글·인용 대상을 구분한다',async t=>{
  const parent=tweet(1,'Other','Source claim'),quote=tweet(2,'Writer','Quoted text');
  const post={...tweet(3,'Desk','@Other Not yet.'),replying_to:{screen_name:'other',status:parent.id},quote};
  const self={...tweet(4),replying_to:{screen_name:'desk',status:post.id}};
  const urls=[];
  t.mock.method(globalThis,'fetch',async url=>{
    urls.push(url);
    return json([parent,self,post,post,{...tweet(5),reposted_by:{screen_name:'Desk'}}],'foo+/=');
  });
  const page=await read();
  assert.equal(urls[0].pathname,'/2/profile/desk/statuses');
  assert.equal(urls[0].searchParams.get('with_replies'),'true');
  assert.deepEqual(page.posts.map(p=>p.id),[self.id,post.id]);
  assert.equal(page.posts[1].threadParent,true);
  assert.equal(page.posts[1].text,post.text);
  assert.deepEqual(page.posts[1].context.map(c=>[c.id,c.author,c.relation]),[[parent.id,'other','thread'],[quote.id,'writer','quote']]);
  await read(page.nextCursor);
  assert.equal(urls[1].searchParams.get('cursor'),'foo+/=');
});

test('ID·작성자·시각이 맞지 않거나 이전 확인 지점보다 뒤처진 목록을 정상으로 기록하지 않는다',async t=>{
  const p=tweet(1);
  let row;
  t.mock.method(globalThis,'fetch',async url=>url.origin===profileTimeline?json([row]):new Response('',{status:503}));
  for(row of [{...p,url:tweet(1,'other').url},{...p,id:tweet(2).id},{...p,created_timestamp:0},{...p,type:'ad'}]){
    await assert.rejects(read());
  }
  row=p;
  await assert.rejects(read(null,{highWater:tweet(2).id}));
});

test('프로필 장애 시 RSS의 링크·GUID·시각을 대조하고 첨부와 인용은 본문에서 분리한다',async t=>{
  const p=tweet(1,'Desk'),other=tweet(2,'other'),quoted=tweet(0,'author');
  const item=row=>'<item><link>'+row.url+'</link><guid isPermaLink="true">'+row.url+'</guid><pubDate>'+
    new Date(row.created_timestamp*1000).toUTCString()+'</pubDate><description><![CDATA[<p>One &amp; two<br />three</p>'+
    '<blockquote><a href="'+quoted.url+'">Different claim</a></blockquote><p><img src="https://example.org/x"></p>]]></description></item>';
  const head='<rss><channel><link>https://fxtwitter.com/desk?with_replies=true</link>';
  const body=head+item(other)+item(p)+item(p)+'</channel></rss>';
  let feed=body;
  t.mock.method(globalThis,'fetch',async url=>url.hostname==='fxtwitter.com'?new Response(feed):new Response('',{status:404}));
  const page=await read();
  assert.equal(page.snapshot,true);
  assert.equal(page.posts.length,1);
  assert.equal(page.posts[0].text,'One & two\nthree');
  assert.equal(page.posts[0].context[0].text,'Different claim');
  assert.equal(page.posts[0].id,p.id);
  for(feed of [body.slice(0,-4),body.replace('desk?','other?'),body.replaceAll('true">'+p.url,'true">'+other.url),body.replaceAll('14:00:01','14:00:04')]){
    await assert.rejects(read());
  }
});

test('수집 경로마다 Retry-After를 공유하고 대기가 끝난 경로만 다시 연다',async t=>{
  const mf=new Miniflare({modules:true,script:'export default {}',compatibilityDate:'2026-07-30',log:new Log(LogLevel.ERROR),d1Databases:['DB']});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  const sql=await readFile(new URL('../migrations/0007_x_news.sql',import.meta.url),'utf8');
  await db.batch(sql.split(';').filter(s=>s.trim()).map(s=>db.prepare(s)));
  const calls=[];
  let now=at+10000;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async url=>{
    calls.push(url.hostname);
    if(url.origin===profileTimeline&&now>=at+70000)return json([tweet(1)]);
    return new Response('',{status:429,headers:{'Retry-After':url.origin===profileTimeline?'60':new Date(at+3610000).toUTCString()}});
  });
  await assert.rejects(read(null,{db}));
  assert.deepEqual(calls,['api.fxtwitter.com','nitter.mie.foundation','teapawt.org']);
  now+=59000;
  await assert.rejects(collectTimelinePage(profileTimeline,null,'other',{db}));
  assert.equal(calls.length,3);
  now+=1000;
  assert.equal((await read(null,{db})).posts[0].id,tweet(1).id);
  assert.equal(calls.length,4);
});

test('검증된 고유 ID로 조회하고 핸들 변경·재사용은 다른 경로로 발송하지 않는다',async t=>{
  const calls=[];
  const row=tweet(2);
  row.author.id='1234';
  t.mock.method(globalThis,'fetch',async url=>{calls.push(url.pathname);return json([row]);});
  await read(null,{profileId:'1234'});
  assert.equal(calls[0],'/2/profile/id:1234/statuses');
  await assert.rejects(read(null,{profileId:'9999'}),{code:'profile_mismatch'});
  row.author.screen_name='other';
  await assert.rejects(read(null,{profileId:'1234'}),{code:'profile_mismatch'});
  await assert.rejects(read(null,{profileId:'1234?x'}),/Invalid X profile ID/);
  assert.equal(calls.length,3);
});

test('보조 미러 장애 시 RSS에서 비교 구간 안의 최근 누락 ID만 가져온다',async t=>{
  const post=n=>tweet(n,'thsottiaux');
  const main={source:profileTimeline,posts:[post(9),post(-180000)]};
  const calls=[];
  t.mock.method(Date,'now',()=>at+10000);
  const items=[post(9),post(5),post(5),post(11),post(-175000),tweet(3,'other')].map(p=>
    '<item><link>'+p.url+'</link><guid isPermaLink="true">'+p.url+'</guid><pubDate>'+
    new Date(p.created_timestamp*1000).toUTCString()+'</pubDate><description><![CDATA[<p>RSS only</p>]]></description></item>').join('');
  t.mock.method(globalThis,'fetch',async url=>{
    calls.push(url.hostname);
    if(url.hostname==='fxtwitter.com')return new Response('<rss><channel><link>https://fxtwitter.com/thsottiaux?with_replies=true</link>'+items+'</channel></rss>');
    return new Response(null,{status:429});
  });
  assert.deepEqual(await compareTiboHead(main),{posts:[],candidateIds:[post(5).id]});
  assert.deepEqual(calls,['teapawt.org','nitter.mie.foundation','fxtwitter.com']);
  main.posts=[post(9),post(6)];
  assert.deepEqual(await compareTiboHead(main),{posts:[],candidateIds:[]});
  calls.length=0;
  main.posts=[{...post(9),pinned:true},{...post(6),threadParent:true}];
  assert.deepEqual(await compareTiboHead(main),{posts:[],candidateIds:[]});
  assert.equal(calls.length,0);
});

test('보조 RSS의 429는 FX 기본 대기 시간을 따르며 명시한 Retry-After는 다른 계정도 지킨다',async t=>{
  const mf=new Miniflare({modules:true,script:'export default {}',compatibilityDate:'2026-07-30',log:new Log(LogLevel.ERROR),d1Databases:['DB']});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  const sql=await readFile(new URL('../migrations/0007_x_news.sql',import.meta.url),'utf8');
  await db.batch(sql.split(';').filter(s=>s.trim()).map(s=>db.prepare(s)));
  let now=at+10000,retry;
  t.mock.method(Date,'now',()=>now);
  const calls=[];
  t.mock.method(globalThis,'fetch',async url=>{
    calls.push(url.hostname);
    if(url.origin===profileTimeline)return json([tweet(1)]);
    return new Response(null,{status:429,headers:retry?{'Retry-After':retry}:{}});
  });
  const main={source:profileTimeline,posts:[tweet(2,'thsottiaux')]};
  await assert.rejects(compareTiboHead(main,db));
  now+=5000;
  assert.equal((await read(null,{db})).source,profileTimeline);
  retry='120';
  await assert.rejects(compareTiboHead(main,db));
  const before=calls.length;
  now+=119000;
  await assert.rejects(read(null,{db}));
  assert.equal(calls.length,before);
  now+=1000;
  assert.equal((await read(null,{db})).source,profileTimeline);
});
