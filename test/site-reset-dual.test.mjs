import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Miniflare,Log,LogLevel} from 'miniflare';
import {pollSiteResets} from '../src/site-reset-watch.js';
import {processDeliveryJob} from '../src/deliveries.js';

const start=Date.parse('2026-06-18T07:00:00Z');
const iso=t=>new Date(t).toISOString();
function timeline(time,fields={}){
  const id=(BigInt(time-1288834974657)<<22n).toString();
  return {id,url:'https://x.com/thsottiaux/status/'+id,type:'reset',group:'reset',scope:'global',
    source:'live',confirmed:true,preview:false,announcement_state:'announced',announced_at:iso(time),...fields};
}
const primary=row=>({id:row.id,reset_type:'regular',announced_at:row.announced_at,source:{type:'x_post',author:'thsottiaux',url:row.url}});
const old=timeline(start-86400000);
const migrations=['0001_watch','0002_thread_context','0003_guild_channels','0004_site_resets','0005_site_reset_verification','0006_notification_channels'];
const sql=(await Promise.all(migrations.map(file=>readFile(new URL('../migrations/'+file+'.sql',import.meta.url),'utf8')))).join('\n');
async function fixture(t){
  const mf=new Miniflare({modules:true,script:'export default {}',compatibilityDate:'2026-07-30',d1Databases:['DB'],log:new Log(LogLevel.ERROR)});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  await db.batch(sql.split(';').filter(s=>s.trim()).map(s=>db.prepare(s)));
  await db.prepare("INSERT INTO guild_settings(guild_id,reset_channel_id,setup_complete) VALUES('11','22',1)").run();
  const jobs=[],sent=[];
  const env={DB:db,WATCH_ENABLED:'true',SITE_RESETS_ENABLED:'true',SITE_RESET_TIMELINE_FROM:iso(start-3600000),
    DISCORD_BOT_TOKEN:'synthetic',PROBE_JOBS:{async sendBatch(batch){jobs.push(...batch);}}};
  const feeds={primary:[primary(old)],timeline:[old],primaryStatus:200,timelineStatus:200,timelineCalls:0};
  let now=start;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const {hostname,pathname}=new URL(url);
    if(hostname==='codex-resets.com')return feeds.primaryStatus===200?
      Response.json({meta:{api_version:'v1',generated_at:iso(now)},data:feeds.primary,pagination:{has_more:false}}):new Response(null,{status:feeds.primaryStatus});
    if(hostname==='codex-reset.com'){
      feeds.timelineCalls++;
      return feeds.timelineStatus===200?Response.json({updated_at:iso(now),events:feeds.timeline}):
        new Response(null,{status:feeds.timelineStatus,headers:{'Retry-After':'180'}});
    }
    assert.equal(hostname,'discord.com');
    const message={path:pathname,method:options.method,body:JSON.parse(options.body)};
    sent.push(message);
    return Response.json({id:message.method==='POST'?String(300+sent.length):pathname.split('/').at(-1)});
  });
  async function tick(){
    await pollSiteResets(env,now);
    for(const job of jobs.splice(0))await processDeliveryJob({...job,ack(){}},env);
    now+=60000;
  }
  async function save(row,text='Usage limits were reset.',analysis={status:'completed',reset_type:'regular',evidence:text,type_evidence:'Usage limits'},context=[]){
    await db.prepare("INSERT INTO watched_posts(id,body,published_at,phase,discovered_at,context_json,analysis_json) VALUES(?,?,?,'done',0,?,?)")
      .bind(row.id,text,row.announced_at,JSON.stringify(context),JSON.stringify(analysis)).run();
  }
  const record=row=>db.prepare('SELECT verification,verification_reason,missing_count FROM site_reset_events WHERE event_key=?').bind('site:regular:'+row.id).first();
  await tick();
  return {db,feeds,sent,tick,save,record};
}

test('단수형 관측과 직접 연결된 완료·예고 원문을 한 번 발송하고, 복수형 사이트에 나중에 실려도 한 건으로 유지한다',async t=>{
  const {db,feeds,sent,tick,save,record}=await fixture(t);
  const historical=timeline(start-2*3600000),plan=timeline(start-10*3600000);
  const current=timeline(start-180000,{confirmed:false,announcement_state:'none'});
  const observed={...plan,source:'operator-observed',observation_result:'reset_observed',observed_at:iso(start-60000),announced_at:iso(start-60000)};
  feeds.timeline.push(historical,current,observed);
  await save(historical);
  const evidence='Tomorrow, we reset again.';
  await save(current,'All done. '+evidence,{status:'scheduled',reset_type:'regular',evidence,type_evidence:'Global reset'},
    [{id:plan.id,author:'thsottiaux',relation:'quote',via:current.id,text:'Global reset tomorrow.'}]);
  await tick();
  assert.equal(sent.length,1);assert.equal(sent[0].method,'POST');
  const [embed]=sent[0].body.embeds;
  assert.equal(embed.color,0x57F287);assert.equal(embed.url,current.url);
  assert.match(embed.description,/출처: https:\/\/codex-reset\.com\//);
  assert.equal((await record(current)).verification_reason,'x_completion_and_schedule');
  assert.equal(await record(plan),null);assert.equal(await record(historical),null);
  assert.equal((await db.prepare("SELECT json_extract(analysis_json,'$.status') AS status FROM watched_posts WHERE id=?").bind(current.id).first()).status,'scheduled');
  feeds.primary.push(primary(current));
  for(let i=0;i<3;i++)await tick();
  assert.equal(sent.length,1);assert.equal((await record(current)).verification,'verified');
});

test('제공자별 장애·429 재시도·복구 중에도 정상 사이트의 신규 완료만 발송한다',async t=>{
  const {feeds,sent,tick,save,record}=await fixture(t);
  const a=timeline(start-180000),b=timeline(start-120000),c=timeline(start-60000);
  for(const row of [a,b,c])await save(row);
  feeds.primaryStatus=503;feeds.timeline.push(a);
  await tick();
  assert.deepEqual(sent.map(entry=>entry.body.embeds[0].url),[a.url]);
  feeds.primaryStatus=200;feeds.timelineStatus=429;feeds.timeline=[old];feeds.primary.push(primary(b));
  await tick();
  assert.deepEqual(sent.map(entry=>entry.body.embeds[0].url),[a.url,b.url]);
  const calls=feeds.timelineCalls;
  feeds.timelineStatus=200;feeds.timeline.push(a,c);
  await tick();await tick();
  assert.equal(feeds.timelineCalls,calls);assert.equal((await record(a)).missing_count,0);
  await tick();await tick();
  assert.deepEqual(sent.map(entry=>entry.body.embeds[0].url),[a.url,b.url,c.url]);
});

test('단수형 기록은 그 제공자의 정상 목록에서 세 번 연속 사라졌을 때만 같은 메시지에 정정한다',async t=>{
  const {feeds,sent,tick,save,record}=await fixture(t);
  const row=timeline(start-60000);await save(row);feeds.timeline.push(row);await tick();
  feeds.timeline=[old];await tick();assert.equal((await record(row)).missing_count,1);
  feeds.timelineStatus=503;await tick();assert.equal((await record(row)).missing_count,1);
  feeds.timelineStatus=200;
  await tick();assert.equal((await record(row)).verification,'verified');
  await tick();assert.equal((await record(row)).verification,'retracted');
  await tick();assert.deepEqual(sent.map(m=>m.method),['POST','PATCH']);assert.match(sent[1].path,/\/messages\/301$/);
});

async function observationAfterConfirmation(t){
  const f=await fixture(t);
  const plan=timeline(start-8*3600000),current=timeline(start-60000);
  await f.save(current,'Happy Nova day. Reset landed.',
    {status:'completed',reset_type:'regular',evidence:'Reset landed.',type_evidence:'Reset landed.'},
    [{id:plan.id,author:'thsottiaux',relation:'quote',via:current.id,text:'Reset lands by 8pm PST.'}]);
  f.feeds.timeline.push(current);
  await f.tick();
  assert.equal((await f.record(current)).verification,'verified');
  const observedAt=iso(start-10*60000);
  f.feeds.timeline=[old,{...current,confirmed:false,announcement_state:'none'},
    {...plan,source:'operator-observed',observation_result:'reset_observed',observed_at:observedAt,announced_at:observedAt}];
  return {...f,current};
}

test('완료 글이 관측 후보로 바뀌어도 같은 글의 직접 기록이 있으면 정정하거나 중복 발송하지 않는다',async t=>{
  const {feeds,sent,tick,record,current,db}=await observationAfterConfirmation(t);
  feeds.primary.push(primary(current));
  for(let i=0;i<5;i++)await tick();
  assert.equal((await record(current)).verification,'verified');
  assert.equal((await record(current)).missing_count,0);
  assert.equal((await db.prepare('SELECT source_type FROM site_reset_events WHERE source_id=?').bind(current.id).first()).source_type,'x_post');
  assert.deepEqual(sent.map(m=>m.method),['POST']);
  assert.equal(sent[0].body.embeds[0].color,0x57F287);
});

test('직접 기록이 늦게 나타나도 일시적인 관측 전환이나 출처 장애로 완료 알림을 취소하지 않는다',async t=>{
  const {feeds,sent,tick,record,current}=await observationAfterConfirmation(t);
  feeds.primaryStatus=503;
  for(let i=0;i<4;i++)await tick();
  assert.equal((await record(current)).missing_count,0);
  feeds.primaryStatus=200;
  await tick();assert.equal((await record(current)).missing_count,1);
  await tick();assert.equal((await record(current)).missing_count,2);
  feeds.primary.push(primary(current));
  await tick();
  assert.equal((await record(current)).missing_count,0);
  assert.equal((await record(current)).verification,'verified');
  assert.equal(sent.length,1);
});

test('발표 시각이 다른 직접 기록과 관측만 남으면 세 번 확인 후 정정하고 자동 재승인하지 않는다',async t=>{
  const {feeds,sent,tick,record,current}=await observationAfterConfirmation(t);
  feeds.primary.push({...primary(current),announced_at:iso(start-300000)});
  await tick();await tick();assert.equal(sent.length,1);
  await tick();assert.equal((await record(current)).verification,'retracted');
  feeds.primary=[primary(old),primary(current)];
  await tick();
  assert.equal((await record(current)).verification,'retracted');
  assert.deepEqual(sent.map(m=>m.method),['POST','PATCH']);
  assert.match(sent[1].path,/\/messages\/301$/);
});

test('수동 복원 이후 실제 철회가 확인되면 원래 ID를 한 번만 다시 정정한다',async t=>{
  const {db,feeds,sent,tick,save,record}=await fixture(t);
  const current=timeline(start-60000),key='site:regular:'+current.id;
  await save(current);feeds.primary.push(primary(current));await tick();
  await db.prepare("INSERT INTO post_deliveries(post_id,guild_id,kind,channel_id,message_id,content,phase,last_error) VALUES(?,'11','site-correction','22','301','previous','cancelled','correction_reversed')")
    .bind(key).run();
  await tick();assert.equal(sent.length,1);
  feeds.primary=[primary(old)];
  await tick();await tick();assert.equal(sent.length,1);
  await tick();await tick();
  assert.equal((await record(current)).verification,'retracted');
  assert.deepEqual(sent.map(m=>m.method),['POST','PATCH']);
  assert.match(sent[1].path,/\/channels\/22\/messages\/301$/);
  assert.match(sent[1].body.embeds[0].title,/정정/);
  const row=await db.prepare("SELECT phase,last_error,message_id FROM post_deliveries WHERE post_id=? AND kind='site-correction'").bind(key).first();
  assert.deepEqual(row,{phase:'done',last_error:null,message_id:'301'});
});

test('메시지 또는 채널이 다르거나 다른 이유로 취소한 기록은 정정에 다시 쓰지 않는다',async t=>{
  const {db,feeds,sent,tick,save}=await fixture(t);
  const current=timeline(start-60000),key='site:regular:'+current.id;
  await save(current);feeds.primary.push(primary(current));await tick();
  await db.prepare("INSERT INTO post_deliveries(post_id,guild_id,kind,channel_id,message_id,content,phase,last_error) VALUES(?,'11','site-correction','22','999','previous','cancelled','correction_reversed')")
    .bind(key).run();
  feeds.primary=[primary(old)];
  await tick();await tick();await tick();assert.equal(sent.length,1);
  await db.prepare("UPDATE post_deliveries SET channel_id='23',message_id='301' WHERE post_id=? AND kind='site-correction'").bind(key).run();
  await tick();assert.equal(sent.length,1);
  await db.prepare("UPDATE post_deliveries SET channel_id='22',last_error=NULL WHERE post_id=? AND kind='site-correction'").bind(key).run();
  await tick();assert.equal(sent.length,1);
});
