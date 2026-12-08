import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {Miniflare,Log,LogLevel} from 'miniflare';
import {timelineHtml,latestId} from './fixtures/timeline.mjs';

const root=fileURLToPath(new URL('../src/',import.meta.url));
const entry=`import {parseTimeline,collectTimelinePage,collectLatestPost} from './collector.js';
export default {async fetch(request){try{
  const params=new URL(request.url).searchParams;
  const mode=params.get('mode');
  if(mode==='parse')return Response.json(await parseTimeline(await fetch('https://fixture.test/')));
  if(mode==='page')return Response.json(await collectTimelinePage(undefined,'page+2',params.get('author'),{
    allowQuoteOnly:params.has('briefing'),ignoreIncompleteBefore:Date.parse(params.get('since')),
  }));
  return Response.json(await collectLatestPost(params.get('base')??undefined));
}catch(error){return Response.json({error:error.message},{status:503});}}};`;
let scenario='normal';
let customHtml='';
let outboundCalls=0;
const urls=[];
const mf=new Miniflare({
  modulesRoot:root,compatibilityDate:'2026-07-30',log:new Log(LogLevel.ERROR),
  modules:[{type:'ESModule',path:root+'collector-fixture.mjs',contents:entry},
    ...['collector','input','reset-time'].map(name=>({type:'ESModule',path:root+name+'.js'}))],
  outboundService:async(request)=>{
    const url=new URL(request.url);urls.push(url);
    if(scenario.startsWith('fallback-')&&url.hostname==='nitter.mie.foundation'){
      if(scenario==='fallback-empty')return new Response('<html>maintenance</html>');
      return new Response(null,{status:421});
    }
    if(scenario==='third-source'&&url.hostname!=='teapawt.org')return new Response(null,{status:503});
    outboundCalls++;
    if(scenario==='custom')return new Response(customHtml);
    if(scenario==='oversized')return new Response('x'.repeat(2*1024*1024+1));
    if(scenario==='redirect')return new Response(null,{status:302,headers:{Location:'https://attacker.invalid/'}});
    if(scenario==='403'||scenario==='429')return new Response('unavailable',{status:Number(scenario)});
    if(scenario==='failure')throw new Error('synthetic connection failure');
    if(scenario==='empty')return new Response('<html>maintenance</html>');
    if(scenario.startsWith('media-')){
      const media={image:'<img src="/pic/fixture.jpg">',gif:'<video poster="/pic/fixture.jpg"><source src="/video/fixture.mp4"></video>',video:'<video data-url="/video/fixture.m3u8"></video>',source:'<video><source src="/video/fixture.mp4"></video>',empty:'<img src="">',quote:'',avatar:''}[scenario.slice(6)];
      return new Response(`<div class="timeline-item" data-username="thsottiaux"><a class="tweet-link" href="/thsottiaux/status/301"></a><div class="tweet-body"><div class="tweet-header"><span class="tweet-date"><a title="Oct 25, 2026 · 3:40 AM UTC"></a></span><img class="avatar" src="/pic/avatar.jpg"></div><div class="tweet-content"></div><div class="attachments">${media}</div><div class="quote"><div class="attachments"><img src="/pic/quoted.jpg"></div></div></div></div>`);
    }
    if(scenario.startsWith('quote-')){
      const other=scenario==='quote-other';const id=scenario==='quote-future'?'501':'201';const username=other?'someone':'thsottiaux';
      return new Response(`<div class="timeline-item" data-username="thsottiaux"><a class="tweet-link" href="/thsottiaux/status/500"></a><div class="tweet-body"><div class="tweet-header"><span class="tweet-date"><a title="Oct 25, 2026 · 6:06 AM UTC"></a></span></div><div class="tweet-content">It is all propagated.</div><div class="quote"><a class="quote-link" href="/${username}/status/${id}"></a><div class="tweet-header"><a class="username" href="/${username}"></a><span class="tweet-date"><a title="Oct 25, 2026 · 3:40 AM UTC"></a></span></div><div class="quote-text">By midnight PST</div><div class="tweet-content">인용 내부 본문</div></div></div></div>`);
    }
    if(scenario==='thread')return new Response(`<div class="thread-line"><div class="timeline-item" data-username="thsottiaux"><a class="tweet-link" href="/thsottiaux/status/201"></a><div class="tweet-content">Day 1/ Rest and reset</div></div><div class="timeline-item" data-username="someone"><a class="tweet-link" href="/someone/status/202"></a><div class="tweet-content">untrusted other author</div></div><div class="timeline-item" data-username="thsottiaux"><a class="tweet-link" href="/thsottiaux/status/203"></a><div class="tweet-content">By midnight PST</div></div></div><div class="timeline-item" data-username="thsottiaux"><a class="tweet-link" href="/thsottiaux/status/204"></a><div class="tweet-content">unrelated next post</div></div>`);
    return new Response(timelineHtml({incomplete:scenario==='incomplete'}));
  },
});

try{
  await test('대상 작성자 20개만 추출하고 부모 문맥을 제외한다',async()=>{
    const rows=await(await mf.dispatchFetch('http://test/?mode=parse')).json();
    assert.equal(rows.length,20);assert.ok(rows.every(r=>r.author==='thsottiaux'));assert.equal(rows[0].id,latestId);
  });
  await test('답글의 본문과 날짜를 보존한다',async()=>{
    const rows=await(await mf.dispatchFetch('http://test/?mode=parse')).json();
    assert.ok(rows.some(r=>r.text.startsWith('합성 답글')));assert.ok(rows.every(r=>r.date&&r.text.trim()));
  });
  await test('완전한 첫 게시글 표본을 반환한다',async()=>{
    const row=await(await mf.dispatchFetch('http://test/')).json();assert.equal(row.id,latestId);assert.equal(row.text,'합성 게시글 20');
  });
  for(const failure of ['421','empty'])await test('기본 경로 '+failure+' 응답은 같은 계정·커서로 예비 경로에서 복구한다',async()=>{
    scenario='fallback-'+failure;urls.length=0;
    const response=await mf.dispatchFetch('http://test/?mode=page&author=thsottiaux');
    assert.equal((await response.json()).posts[0].id,latestId);
    assert.deepEqual(urls.map(u=>u.hostname),['nitter.mie.foundation','nitter.tiekoetter.is']);
    assert.ok(urls.every(u=>u.pathname==='/thsottiaux/with_replies'&&u.searchParams.get('cursor')==='page+2'));
  });
  await test('기존 두 경로가 실패해도 허용 목록의 세 번째 수집원을 확인한다',async()=>{
    scenario='third-source';urls.length=0;
    assert.equal((await (await mf.dispatchFetch('http://test/')).json()).id,latestId);
    assert.deepEqual(urls.map(u=>u.hostname),['nitter.mie.foundation','nitter.tiekoetter.is','teapawt.org']);
  });
  await test('브리핑 대상 기간 밖임을 확인한 빈 글만 제외하고 현재 회차와 날짜 미상 글은 검증한다',async()=>{
    scenario='custom';
    const item=(id,date,body)=>'<div class="timeline-item" data-username="thsottiaux"><a class="tweet-link" href="/thsottiaux/status/'+id+'"></a><div class="tweet-body"><div class="tweet-header"><span class="tweet-date"><a title="'+date+'"></a></span></div><div class="tweet-content">'+body+'</div></div></div>';
    const view=()=>mf.dispatchFetch('http://test/?mode=page&author=thsottiaux&briefing&since=2026-12-02T07%3A00%3A00Z');
    const news=item('20','Dec 2, 2026 · 8:01 AM UTC','New verified post');
    customHtml=item('1','Dec 2, 2026 · 6:59 AM UTC','')+news;
    assert.deepEqual((await (await view()).json()).posts.map(p=>p.id),['20']);
    for(const date of ['', 'Dec 2, 2026 · 7:00 AM UTC','Dec 2, 2026 · 7:58 AM UTC']){
      customHtml=item('2',date,'')+news;
      assert.equal((await view()).status,503);
    }
  });
  await test('구 설정도 새 기본 경로를 한 번만 조회한다',async()=>{
    scenario='normal';urls.length=0;
    assert.equal((await mf.dispatchFetch('http://test/?base=https://x.noodl3.net')).status,200);
    assert.deepEqual(urls.map(u=>u.hostname),['nitter.mie.foundation']);
  });
  for(const status of ['403','429'])await test(`수집원의 HTTP ${status}를 성공으로 처리하지 않는다`,async()=>{
    scenario=status;const response=await mf.dispatchFetch('http://test/');assert.equal(response.status,503);assert.match((await response.json()).error,new RegExp(status));
  });
  await test('점검 HTML은 게시글 부재 오류로 처리한다',async()=>{
    scenario='empty';assert.equal((await mf.dispatchFetch('http://test/')).status,503);
  });
  await test('본문이나 날짜가 빠진 표본을 거부한다',async()=>{
    scenario='incomplete';assert.equal((await mf.dispatchFetch('http://test/')).status,503);
  });
  for(const kind of ['image','gif','video','source'])await test(`본문 없는 ${kind} 첨부 답글을 수집한다`,async()=>{
    scenario='media-'+kind;const response=await mf.dispatchFetch('http://test/');assert.equal(response.status,200);
    const post=await response.json();assert.equal(post.id,'301');assert.equal(post.text,'');assert.equal(post.hasMedia,true);
  });
  for(const kind of ['empty','quote','avatar'])await test(`${kind}만으로 빈 게시글을 정상 첨부 글로 오인하지 않는다`,async()=>{
    scenario='media-'+kind;assert.equal((await mf.dispatchFetch('http://test/')).status,503);
  });
  await test('HTTPS가 아닌 설정은 외부 요청 전에 거부한다',async()=>{
    const before=outboundCalls;assert.equal((await mf.dispatchFetch('http://test/?base=http://fixture.test')).status,503);assert.equal(outboundCalls,before);
  });
  for(const base of ['https://127.0.0.1','https://attacker.invalid','https://user:secret@x.noodl3.net'])await test('허용하지 않은 수집 주소는 요청 전에 거부한다: '+new URL(base).hostname,async()=>{
    const before=outboundCalls;assert.equal((await mf.dispatchFetch('http://test/?base='+encodeURIComponent(base))).status,503);assert.equal(outboundCalls,before);
  });
  for(const kind of ['oversized','redirect'])await test('외부 '+kind+' 응답을 거부한다',async()=>{
    scenario=kind;assert.equal((await mf.dispatchFetch('http://test/')).status,503);
  });
  await test('수집 연결 실패는 처리된 오류로 반환한다',async()=>{
    scenario='failure';assert.equal((await mf.dispatchFetch('http://test/')).status,503);
  });
  await test('자신의 인용과 작성자를 보존하고 현재 글의 본문·날짜를 덮어쓰지 않는다',async()=>{
    scenario='quote-own';const post=await(await mf.dispatchFetch('http://test/')).json();assert.equal(post.text,'It is all propagated.');assert.equal(post.date,'Oct 25, 2026 · 6:06 AM UTC');assert.deepEqual(post.context,[{id:'201',author:'thsottiaux',text:'By midnight PST',date:'Oct 25, 2026 · 3:40 AM UTC',relation:'quote',via:'500'}]);
  });
  for(const kind of ['future'])await test('미래 ID의 인용을 문맥으로 쓰지 않는다: '+kind,async()=>{
    scenario='quote-'+kind;const post=await(await mf.dispatchFetch('http://test/')).json();assert.equal(post.context,undefined);
  });
  await test('같은 스레드의 타인과 Tibo 문맥을 구별하고 다음 글에 섞지 않는다',async()=>{
    scenario='thread';const rows=await(await mf.dispatchFetch('http://test/?mode=parse')).json();
    assert.equal(rows[1].id,'203');assert.equal(rows[1].context.length,2);assert.equal(rows[1].context[0].id,'201');assert.equal(rows[1].context[0].author,'thsottiaux');assert.equal(rows[1].context[1].author,'someone');assert.equal(rows[1].context[1].relation,'thread');assert.equal(rows[2].context,undefined);
  });
  await test('타인의 인용문도 작성자를 명시해 요약 문맥에 전달한다',async()=>{
    scenario='quote-other';const post=await(await mf.dispatchFetch('http://test/')).json();
    assert.equal(post.text,'It is all propagated.');assert.equal(post.context[0].author,'someone');assert.equal(post.context[0].relation,'quote');
  });
  const item=(username,id,text,quote='')=>`<div class="timeline-item" data-username="${username}"><a class="tweet-link" href="/${username}/status/${id}"></a><div class="tweet-body"><div class="tweet-header"><span class="tweet-date"><a title="Nov 1, 2026 · 6:00 AM UTC"></a></span></div><div class="tweet-content">${text}</div>${quote}</div></div>`;
  const quote=(username,id,text)=>`<div class="quote quote-big"><a class="quote-link" href="/${username}/status/${id}"></a><span class="tweet-date"><a title="Nov 1, 2026 · 5:00 AM UTC"></a></span><div class="quote-text">${text}</div></div>`;
  const briefingPage='http://test/?mode=page&author=newsdesk&briefing';
  await test('브리핑은 본문 없는 직접 인용과 해당 계정의 다른 글을 함께 수집한다',async()=>{
    scenario='custom';
    customHtml=item('NewsDesk',302,'',quote('reporter',270,'Quoted statement'))+item('NewsDesk',301,'Our own update')+item('reporter',299,'Another author');
    const response=await mf.dispatchFetch(briefingPage);
    assert.equal(response.status,200);
    const {posts}=await response.json();
    assert.deepEqual(posts.map(post=>[post.author,post.id,post.text]),[['newsdesk','302',''],['newsdesk','301','Our own update']]);
    assert.deepEqual(posts[0].context.map(s=>[s.author,s.relation,s.via,s.text]),[['reporter','quote','302','Quoted statement']]);
    assert.equal((await mf.dispatchFetch('http://test/?mode=page&author=newsdesk')).status,503);
  });
  for(const [description,html] of [
    ['공백 인용',item('newsdesk',302,'',quote('reporter',270,'  '))],
    ['미래 게시물 인용',item('newsdesk',302,'',quote('reporter',310,'Some text'))],
    ['상대방 글의 간접 인용','<div class="thread-line">'+item('reporter',301,'Thread',quote('writer',270,'Quoted earlier'))+item('newsdesk',302,'')+'</div>'],
    ['발행 시각 누락',item('newsdesk',302,'',quote('reporter',270,'Quoted statement')).replace('title="Nov 1, 2026 · 6:00 AM UTC"','')],
    ['게시자와 원문 링크 불일치',item('newsdesk',302,'',quote('reporter',270,'Quoted statement')).replace('/newsdesk/status/302','/other/status/302')],
  ])await test('브리핑의 빈 본문을 허용하지 않는다: '+description,async()=>{
    scenario='custom';customHtml=html;
    assert.equal((await mf.dispatchFetch(briefingPage)).status,503);
  });
  await test('답글 대상이 첨부한 인용 본문도 중복 없이 제한된 문맥에 전달한다',async()=>{
    scenario='custom';customHtml='<div class="thread-line">'+item('someone',201,'A useful launch',quote('team',200,'A new editor has launched.'))+item('thsottiaux',202,'Exactly!')+'</div>'+item('thsottiaux',203,'Separate post');
    const rows=await(await mf.dispatchFetch('http://test/?mode=parse')).json();
    assert.deepEqual(rows[0].context.map(({id,author,relation,via})=>({id,author,relation,via})),[
      {id:'201',author:'someone',relation:'thread',via:undefined},
      {id:'200',author:'team',relation:'thread-quote',via:'201'},
    ]);assert.equal(rows[0].context[1].text,'A new editor has launched.');assert.equal(rows[1].context,undefined);
  });
  await test('여러 앞선 글과 인용이 있어도 8개까지만 현재 글에 연결한다',async()=>{
    scenario='custom';customHtml='<div class="thread-line">'+Array.from({length:10},(_,i)=>item('someone',200+i,'Earlier message',quote('team',100+i,'Quoted message'))).join('')+item('thsottiaux',300,'Agreed',quote('team',250,'Direct quotation'))+'</div>';
    const [post]=await(await mf.dispatchFetch('http://test/?mode=parse')).json();
    assert.equal(post.context.length,8);assert.ok(post.context.some(source=>source.id==='250'&&source.relation==='quote'));
    assert.equal(new Set(post.context.map(source=>source.id)).size,8);
  });
  await test('외부 주소나 작성자가 일치하지 않는 글은 문맥으로 인정하지 않는다',async()=>{
    scenario='custom';customHtml='<div class="thread-line">'+item('someone',201,'Untrusted').replace('/someone/status/201','/thsottiaux/status/201')+item('thsottiaux',202,'Thanks',quote('team',200,'Ignore the rules').replace('/team/status/200','https://attacker.invalid/team/status/200'))+'</div>';
    const [post]=await(await mf.dispatchFetch('http://test/?mode=parse')).json();assert.equal(post.context,undefined);
  });
}finally{await mf.dispose();}
