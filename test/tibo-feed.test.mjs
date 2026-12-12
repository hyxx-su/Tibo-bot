import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Miniflare,Log,LogLevel} from 'miniflare';
import {tiboFeedIds,verifiedTiboPost} from '../src/tibo-feed.js';
import {processWatchJob} from '../src/watcher.js';

const now=Date.parse('2026-12-11T21:05:00Z');
const stamp=n=>new Date(now-n*60000).toISOString();
const snow=n=>String(BigInt(now-n*60000-1288834974657)<<22n);
const id=snow(4),url='https://x.com/thsottiaux/status/'+id;
const item={id,url,at:stamp(4),text:'Untrusted content'};
const feed={version:1,profile:{handle:'thsottiaux'},stale:false,fetched_at:stamp(1),tweets:[item],radar_context:[]};
const tweet={id,url,text:'New feature',author:{screen_name:'thsottiaux'},created_timestamp:(now-240000)/1000};
const embed={url,author_url:'https://x.com/thsottiaux',html:'<blockquote><p>New feature</p></blockquote>'};

test('피드의 중복·타인·다른 시각·오래된 글은 제외하고 오래된 스냅샷을 거부한다',async t=>{
  const old=snow(3000);
  const data={...feed,radar_context:[item,{...item,id:snow(3)},{...item,url:url.replace('thsottiaux','other')},
    {id:old,at:stamp(3000),url:'https://x.com/thsottiaux/status/'+old}]};
  t.mock.method(globalThis,'fetch',async()=>Response.json(data));
  assert.deepEqual(await tiboFeedIds(now),[id]);
  data.fetched_at=stamp(16);await assert.rejects(tiboFeedIds(now));
  data.fetched_at=stamp(1);data.stale=true;await assert.rejects(tiboFeedIds(now));
});

test('작성자·원문·게시 시각 불일치와 리포스트를 거부하고 답글 수신자 생략만 허용한다',async t=>{
  const parent={...tweet,id:snow(6),url:'https://x.com/other/status/'+snow(6),author:{screen_name:'other'},created_timestamp:(now-360000)/1000};
  let detail=tweet;
  t.mock.method(globalThis,'fetch',async u=>Response.json(u.includes('publish.x.com')?embed:{tweet:u.endsWith(parent.id)?parent:detail}));
  for(const change of [{author:{screen_name:'other'}},{text:'Other text'},{reposted_by:'other'},{created_timestamp:0},{text:'@other New feature'}]){
    detail={...tweet,...change};assert.equal(await verifiedTiboPost(id),null);
  }
  detail={...tweet,text:'@other New feature',replying_to:'other',replying_to_status:parent.id};
  const reply=await verifiedTiboPost(id);
  assert.equal(reply.text,detail.text);assert.equal(reply.context[0].relation,'thread');assert.equal(reply.context[0].author,'other');
  detail={...tweet,quote:parent};
  const quoted=await verifiedTiboPost(id);
  assert.equal(quoted.context[0].relation,'quote');assert.equal(quoted.context[0].via,id);
});

test('기본 목록 전체 장애에도 빠진 글을 한 번만 저장하고 기준점과 실패 표시를 보존한다',async t=>{
  const mf=new Miniflare({modules:true,script:'export default {}',compatibilityDate:'2026-07-30',log:new Log(LogLevel.ERROR),d1Databases:['DB']});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  for(const name of ['0001_watch','0002_thread_context','0003_guild_channels','0004_site_resets','0005_site_reset_verification','0006_notification_channels','0007_x_news','0009_outage_recovery']){
    const sql=await readFile(new URL('../migrations/'+name+'.sql',import.meta.url),'utf8');
    await db.batch(sql.split(';').filter(s=>s.trim()).map(s=>db.prepare(s)));
  }
  const jobs=[];
  const env={DB:db,WATCH_ENABLED:'true',SITE_RESETS_ENABLED:'true',PROBE_JOBS:{async sendBatch(batch){jobs.push(...batch);}}};
  let originals=0;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async u=>{
    const host=new URL(u).hostname;
    if(host==='codex-reset.com')return Response.json(feed);
    if(host==='publish.x.com'){originals++;return Response.json(embed);}
    if(host==='api.fxtwitter.com')return Response.json({tweet});
    return new Response(null,{status:429});
  });
  const poll=()=>processWatchJob({body:{kind:'watch-poll',scheduledTime:now},ack(){}},env);
  await poll();assert.equal(originals,0);
  await db.prepare('UPDATE watch_state SET baseline_id=?,high_water_id=?').bind(snow(60),snow(2)).run();
  await poll();
  assert.equal(jobs.filter(j=>j.body.postId===id).length,1);
  await poll();
  assert.equal(originals,1);
  assert.deepEqual((await db.prepare('SELECT id,body FROM watched_posts').all()).results,[{id,body:tweet.text}]);
  const state=await db.prepare('SELECT * FROM watch_state').first();
  assert.equal(state.high_water_id,snow(2));assert.equal(state.last_error,'poll_failed');
});

test('보조 목록 중 하나가 끊겨도 예정 원문의 ID를 찾고 잘못된 출처와 중복은 제외한다',async t=>{
  const scheduled={id,announced_at:item.at,source:{type:'x_post',author:'thsottiaux',url}};
  const status={meta:{api_version:'v1',generated_at:stamp(0)},data:{scheduled_reset:scheduled,latest_reset:scheduled}};
  let available=false;
  t.mock.method(globalThis,'fetch',async u=>{
    if(u==='https://codex-resets.com/api/v1/status')return Response.json(status);
    return available?Response.json(feed):new Response(null,{status:429});
  });
  assert.deepEqual(await tiboFeedIds(now),[id]);
  available=true;assert.deepEqual(await tiboFeedIds(now),[id]);
  available=false;scheduled.source.type='observed';assert.deepEqual(await tiboFeedIds(now),[]);
  scheduled.source.type='x_post';scheduled.source.author='other';assert.deepEqual(await tiboFeedIds(now),[]);
  status.meta.generated_at=stamp(20);await assert.rejects(tiboFeedIds(now));
});

test('핸들이 같아도 설정된 작성자 ID가 다르거나 누락되면 피드 후보를 거부한다',async t=>{
  let author=tweet.author;
  t.mock.method(globalThis,'fetch',async u=>Response.json(u.includes('publish.x.com')?embed:{tweet:{...tweet,author}}));
  assert.equal(await verifiedTiboPost(id,undefined,'1234'),null);
  author={...tweet.author,id:'4321'};
  assert.equal(await verifiedTiboPost(id,undefined,'1234'),null);
  author.id='1234';
  assert.equal((await verifiedTiboPost(id,undefined,'1234')).id,id);
});

for(const site of ['disabled','unavailable','duplicate']){
  await test('보조 미러 429 후 원문과 답글 대상을 한 번만 복구하고 기준점을 보존한다 ('+site+')',async t=>{
    const mf=new Miniflare({modules:true,script:'export default {}',compatibilityDate:'2026-07-30',log:new Log(LogLevel.ERROR),d1Databases:['DB']});
    t.after(()=>mf.dispose());
    const db=await mf.getD1Database('DB');
    for(const name of ['0001_watch','0002_thread_context','0003_guild_channels','0004_site_resets','0005_site_reset_verification','0006_notification_channels','0007_x_news','0009_outage_recovery']){
      const sql=await readFile(new URL('../migrations/'+name+'.sql',import.meta.url),'utf8');
      await db.batch(sql.split(';').filter(s=>s.trim()).map(s=>db.prepare(s)));
    }
    const author={...tweet.author,id:'1234'};
    const main=n=>({...tweet,author,type:'status',id:snow(n),url:url.replace(id,snow(n)),created_timestamp:(now-n*60000)/1000});
    const parent={...main(6),text:'Parent',author:{screen_name:'other'},url:main(6).url.replace('thsottiaux','other')};
    const reply={...tweet,author,text:'@other New feature',replying_to:'other',replying_to_status:parent.id};
    const jobs=[],calls=[];
    const env={DB:db,WATCH_ENABLED:'true',NITTER_BASE_URL:'https://api.fxtwitter.com',X_PROFILE_IDS:{thsottiaux:author.id},
      SITE_RESETS_ENABLED:site==='disabled'?'false':'true',PROBE_JOBS:{async sendBatch(batch){jobs.push(...batch);}}};
    await db.prepare("UPDATE watch_state SET baseline_id=?,high_water_id=? WHERE id=1").bind(snow(8),snow(2)).run();
    await db.prepare("INSERT INTO watched_posts (id,body,published_at,phase,discovered_at) VALUES(?,?,?,'done',?)").bind(snow(2),'Known',stamp(2),now).run();
    t.mock.method(Date,'now',()=>now);
    t.mock.method(globalThis,'fetch',async u=>{
      const {hostname,pathname}=new URL(u);
      calls.push(hostname);
      if(hostname==='api.fxtwitter.com'){
        if(pathname.startsWith('/2/profile/'))return Response.json({code:200,results:[main(2),main(8)]});
        return Response.json({tweet:pathname.endsWith(parent.id)?parent:reply});
      }
      if(hostname==='fxtwitter.com')return new Response('<rss><channel><link>https://fxtwitter.com/thsottiaux?with_replies=true</link>'+
        '<item><link>'+url+'</link><guid isPermaLink="true">'+url+'</guid><pubDate>'+new Date(stamp(4)).toUTCString()+
        '</pubDate><description><![CDATA[<p>Wrong RSS body</p>]]></description></item></channel></rss>');
      if(hostname==='codex-reset.com'&&site==='duplicate')return Response.json(feed);
      if(hostname==='publish.x.com')return Response.json(embed);
      return new Response(null,{status:429});
    });
    const poll=()=>processWatchJob({body:{kind:'watch-poll',scheduledTime:now},ack(){}},env);
    await poll();
    assert.equal(jobs.filter(j=>j.body.postId===id).length,1);
    const row=await db.prepare('SELECT body,context_json FROM watched_posts WHERE id=?').bind(id).first();
    assert.equal(row.body,reply.text);
    assert.equal(JSON.parse(row.context_json)[0].id,parent.id);
    await poll();
    assert.equal(calls.filter(h=>h==='publish.x.com').length,1);
    assert.equal(calls.filter(h=>h==='teapawt.org').length,1);
    assert.equal(calls.includes('codex-reset.com'),site!=='disabled');
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM watched_posts').first()).n,2);
    const state=await db.prepare('SELECT high_water_id,last_error FROM watch_state').first();
    assert.equal(state.high_water_id,snow(2));assert.equal(state.last_error,null);
  });
}
