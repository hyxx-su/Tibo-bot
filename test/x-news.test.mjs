import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Miniflare,Log,LogLevel} from 'miniflare';
import {briefingRoute,briefingAccounts,briefingCandidates,briefingPayload,processBriefJob,scheduleBriefings,selectBrief} from '../src/briefing.js';
import {webhookDelivery,findNewsHook} from '../src/news-webhook.js';
import {configureGuild} from '../src/guild-settings.js';

const end=Date.UTC(2026,10,24,11,30),day='2026-11-24',edition=new Date(end).toISOString();
const source={id:'123',author:'author',text:'Everyone I know wanted the tool back',date:new Date(end-3600000).toISOString()};
const article={id:'123',author:'author',time:end-3600000,title:'도구 복귀 요청',summary:'도구가 다시 나오길 바란다고 전했다.'};
const briefingChannelReply='이제 <#3>에서 Daily News 알림을 보내드릴게요!\n채널을 바꾸려면 /브리핑 채널을, 알림을 끄려면 /브리핑 끄기를 사용해 주세요.';
const migrationFiles=['0003_guild_channels','0006_notification_channels','0007_x_news','0008_briefing_enabled','0009_outage_recovery'];
const migration=(await Promise.all(migrationFiles.map(name=>readFile(new URL('../migrations/'+name+'.sql',import.meta.url),'utf8')))).join('\n');
async function staging(t){
  const mf=new Miniflare({modules:true,script:'export default {fetch(){return new Response()}}',compatibilityDate:'2026-07-30',d1Databases:['DB'],log:new Log(LogLevel.ERROR)});
  t.after(()=>mf.dispose());
  const DB=await mf.getD1Database('DB');
  await DB.batch(migration.split(';').filter(s=>s.trim()).map(s=>DB.prepare(s.trim())));
  await DB.prepare('DELETE FROM briefing_clock').run();
  return {DB,X_NEWS_ENABLED:'true',TIBO_AVATAR_DATA:'data:image/png;base64,AA==',X_NEWS_AVATAR_DATA:'data:image/png;base64,AA==',DISCORD_APPLICATION_ID:'1',DISCORD_BOT_TOKEN:'fixture',X_NEWS_TEST_GUILD_ID:'2',X_NEWS_TEST_CHANNEL_ID:'3'};
}

function discordFixture(t){
  let next=50;
  const hooks=[],messages=[];
  const state={fail:null,deny:false,owner:'9',posts:0,patches:0,creates:0};
  t.mock.method(globalThis,'fetch',async(url,init={})=>{
    const path=new URL(url).pathname.replace('/api/v10','');
    const method=init.method??'GET';
    if(path==='/guilds/2')return Response.json({id:'2',owner_id:state.owner});
    if(path==='/guilds/2/roles')return Response.json([{id:'2',permissions:'84992'}]);
    if(path==='/guilds/2/members/9'||path==='/guilds/2/members/1')return Response.json({user:{id:path.split('/').at(-1)},roles:[]});
    if(path==='/channels/3')return Response.json({id:'3',guild_id:'2',type:0,permission_overwrites:state.noHistory?[{id:'1',type:1,deny:'65536',allow:'0'}]:[]});
    if(path==='/channels/3/webhooks'){
      if(state.deny)return Response.json({}, {status:403});
      if(method==='POST'){
        state.creates++;
        hooks.push({id:String(next++),user:{id:'1'},name:JSON.parse(init.body).name,type:1,guild_id:'2',channel_id:'3',token:'fixture'});
        return Response.json(hooks.at(-1));
      }
      return Response.json(hooks);
    }
    if(path==='/channels/3/messages'){
      if(method==='GET')return Response.json(state.noHistory?[]:messages);
      const body=JSON.parse(init.body);
      if(state.noticeStatus)return Response.json({}, {status:state.noticeStatus});
      const prior=body.enforce_nonce&&messages.find(m=>m.nonce===body.nonce);
      if(prior)return Response.json(prior);
      const sent={id:String(next++),channel_id:'3',...body};
      messages.push(sent);return Response.json(sent);
    }
    const id=path.split('/')[2],hook=hooks.find(h=>h.id===id);
    if(!hook)return Response.json({}, {status:404});
    if(method==='GET')return Response.json(hook);
    const body=JSON.parse(init.body);
    assert.deepEqual(body.allowed_mentions,{parse:[]});
    if(method==='PATCH'){
      state.patches++;
      const previous=messages.find(m=>m.id===path.split('/').at(-1));
      Object.assign(previous,body);return Response.json(previous);
    }
    state.posts++;
    if(state.fail===429){state.fail=null;return Response.json({retry_after:state.retryBody??2},{status:429,headers:state.retryHeaders??{'Retry-After':'2'}});}
    const sent={id:String(next++),channel_id:'3',webhook_id:id,...body};messages.push(sent);
    if(state.fail==='lost'){state.fail=null;throw new Error('Lost response');}
    return Response.json(sent);
  });
  return {hooks,messages,state};
}
const delivery={guild:'2',channel:'3',key:'qa:123',name:'Tibo',marker:'https://x.com/thsottiaux/status/123',payload:{content:'https://x.com/thsottiaux/status/123'}};

test('구독 계정을 정규화하고 Tibo 중복·잘못된 주소·상한 초과를 거절한다',t=>{
  t.mock.method(Date,'now',()=>Date.UTC(2026,11,3,3,30));
  const accounts=['poteto','elonmusk','theo','bcherny','officiallogank','sama','openai','claudeai','geminiapp'];
  assert.deepEqual(briefingAccounts(),accounts);
  assert.deepEqual(briefingAccounts(accounts.map(a=>'@'+a).join(' ')),accounts);
  t.mock.method(Date,'now',()=>Date.UTC(2026,11,4,3,30));
  assert.deepEqual(briefingAccounts(),[...accounts,'alibaba_qwen','op7418']);
  const longest=Array.from({length:11},(_,i)=>('account'+i).padEnd(15,'x'));
  assert.deepEqual(briefingAccounts(longest.map(a=>'@'+a).join(', ')),longest);
  assert.deepEqual(briefingAccounts('@ONE, one @two'),['one','two']);
  for(const bad of ['','x.com/path','thsottiaux',Array.from({length:12},(_,i)=>'x'+i).join(',')])assert.equal(briefingAccounts(bad),null);
});

test('기본 계정 변경을 적용할 때 과거 회차와 사용자가 저장한 계정 목록을 보존한다',async t=>{
  const env=await staging(t);
  const cutoff=Date.parse('2026-12-02T09:00:00+09:00');
  const officialCutoff=Date.parse('2026-12-03T12:30:00+09:00');
  const previous='poteto,elonmusk,theo,bcherny,officiallogank';
  const updated=previous+',sama';
  const official=updated+',openai,claudeai,geminiapp';
  const chinaCutoff=Date.parse('2026-12-04T12:30:00+09:00');
  const chineseNews=official+',alibaba_qwen,op7418';
  await env.DB.prepare("INSERT INTO guild_settings(guild_id,channel_id) VALUES('1','3')").run();
  for(const [guild,accounts,when] of [['2',previous,cutoff-1000],['4','custom,another',cutoff-1000],['5',previous,cutoff],['6',updated,officialCutoff-1],['7',updated,officialCutoff],['8',official,chinaCutoff-1],['9',official,chinaCutoff]]){
    await env.DB.prepare("INSERT INTO news_subscriptions VALUES(?,'3',?,?,'1',1)").bind(guild,accounts,when).run();
  }
  for(const guild of ['1','2']){
    assert.equal((await briefingRoute(env.DB,guild,cutoff-1)).accounts,previous);
    assert.equal((await briefingRoute(env.DB,guild,cutoff)).accounts,updated);
  }
  for(const guild of ['1','2','6']){
    assert.equal((await briefingRoute(env.DB,guild,officialCutoff-1)).accounts,updated);
    assert.equal((await briefingRoute(env.DB,guild,officialCutoff)).accounts,official);
  }
  assert.equal((await briefingRoute(env.DB,'4',officialCutoff)).accounts,'custom,another');
  assert.equal((await briefingRoute(env.DB,'5',officialCutoff)).accounts,previous);
  assert.equal((await briefingRoute(env.DB,'7',officialCutoff)).accounts,updated);
  for(const guild of ['1','2','6','8']){
    assert.equal((await briefingRoute(env.DB,guild,chinaCutoff-1)).accounts,official);
    assert.equal((await briefingRoute(env.DB,guild,chinaCutoff)).accounts,chineseNews);
  }
  for(const [guild,custom] of [['4','custom,another'],['5',previous],['7',updated],['9',official]]){
    assert.equal((await briefingRoute(env.DB,guild,chinaCutoff)).accounts,custom);
  }
});

test('채널과 수신 여부만 변경하면 전환된 기본 계정과 명시적으로 저장한 목록을 보존한다',async t=>{
  const env=await staging(t);discordFixture(t);
  const cutoff=Date.parse('2026-12-03T12:30:00+09:00');
  t.mock.method(Date,'now',()=>cutoff+1000);
  const previous='poteto,elonmusk,theo,bcherny,officiallogank,sama';
  const job={guildId:'2',channelId:'3',userId:'9',interactionId:'101',notificationType:'briefing'};
  await env.DB.prepare("INSERT INTO news_subscriptions VALUES('2',NULL,?,?,'1',1)").bind(previous,cutoff-1).run();
  await configureGuild(env,job);
  assert.equal((await briefingRoute(env.DB,'2')).accounts,previous+',openai,claudeai,geminiapp');
  await configureGuild(env,{...job,accounts:previous,interactionId:'102'});
  await configureGuild(env,{...job,disable:true,briefingToggle:true,interactionId:'103'});
  await configureGuild(env,{...job,briefingToggle:true,interactionId:'104'});
  assert.equal((await briefingRoute(env.DB,'2')).accounts,previous);
});

test('12시간·작성자 경계 내 글만 선택하고 검증된 ID로 원문 링크를 만든다',()=>{
  const posts=[source,{...source,author:'other'},{...source,id:'../'},{...source,date:new Date(end+1).toISOString()},{...source,date:new Date(end-12*3600000).toISOString()}];
  assert.deepEqual(briefingCandidates(posts,'author',end),[source]);
  assert.match(briefingPayload(day,[article]).components[0].components[3].content,/https:\/\/x.com\/author\/status\/123/);
});

test('20분 사전 수집 전환 전후의 게시글은 정확히 한 회차에 속한다',()=>{
  const lastOld=Date.parse('2026-12-02T08:30:00+09:00');
  const first=Date.parse('2026-12-02T20:30:00+09:00');
  const next=Date.parse('2026-12-03T08:30:00+09:00');
  const times=[lastOld-1,lastOld,lastOld+1,first-600000,first-600000+1,first,next-600000,next-600000+1];
  const posts=times.map((time,i)=>({...source,id:String(i+1),date:new Date(time).toISOString()}));
  const ids=slot=>briefingCandidates(posts,'author',slot).map(p=>p.id);
  assert.deepEqual(ids(lastOld),['2','1']);
  assert.deepEqual(ids(first),['4','3']);
  assert.deepEqual(ids(next),['7','6','5']);
});

test('한 시간 사전 수집으로 전환해도 마감 직후 글은 다음 회차에 한 번만 배정한다',()=>{
  const morning=Date.parse('2026-12-03T08:30:00+09:00');
  const evening=morning+12*3600000;
  const tomorrow=evening+12*3600000;
  const times=[morning-600000,morning-600000+1,evening-3600000,evening-3600000+1,tomorrow-3600000];
  const posts=times.map((time,i)=>({...source,id:String(i+1),date:new Date(time).toISOString()}));
  const ids=end=>briefingCandidates(posts,'author',end).map(post=>post.id);
  assert.deepEqual(ids(morning),['1']);
  assert.deepEqual(ids(evening),['3','2']);
  assert.deepEqual(ids(tomorrow),['5','4']);
});

test('분 단위 미러 시각으로 보낸 과거 글은 제외하고 새 마감 직후의 글은 X ID로 다음 회차에 포함한다',()=>{
  const previous=Date.parse('2026-12-02T08:30:00+09:00');
  const first=Date.parse('2026-12-02T20:30:00+09:00');
  const next=Date.parse('2026-12-03T08:30:00+09:00');
  const cutoff=first-600000;
  function mirroredPost(time,date){
    const id=(BigInt(time-1288834974657)<<22n).toString();
    return {...source,id,date};
  }
  const old=mirroredPost(previous+30000,'Dec 1, 2026 · 11:30 PM UTC');
  const atCutoff=mirroredPost(cutoff,'Dec 2, 2026 · 11:20 AM UTC');
  const afterCutoff=mirroredPost(cutoff+1,'Dec 2, 2026 · 11:20 AM UTC');
  const posts=[old,atCutoff,afterCutoff];
  assert.deepEqual(briefingCandidates(posts,'author',previous),[old]);
  assert.deepEqual(briefingCandidates(posts,'author',first),[atCutoff]);
  assert.deepEqual(briefingCandidates(posts,'author',next),[afterCutoff]);
});

test('타인 글 ID·근거 없는 인용·제목에서 넓어진 주장 범위를 거부한다',async t=>{
  const result={id:'1',title:'내가 아는 사람들의 도구 복귀 요청',summary:'내가 아는 사람들이 도구의 복귀를 원한다고 했다.',evidence:source.text};
  t.mock.method(globalThis,'fetch',async()=>Response.json({candidates:[{content:{parts:[{text:JSON.stringify(result)}]}}]}));
  const env={GEMINI_API_KEY:'fixture'};
  assert.equal((await selectBrief(env,'author',[source])).id,'123');
  for(const change of [{id:'789'},{evidence:'unseen text'},{title:'모두가 원한 복귀'}]){
    const previous={...result};Object.assign(result,change);
    await assert.rejects(selectBrief(env,'author',[source]));Object.assign(result,previous);
  }
});

test('뉴스가 없는 기호·인사·링크와 반응은 수집 저자와 관계없이 모델 호출 전에 제외한다',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',async()=>assert.fail('흔한 반응만 분석할 필요 없음'));
  const rows=['♥️♥️','??','Hi','Nice!','https://example.com/article','@parent https://example.com/article'].map(text=>({...source,text,context:[{author:'parent',relation:'thread',text:'We released a distinct model.'}]}));
  assert.equal(await selectBrief({},'author',rows),null);
  assert.equal(fetch.mock.callCount(),0);
});

test('타인의 구절을 근거로 선택하면 현재 글만 한 번 더 확인해 올바른 원문 ID를 반환한다',async t=>{
  const requests=[];
  const current='The author made a concrete new tool available.';
  const parent='A different author published a benchmark.';
  const posts=[{...source,id:'122',text:'♥️',context:[{author:'someone',relation:'thread',text:parent}]},
    {...source,id:'123',text:current,context:[{author:'someone',relation:'quote',text:parent}]}];
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    requests.push(JSON.parse(JSON.parse(options.body).contents[0].parts[0].text));
    const result={id:'1',title:'새 도구 제공',summary:'새 도구를 쓸 수 있게 했어요.',evidence:requests.length===1?parent:current};
    return Response.json({candidates:[{content:{parts:[{text:JSON.stringify(result)}]}}]});
  });
  assert.equal((await selectBrief({GEMINI_API_KEY:'fixture'},'author',posts)).id,'123');
  assert.deepEqual(requests.map(r=>r.map(({id,text,context})=>[id,text,Boolean(context)])),[[['1',current,true]],[['1',current,false]]]);
});

test('중국어로 반환된 기사도 원문 근거와 선택 ID를 유지한 채 한국어 표현만 한 번 교정한다',async t=>{
  const sourceText='今天开放新的视频编辑工具。';
  const posts=[{...source,id:'121',text:'Another update shipped.'},{...source,id:'122',text:sourceText}];
  const requests=[];
  t.mock.method(globalThis,'fetch',async(_,init)=>{
    const body=JSON.parse(init.body);requests.push(body);
    const result=requests.length===1
      ?{id:'2',title:'新的视频编辑工具',summary:'作者发布了新的工具。',evidence:sourceText}
      :{id:'2',title:'새 영상 편집 도구 공개',summary:'새 영상 편집 도구를 공개했어요.',evidence:sourceText};
    return Response.json({candidates:[{content:{parts:[{text:JSON.stringify(result)}]}}]});
  });
  const article=await selectBrief({GEMINI_API_KEY:'fixture'},'author',posts);
  assert.equal(article.id,'122');assert.equal(article.title,'새 영상 편집 도구 공개');
  assert.equal(requests.length,2);
  assert.match(requests[0].systemInstruction.parts[0].text,/중국어와 영어 원문도 .*한글/);
  assert.deepEqual(requests[1].generationConfig.responseSchema.properties.id.enum,['2']);
  assert.deepEqual(JSON.parse(requests[1].contents[0].parts[0].text).map(post=>post.text),[sourceText]);
});

test('잘못된 원문 근거가 반복돼도 결과를 꾸미지 않고 30분 동안 중복 분석을 보류한다',async t=>{
  const env=await staging(t),queue=[];
  env.GEMINI_API_KEY='fixture';env.PROBE_JOBS={async sendBatch(batch){queue.push(...batch);}};
  let now=end;
  t.mock.method(Date,'now',()=>now);
  const parent={author:'someone',relation:'thread',text:'An unverified parent claim.'};
  await env.DB.prepare("INSERT INTO news_subscriptions VALUES('2','3','author',0,'1',1)").run();
  await env.DB.prepare('INSERT INTO briefing_source_pages VALUES(?,?,NULL,?)').bind(edition,'author',JSON.stringify([{...source,context:[parent]}])).run();
  const model=t.mock.method(globalThis,'fetch',async()=>Response.json({candidates:[{content:{parts:[{text:JSON.stringify({id:'1',title:'검증되지 않은 소식',summary:'원문 검증 실패 사례예요.',evidence:parent.text})}]}}]}));
  await scheduleBriefings(env,now);
  const job=queue.find(j=>j.body.author==='author');
  let delay;
  const run=()=>processBriefJob({...job,attempts:1,ack(){},retry(options){delay=options.delaySeconds;}},env);
  await run();assert.equal(model.mock.callCount(),2);assert.equal(delay,1800);
  queue.length=0;now+=5*60000;
  await scheduleBriefings(env,now);await run();
  assert.equal(model.mock.callCount(),2);assert.equal(queue.length,0);
  assert.equal(await env.DB.prepare('SELECT result FROM news_editions').first(),null);
});

test('웹후크는 동시 생성과 재전달에도 하나이며 타인의 동명 웹후크를 사용하지 않는다',async t=>{
  const env=await staging(t),{hooks,state}=discordFixture(t);
  hooks.push({id:'40',type:1,user:{id:'7'},guild_id:'2',channel_id:'3',name:'Tibo',token:'fixture'});
  await Promise.allSettled([findNewsHook(env,'2','3','Tibo'),findNewsHook(env,'2','3','Tibo')]);
  assert.equal(state.creates,1);
  const id=await webhookDelivery(env,delivery);
  assert.equal(await webhookDelivery(env,delivery),id);
  assert.equal(state.posts,1);
  await assert.rejects(webhookDelivery(env,{...delivery,channel:'4'}),/staging/);
});

test('응답 유실은 기존 메시지를 찾아 복구하며 웹후크가 삭제된 과거 메시지를 재게시하지 않는다',async t=>{
  const env=await staging(t),{hooks,messages,state}=discordFixture(t);
  state.fail='lost';await assert.rejects(webhookDelivery(env,delivery));
  const original=await webhookDelivery(env,delivery);assert.equal(original,messages[0].id);
  assert.equal(await webhookDelivery(env,{...delivery,editId:original,payload:{content:'정정'}}),original);
  hooks.length=0;
  await assert.rejects(webhookDelivery(env,{...delivery,editId:original}));
  await webhookDelivery(env,{...delivery,key:'new',marker:'new',payload:{content:'new'}});
  assert.equal(state.creates,2);assert.equal(state.posts,2);
});

test('429의 대기 시간 이후 재발송하고 권한 부족 시 구독을 저장하지 않는다',async t=>{
  const env=await staging(t),{messages,state}=discordFixture(t);
  state.fail=429;await assert.rejects(webhookDelivery(env,delivery),e=>e.retryAfter===2);
  await webhookDelivery(env,delivery);assert.equal(messages.length,1);
  state.deny=true;
  const result=await configureGuild(env,{guildId:'2',channelId:'3',userId:'9',interactionId:'101',notificationType:'briefing'});
  assert.match(result,/웹후크 관리/);
  assert.equal(await env.DB.prepare('SELECT * FROM news_subscriptions').first(),null);
});

test('관리자 설정 순서와 권한을 검증하고 중지한 구독을 옛 요청으로 되살리지 않는다',async t=>{
  const env=await staging(t),{state}=discordFixture(t);
  const job={guildId:'2',channelId:'3',userId:'9',interactionId:'101',notificationType:'briefing',accounts:'@author'};
  assert.equal(await configureGuild(env,job),briefingChannelReply);
  assert.match(await configureGuild(env,{...job,disable:true,interactionId:'103'}),/껐어요/);
  await configureGuild(env,{...job,interactionId:'102'});
  assert.deepEqual(await env.DB.prepare('SELECT channel_id,enabled FROM news_subscriptions').first(),{channel_id:'3',enabled:0});
  state.owner='7';assert.match(await configureGuild(env,{...job,interactionId:'104'}),/서버 관리 권한/);
});

test('전용 채널을 지정하면 계정 없는 확인 카드를 보내고 같은 요청은 중복 발송하지 않는다',async t=>{
  const env=await staging(t),{messages,state}=discordFixture(t);
  const job={guildId:'2',userId:'9',channelId:'3',notificationType:'briefing',interactionId:'101'};
  state.noticeStatus=503;
  await assert.rejects(configureGuild(env,job),error=>error.setupSaved===true);
  const before=await briefingRoute(env.DB,'2');
  assert.equal(before.channel_id,'3');
  state.noticeStatus=null;
  for(let i=0;i<2;i++)assert.equal(await configureGuild(env,job),briefingChannelReply);
  assert.equal((await briefingRoute(env.DB,'2')).configured_at,before.configured_at);
  const [notice]=messages;
  assert.deepEqual(notice.embeds,[{title:'✅ 알림 채널 설정 완료',description:'이제부터 이 채널에서 Daily News 알림을 보내드릴게요.',color:0x57F287}]);
  assert.deepEqual(notice.allowed_mentions,{parse:[]});
  assert.equal(notice.nonce,'c101');assert.equal(notice.enforce_nonce,true);
  await configureGuild(env,{...job,channelId:null,accounts:'author',interactionId:'102'});
  await configureGuild(env,{...job,disable:true,interactionId:'103'});
  await configureGuild(env,{...job,channelId:null,briefingToggle:true,interactionId:'104'});
  await configureGuild(env,job);
  assert.equal(messages.length,1);
  state.noticeStatus=403;
  assert.match(await configureGuild(env,{...job,interactionId:'105'}),/저장됐지만/);
});

test('각 서버의 구독 계정이 모두 끝나면 선정된 기사만 한 번에 전송한다',async t=>{
  const env=await staging(t),{messages,state}=discordFixture(t);
  const queued=[];
  env.PROBE_JOBS={async sendBatch(jobs){queued.push(...jobs);}};
  for(const [guild,channel,accounts] of [['2','3','author,other,empty'],['4','5','author']]){
    await env.DB.prepare('INSERT INTO news_subscriptions VALUES(?,?,?,?,?,1)').bind(guild,channel,accounts,end-7200000,'100').run();
  }
  await scheduleBriefings(env,end);
  assert.deepEqual(queued.filter(j=>j.body.kind==='brief-account').map(j=>j.body.author).sort(),['author','empty','other']);
  assert.ok(queued.every(j=>j.body.kind==='brief-account'));
  const callbacks={attempts:1,ack(){},retry(){assert.fail('unexpected retry');}};
  const collect=author=>processBriefJob({body:{kind:'brief-account',day:edition,author},...callbacks},env);
  const send={body:{kind:'brief-send',day:edition,guild:'2'},...callbacks};
  const clock=t.mock.method(Date,'now',()=>end+10000);
  env.GEMINI_API_KEY='fixture';
  const discord=globalThis.fetch;
  const post={...source,text:'A new tool is ready.'};
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(new URL(url).hostname!=='generativelanguage.googleapis.com')return discord(url,init);
    const result={id:'1',title:'새 도구 공개',summary:'새 도구가 준비됐다고 전했어요.',evidence:post.text};
    return Response.json({candidates:[{content:{parts:[{text:JSON.stringify(result)}]}}]});
  });
  for(const [author,posts] of [['author',[post]],['other',[{...post,author:'other',id:'124'}]],['empty',[]]]){
    await env.DB.prepare('INSERT INTO briefing_source_pages VALUES(?,?,NULL,?)').bind(edition,author,JSON.stringify(posts)).run();
  }
  queued.length=0;
  await collect('author');
  assert.deepEqual(queued.map(j=>j.body.guild),['4']);
  await processBriefJob(send,env);assert.equal(state.posts,0);

  queued.length=0;clock.mock.mockImplementation(()=>end+6*60000);
  await scheduleBriefings(env,end+5*60000);
  assert.deepEqual(queued.filter(j=>j.body.kind==='brief-send').map(j=>j.body.guild),['4']);
  assert.deepEqual(queued.filter(j=>j.body.kind==='brief-account').map(j=>j.body.author).sort(),['empty','other']);
  queued.length=0;
  await collect('other');await processBriefJob(send,env);
  assert.equal(queued.length,0);assert.equal(state.posts,0);
  await collect('empty');
  assert.equal((await env.DB.prepare("SELECT result FROM news_editions WHERE author='empty'").first()).result,'null');
  assert.deepEqual(queued.map(j=>j.body),[send.body]);assert.ok(!queued[0].delaySeconds);
  await processBriefJob(send,env);await processBriefJob(send,env);
  assert.equal(state.posts,1);assert.equal(state.patches,0);
  const content=JSON.stringify(messages[0].components);
  assert.match(content,/author\/status\/123/);assert.match(content,/other\/status\/124/);
});

test('미설정 서버에도 발송하고 발송 대기 중에 끈 서버는 제외한다',async t=>{
  const env=await staging(t),{messages}=discordFixture(t),queued=[];
  env.PROBE_JOBS={async sendBatch(batch){queued.push(...batch);}};
  t.mock.method(Date,'now',()=>end+60000);
  await env.DB.prepare("INSERT INTO guild_settings(guild_id,channel_id) VALUES('2','3')").run();
  await scheduleBriefings(env,end);
  assert.ok(queued.length>0&&queued.every(j=>j.body.kind==='brief-account'));
  for(const {body:{author}} of queued){
    await env.DB.prepare('INSERT INTO news_editions VALUES(?,?,?)')
      .bind(edition,author,JSON.stringify({...article,author})).run();
  }
  queued.length=0;
  await scheduleBriefings(env,end+5*60000);
  const job=queued.find(j=>j.body.kind==='brief-send');
  assert.equal(job.body.guild,'2');
  await env.DB.prepare("INSERT INTO news_subscriptions(guild_id,accounts,configured_at,event_id,enabled) VALUES('2','author',0,'100',0)").run();
  const deliveryJob={...job,attempts:1,ack(){},retry(){assert.fail('unexpected retry');}};
  await processBriefJob(deliveryJob,env);
  assert.equal(messages.length,0);
  await env.DB.prepare("DELETE FROM news_subscriptions WHERE guild_id='2'").run();
  await processBriefJob(deliveryJob,env);await processBriefJob(deliveryJob,env);
  assert.equal(messages.length,1);
  assert.equal(messages[0].channel_id,'3');
});

test('한국시간 오전·오후 8시 30분을 따로 발행하고 자정 경계와 재시도를 처리한다',async t=>{
  const env=await staging(t),{messages}=discordFixture(t);
  const queued=[];
  env.PROBE_JOBS={async sendBatch(batch){queued.push(...batch);}};
  await env.DB.prepare("INSERT INTO news_subscriptions(guild_id,channel_id,accounts,configured_at,event_id) VALUES('2','3','author',0,'100')").run();
  const morning=end-12*3600000;
  const clock=t.mock.method(Date,'now',()=>morning);
  for(const slot of [morning,end]){
    for(const offset of [-5]){
      await scheduleBriefings(env,slot+offset*60000);
      assert.equal(queued.length,0);
    }
    await scheduleBriefings(env,slot);
    const {day:key}=queued.find(j=>j.body.kind==='brief-account').body;
    assert.equal(key,new Date(slot).toISOString());
    await env.DB.prepare('INSERT INTO news_editions VALUES(?,?,?)').bind(key,'author',JSON.stringify({...article,time:slot})).run();
    queued.length=0;
    clock.mock.mockImplementation(()=>slot+35*60000);
    await scheduleBriefings(env,Date.now());
    const job=queued.find(j=>j.body.kind==='brief-send');
    await processBriefJob({...job,ack(){},retry(){assert.fail('unexpected retry');}},env);
    queued.length=0;
    await scheduleBriefings(env,Date.now());
    assert.equal(queued.length,0);
  }
  assert.equal(messages.length,2);
  assert.ok(messages.every(m=>m.components[0].components[1].content==='-# 2026년 11월 24일 화요일'));
});

test('오후·오전 20분에 수집하고 30분 전에는 전송하지 않으며 늦은 분석도 한 번만 발송한다',async t=>{
  const env=await staging(t),{state}=discordFixture(t),queued=[];
  env.PROBE_JOBS={async sendBatch(batch){queued.push(...batch);}};
  const evening=Date.parse('2026-12-02T20:30:00+09:00');
  const morning=Date.parse('2026-12-03T08:30:00+09:00');
  let now=evening-15*60000;
  t.mock.method(Date,'now',()=>now);
  await env.DB.prepare('INSERT INTO briefing_clock VALUES(1,?)').bind(evening-12*3600000).run();
  await env.DB.prepare("INSERT INTO news_subscriptions VALUES('2','3','author,empty',0,'1',1)").run();
  const callbacks={attempts:1,ack(){},retry(){}};
  for(const [i,slot] of [evening,morning].entries()){
    const key=new Date(slot).toISOString();
    queued.length=0;
    now=slot-15*60000;await scheduleBriefings(env,now);
    assert.ok(queued.every(j=>j.body.day!==key));
    queued.length=0;
    now=slot-10*60000+(i===1?42000:0);await scheduleBriefings(env,now);
    const collects=queued.filter(j=>j.body.kind==='brief-account'&&j.body.day===key);
    assert.deepEqual(collects.map(j=>j.body.author).sort(),['author','empty']);
    assert.equal((await env.DB.prepare('SELECT scheduled_through FROM briefing_clock').first()).scheduled_through,slot);
    const send={body:{kind:'brief-send',day:key,guild:'2'},...callbacks};
    const collect={...collects.find(j=>j.body.author==='empty'),...callbacks};
    await env.DB.prepare('INSERT INTO news_editions VALUES(?,?,?)').bind(key,'author',JSON.stringify({...article,time:slot-20*60000})).run();
    await env.DB.prepare("INSERT INTO briefing_source_pages VALUES(?,'empty',NULL,'[]')").bind(key).run();
    queued.length=0;
    if(i===1){
      now=slot-5*60000;await scheduleBriefings(env,now);
      assert.deepEqual(queued.filter(j=>j.body.day===key).map(j=>j.body.kind+':'+j.body.author),['brief-account:empty']);
      queued.length=0;
      now=slot;await processBriefJob(send,env);
      assert.equal(state.posts,1);
    }
    now=i===0?slot-8*60000+123:slot+62000;
    await processBriefJob(collect,env);
    const ready=queued.find(j=>j.body.kind==='brief-send'&&j.body.day===key);
    assert.ok(ready);
    assert.equal(ready.delaySeconds??0,Math.max(0,Math.ceil((slot-now)/1000)));
    if(i===0){
      now=slot-1;await processBriefJob(send,env);assert.equal(state.posts,0);
      now=slot;
    }
    await processBriefJob(send,env);await processBriefJob(send,env);
    assert.equal(state.posts,i+1);assert.equal(state.patches,0);
  }
});

test('새 회차는 07:30·19:30부터 준비하고, 08:30·20:30까지 완성된 카드 한 장을 보류한다',async t=>{
  const env=await staging(t),{state}=discordFixture(t),queued=[];
  env.PROBE_JOBS={async sendBatch(batch){queued.push(...batch);}};
  const evening=Date.parse('2026-12-03T20:30:00+09:00');
  let now=evening-65*60000;
  t.mock.method(Date,'now',()=>now);
  await env.DB.prepare('INSERT INTO briefing_clock VALUES(1,?)').bind(evening-12*3600000).run();
  await env.DB.prepare("INSERT INTO news_subscriptions VALUES('2','3','author',0,'1',1)").run();
  for(const [i,slot] of [evening,evening+12*3600000].entries()){
    const day=new Date(slot).toISOString();
    now=slot-65*60000;queued.length=0;await scheduleBriefings(env,now);
    assert.ok(queued.every(job=>job.body.day!==day));
    now=slot-3600000;queued.length=0;await scheduleBriefings(env,now);
    assert.deepEqual(queued.filter(job=>job.body.day===day).map(job=>job.body.kind),['brief-account']);
    await env.DB.prepare('INSERT INTO news_editions VALUES(?,?,?)').bind(day,'author',JSON.stringify({...article,time:now})).run();
    queued.length=0;now+=300000;await scheduleBriefings(env,now);
    const send=queued.find(job=>job.body.day===day&&job.body.kind==='brief-send');
    assert.equal(send.delaySeconds,55*60);
    let retry;
    const message={body:send.body,ack(){},retry(options){retry=options.delaySeconds;}};
    await processBriefJob(message,env);
    assert.equal(retry,55*60);assert.equal(state.posts,i);
    now=slot;await processBriefJob(message,env);await processBriefJob(message,env);
    assert.equal(state.posts,i+1);assert.equal(state.patches,0);
  }
});

test('모델 장애 재시도는 계정 임대 만료와 제공자 대기 시각을 모두 지킨다',async t=>{
  const env=await staging(t),queued=[];
  env.GEMINI_API_KEY='fixture';env.PROBE_JOBS={async sendBatch(batch){queued.push(...batch);}};
  let now=end,attempt=0,delay=0;
  t.mock.method(Date,'now',()=>now);
  await env.DB.prepare('INSERT INTO briefing_backlog(day) VALUES(?)').bind(edition).run();
  await env.DB.prepare('INSERT INTO briefing_source_pages VALUES(?,?,NULL,?)').bind(edition,'author',JSON.stringify([source])).run();
  t.mock.method(globalThis,'fetch',async()=>{
    attempt++;
    if(attempt<3)return new Response(null,{status:503,headers:{'Retry-After':attempt===1?'0':'180'}});
    return Response.json({candidates:[{content:{parts:[{text:'{"id":"0"}'}]}}]});
  });
  const message={body:{kind:'brief-account',author:'author',day:edition},attempts:1,ack(){},retry(options){delay=options.delaySeconds;}};
  await processBriefJob(message,env);assert.equal(delay,300);
  now+=delay*1000;await processBriefJob(message,env);assert.equal(delay,180);
  now+=delay*1000;await processBriefJob(message,env);
  assert.equal(attempt,3);assert.equal((await env.DB.prepare('SELECT result FROM news_editions').first()).result,'null');
});

test('429·503은 유효한 헤더와 Google RetryInfo 중 긴 시간을 적용하고 힌트가 없으면 상태별로 대기한다',async t=>{
  const env=await staging(t);
  env.GEMINI_API_KEY='fixture';
  t.mock.method(Date,'now',()=>end);
  await env.DB.prepare('INSERT INTO briefing_backlog(day) VALUES(?)').bind(edition).run();
  let failure;
  t.mock.method(globalThis,'fetch',async()=>failure);
  const httpDate=new Date(end+720000).toUTCString();
  for(const [index,[status,header,rpc,expected]] of [
    [429,'180',null,180],[503,httpDate,null,720],
    [429,httpDate,'900.1s',901],[503,'800','600s',800],[503,null,'420s',420],
    [429,null,null,900],[503,null,null,300],
    [429,'9'.repeat(350),'480s',480],[429,null,'691200s',7*86400],
  ].entries()){
    const author='author'+index;
    await env.DB.prepare('INSERT INTO briefing_source_pages VALUES(?,?,NULL,?)')
      .bind(edition,author,JSON.stringify([{...source,author}])).run();
    const details=rpc?[{'@type':'type.googleapis.com/google.rpc.RetryInfo',retryDelay:rpc}]:[];
    failure=Response.json({error:{details}},{status,headers:header?{'Retry-After':header}:{}});
    let delay;
    await processBriefJob({body:{kind:'brief-account',day:edition,author},attempts:1,ack(){},
      retry(options){delay=options.delaySeconds;}},env);
    const held=await env.DB.prepare('SELECT lease_until FROM news_source_leases WHERE day=? AND author=?').bind(edition,author).first();
    assert.equal(held.lease_until,end+expected*1000);
    assert.equal(delay,expected<=86400?expected:undefined,`HTTP ${status}, Retry-After=${header}, RetryInfo=${rpc}`);
  }
});

test('429 대기 중 Cron·중복 큐·Worker 재시작을 거쳐도 만료 후 한 번만 분석하고 발송한다',async t=>{
  const env=await staging(t),{state}=discordFixture(t),queue=[];
  env.GEMINI_API_KEY='fixture';
  env.PROBE_JOBS={async sendBatch(jobs){queue.push(...jobs);}};
  const accounts=['author','other'];
  await env.DB.prepare("INSERT INTO news_subscriptions VALUES('2','3','author,other',0,'1',1)").run();
  for(const author of accounts){
    await env.DB.prepare('INSERT INTO briefing_source_pages VALUES(?,?,NULL,?)')
      .bind(edition,author,JSON.stringify([{...source,author,text:'A new tool is ready.'}])).run();
  }
  let now=end;
  t.mock.method(Date,'now',()=>now);
  const calls={author:0,other:0},discord=globalThis.fetch;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(new URL(url).hostname!=='generativelanguage.googleapis.com')return discord(url,init);
    const request=JSON.parse(init.body);
    const [{author,text}]=JSON.parse(request.contents[0].parts[0].text);
    if(++calls[author]===1&&author==='author')return new Response(null,{status:429,headers:{'Retry-After':'900'}});
    const result=author==='author'?{id:'1',title:'새 도구 공개',summary:'새 도구가 준비됐다고 밝혔어요.',evidence:text}:{id:'0'};
    return Response.json({candidates:[{content:{parts:[{text:JSON.stringify(result)}]}}]});
  });
  const callback={attempts:1,ack(){},retry(){}};
  const run=(job,worker)=>processBriefJob({...job,...callback},worker);
  await scheduleBriefings(env,now);
  const first=queue.splice(0);
  assert.deepEqual(first.map(job=>job.body.author).sort(),accounts);
  const blocked=first.find(job=>job.body.author==='author');
  for(const job of [blocked,first.find(job=>job.body.author==='other')])await run(job,env);
  assert.deepEqual(calls,{author:1,other:1});assert.equal(state.posts,0);
  // 새 모듈 인스턴스에서 기존 D1만 공유해 메모리 상태에 의존한 보호를 잡는다.
  const restarted=await import('../src/briefing.js?retry-restart');
  for(const minute of [5,10,15]){
    now=end+minute*60000;
    await restarted.scheduleBriefings(env,now);
    const jobs=[...queue.splice(0),blocked,blocked];
    await Promise.all(jobs.map(job=>restarted.processBriefJob({...job,...callback},env)));
    assert.deepEqual(calls,{author:minute===15?2:1,other:1});
  }
  const sends=queue.splice(0).filter(job=>job.body.kind==='brief-send');
  assert.equal(sends.length,1);
  await run(sends[0],env);await run(sends[0],env);
  assert.equal(state.posts,1);assert.equal(state.patches,0);
});

test('하루가 넘는 모델 대기는 큐 한도를 지키고 만료된 회차를 Cron으로 복구한다',async t=>{
  const env=await staging(t),queue=[];
  env.GEMINI_API_KEY='fixture';env.PROBE_JOBS={async sendBatch(jobs){queue.push(...jobs);}};
  await env.DB.prepare("INSERT INTO news_subscriptions VALUES('2','3','author',0,'1',1)").run();
  await env.DB.prepare('INSERT INTO briefing_source_pages VALUES(?,?,NULL,?)').bind(edition,'author',JSON.stringify([source])).run();
  let now=end,calls=0;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async()=>{
    if(++calls===1)return new Response(null,{status:429,headers:{'Retry-After':'90000'}});
    return Response.json({candidates:[{content:{parts:[{text:'{"id":"0"}'}]}}]});
  });
  async function run(job){
    let settled=0;
    await processBriefJob({...job,attempts:1,ack(){settled++;},retry(options){
      assert.ok(options.delaySeconds<=86400,'Cloudflare Queues의 최대 대기 시간 초과');settled++;
    }},env);
    assert.equal(settled,1);
  }
  await scheduleBriefings(env,now);
  const original=queue.find(job=>job.body.day===edition);
  await run(original);
  now=end+86400000;await run(original);assert.equal(calls,1);
  now=end+90000000;queue.length=0;await scheduleBriefings(env,now);
  const due=queue.find(job=>job.body.day===edition&&job.body.author==='author');
  assert.ok(due);await run(due);await run(original);assert.equal(calls,2);
  assert.equal((await env.DB.prepare('SELECT result FROM news_editions WHERE day=?').bind(edition).first()).result,'null');
});

test('이전 작업의 지연된 429 응답은 새 소유자의 계정 임대를 덮어쓰지 않는다',async t=>{
  const env=await staging(t);env.GEMINI_API_KEY='fixture';
  t.mock.method(Date,'now',()=>end);
  await env.DB.prepare('INSERT INTO briefing_backlog(day) VALUES(?)').bind(edition).run();
  await env.DB.prepare('INSERT INTO briefing_source_pages VALUES(?,?,NULL,?)').bind(edition,'author',JSON.stringify([source])).run();
  const newLease=end+600000;
  t.mock.method(globalThis,'fetch',async()=>{
    await env.DB.prepare('UPDATE news_source_leases SET lease_until=? WHERE day=? AND author=?').bind(newLease,edition,'author').run();
    return new Response(null,{status:429,headers:{'Retry-After':'3600'}});
  });
  await processBriefJob({body:{kind:'brief-account',day:edition,author:'author'},attempts:1,ack(){},retry(){}},env);
  const row=await env.DB.prepare('SELECT lease_until FROM news_source_leases WHERE day=? AND author=?').bind(edition,'author').first();
  assert.equal(row.lease_until,newLease);
});

test('서명된 /채널에서 브리핑을 켜고 계정만 교체하며 상태를 비공개로 조회한다',async t=>{
  const {handleDiscord}=await import('../src/discord.js');
  const env=await staging(t);discordFixture(t);
  const jobs=[];env.PROBE_JOBS={async send(job){jobs.push(job);}};
  const keys=await crypto.subtle.generateKey('Ed25519',true,['sign','verify']);
  env.DISCORD_PUBLIC_KEY=Buffer.from(await crypto.subtle.exportKey('raw',keys.publicKey)).toString('hex');
  let sequence=100;
  async function invoke(options,command='채널',overrides={}){
    const raw=JSON.stringify({id:String(++sequence),token:'fixture',type:2,application_id:'1',guild_id:'2',
      member:{user:{id:'9'},permissions:'32'},data:{name:command,options:command==='채널'?[{name:'종류',value:'briefing'},...options]:options},...overrides});
    const ts=String(Math.floor(Date.now()/1000));
    const sig=Buffer.from(await crypto.subtle.sign('Ed25519',keys.privateKey,new TextEncoder().encode(ts+raw))).toString('hex');
    const req=new Request('https://staging.invalid/discord',{method:'POST',headers:{'X-Signature-Timestamp':ts,'X-Signature-Ed25519':sig},body:raw});
    return (await handleDiscord(req,env)).json();
  }
  assert.match((await invoke([])).data.content,/켜짐.*채널 설정 대기/);
  await env.DB.prepare('INSERT INTO guild_settings(guild_id,channel_id) VALUES(?,?)').bind('2','3').run();
  assert.match((await invoke([])).data.content,/켜짐.*<#3>/);
  const toggle=async name=>{
    assert.equal((await invoke([{type:1,name}],'브리핑')).type,5);
    await configureGuild(env,jobs.shift());
  };
  await toggle('끄기');
  assert.equal((await briefingRoute(env.DB,'2')).enabled,0);
  await toggle('켜기');
  assert.equal((await briefingRoute(env.DB,'2')).enabled,1);
  assert.equal((await env.DB.prepare('SELECT channel_id FROM news_subscriptions').first()).channel_id,null);
  await env.DB.prepare("UPDATE guild_settings SET channel_id='4' WHERE guild_id='2'").run();
  assert.equal((await briefingRoute(env.DB,'2')).channel_id,'4');
  const menu=await invoke([],'채널',{data:{name:'채널',options:[]}});
  const picker=menu.data.components.flatMap(row=>row.components).find(c=>c.custom_id==='tibo:channel:briefing');
  assert.deepEqual(picker.channel_types,[0,5]);
  const subcommand={type:1,name:'채널'};
  assert.equal((await invoke([subcommand],'브리핑')).type,4);
  assert.equal(jobs.length,0);
  const choose=[{...subcommand,options:[{type:7,name:'채널',value:'3'}]}];
  assert.equal((await invoke(choose,'브리핑')).type,5);
  assert.equal(await configureGuild(env,jobs.shift()),briefingChannelReply);
  assert.equal((await env.DB.prepare('SELECT channel_id FROM guild_settings').first()).channel_id,'4');
  assert.equal((await invoke([],'채널',{type:3,data:{custom_id:picker.custom_id,values:['3']}})).type,5);
  assert.equal(await configureGuild(env,jobs.shift()),briefingChannelReply);
  assert.equal((await invoke([{name:'채널',value:'3'}])).type,5);
  await configureGuild(env,jobs.shift());
  assert.equal((await invoke([{name:'계정',value:'@author'}])).type,5);
  await configureGuild(env,jobs.shift());
  const result=await invoke([]);assert.match(result.data.content,/@author/);assert.equal(result.data.flags,64);
  assert.equal((await invoke([{name:'끄기',value:true}])).type,5);
  await configureGuild(env,jobs.shift());assert.match((await invoke([])).data.content,/꺼져/);
  await toggle('켜기');
  const restored=await briefingRoute(env.DB,'2');
  assert.deepEqual([restored.channel_id,restored.accounts,restored.enabled],['3','author',1]);
});

test('일간 카드에 제목 간격·날짜·작성자 아이디를 표시한다',()=>{
  const card=briefingPayload(day,[article,{...article,author:'_report_'}]);
  assert.equal(card.flags,32768);
  const parts=card.components[0].components;
  assert.equal(parts[0].content,'## 𝕏  Daily News');
  assert.equal(parts[1].content,'-# 2026년 11월 24일 화요일');
  assert.equal(parts.filter(p=>p.type===14).length,3);
  assert.equal(parts.some(part=>part.type===1),false);
  assert.equal(parts[3].content,'**[도구 복귀 요청](https://x.com/author/status/123)**\n'+article.summary+'\n-# @author');
  assert.equal(parts[5].content.split('\n').at(-1),'-# @\\_report\\_');
  assert.equal(parts.at(-1).content,'-# X News · AI & Tech Briefing');
});

for(const legacy of [false,true]){
  test(`일간 카드 응답 유실 시 ${legacy?'건수가 포함된 이전 날짜 줄':'날짜만 표시한 줄'}로 기존 메시지를 복구한다`,async t=>{
    const env=await staging(t),{messages,state}=discordFixture(t);
    const args={...delivery,key:'brief:'+day,name:'X News',marker:'2026년 11월 24일 화요일',payload:briefingPayload(day,[article])};
    if(legacy)args.payload.components[0].components[1].content+=' · 주요 소식 1건';
    state.fail='lost';
    await assert.rejects(webhookDelivery(env,args));
    const id=await webhookDelivery(env,args);
    assert.equal(id,messages[0].id);assert.equal(state.posts,1);
  });
}

test('Cron 중단 뒤 빠진 회차를 보존하고 완료한 채널과 수신 중지 채널을 건너뛴다',async t=>{
  const env=await staging(t),queued=[];
  env.PROBE_JOBS={async sendBatch(jobs){queued.push(...jobs);}};
  const past=end-36*3600000;
  await env.DB.prepare('INSERT INTO briefing_clock VALUES(1,?)').bind(past).run();
  for(const [guild,channel,author,enabled] of [['2','3','author',1],['4','5','other',1],['6','7','off',0]]){
    await env.DB.prepare('INSERT INTO news_subscriptions VALUES(?,?,?,?,?,?)').bind(guild,channel,author,0,'1',enabled).run();
  }
  await env.DB.prepare('INSERT INTO news_receipts VALUES(?,?,?,?,?)').bind('5','brief:'+edition,'9',end,'90').run();
  await scheduleBriefings(env,end+2*3600000);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM briefing_backlog').first()).n,3);
  assert.ok(queued.every(j=>j.body.kind==='brief-account'));
  for(const [hours,accounts] of [[24,['author','other']],[12,['author','other']],[0,['author']]]){
    const key=new Date(end-hours*3600000).toISOString();
    assert.deepEqual(queued.filter(j=>j.body.day===key).map(j=>j.body.author).sort(),accounts);
  }
  queued.length=0;await scheduleBriefings(env,end+2*3600000+60000);assert.equal(queued.length,0);
});

test('대기 중인 회차는 유휴 점검 한 번으로 건너뛰고 재시도 시각에 다시 처리한다',async t=>{
  const env=await staging(t),queued=[];
  env.PROBE_JOBS={async sendBatch(jobs){queued.push(...jobs);}};
  await env.DB.prepare('INSERT INTO briefing_clock VALUES(1,?)').bind(end).run();
  await env.DB.prepare('INSERT INTO briefing_backlog(day,next_attempt) VALUES(?,?)').bind(edition,end+10*60000).run();
  await env.DB.prepare("INSERT INTO news_subscriptions VALUES('2','3','author',0,'1',1)").run();
  let reads=0;
  const idleDB={prepare(sql){reads++;return env.DB.prepare(sql);}};
  await scheduleBriefings({...env,DB:idleDB},end+5*60000);
  assert.equal(reads,1);assert.deepEqual(queued,[]);
  await scheduleBriefings(env,end+10*60000);
  assert.deepEqual(queued.map(j=>j.body),[{kind:'brief-account',author:'author',day:edition}]);
});

test('장애 후 늦게 완료된 회차는 최종 카드의 POST 응답이 유실돼도 다시 보내거나 수정하지 않는다',async t=>{
  const env=await staging(t),{state,messages}=discordFixture(t);
  await env.DB.prepare("INSERT INTO news_subscriptions VALUES('2','3','author,other',0,'1',1)").run();
  await env.DB.prepare('INSERT INTO briefing_backlog(day) VALUES(?)').bind(edition).run();
  await env.DB.prepare('INSERT INTO news_editions VALUES(?,?,?)').bind(edition,'author',JSON.stringify(article)).run();
  t.mock.method(Date,'now',()=>end+2*86400000);
  const job={body:{kind:'brief-send',guild:'2',day:edition},attempts:1,ack(){},retry(){this.retried=true;}};
  await processBriefJob(job,env);assert.equal(messages.length,0);
  await env.DB.prepare('INSERT INTO news_editions VALUES(?,?,?)').bind(edition,'other',JSON.stringify({...article,id:'124',author:'other'})).run();
  state.fail='lost';await processBriefJob(job,env);
  assert.ok(job.retried);const original=messages[0];
  await processBriefJob(job,env);await processBriefJob(job,env);
  assert.equal(state.posts,1);assert.equal(state.patches,0);
  assert.equal((await env.DB.prepare('SELECT message_id FROM news_receipts').first()).message_id,original.id);
  const content=JSON.stringify(original.components);
  assert.match(content,/author\/status\/123/);assert.match(content,/other\/status\/124/);assert.match(content,/지연 발송/);
});

test('이전 버전이 발송한 부분 카드는 예약 재점검과 남아 있는 전송 작업 모두 건너뛴다',async t=>{
  const env=await staging(t),{state}=discordFixture(t),queued=[];
  env.PROBE_JOBS={async sendBatch(jobs){queued.push(...jobs);}};
  t.mock.method(Date,'now',()=>end+600000);
  await env.DB.prepare("INSERT INTO news_subscriptions VALUES('2','3','author,other',0,'1',1)").run();
  await env.DB.prepare('INSERT INTO briefing_backlog(day) VALUES(?)').bind(edition).run();
  await env.DB.prepare("INSERT INTO briefing_delivery_state VALUES(?,'3','123',0,0)").bind(edition).run();
  await webhookDelivery(env,{guild:'2',channel:'3',key:'brief:'+edition,name:'X News',payload:briefingPayload(day,[article]),marker:day});
  for(const [author,result] of [['author',article],['other',{...article,id:'124',author:'other'}]]){
    await env.DB.prepare('INSERT INTO news_editions VALUES(?,?,?)').bind(edition,author,JSON.stringify(result)).run();
  }
  await processBriefJob({body:{kind:'brief-send',guild:'2',day:edition},ack(){},retry(){assert.fail('unexpected retry');}},env);
  await scheduleBriefings(env,end+600000);
  assert.equal(queued.length,0);assert.equal(state.posts,1);assert.equal(state.patches,0);
});

test('POST 직전 재시작한 빈 예약은 이력에 발송이 없음을 확인한 뒤 다시 보낸다',async t=>{
  const env=await staging(t),{state}=discordFixture(t);
  const hook=await findNewsHook(env,delivery.guild,delivery.channel,delivery.name);
  await env.DB.prepare('INSERT INTO news_receipts VALUES(?,?,?,?,NULL)').bind(delivery.channel,delivery.key,hook.id,Date.now()-180000).run();
  const id=await webhookDelivery(env,delivery);
  assert.equal(await webhookDelivery(env,delivery),id);assert.equal(state.posts,1);
});

test('목록 수집 제한은 가장 긴 대기 시간을 지키며 재시도 중 빈 결과로 확정하지 않는다',async t=>{
  const env=await staging(t);
  t.mock.method(Date,'now',()=>end);
  await env.DB.prepare('INSERT INTO briefing_backlog(day) VALUES(?)').bind(edition).run();
  let calls=0,delay;
  t.mock.method(globalThis,'fetch',async()=>{
    calls++;
    return new Response('',{status:429,headers:{'Retry-After':calls===1?'720':'60'}});
  });
  const job={body:{kind:'brief-account',day:edition,author:'author'},attempts:1,ack(){},retry(options){delay=options.delaySeconds;}};
  await processBriefJob(job,env);
  assert.ok(delay>=720&&delay<780);
  await processBriefJob(job,env);
  assert.equal(calls,2);
  assert.equal(await env.DB.prepare('SELECT 1 FROM news_editions').first(),null);
});

test('브리핑은 과거 목록을 한 번 재확인하고 인사·단순 인용 뒤의 기사를 한 번 분석해 정각에 복구한다',async t=>{
  const env=await staging(t),queued=[];
  const close=Date.UTC(2026,11,10,11,30),day=new Date(close).toISOString(),start=close-3600000;
  let now=start,reads=0,analyses=0;
  t.mock.method(Date,'now',()=>now);
  env.NITTER_BASE_URL='https://api.fxtwitter.com';
  env.GEMINI_API_KEY='fixture';
  env.PROBE_JOBS={async sendBatch(jobs){queued.push(...jobs);}};
  await env.DB.prepare('INSERT INTO briefing_clock VALUES(1,?)').bind(close-12*3600000).run();
  await env.DB.prepare("INSERT INTO news_subscriptions VALUES('2','3','desk',0,'1',1)").run();
  const item=(time,text)=>{
    const id=String(BigInt(time-1288834974657)<<22n);
    return {id,text,type:'status',url:'https://x.com/desk/status/'+id,created_timestamp:time/1000,author:{screen_name:'desk'}};
  };
  const target=item(start-300000,'Launch of a new tool');
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(new URL(url).hostname==='api.fxtwitter.com'){
      const old=item(start-13*3600000,'Older news');
      const greetings=Array.from({length:12},(_,i)=>item(start-i*1000,'Thanks!'));
      return Response.json({code:200,results:++reads===1?[old]:[...greetings,item(start-20000,'Concerned https://example.org/'),target,old]});
    }
    assert.equal(new URL(url).hostname,'generativelanguage.googleapis.com');
    const data=JSON.parse(JSON.parse(options.body).contents[0].parts[0].text);
    assert.deepEqual(data.map(s=>s.text),[target.text]);
    analyses++;
    const result={id:'1',title:'새 도구 출시',summary:'새 도구를 출시했어요.',evidence:target.text};
    return Response.json({candidates:[{content:{parts:[{text:JSON.stringify(result)}]}}]});
  });
  for(let i=0;i<=12;i++){
    now=start+i*300000;
    await scheduleBriefings(env,now);
    if(i===0||i===10){
      const job=queued.pop();
      assert.equal(job.body.kind,'brief-account');
      assert.equal(job.delaySeconds,5);
      await processBriefJob({...job,ack(){},retry(){assert.fail('retry');}},env);
    }
    if(i<10)assert.equal(queued.length,0);
    else assert.equal(queued.length,i<12?1:2);
  }
  assert.equal(reads,2);assert.equal(analyses,1);
  assert.deepEqual(queued.map(job=>[job.body.kind,job.body.day,job.delaySeconds]),[['brief-send',day,600],['brief-send',day,0]]);
  assert.equal(JSON.parse((await env.DB.prepare('SELECT result FROM news_editions').first()).result).id,target.id);
});

test('미발표·기존 지원·조건·수치를 바꾼 브리핑은 선택한 글만 교정한 뒤에도 틀리면 거부한다',async t=>{
  let draft;
  const calls=[];
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    calls.push(JSON.parse(JSON.parse(options.body).contents[0].parts[0].text));
    return Response.json({candidates:[{content:{parts:[{text:JSON.stringify(draft)}]}}]});
  });
  const env={GEMINI_API_KEY:'fixture'};
  for(const [text,title,summary] of [
    ['We have not announced the release date yet.','정식 출시 확정','제품을 내년 1월 1일에 출시해요.'],
    ['We do have a writing plugin too.','글쓰기 플러그인 출시','글쓰기 플러그인이 있어요.'],
    ['We might ship the new tool.','출시 확정','새 도구를 출시할 수 있어요.'],
    ['The new tool is available.','도구 공개','속도가 5배 개선됐어요.'],
  ]){
    calls.length=0;
    draft={id:'1',title,summary,evidence:text};
    await assert.rejects(selectBrief(env,'author',[{...source,text},{...source,id:'124'}]),{reason:'semantics'});
    assert.deepEqual(calls.map(group=>group.length),[2,1]);
  }
  const text='Nova 2.1 is available with a 2x speedup.';
  draft={id:'1',title:'Nova 2.1 공개',summary:'Nova 2.1의 속도가 2배로 빨라졌어요.',evidence:text};
  assert.equal((await selectBrief(env,'author',[{...source,text}])).summary,draft.summary);
});

test('응답 유실 뒤 채널에서 이력 읽기가 거부되면 예약을 유지하고 권한 복구 후 원본을 회수한다',async t=>{
  const env=await staging(t),{state,messages}=discordFixture(t);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  state.fail='lost';
  await assert.rejects(webhookDelivery(env,delivery),/Lost response/);
  now+=180000;
  state.noHistory=true;
  await assert.rejects(webhookDelivery(env,delivery),e=>e.code==='webhook_history_unconfirmed');
  assert.equal(state.posts,1);
  assert.equal((await env.DB.prepare('SELECT message_id FROM news_receipts').first()).message_id,null);
  state.noHistory=false;
  assert.equal(await webhookDelivery(env,delivery),messages[0].id);
  assert.equal(state.posts,1);
});

test('웹후크 429 본문만 있는 경우와 더 긴 헤더가 있는 경우 모두 긴 값만큼 대기한다',async t=>{
  const env=await staging(t),{state}=discordFixture(t);
  for(const [body,headers,delay] of [[299.4,{},300],[5,{'Retry-After':'360'},360],[600,{'Retry-After':'60'},600]]){
    Object.assign(state,{fail:429,retryBody:body,retryHeaders:headers});
    await assert.rejects(webhookDelivery(env,delivery),e=>e.status===429&&e.retryAfter===delay);
    assert.equal(await env.DB.prepare('SELECT * FROM news_receipts').first(),null);
  }
});

test('브리핑 전송이 제한된 회차는 중복 큐와 Cron 모두 대기하고 해제 후 한 번만 전송한다',async t=>{
  const env=await staging(t),{state,messages}=discordFixture(t),jobs=[];
  env.PROBE_JOBS={async sendBatch(batch){jobs.push(...batch);}};
  let now=end;
  t.mock.method(Date,'now',()=>now);
  await env.DB.prepare("INSERT INTO news_subscriptions VALUES('2','3','author',0,'1',1)").run();
  await env.DB.prepare('INSERT INTO briefing_backlog(day) VALUES(?)').bind(edition).run();
  await env.DB.prepare('INSERT INTO news_editions VALUES(?,?,?)').bind(edition,'author',JSON.stringify(article)).run();
  const job={body:{kind:'brief-send',guild:'2',day:edition},attempts:1,ack(){},retry(o){this.delay=o.delaySeconds;}};
  Object.assign(state,{fail:429,retryBody:640,retryHeaders:{}});
  await processBriefJob(job,env);
  assert.equal(job.delay,640);
  now+=600000;
  await scheduleBriefings(env,now);
  assert.equal(jobs.length,0);
  await processBriefJob(job,env);
  assert.equal(messages.length,0);
  assert.equal(state.posts,1);
  now+=40000;
  await processBriefJob(job,env);await processBriefJob(job,env);
  assert.equal(messages.length,1);
  assert.equal(state.posts,2);
});

test('지연 조회는 요청한 서버에서 1분 이상 늦은 미완료 회차에 한해 남은 분석을 계산한다',async t=>{
  const {briefingDelay}=await import('../src/briefing.js');
  const {DB}=await staging(t);
  await DB.prepare("INSERT INTO news_subscriptions VALUES('2','3','author,other',0,'1',1),('4','5','other',0,'2',0)").run();
  await DB.prepare('INSERT INTO briefing_backlog(day) VALUES(?)').bind(edition).run();
  await DB.prepare('INSERT INTO news_editions VALUES(?,?,?)').bind(edition,'author','null').run();
  assert.equal(await briefingDelay(DB,'2',end+59000),null);
  assert.equal(await briefingDelay(DB,'4',end+61000),null);
  assert.equal(await briefingDelay(DB,'8',end+61000),null);
  assert.deepEqual(await briefingDelay(DB,'2',end+61000),{end,remaining:1});
  await DB.prepare('INSERT INTO news_editions VALUES(?,?,?)').bind(edition,'other','null').run();
  assert.deepEqual(await briefingDelay(DB,'2',end+61000),{end,remaining:0});
  await DB.prepare("INSERT INTO news_receipts VALUES('3',?,'1',0,'8')").bind('brief:'+edition).run();
  assert.equal(await briefingDelay(DB,'2',end+61000),null);
  await DB.prepare("DELETE FROM news_receipts").run();
  await DB.prepare("INSERT INTO briefing_delivery_state VALUES(?,'3','',1,0)").bind(edition).run();
  assert.equal(await briefingDelay(DB,'2',end+61000),null);
});

test('개별 디버깅 안내·가벼운 사용 권유는 제외하고 구체적인 후속 발표는 유지한다',async t=>{
  const entries=['@support just the start!','@tool Send me an email with details and can debug!',
    'Please DM me with details','@friend yo wanna try assistant @tool','@reader well deserved!!!'];
  const posts=entries.map((text,i)=>({...source,id:String(i),text,context:[{author:'reader',relation:'thread',text:'A major AI release today.'}]}));
  const model=t.mock.method(globalThis,'fetch',async(url,init)=>{
    const values=JSON.parse(JSON.parse(init.body).contents[0].parts[0].text);
    assert.equal(values.length,1);
    assert.match(values[0].text,/released/);
    return Response.json({candidates:[{content:{parts:[{text:JSON.stringify({id:'1',title:'API 디버깅 도구 공개',summary:'API 디버깅 도구를 공개했어요.',evidence:'released an API debugger'})}]}}]});
  });
  const env={GEMINI_API_KEY:'fixture'};
  assert.equal(await selectBrief(env,'author',posts),null);
  assert.equal(model.mock.callCount(),0);
  const release={...source,text:'Just the start! We released an API debugger.'};
  assert.equal((await selectBrief(env,'author',[...posts,release])).id,release.id);
  assert.equal(model.mock.callCount(),1);
});

test('인용에서 들어온 사용량 숫자를 교정할 때 선택된 본문과 ID만 유지한다',async t=>{
  const text='We released a new coding tool today.';
  const context=[{author:'other',text:'We doubled usage!',relation:'quote'},{author:'third',text:'This triples usage!',relation:'thread-quote'}];
  const requests=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const items=JSON.parse(JSON.parse(init.body).contents[0].parts[0].text);
    requests.push(items);
    const summary=requests.length===1?'새 코딩 도구를 출시하고 사용량을 2배 늘렸어요.':'새 코딩 도구를 출시했어요.';
    return Response.json({candidates:[{content:{parts:[{text:JSON.stringify({id:'2',title:'코딩 도구 출시',summary,evidence:text})}]}}]});
  });
  const story=await selectBrief({GEMINI_API_KEY:'fixture'},'author',[source,{...source,id:'124',text,context}]);
  assert.equal(story.id,'124');
  assert.equal(story.summary,'새 코딩 도구를 출시했어요.');
  assert.deepEqual(requests[0][1].context,[{author:'other',relation:'quote',background:'We doubled usage!'}]);
  assert.equal(requests[1].length,1);
  assert.equal(requests[1][0].text,text);
  assert.equal(requests[1][0].id,'2');
  assert.equal(requests[1][0].context,undefined);
});

test('모델 버전이 명확한 글과 짧은 반응에 인용문 주장을 섞지 않는다',async t=>{
  const context=[{author:'other',text:'This is a different announcement',relation:'quote'}];
  const texts=['Version 4.2 is now available for all developers.','Look at this!'];
  const model=t.mock.method(globalThis,'fetch',async(url,init)=>{
    const inputs=JSON.parse(JSON.parse(init.body).contents[0].parts[0].text);
    assert.deepEqual(inputs.map(p=>p.text),texts);
    assert.equal(inputs.some(p=>p.context),false);
    return Response.json({candidates:[{content:{parts:[{text:JSON.stringify({id:'1',title:'버전 4.2 공개',summary:'모든 개발자가 버전 4.2를 사용할 수 있어요.',evidence:texts[0]})}]}}]});
  });
  const story=await selectBrief({GEMINI_API_KEY:'fixture'},'author',texts.map((text,i)=>({...source,id:String(i+100),text,context})));
  assert.equal(story.id,'100');
  assert.equal(model.mock.callCount(),1);
});

for(const firstTitle of ['팀 토큰 사용량 20배 증가 전망','팀 토큰 사용량 개인 대비 20배 증가 전망']){
  test('실제 배수 비교를 증가율로 바꾼 제목만 교정한다 · '+firstTitle,async t=>{
    const text='Teams will consume 20X more tokens than individuals within two years.';
    const requests=[];
    t.mock.method(globalThis,'fetch',async(url,init)=>{
      const items=JSON.parse(JSON.parse(init.body).contents[0].parts[0].text);
      requests.push(items);
      const title=requests.length===1?firstTitle:'팀 토큰 사용량, 개인의 20배 전망';
      return Response.json({candidates:[{content:{parts:[{text:JSON.stringify({id:'1',title,summary:'팀이 개인보다 20배 더 많은 토큰을 쓸 것으로 예상해요.',evidence:text})}]}}]});
    });
    const item=await selectBrief({GEMINI_API_KEY:'fixture'},'author',[{...source,text}]);
    assert.equal(item.title,'팀 토큰 사용량, 개인의 20배 전망');
    assert.equal(requests.length,2);
    for(const [row] of requests)assert.match(row.scope,/비교 대상/);
  });
}

test('원문이 명시한 전년 대비 사용량 증가는 교정하지 않는다',async t=>{
  const text='We used 20X more tokens than last year.';
  const result={id:'1',title:'토큰 사용량, 전년 대비 20배 증가',summary:'작년보다 20배 많은 토큰을 사용했어요.',evidence:text};
  const model=t.mock.method(globalThis,'fetch',async()=>Response.json({candidates:[{content:{parts:[{text:JSON.stringify(result)}]}}]}));
  const item=await selectBrief({GEMINI_API_KEY:'fixture'},'author',[{...source,text}]);
  assert.equal(item.title,result.title);
  assert.equal(model.mock.callCount(),1);
});
