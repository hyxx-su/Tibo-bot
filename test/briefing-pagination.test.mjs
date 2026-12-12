import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {Miniflare,Log,LogLevel} from 'miniflare';

const end=Date.parse('2026-12-02T11:30:00Z'),start=end-600000,day=new Date(end).toISOString();
const root=fileURLToPath(new URL('../src/',import.meta.url));
const entry=`import {scheduleBriefings,processBriefJob} from './briefing.js';
export default {async fetch(request,env){
  const {at,job}=await request.json(),jobs=[];
  Date.now=()=>at;
  env={...env,PROBE_JOBS:{
    async send(body,options){jobs.push({body,...options});},
    async sendBatch(batch){jobs.push(...batch);}
  }};
  if(!job)await scheduleBriefings(env,at);
  else await processBriefJob({body:job,attempts:1,ack(){},retry(){throw Error('Unexpected retry');}},env);
  return Response.json(jobs);
}};`;
const modules=[{type:'ESModule',path:root+'pagination-fixture.mjs',contents:entry},
  ...['briefing','gemini-retry','collector','tibo-feed','input','reset-time','news-webhook','discord-api'].map(name=>({type:'ESModule',path:root+name+'.js'}))];

for(const loseContinuation of [false,true])test('6페이지 브리핑 수집: '+(loseContinuation?'후속 큐 유실 뒤 Cron 복구':'후속 큐로 수집 재개'),async t=>{
  const pages=[],analyses=[],deliveries=[];
  const mf=new Miniflare({modulesRoot:root,modules,d1Databases:['DB'],log:new Log(LogLevel.ERROR),compatibilityDate:'2026-07-30',
    bindings:{X_NEWS_ENABLED:'true',GEMINI_API_KEY:'fixture',DISCORD_APPLICATION_ID:'1',DISCORD_BOT_TOKEN:'fixture'},
    outboundService:async request=>{
      const url=new URL(request.url);
      if(url.hostname==='nitter.mie.foundation'){
        const page=Number(url.searchParams.get('cursor')??1);pages.push(page);
        const date=new Date(start-page*60000).toISOString(),id=String(1000-page);
        const more=page<6?'<div class="show-more"><a href="?cursor='+(page+1)+'">More</a></div>':'';
        const item=(id,date,text,pinned='')=>'<div class="timeline-item" data-username="desk"><a class="tweet-link" href="/desk/status/'+id+'"></a><div class="tweet-body">'+pinned+'<div class="tweet-header"><span class="tweet-date"><a title="'+date+'"></a></span></div><div class="tweet-content">'+text+'</div></div></div>';
        const pin=page===1?item('1',new Date(start-24*3600000).toISOString(),'','<div class="pinned"></div>'):'';
        return new Response(pin+item(id,date,'Fixture update '+page)+more);
      }
      if(url.hostname==='generativelanguage.googleapis.com'){
        const body=await request.json();analyses.push(JSON.parse(body.contents[0].parts[0].text).map(p=>p.text));
        const result={id:'1',title:'테스트 기능 발표',summary:'새 기능을 발표했어요.',evidence:'Fixture update 1'};
        return Response.json({candidates:[{content:{parts:[{text:JSON.stringify(result)}]}}]});
      }
      if(url.pathname==='/api/v10/channels/3/webhooks')return Response.json([{guild_id:'2',channel_id:'3',id:'4',user:{id:'1'},type:1,token:'fixture',name:'X News'}]);
      if(url.pathname==='/api/v10/webhooks/4/fixture'&&request.method==='POST'){
        deliveries.push(await request.json());return Response.json({id:'5',channel_id:'3',webhook_id:'4'});
      }
      throw Error('Unexpected request to '+url.hostname+url.pathname);
    }});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  for(const name of ['0003_guild_channels','0006_notification_channels','0007_x_news','0008_briefing_enabled','0009_outage_recovery']){
    const sql=await readFile(new URL('../migrations/'+name+'.sql',import.meta.url),'utf8');
    await db.batch(sql.split(';').filter(s=>s.trim()).map(s=>db.prepare(s)));
  }
  await db.prepare('UPDATE briefing_clock SET scheduled_through=?').bind(end-12*3600000).run();
  await db.prepare("INSERT INTO news_subscriptions VALUES('2','3','desk',0,'1',1)").run();

  const pending=[],pageCounts=[];
  let readySeconds=null;
  async function invoke(at,job){
    const response=await mf.dispatchFetch('http://test/',{method:'POST',body:JSON.stringify({at,job})});
    assert.equal(response.status,200);
    for(const message of await response.json()){
      if(loseContinuation&&job?.kind==='brief-account'&&message.body.kind==='brief-account')continue;
      pending.push({at:at+(message.delaySeconds??0)*1000,body:message.body});
    }
  }
  // 두 번 전달된 각 Queue 작업과 정각 전 Cron을 수동 시계로 재현한다. 네트워크 응답에는 인위적 지연을 넣지 않는다.
  for(const seconds of [0,119,120,300,600]){
    const at=start+seconds*1000;
    if(seconds%300===0)await invoke(at);
    if(seconds===119)await invoke(at,{kind:'brief-account',author:'desk',day});
    while(pending.some(m=>m.at<=at)){
      const [{body}]=pending.splice(pending.findIndex(m=>m.at<=at),1);
      await invoke(at,body);await invoke(at,body);
    }
    pageCounts.push(pages.length);
    if(readySeconds===null&&analyses.length)readySeconds=seconds;
    if(at<end)assert.equal(deliveries.length,0);
  }
  t.diagnostic(JSON.stringify({loseContinuation,readySeconds,pageCounts,pages:pages.length,modelCalls:analyses.length,discordPosts:deliveries.length}));
  assert.deepEqual(pages,[1,2,3,4,5,6]);
  assert.deepEqual(analyses,[pages.map(page=>'Fixture update '+page)]);
  assert.equal(deliveries.length,1);
  assert.match(JSON.stringify(deliveries[0]),/https:\/\/x\.com\/desk\/status\/999/);
  assert.equal(readySeconds,loseContinuation?300:120);
  assert.deepEqual(pageCounts,loseContinuation?[4,4,4,6,6]:[4,4,6,6,6]);
});
