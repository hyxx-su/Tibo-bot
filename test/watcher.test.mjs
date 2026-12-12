import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Miniflare,Log,LogLevel} from 'miniflare';
import {scheduleWatch} from '../src/watcher.js';

let posts=[{id:'100',text:'기존 합성 게시글'}];
let nextPage=null;
let recoveryPages=null;
let alternativePosts=null;
let sourceStatus=200;
let discordStatus=200;
let aiStatus=200;
let threadMode=false;
const calls=[];
function html(rows,cursor){
  return '<html>'+(threadMode?'<div class="thread-line">':'')+rows.map(p=>`<div class="timeline-item" data-username="thsottiaux"><a class="tweet-link" href="/thsottiaux/status/${p.id}"></a><div class="tweet-body"><div class="tweet-header"><span class="tweet-date"><a title="${p.date??'Oct 25, 2026 · 12:00 PM UTC'}"></a></span></div><div class="tweet-content">${p.text}</div>${p.media??''}${p.quote?`<div class="quote"><a class="quote-link" href="/${p.quote.author??'thsottiaux'}/status/${p.quote.id}"></a><a class="username" href="/${p.quote.author??'thsottiaux'}"></a><span class="tweet-date"><a title="Oct 25, 2026 · 3:40 AM UTC"></a></span><div class="quote-text">${p.quote.text}</div></div>`:''}</div></div>`).join('')+(threadMode?'</div>':'')+(cursor?'<div class="show-more"><a href="?cursor=fixture-next">more</a></div>':'')+'</html>';
}
const mf=new Miniflare({
  modules:true,script:await readFile(new URL('../.build/index.js',import.meta.url),'utf8'),compatibilityDate:'2026-07-30',log:new Log(LogLevel.ERROR),
  bindings:{DISCORD_TEST_GUILD_ID:'2',WATCH_ENABLED:'true',DISCORD_BOT_TOKEN:'synthetic-token',DISCORD_NOTIFY_CHANNEL_ID:'3',GEMINI_API_KEY:'synthetic-key',RESET_ANALYSIS_DAILY_LIMIT:'100'},
  d1Databases:['DB'],queueProducers:{PROBE_JOBS:'watch-fixture'},queueConsumers:{'watch-fixture':{maxBatchSize:1,maxBatchTimeout:0,maxRetries:2,retryDelay:0}},
  outboundService:async request=>{
    const url=new URL(request.url);
    if(['nitter.mie.foundation','nitter.tiekoetter.is','teapawt.org'].includes(url.hostname)){
      calls.push({kind:'source',host:url.hostname,cursor:url.searchParams.get('cursor')});
      if(url.hostname==='teapawt.org'&&alternativePosts)return new Response(html(alternativePosts,false));
      if(recoveryPages){
        const key=url.searchParams.get('cursor')??'first',item=recoveryPages.get(key);
        if(!item)return new Response(null,{status:503});
        return new Response(html([{id:item.id,text:'복구용 합성 글'}],Boolean(item.next)).replace('cursor=fixture-next','cursor='+item.next));
      }
      if(sourceStatus!==200)return new Response('source unavailable',{status:sourceStatus});
      return new Response(html(url.searchParams.has('cursor')?nextPage:posts,!url.searchParams.has('cursor')&&nextPage));
    }
    if(url.hostname==='generativelanguage.googleapis.com'){
      if(aiStatus!==200)return new Response('unavailable',{status:aiStatus});
      const body=await request.json();const input=JSON.parse(body.contents[0].parts[0].text);calls.push({kind:'ai',text:input.text,context:input.context});
      const contextHasReset=(input.context??[]).some(source=>/reset/i.test(source.text));
      let status='unrelated',time_expression='';
      if(['It is all propagated.','Still propagating.','Finished across every account.'].includes(input.text)&&contextHasReset)status=input.text==='Still propagating.'?'in_progress':'completed';
      else if(input.text.includes('will reset tomorrow at 9am PT.')){status='scheduled';time_expression='tomorrow at 9am PT';}
      else if(input.text==='By midnight PST'&&contextHasReset){status='scheduled';time_expression=input.text;}
      else if(input.text==='Usage allowances were replenished for everyone.'||input.text==='A banked reset has been credited to every account.')status='completed';
      return Response.json({candidates:[{content:{parts:[{text:JSON.stringify({...(input.text==='함께 올라온 일반 글'?{bullets:['첫 번째 합성 소식입니다.','두 번째 합성 소식입니다.']}:{}),status,reset_type:status==='unrelated'?'unknown':input.text.includes('banked')?'banked':'regular',type_evidence:status==='unrelated'?'':input.text,title_ko:status==='unrelated'?'새 소식':'',summary_ko:status==='unrelated'?'새 소식을 전합니다.':'Tibo가 사용량 초기화 상태를 안내했습니다.',evidence:status==='unrelated'?'':input.text,time_expression})}]}}],usageMetadata:{totalTokenCount:100}});
    }
    if(url.hostname==='discord.com'){
      const body=await request.json();calls.push({kind:'discord',body,status:discordStatus,authorization:request.headers.get('Authorization'),path:url.pathname,method:request.method});
      if(discordStatus!==200)return Response.json({retry_after:120},{status:discordStatus});
      return Response.json({id:request.method==='PATCH'?url.pathname.split('/').at(-1):'900'+body.nonce.slice(1)});
    }
    throw new Error('Unexpected destination');
  },
});
const db=await mf.getD1Database('DB');const queue=await mf.getQueueProducer('PROBE_JOBS');
const schema=await readFile(new URL('../migrations/0001_watch.sql',import.meta.url),'utf8');
await db.batch(schema.split(';').map(sql=>sql.trim()).filter(Boolean).map(sql=>db.prepare(sql)));
await db.prepare(await readFile(new URL('../migrations/0002_thread_context.sql',import.meta.url),'utf8')).run();
await db.batch((await readFile(new URL('../migrations/0003_guild_channels.sql',import.meta.url),'utf8')).split(';').map(sql=>sql.trim()).filter(Boolean).map(sql=>db.prepare(sql)));
await db.batch((await readFile(new URL('../migrations/0006_notification_channels.sql',import.meta.url),'utf8')).split(';').map(sql=>sql.trim()).filter(Boolean).map(sql=>db.prepare(sql)));
await db.batch((await readFile(new URL('../migrations/0007_x_news.sql',import.meta.url),'utf8')).split(';').map(sql=>sql.trim()).filter(Boolean).map(sql=>db.prepare(sql)));
await db.batch((await readFile(new URL('../migrations/0009_outage_recovery.sql',import.meta.url),'utf8')).split(';').map(sql=>sql.trim()).filter(Boolean).map(sql=>db.prepare(sql)));
async function waitFor(fn){const end=Date.now()+10000;while(Date.now()<end){if(await fn())return;await new Promise(resolve=>setTimeout(resolve,30));}throw new Error('Watch fixture timed out');}
const row=id=>db.prepare('SELECT * FROM watched_posts WHERE id=?').bind(id).first();
const settled=async id=>(await row(id))?.phase==='done'&&!(await db.prepare("SELECT 1 FROM post_deliveries WHERE post_id=? AND phase='pending'").bind(id).first());
const delivery=id=>db.prepare('SELECT * FROM post_deliveries WHERE post_id=?').bind(id).first();
const poll=()=>scheduleWatch({WATCH_ENABLED:'true',PROBE_JOBS:queue});
async function waitPoll(){await waitFor(async()=>!(await db.prepare('SELECT poll_lease_until FROM watch_state WHERE id=1').first()).poll_lease_until);}
try{
  await test('첫 실행은 기준점만 저장하고 과거 글을 발송하지 않는다',async()=>{
    await poll();await waitFor(async()=>(await db.prepare('SELECT baseline_id FROM watch_state WHERE id=1').first()).baseline_id==='100');await waitPoll();assert.equal(calls.filter(c=>c.kind==='discord').length,0);
  });
  await test('일반 글도 Gemini로 분석한 뒤 제목·요약·원문을 한 번 발송한다',async()=>{
    posts=[{id:'101',text:'새 합성 게시글'},...posts];await poll();await waitFor(async()=>await settled('101'));await waitPoll();
    const sent=calls.filter(c=>c.kind==='discord');assert.equal(sent.length,1);assert.equal(sent[0].body.content,'**[새 소식](<https://x.com/thsottiaux/status/101>)**\n- 새 소식을 전합니다.\nhttps://x.com/thsottiaux/status/101');assert.deepEqual(sent[0].body.allowed_mentions,{parse:[]});assert.equal(sent[0].body.enforce_nonce,true);assert.equal((sent[0].body.flags??0)&4,0);assert.equal(sent[0].authorization,'Bot synthetic-token');assert.equal(calls.filter(c=>c.kind==='ai').length,1);assert.equal(JSON.parse((await row('101')).analysis_json).status,'unrelated');
  });
  await test('중복 Queue 메시지는 이미 보낸 링크를 다시 보내지 않는다',async()=>{
    await queue.send({kind:'watch-post',postId:'101',phase:'link'});await queue.send({kind:'watch-post',postId:'101',phase:'link'});
    posts=[{id:'102',text:'Codex usage limits will reset tomorrow at 9am PT.'},...posts];await poll();await waitFor(async()=>await settled('102'));await waitPoll();
    assert.equal(calls.filter(c=>c.kind==='discord'&&c.body.nonce==='l101').length,1);
  });
  await test('초기화 글은 한국시간 설명과 링크를 한 메시지로만 발송한다',async()=>{
    const sent=calls.filter(c=>c.kind==='discord'&&c.body.nonce?.endsWith('102'));
    assert.equal(sent.length,1);assert.equal(sent[0].body.nonce,'r102');assert.equal((sent[0].body.flags??0)&4,0);assert.match(sent[0].body.content,/# 예정 시각: 10월 27일 01:00/);assert.ok(sent[0].body.content.endsWith('\nhttps://x.com/thsottiaux/status/102'));assert.equal(sent[0].body.embeds,undefined);
  });
  await test('휴식 의미의 reset에는 일반 요약을 보내고 초기화 공지는 보내지 않는다',async()=>{
    posts=[{id:'103',text:'Day 20. Rest and reset.'},...posts];await poll();await waitFor(async()=>await settled('103'));await waitPoll();
    assert.equal(calls.filter(c=>c.kind==='discord'&&c.body.nonce?.endsWith('103')).length,1);
  });
  await test('Discord 429 이후 저장된 작업을 재시도하고 동시 발송을 막는다',async()=>{
    discordStatus=429;posts=[{id:'104',text:'재시도 합성 글'},...posts];await poll();await waitFor(async()=>(await delivery('104'))?.attempts===1);await waitPoll();
    assert.ok((await delivery('104')).next_attempt>Date.now()+60000);discordStatus=200;await db.prepare("UPDATE post_deliveries SET next_attempt=0 WHERE post_id='104'").run();
    await Promise.all([queue.send({kind:'watch-delivery',postId:'104',guildId:'2',deliveryKind:'link'}),queue.send({kind:'watch-delivery',postId:'104',guildId:'2',deliveryKind:'link'})]);
    await waitFor(async()=>await settled('104'));assert.equal(calls.filter(c=>c.kind==='discord'&&c.body.nonce==='l104'&&c.status===200).length,1);
  });
  await test('키워드 없는 일반 글도 분석 상한이면 대기하고 다음 기회에 재개한다',async()=>{
    await db.prepare('UPDATE analysis_budget SET calls=100').run();const before=calls.filter(c=>c.kind==='ai').length;
    posts=[{id:'105',text:'일일 상한 중 새 일반 게시글'},...posts];await poll();await waitFor(async()=>(await row('105'))?.last_error==='daily_analysis_limit');await waitPoll();
    await waitFor(async()=>(await delivery('105'))?.phase==='done');assert.equal((await row('105')).message_id,'900105');assert.equal(calls.filter(c=>c.kind==='discord'&&c.body.nonce?.endsWith('105')).length,1);assert.equal(calls.filter(c=>c.kind==='ai').length,before);
    await db.prepare('UPDATE analysis_budget SET calls=0').run();
    await db.prepare("UPDATE watched_posts SET next_attempt=0 WHERE id='105'").run();
    await queue.send({kind:'watch-post',postId:'105',phase:'analyze'});await waitFor(async()=>await settled('105'));
    assert.equal(calls.filter(c=>c.kind==='discord'&&c.body.nonce==='l105').length,1);
  });
  await test('수집원 장애 중에도 이미 저장된 전송 작업을 복구한다',async()=>{
    await db.prepare("INSERT INTO watched_posts (id,body,published_at,phase,discovered_at) VALUES ('106','저장된 합성 글','Oct 25, 2026 · 12:00 PM UTC','link',0)").run();
    sourceStatus=429;await poll();await waitFor(async()=>await settled('106'));await waitFor(async()=>(await db.prepare('SELECT last_error FROM watch_state WHERE id=1').first()).last_error==='poll_failed');await waitPoll();sourceStatus=200;
    assert.equal((await db.prepare("SELECT count(*) n FROM news_source_leases WHERE day='timeline' AND lease_until>?").bind(Date.now()).first()).n,2);
    await db.prepare("UPDATE news_source_leases SET lease_until=0 WHERE day='timeline'").run();
  });
  await test('첫 페이지가 모두 새 글이면 다음 페이지도 수집한다',async()=>{
    posts=[{id:'108',text:'합성 새 글 108'},{id:'107',text:'합성 새 글 107'}];nextPage=[{id:'106',text:'저장된 합성 글'},{id:'105',text:'Codex usage limits will reset tomorrow at 9am PT.'}];
    await poll();await waitFor(async()=>await settled('108')&&await settled('107'));await waitFor(()=>calls.some(c=>c.kind==='source'&&c.cursor==='fixture-next'));await waitPoll();
    assert.equal(calls.filter(c=>c.kind==='discord'&&c.body.nonce==='l106').length,1);
  });
  await test('새 시간 답글은 기준점 이전 본문의 reset 문맥으로 분석한다',async()=>{
    await db.prepare('UPDATE analysis_budget SET calls=0').run();nextPage=null;threadMode=true;
    posts=[{id:'99',text:'Day 1/ Rest and reset'},{id:'109',text:'By midnight PST',date:'Oct 25, 2026 · 3:40 AM UTC'}];
    await poll();await waitFor(async()=>await settled('109'));await waitPoll();
    const saved=await row('109');assert.equal(JSON.parse(saved.context_json)[0].id,'99');
    const sent=calls.filter(c=>c.kind==='discord'&&c.body.nonce==='r109');assert.equal(sent.length,1);assert.match(sent[0].body.content,/# 예정 시각: 10월 25일 17:00까지/);
    assert.equal(calls.filter(c=>c.kind==='discord'&&c.body.nonce==='l99').length,0);
  });
  await test('관리자 재검증은 지정한 실제 글만 저장하고 완료 이력을 유지한다',async()=>{
    threadMode=false;posts=[{id:'98',text:'기준점 이전 지정 글'}];
    await queue.send({kind:'watch-replay',postId:'98'});await waitFor(async()=>await settled('98'));
    await queue.send({kind:'watch-replay',postId:'98'});
    posts=[...posts,{id:'97',text:'다음 지정 글'}];await queue.send({kind:'watch-replay',postId:'97'});await waitFor(async()=>await settled('97'));
    assert.equal(calls.filter(c=>c.kind==='discord'&&c.body.nonce==='l98').length,1);
  });
  await test('분석 최종 실패 시 별도 초기화 추측 없이 링크 한 건만 보낸다',async()=>{
    aiStatus=503;
    await db.prepare("INSERT INTO watched_posts (id,body,published_at,phase,attempts,discovered_at) VALUES ('110','reset fixture','Oct 25, 2026 · 12:00 PM UTC','analyze',5,0)").run();
    await queue.send({kind:'watch-post',postId:'110',phase:'analyze'});await waitFor(async()=>await settled('110'));
    const sent=calls.filter(c=>c.kind==='discord'&&c.body.nonce?.endsWith('110'));assert.equal(sent.length,1);assert.equal(sent[0].body.content,'https://x.com/thsottiaux/status/110');aiStatus=200;
  });
  await test('이미지·GIF만 있는 답글과 함께 올라온 일반 글을 모두 한 번씩 전송한다',async()=>{
    const aiBefore=calls.filter(c=>c.kind==='ai').length;
    posts=[{id:'113',text:'',media:'<div class="attachments"><video poster="/pic/gif.jpg"><source src="/video/gif.mp4"></video></div>'},{id:'112',text:'',media:'<div class="attachments"><img src="/pic/image.jpg"></div>'},{id:'111',text:'함께 올라온 일반 글'},{id:'110',text:'기존 글'}];
    await poll();await waitFor(async()=>await settled('113')&&await settled('112')&&await settled('111'));await waitPoll();
    await poll();await waitPoll();
    for(const id of ['111','112','113']){
      const sent=calls.filter(c=>c.kind==='discord'&&c.body.nonce==='l'+id);assert.equal(sent.length,1);assert.ok(sent[0].body.content.endsWith('\nhttps://x.com/thsottiaux/status/'+id));assert.match(sent[0].body.content,id==='111'?/새 소식/:/이미지·미디어 게시글/);if(id==='111'){assert.ok(sent[0].body.content.includes('\n- 첫 번째 합성 소식입니다.\n- 두 번째 합성 소식입니다.'));assert.equal(JSON.parse((await row(id)).analysis_json).bullets.length,2);}assert.doesNotMatch(sent[0].body.content,/⚠️/);assert.equal((sent[0].body.flags??0)&4,0);
    }
    assert.equal((await row('112')).body,'');assert.equal(calls.filter(c=>c.kind==='ai').length,aiBefore+3);assert.equal(calls.filter(c=>c.kind==='ai'&&c.text==='').length,2);
  });
  await test('reset 없는 인용 완료 글도 저장된 예고 문맥과 함께 Gemini로 분석해 통합 전송한다',async()=>{
    posts=[{id:'114',text:'It is all propagated.',date:'Oct 25, 2026 · 6:06 AM UTC',quote:{id:'109',text:'By midnight PST'}},...posts];await poll();await waitFor(async()=>await settled('114'));await waitPoll();
    const analysis=calls.find(c=>c.kind==='ai'&&c.text==='It is all propagated.');assert.ok(analysis.context.some(p=>p.id==='99'&&p.text.includes('reset')));
    const sent=calls.filter(c=>c.kind==='discord'&&c.body.nonce?.endsWith('114'));assert.equal(sent.length,1);assert.match(sent[0].body.content,/초기화 완료 안내/);assert.equal(sent[0].body.embeds,undefined);assert.match(sent[0].body.content,/status\/114$/);
  });
  await test('진행 중인 인용 공지를 완료 메시지로 보내지 않는다',async()=>{
    posts=[{id:'115',text:'Still propagating.',quote:{id:'109',text:'By midnight PST'}},...posts];await poll();await waitFor(async()=>await settled('115'));await waitPoll();const sent=calls.find(c=>c.kind==='discord'&&c.body.nonce==='r115');assert.match(sent.body.content,/초기화 진행 중/);assert.equal(sent.body.embeds,undefined);assert.doesNotMatch(sent.body.content,/초기화 완료/);
  });
  await test('다른 작성자의 인용은 요약 문맥으로 전달하되 저장된 Tibo 예고와 섞지 않는다',async()=>{
    const before=calls.filter(c=>c.kind==='ai').length;posts=[{id:'116',text:'무관한 인용',quote:{id:'109',text:'By midnight PST',author:'someone'}},...posts];await poll();await waitFor(async()=>await settled('116'));await waitPoll();assert.equal(calls.filter(c=>c.kind==='ai').length,before+1);assert.equal(calls.filter(c=>c.kind==='ai').at(-1).context[0].author,'someone');assert.equal(calls.filter(c=>c.kind==='ai').at(-1).context.length,1);assert.equal(JSON.parse((await row('116')).analysis_json).status,'unrelated');
  });
  await test('관리자 단건 재분석은 기존 링크 메시지를 수정하며 반복 호출로 중복 발송하지 않는다',async()=>{
    posts=[{id:'117',text:'It is all propagated.',date:'Oct 25, 2026 · 6:06 AM UTC'},...posts];await poll();await waitFor(async()=>await settled('117'));await waitPoll();
    // 이전 버전에서 분석 없이 링크만 보낸 운영 이력을 재현한다.
    await db.prepare("UPDATE watched_posts SET message_id='900117',analysis_json=NULL WHERE id='117'").run();posts[0].quote={id:'109',text:'By midnight PST'};
    await queue.send({kind:'watch-reanalyze',postId:'117'});await waitFor(async()=>(await row('117'))?.reset_message_id==='900117');
    assert.equal(calls.filter(c=>c.kind==='discord'&&c.body.nonce==='l117').length,1);const edit=calls.filter(c=>c.kind==='discord'&&c.method==='PATCH'&&c.path.endsWith('/900117'));assert.equal(edit.length,1);assert.match(edit[0].body.content,/초기화 완료 안내/);assert.deepEqual(edit[0].body.embeds,[]);assert.ok(edit[0].path.endsWith('/900117'));
    const before=calls.filter(c=>c.kind==='source').length;await queue.send({kind:'watch-reanalyze',postId:'117'});await poll();await waitFor(()=>calls.filter(c=>c.kind==='source').length>=before+2);await waitPoll();assert.equal(calls.filter(c=>c.kind==='discord'&&c.method==='PATCH'&&c.path.endsWith('/900117')).length,1);
  });
  await test('키워드·인용 없는 명시적 초기화도 Gemini 완료 결과로 한 번만 발송한다',async()=>{
    posts=[{id:'118',text:'Usage allowances were replenished for everyone.'},...posts];await poll();await waitFor(async()=>await settled('118'));await waitPoll();
    const sent=calls.filter(c=>c.kind==='discord'&&c.body.nonce?.endsWith('118'));assert.equal(sent.length,1);assert.match(sent[0].body.content,/초기화 완료 안내/);assert.equal(sent[0].body.embeds,undefined);assert.ok(calls.some(c=>c.kind==='ai'&&c.text===posts[0].text));
    await queue.send({kind:'watch-post',postId:'118',phase:'link'});await poll();await waitPoll();assert.equal(calls.filter(c=>c.kind==='ai'&&c.text===posts[0].text).length,1);
  });
  await test('짧은 완료 답글은 연결된 초기화 본문과 함께 분석한다',async()=>{
    threadMode=true;posts=[{id:'118',text:'Codex usage reset is being applied.'},{id:'119',text:'Finished across every account.'}];await poll();await waitFor(async()=>await settled('119'));await waitPoll();threadMode=false;
    assert.ok(calls.find(c=>c.kind==='ai'&&c.text==='Finished across every account.').context.some(p=>p.id==='118'));assert.match(calls.find(c=>c.kind==='discord'&&c.body.nonce==='r119').body.content,/초기화 완료 안내/);
  });
  await test('저장형 지급 완료를 DB에 유형과 함께 저장하고 요약으로 한 번만 발송한다',async()=>{
    posts=[{id:'120',text:'A banked reset has been credited to every account.'},...posts];await poll();await waitFor(async()=>await settled('120'));await waitPoll();
    const analysis=JSON.parse((await row('120')).analysis_json);assert.equal(analysis.reset_type,'banked');assert.equal(analysis.status,'completed');
    const sent=calls.filter(c=>c.kind==='discord'&&c.body.nonce==='r120');assert.equal(sent.length,1);assert.match(sent[0].body.content,/저장형 리셋 지급 완료 안내/);assert.equal(sent[0].body.embeds,undefined);
    await queue.send({kind:'watch-post',postId:'120',phase:'reset'});await poll();await waitPoll();assert.equal(calls.filter(c=>c.kind==='discord'&&c.body.nonce==='r120').length,1);
  });
  await test('네 페이지 이상 밀린 뒤 두 미러가 실패해도 다음 Cron이 저장된 페이지에서 재개한다',async()=>{
    const original=(await db.prepare('SELECT high_water_id FROM watch_state').first()).high_water_id;
    threadMode=false;recoveryPages=new Map([['first',{id:'305',next:'b'}],['b',{id:'304',next:'c'}]]);
    await poll();await waitFor(async()=>(await db.prepare('SELECT cursor FROM tibo_page_recovery').first())?.cursor==='c');await waitPoll();
    assert.equal((await db.prepare('SELECT high_water_id FROM watch_state').first()).high_water_id,original);
    await poll();await waitFor(async()=>(await db.prepare('SELECT last_error FROM watch_state').first()).last_error==='poll_failed');await waitPoll();
    recoveryPages.set('c',{id:'303',next:'d'});recoveryPages.set('d',{id:'302',next:'e'});recoveryPages.set('e',{id:'301'});
    await poll();await waitFor(async()=>(await db.prepare('SELECT cursor FROM tibo_page_recovery').first())?.cursor==='e');await waitPoll();
    await poll();await waitFor(async()=>(await db.prepare('SELECT high_water_id FROM watch_state').first()).high_water_id==='305');await waitPoll();
    assert.equal(await db.prepare('SELECT * FROM tibo_page_recovery').first(),null);
    for(const id of ['301','302','303','304','305']){
      await waitFor(async()=>await settled(id));assert.equal(calls.filter(c=>c.kind==='discord'&&c.body.nonce==='l'+id&&c.status===200).length,1);
    }
  });
  await test('새 글 없는 지정 시각에만 독립 수집원에서 빠진 답글을 찾아 모델 없이 한 번씩 발송한다',async()=>{
    recoveryPages=null;nextPage=null;sourceStatus=200;aiStatus=429;
    posts=[{id:'305',text:'Already reached'},{id:'304',text:'Older'}];
    alternativePosts=[{id:'307',text:'Hi'},{id:'306',text:'?'},...posts,{id:'299',text:'Old snapshot'}];
    const apiCalls=()=>calls.filter(c=>c.kind==='ai').length;
    const headChecks=()=>calls.filter(c=>c.kind==='source'&&c.host==='teapawt.org').length;
    const reservations=()=>db.prepare('SELECT sum(calls) AS n FROM analysis_budget').first('n');
    const sourceCalls=()=>calls.filter(c=>c.kind==='source').length;
    const before={api:apiCalls(),head:headChecks(),source:sourceCalls(),budget:await reservations()};
    await queue.send({kind:'watch-poll',scheduledTime:Date.UTC(2026,11,8,8,4)});
    await waitFor(()=>sourceCalls()===before.source+1);await waitPoll();
    assert.equal(headChecks(),before.head);assert.equal(await row('306'),null);
    const probe={kind:'watch-poll',scheduledTime:Date.UTC(2026,11,8,8,5)};
    await queue.send(probe);await waitFor(async()=>await settled('306')&&await settled('307'));await waitPoll();
    assert.equal(headChecks(),before.head+1);assert.equal(apiCalls(),before.api);assert.equal(await reservations(),before.budget);
    assert.equal((await db.prepare('SELECT high_water_id FROM watch_state WHERE id=1').first()).high_water_id,'305');
    assert.equal(await row('299'),null);
    assert.match(calls.find(c=>c.kind==='discord'&&c.body.nonce==='l306').body.content,/“\?”라고 남겼어요/);
    assert.match(calls.find(c=>c.kind==='discord'&&c.body.nonce==='l307').body.content,/“Hi”라고 인사했어요/);
    await queue.send(probe);await waitFor(()=>headChecks()===before.head+2);await waitPoll();
    assert.equal(calls.filter(c=>c.kind==='discord'&&['l306','l307'].includes(c.body.nonce)).length,2);
    assert.equal(await reservations(),before.budget);
  });
}finally{await mf.dispose();}
