import {publishedTimestamp} from './reset-time.js';
import {webhookDelivery} from './news-webhook.js';
import {notificationPayload} from './notification-payload.js';
import {sendNotification} from './notifications.js';
import {seedLegacyGuild,recordChannelDeletion} from './guild-settings.js';

function eligibleAt(post) {
  // 미러 표시는 분 단위이므로 실제 X ID에서 게시 시각을 밀리초까지 복원한다.
  const time=post.published_at && /^\d{17,20}$/.test(post.id??'')
    ? Number(BigInt(post.id)>>22n)+1288834974657
    : post.published_at?publishedTimestamp({date:post.published_at}):null;
  return Math.min(post.discovered_at,time??post.discovered_at);
}

export async function queueDeliveries(env,post,content,kind) {
  await seedLegacyGuild(env);
  const channel=kind==='site-reset'?'reset_channel_id':'channel_id';
  const activated=kind==='site-reset'?'reset_activated_at':'activated_at';
  const subscribedBy=kind==='site-reset'?post.discovered_at:eligibleAt(post);
  // 각 서버의 목적지를 저장하므로 다른 서버의 실패·재시도가 성공한 서버를 재발송하지 않는다.
  await env.DB.prepare(`INSERT OR IGNORE INTO post_deliveries (post_id,guild_id,kind,channel_id,content,message_id)
    SELECT ?,guild_id,?,${channel},?,CASE WHEN guild_id=? THEN ? ELSE NULL END FROM guild_settings
    WHERE active=1 AND ${channel} IS NOT NULL AND ${activated}<=?
      ${kind==='reset'?"AND NOT EXISTS(SELECT 1 FROM post_deliveries d WHERE d.post_id=? AND d.guild_id=guild_settings.guild_id AND d.kind='link')":''}`)
    .bind(post.id,kind,content,env.DISCORD_TEST_GUILD_ID??'',post.message_id,subscribedBy,...(kind==='reset'?[post.id]:[])).run();
}

export async function queuePostNotification(env,post,content,kind) {
  // 장애 중 먼저 보낸 링크는 동일 메시지로 보완한다. 관리자 재분석도 같은 메시지에 반영하며 사이트 정정은 건드리지 않는다.
  const url=`https://x.com/thsottiaux/status/${post.id}`;
  if(content!==url)await env.DB.prepare(`UPDATE post_deliveries SET content=?,
    phase=CASE WHEN phase IN ('done','failed') THEN 'pending' ELSE phase END,
    attempts=CASE WHEN lease_until<=? THEN 0 ELSE attempts END,
    next_attempt=CASE WHEN last_error IN ('webhook_429','discord_429') THEN next_attempt ELSE 0 END,
    last_error=CASE WHEN last_error IN ('webhook_429','discord_429') THEN last_error END
    WHERE post_id=? AND kind='link' AND content<>? AND phase IN ('pending','done','failed')`)
    .bind(content,Date.now(),post.id,content).run();
  await queueDeliveries(env,post,content,kind);
}

// 한 제공자가 실패한 동안에는 같은 점검에서 성공한 제공자의 카드만 발송한다.
const sourceReady=`(s.last_error IS NULL OR s.last_error=CASE e.source_type
  WHEN 'timeline_x' THEN 'primary_unavailable' ELSE 'timeline_unavailable' END)`;

export async function pendingDeliveries(db,now,includeSiteResets=true) {
  // 중지한 사이트 알림이 조회 상한을 차지하여 X 알림의 복구를 막지 않게 한다.
  const siteFilter=includeSiteResets?`AND (kind!='site-reset' OR EXISTS(SELECT 1 FROM site_reset_events e WHERE e.event_key=post_deliveries.post_id AND e.verification='verified' AND e.missing_count=0 AND EXISTS(SELECT 1 FROM site_reset_state s WHERE s.id=1 AND ${sourceReady} AND s.last_success>=?)))`:"AND kind NOT IN ('site-reset','site-correction')";
  const query=db.prepare(`SELECT post_id,guild_id,kind FROM post_deliveries WHERE phase='pending' AND next_attempt<=? AND lease_until<=? ${siteFilter} LIMIT 10`);
  const {results}=await query.bind(...(includeSiteResets?[now,now,now-180000]:[now,now])).all();
  return results.map(row=>({body:{kind:'watch-delivery',postId:row.post_id,guildId:row.guild_id,deliveryKind:row.kind}}));
}

async function sendDelivery(env,row) {
  if(env.X_NEWS_ENABLED==='true' && ['link','reset'].includes(row.kind)){
    const key='tibo:'+row.kind+':'+row.post_id;
    const receipt=await env.DB.prepare('SELECT hook_id FROM news_receipts WHERE channel_id=? AND delivery_key=?').bind(row.channel_id,key).first();
    if(receipt || !row.message_id){
      const payload=notificationPayload(row.content);
      if(row.message_id)payload.embeds??=[];
      try{
        const marker='https://x.com/thsottiaux/status/'+row.post_id;
        const options={guild:row.guild_id,channel:row.channel_id,name:'Tibo',key,payload,marker};
        const id=await webhookDelivery(env,{...options,editId:row.message_id});
        // 응답을 잃은 사이 링크에 요약이 추가되었을 수 있으므로 회수한 메시지에 최종 내용을 반영한다.
        if(receipt&&!row.message_id&&row.content!==marker)return webhookDelivery(env,{...options,editId:id});
        return id;
      }catch(error){
        // 웹후크 관리 권한이 없던 기존 서버도 원래 게시글 경로를 계속 사용한다.
        if(receipt || error.status!==403)throw error;
      }
    }
  }
  return sendNotification(env,row.post_id,row.content,row.kind,row.message_id,row.channel_id);
}

export async function processDeliveryJob(message,env) {
  if(env.WATCH_ENABLED!=='true'||(['site-reset','site-correction'].includes(message.body?.deliveryKind)&&env.SITE_RESETS_ENABLED!=='true')){message.ack();return true;}
  const job=message.body,token=crypto.randomUUID();let row;
  try{
    row=await env.DB.prepare("UPDATE post_deliveries SET lease_until=?,claim_token=? WHERE post_id=? AND guild_id=? AND kind=? AND phase='pending' AND lease_until<=? AND next_attempt<=? RETURNING *")
      .bind(Date.now()+90000,token,job.postId,job.guildId,job.deliveryKind,Date.now(),Date.now()).first();
    if(!row){message.ack();return true;}
    if(row.kind==='site-reset'){
      const event=await env.DB.prepare(`SELECT e.verification,e.missing_count,s.last_success,${sourceReady} AS source_ready FROM site_reset_events e CROSS JOIN site_reset_state s WHERE e.event_key=? AND s.id=1`).bind(row.post_id).first();
      if(event?.verification!=='verified'||event.missing_count!==0||!Number.isFinite(event.last_success)||!event.source_ready||event.last_success<Date.now()-180000){
        await env.DB.prepare("UPDATE post_deliveries SET lease_until=0,claim_token=NULL,next_attempt=? WHERE post_id=? AND guild_id=? AND kind=? AND claim_token=?").bind(Date.now()+60000,row.post_id,row.guild_id,row.kind,token).run();
        message.ack();return true;
      }
    }
    const settings=await env.DB.prepare('SELECT active,channel_id,reset_channel_id,activated_at,reset_activated_at FROM guild_settings WHERE guild_id=?').bind(row.guild_id).first();
    const destination=row.kind==='site-reset'?settings?.reset_channel_id:settings?.channel_id;
    const activated=row.kind==='site-reset'?settings?.reset_activated_at:settings?.activated_at;
    const source=row.kind==='site-correction'?null:row.kind==='site-reset'?await env.DB.prepare('SELECT discovered_at FROM site_reset_events WHERE event_key=?').bind(row.post_id).first():await env.DB.prepare('SELECT id,discovered_at,published_at FROM watched_posts WHERE id=?').bind(row.post_id).first();
    if((row.kind!=='site-correction'&&(!settings?.active||destination!==row.channel_id||(source&&eligibleAt(source)<activated)))||(row.kind==='site-correction'&&!row.message_id)){
      await env.DB.prepare("UPDATE post_deliveries SET phase='cancelled',lease_until=0,claim_token=NULL WHERE post_id=? AND guild_id=? AND kind=? AND claim_token=?").bind(row.post_id,row.guild_id,row.kind,token).run();
    }else{
      const started=Date.now();
      const messageId=await sendDelivery(env,row);
      const statements=[env.DB.prepare("UPDATE post_deliveries SET phase=CASE WHEN content=? THEN 'done' ELSE 'pending' END,message_id=?,lease_until=0,claim_token=NULL,last_error=NULL WHERE post_id=? AND guild_id=? AND kind=? AND claim_token=?").bind(row.content,messageId,row.post_id,row.guild_id,row.kind,token)];
      // 기존 단일 서버의 관리자 재분석과 발송 기록 호환성을 보존한다.
      if(!['site-reset','site-correction'].includes(row.kind)&&row.guild_id===env.DISCORD_TEST_GUILD_ID){
        statements.push(env.DB.prepare(`UPDATE watched_posts SET ${row.kind==='link'?'message_id':'reset_message_id'}=?,
          reset_message_id=CASE WHEN json_extract(analysis_json,'$.status') IN ('scheduled','in_progress','completed','mentioned') THEN ? ELSE reset_message_id END WHERE id=?`).bind(messageId,messageId,row.post_id));
      }
      await env.DB.batch(statements);
      console.log(JSON.stringify({service:'tibo-bot',event:'delivery-complete',postId:row.post_id,kind:row.kind,edited:Boolean(row.message_id),send_ms:Date.now()-started,discovery_to_delivery_ms:source?Date.now()-source.discovered_at:null}));
    }
    message.ack();
  }catch(error){
    if(row&&error.discordCode===10003){
      await recordChannelDeletion(env,row.guild_id,row.channel_id);
      await env.DB.prepare("UPDATE post_deliveries SET phase='cancelled',lease_until=0,claim_token=NULL WHERE post_id=? AND guild_id=? AND kind=? AND claim_token=?").bind(row.post_id,row.guild_id,row.kind,token).run();
      message.ack();return true;
    }
    if(row){
      const attempts=row.attempts+1;const delay=Math.max(error.retryAfter??0,[60,120,300,900,3600,3600][Math.min(attempts-1,5)])*1000;
      const terminal=error.permanent||error.code==='webhook_400'||
        (row.message_id&&(error.code==='webhook_404'||error.status===404))||
        (!['link','reset'].includes(row.kind)&&attempts>=6);
      await env.DB.prepare('UPDATE post_deliveries SET phase=?,attempts=?,next_attempt=?,lease_until=0,claim_token=NULL,last_error=? WHERE post_id=? AND guild_id=? AND kind=? AND claim_token=?')
        .bind(terminal?'failed':'pending',attempts,Date.now()+delay,error.code??'delivery_failed',row.post_id,row.guild_id,row.kind,token).run();
    }
    message.ack();console.log(JSON.stringify({service:'tibo-bot',event:'delivery-retry',code:error.code??'delivery_failed'}));
  }
  return true;
}
