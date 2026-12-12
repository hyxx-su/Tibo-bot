import {collectSiteResets,siteResetNotification,siteResetCorrection} from './site-reset-source.js';
import {collectResetTimeline} from './site-reset-timeline.js';
import {verifySiteReset} from './site-reset-verification.js';
import {resolveQuoteContext} from './watch-store.js';
import {queueDeliveries,pendingDeliveries} from './deliveries.js';

const enabled=env=>env.WATCH_ENABLED==='true'&&env.SITE_RESETS_ENABLED==='true';
export async function scheduleSiteResets(env) {
  if(enabled(env))await env.PROBE_JOBS.send({kind:'site-reset-poll'});
}
async function dispatchSiteResets(env) {
  const {results}=await env.DB.prepare("SELECT * FROM site_reset_events WHERE phase='pending' AND verification='verified' AND missing_count=0 ORDER BY discovered_at,event_key LIMIT 10").all();
  for(const event of results){
    // 기존 서버별 발송 대기열을 재사용하고 X 게시글 처리 이력은 수정하지 않는다.
    await queueDeliveries(env,{id:event.event_key,message_id:null,discovered_at:event.discovered_at},event.content,'site-reset');
    await env.DB.prepare("UPDATE site_reset_events SET phase='queued' WHERE event_key=? AND phase='pending'").bind(event.event_key).run();
  }
  const jobs=await pendingDeliveries(env.DB,Date.now());
  if(jobs.length)await env.PROBE_JOBS.sendBatch(jobs);
}
async function readSiteSnapshot(db) {
  // 게시글 ID 인덱스로 먼저 찾는다. ID에 문자열을 붙여 비교하면 매분 전체 게시글을 반복 스캔한다.
  // URL 일치 조건은 기존 데이터의 잘못된 주소가 다른 게시글에 연결되는 것을 막는다.
  const {results}=await db.prepare(`SELECT e.*,p.body,p.published_at,p.context_json,p.analysis_json FROM site_reset_events e
    LEFT JOIN watched_posts p ON p.id=substr(e.original_url,length('https://x.com/thsottiaux/status/')+1)
      AND e.original_url='https://x.com/thsottiaux/status/'||p.id`).all();
  return results;
}
async function reconcileSiteResets(env,current,now,token,results,health) {
  const guard='EXISTS(SELECT 1 FROM site_reset_state WHERE id=1 AND claim_token=?)';
  const statements=[];
  for(const row of results){
    let event=current.get(row.event_key);
    const owner=row.source_type==='timeline_x'?'timeline':'primary';
    if(!event&&!health[owner])continue;
    let missing=event?0:Math.min(row.missing_count+1,3);
    let verification=row.verification,reason=row.verification_reason;
    // 정정한 이벤트는 자동 재승인하여 동일 메시지를 다시 완료 카드로 바꾸지 않는다.
    // 정상 목록에서 빠진 보조 기록은 세 번째 누락 전까지 기존 판정을 보존한다.
    const awaitingTimeline=!event&&owner==='timeline'&&missing<3;
    if(!awaitingTimeline&&!['rejected','retracted'].includes(verification)){
      let post,analysis;
      try{
        analysis=JSON.parse(row.analysis_json??'null');
        if(row.body!==null)post={id:row.original_url?.split('/').at(-1),text:row.body,date:row.published_at,context:JSON.parse(row.context_json??'[]')};
      }catch{post=null;analysis=null;}
      // D1 조회 실패는 검증 실패와 구분한다. 원문을 다시 읽을 때까지 기존 카드를 보존한다.
      if(post&&analysis?.status==='completed')post=await resolveQuoteContext(env.DB,post);
      const checked=verifySiteReset(event??{type:row.reset_type,sourceType:row.source_type,announcedAt:row.announced_at},post,analysis);
      const mirrorSwitch=event&&event.sourceType!==row.source_type&&row.source_type!=='observed'&&
        event.sourceType!=='observed'&&Math.abs(Date.parse(event.announcedAt)-Date.parse(row.announced_at))<1000;
      const otherProvider=event&&((event.sourceType==='timeline_x')!==(owner==='timeline'));
      // 관측 후보로 격하된 한 번의 응답으로 이전 완료 알림을 정정하지 않는다.
      const observationOnly=verification==='verified'&&event?.observationPostIds&&checked.reason==='observation_unconfirmed';
      const awaitingConfirmation=observationOnly||(otherProvider&&verification==='verified'&&(!mirrorSwitch||checked.verification!=='verified'));
      if(awaitingConfirmation){
        if(!health[owner]||(observationOnly&&!health.primary))continue;
        event=null;missing=Math.min(row.missing_count+1,3);
      }
      const changed=event&&row.verification==='verified'&&!mirrorSwitch&&(event.announcedAt!==row.announced_at||event.sourceType!==row.source_type);
      if(missing>=3||changed){verification='retracted';reason=changed?'source_changed':'source_removed';}
      else if(!awaitingConfirmation&&row.verification==='verified'&&checked.verification!=='verified'){
        verification='retracted';reason=checked.reason;
      }else if(!awaitingConfirmation){verification=checked.verification;reason=checked.reason;}
    }
    const sourceType=event?.sourceType??row.source_type;
    const announcedAt=verification==='retracted'?row.announced_at:event?.announcedAt??row.announced_at;
    const content=event&&verification!=='retracted'?siteResetNotification(event):row.content;
    // 최신 수집 시각은 공통 state에 한 번 저장한다. 동일한 과거 행을 매분 쓰지 않는다.
    if(sourceType!==row.source_type||verification!==row.verification||reason!==row.verification_reason||missing!==row.missing_count||announcedAt!==row.announced_at||content!==row.content){
      statements.push(env.DB.prepare(`UPDATE site_reset_events SET source_type=?,verification=?,verification_reason=?,last_seen_at=?,missing_count=?,announced_at=?,content=? WHERE event_key=? AND ${guard}`)
        .bind(sourceType,verification,reason,event?now:row.last_seen_at,missing,announcedAt,content,row.event_key,token));
    }
    if(['rejected','retracted'].includes(verification)){
      // 보낸 서버와 메시지 ID를 보존한다. 정정 실패를 신규 메시지 전송으로 대체하지 않는다.
      // 완료 상태가 대부분이므로 정정할 게시글 ID로 먼저 좁혀 전체 발송 이력 읽기를 피한다.
      const content=siteResetCorrection({...row,verification_reason:reason});
      // 운영자가 오정정을 복구한 뒤 실제 철회가 발생하면 같은 메시지의 취소된 정정만 다시 사용한다.
      statements.push(env.DB.prepare(`INSERT INTO post_deliveries(post_id,guild_id,kind,channel_id,content,message_id)
        SELECT post_id,guild_id,'site-correction',channel_id,?,message_id FROM post_deliveries
        WHERE post_id=? AND kind='site-reset' AND likely(phase='done') AND message_id IS NOT NULL AND ${guard}
        ON CONFLICT(post_id,guild_id,kind) DO UPDATE SET phase='pending',content=excluded.content,attempts=0,next_attempt=0,last_error=NULL
        WHERE post_deliveries.phase='cancelled' AND post_deliveries.last_error='correction_reversed'
          AND post_deliveries.channel_id=excluded.channel_id AND post_deliveries.message_id=excluded.message_id
          AND post_deliveries.lease_until=0 AND post_deliveries.claim_token IS NULL`).bind(content,row.event_key,token));
      statements.push(env.DB.prepare(`UPDATE post_deliveries SET phase='cancelled' WHERE post_id=? AND kind='site-reset' AND phase='pending' AND ${guard}`).bind(row.event_key,token));
    }
  }
  // 갱신과 정정 대기열은 같은 트랜잭션으로 기록한다.
  statements.push(env.DB.prepare('UPDATE site_reset_state SET initialized_at=COALESCE(initialized_at,?),last_success=?,last_error=?,next_poll_at=? WHERE id=1 AND claim_token=?').bind(now,now,health.error,health.next,token));
  await env.DB.batch(statements);
}
// 다음 조회 시각은 실패한 제공자의 Retry-After를 보존한다. 다른 제공자는 매분 계속 확인한다.
async function readResetFeeds(state,from,now) {
  const health={primary:false,timeline:false,error:null,next:now+60000};
  const events=new Map(),timeline=new Map();
  const sources=[['primary',collectSiteResets]];
  if(Number.isFinite(from))sources.push(['timeline',collectResetTimeline]);
  for(const [name,read] of sources){
    if(state.last_error===name+'_unavailable'&&state.next_poll_at>now){
      health.error=state.last_error;health.next=state.next_poll_at;continue;
    }
    let rows;
    try{rows=await read(now);}
    catch(error){
      health.error=name+'_unavailable';
      health.next=Math.max(health.next,now+Math.max(60,error.retryAfter??60)*1000);
      continue;
    }
    health[name]=true;
    for(const event of rows){
      if(name==='timeline'&&Date.parse(event.announcedAt)<from)continue;
      if(name==='timeline')timeline.set(event.key,event);
      const previous=events.get(event.key);
      if(!previous||previous.sourceType==='observed')events.set(event.key,event);
    }
  }
  if((!health.primary&&!health.timeline)||(!health.primary&&state.initialized_at===null)){
    const error=new Error('Reset sources unavailable');
    error.retryAfter=(health.next-now)/1000;throw error;
  }
  return {events,timeline,health};
}

export async function pollSiteResets(env,now=Date.now()) {
  const token=crypto.randomUUID();
  const state=await env.DB.prepare(`UPDATE site_reset_state SET lease_until=?,claim_token=? WHERE id=1 AND lease_until<=?
    AND (next_poll_at<=? OR (last_error IN ('primary_unavailable','timeline_unavailable') AND last_success<=?)) RETURNING *`)
    .bind(now+90000,token,now,now,now-60000).first();
  if(!state)return;
  try{
    const {events,timeline,health}=await readResetFeeds(state,Date.parse(env.SITE_RESET_TIMELINE_FROM),now);
    const guard='EXISTS(SELECT 1 FROM site_reset_state WHERE id=1 AND claim_token=?)';
    let snapshot=await readSiteSnapshot(env.DB);
    // 이미 발송한 카드의 원본 제공자가 정상적으로 같은 글을 유지하는 동안 출처를 바꾸지 않는다.
    for(const row of snapshot){
      if(row.source_type!=='timeline_x')continue;
      const own=timeline.get(row.event_key),other=events.get(row.event_key);
      // 같은 글과 유형의 직접 기록이 있으면 예고 글에 연결된 관측 후보가 이를 덮지 않게 한다.
      const matchingPost=other?.sourceType==='x_post'&&Math.abs(Date.parse(other.announcedAt)-Date.parse(row.announced_at))<1000;
      const preferDirect=matchingPost&&own?.observationPostIds&&!['rejected','retracted'].includes(row.verification);
      if(own&&!preferDirect)events.set(row.event_key,own);
      else if(other&&!matchingPost)events.delete(row.event_key);
    }
    const known=new Set(snapshot.map(row=>row.event_key));
    const statements=[...events.values()].filter(event=>!known.has(event.key)).map(event=>env.DB.prepare(`INSERT OR IGNORE INTO site_reset_events
      (event_key,source_id,reset_type,announced_at,original_url,content,discovered_at,phase,source_type)
      SELECT ?,?,?,?,?,?,?,?,? WHERE ${guard}`)
      .bind(event.key,event.id,event.type,event.announcedAt,event.url,siteResetNotification(event),now,state.initialized_at===null?'baseline':'pending',event.sourceType,token));
    if(statements.length){
      await env.DB.batch(statements);
      snapshot=await readSiteSnapshot(env.DB);
    }
    // 변경 없는 목록은 같은 스냅샷으로 신규 ID 확인과 원문 대조를 수행한다.
    await reconcileSiteResets(env,events,now,token,snapshot,health);
    await dispatchSiteResets(env);
    console.log(JSON.stringify({service:'tibo-bot',event:'site-reset-poll',baseline:state.initialized_at===null,records:events.size,sourceError:health.error}));
  }catch(error){
    const corrections=await env.DB.prepare("SELECT post_id,guild_id,kind FROM post_deliveries WHERE kind='site-correction' AND phase='pending' AND next_attempt<=? AND lease_until<=? LIMIT 10").bind(now,now).all();
    if(corrections.results.length)await env.PROBE_JOBS.sendBatch(corrections.results.map(row=>({body:{kind:'watch-delivery',postId:row.post_id,guildId:row.guild_id,deliveryKind:row.kind}})));
    await env.DB.prepare('UPDATE site_reset_state SET last_error=?,next_poll_at=MAX(next_poll_at,?) WHERE id=1 AND claim_token=?')
      .bind('site_poll_failed',now+Math.max(60,error.retryAfter??60)*1000,token).run();
    throw new Error('Reset site poll failed');
  }finally{
    await env.DB.prepare('UPDATE site_reset_state SET lease_until=0,claim_token=NULL WHERE id=1 AND claim_token=?').bind(token).run();
  }
}
export async function processSiteResetJob(message,env) {
  if(message.body?.kind!=='site-reset-poll')return false;
  if(enabled(env))try{await pollSiteResets(env);}catch{console.log(JSON.stringify({service:'tibo-bot',event:'site-reset-poll-failed'}));}
  message.ack();return true;
}
