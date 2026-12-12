import {discordApi,validId,hasChannelPermissions,discordRetryAfter} from './discord-api.js';
import {readLimitedText} from './input.js';

function assertTestDestination(env,guild,channel) {
  if(env.X_NEWS_TEST_GUILD_ID && (guild!==env.X_NEWS_TEST_GUILD_ID || channel!==env.X_NEWS_TEST_CHANNEL_ID))
    throw new Error('Outside staging destination');
}

function belongs(hook,env,guild,channel,name) {
  return hook?.type===1 && hook.channel_id===channel && hook.guild_id===guild &&
    hook.user?.id===env.DISCORD_APPLICATION_ID && hook.name===name && validId(hook.id) && Boolean(hook.token);
}

export async function findNewsHook(env,guild,channel,name) {
  assertTestDestination(env,guild,channel);
  if(!validId(guild)||!validId(channel)||!['Tibo','X News'].includes(name))throw new Error('Invalid webhook destination');
  const path='/channels/'+channel+'/webhooks';
  const list=async()=>(await discordApi(env,path)).find(h=>belongs(h,env,guild,channel,name));
  const existing=await list();
  if(existing)return existing;
  const until=Date.now()+60000;
  const lock=await env.DB.prepare(`INSERT INTO news_hooks VALUES(?,?,?)
    ON CONFLICT(channel_id,identity) DO UPDATE SET lease_until=excluded.lease_until
    WHERE lease_until<=? RETURNING lease_until`).bind(channel,name,until,Date.now()).first();
  if(!lock)throw new Error('Webhook provisioning in progress');
  // 생성 응답이 유실된 경우에도 다음 시도는 Discord 목록부터 확인한다.
  const found=await list();
  if(found)return found;
  const avatar=name==='Tibo'?env.TIBO_AVATAR_DATA:env.X_NEWS_AVATAR_DATA;
  if(!/^data:image\/(?:png|jpeg);base64,/.test(avatar??''))throw new Error('Missing webhook avatar');
  const made=await discordApi(env,path,{method:'POST',body:JSON.stringify({name,avatar})});
  if(!belongs(made,env,guild,channel,name))throw new Error('Unexpected webhook owner');
  await env.DB.prepare('DELETE FROM news_hooks WHERE channel_id=? AND identity=? AND lease_until=?').bind(channel,name,until).run();
  return made;
}

// 읽기 권한이 없을 때도 Discord는 빈 메시지 목록을 반환한다.
// 응답을 잃은 POST를 재시도할 때만 실제 역할과 채널별 덮어쓰기를 검증한다.
async function confirmHistoryAccess(env,guild,channel) {
  const app=env.DISCORD_APPLICATION_ID;
  const [server,roles,bot,target]=await Promise.all([
    discordApi(env,'/guilds/'+guild),discordApi(env,'/guilds/'+guild+'/roles'),
    discordApi(env,'/guilds/'+guild+'/members/'+app),discordApi(env,'/channels/'+channel),
  ]);
  if(!validId(app)||server?.id!==guild||bot?.user?.id!==app||target?.id!==channel||target.guild_id!==guild||
    ![0,5].includes(target.type)||!hasChannelPermissions(server,roles,bot,target,1024n|65536n)){
    const error=new Error('Webhook history access unconfirmed');
    error.code='webhook_history_unconfirmed';
    throw error;
  }
}

// Discord는 웹후크 POST에 nonce를 보장하지 않는다. 전송 예약 시각부터 이력을 확인한 뒤에만 재전송한다.
async function reconcileReceipt(env,guild,channel,key,receipt,marker,editionId) {
  const db=env.DB;
  const since=receipt.created_at-5000;
  const scan=await db.prepare('SELECT after_id FROM webhook_history_scan WHERE channel_id=? AND delivery_key=? AND started_at=?')
    .bind(channel,key,receipt.created_at).first();
  let after=scan?.after_id??(BigInt(Math.max(0,since-1420070400000))<<22n).toString();
  const clear=db.prepare('DELETE FROM webhook_history_scan WHERE channel_id=? AND delivery_key=? AND started_at=?').bind(channel,key,receipt.created_at);
  for(let page=0;page<3;page++){
    const path='/channels/'+channel+'/messages?limit=100&after='+after;
    let history=await discordApi(env,path);
    if(!history.length&&Date.now()-receipt.created_at>=120000){
      await confirmHistoryAccess(env,guild,channel);
      // 첫 조회와 권한 확인 사이 권한이 복원되었을 수도 있다.
      history=await discordApi(env,path);
    }
    const match=history.find(m=>m.webhook_id===receipt.hook_id && (!m.timestamp||Date.parse(m.timestamp)>=since) &&
      (m.content?.split('\n').includes(marker)||m.embeds?.some(e=>e.footer?.text===marker)||
       m.components?.some(card=>card.type===17&&card.components?.some(part=>part.type===10&&
         (editionId?part.id===editionId:part.content==='-# '+marker||part.content.startsWith('-# '+marker+' · 주요 소식 '))))));
    if(match){
      await db.batch([db.prepare('UPDATE news_receipts SET message_id=? WHERE channel_id=? AND delivery_key=? AND created_at=? AND message_id IS NULL')
        .bind(match.id,channel,key,receipt.created_at),clear]);
      return match.id;
    }
    if(history.some(m=>m.webhook_id===receipt.hook_id&&!m.content&&!m.embeds?.length&&!m.components?.length))
      throw new Error('Webhook history content unavailable');
    // 요청 시간 제한보다 긴 유예를 두어 진행 중인 POST와 겹치지 않게 한다.
    if(Date.now()-receipt.created_at<120000)throw new Error('Unconfirmed webhook delivery');
    if(history.length<100||history.some(m=>Date.parse(m.timestamp)>receipt.created_at+120000)){
      const [released]=await db.batch([db.prepare('DELETE FROM news_receipts WHERE channel_id=? AND delivery_key=? AND created_at=? AND message_id IS NULL')
        .bind(channel,key,receipt.created_at),clear]);
      if(!released.meta.changes)throw new Error('Concurrent webhook send');
      return null;
    }
    after=history.reduce((max,m)=>BigInt(m.id)>BigInt(max)?m.id:max,after);
  }
  await db.prepare('INSERT OR REPLACE INTO webhook_history_scan VALUES(?,?,?,?)').bind(channel,key,receipt.created_at,after).run();
  throw new Error('Webhook history pending');
}

export async function webhookDelivery(env,{guild,channel,key,name,payload,editId,marker,stillEnabled,editionId}) {
  assertTestDestination(env,guild,channel);
  const db=env.DB;
  const read=()=>db.prepare('SELECT * FROM news_receipts WHERE channel_id=? AND delivery_key=?').bind(channel,key).first();
  let receipt=await read();
  if(receipt?.message_id && !editId)return receipt.message_id;
  if(receipt&&!editId){
    const recovered=await reconcileReceipt(env,guild,channel,key,receipt,marker,editionId);
    if(recovered)return recovered;
    receipt=null;
  }
  const hook=receipt?await discordApi(env,'/webhooks/'+receipt.hook_id):await findNewsHook(env,guild,channel,name);
  if(editId && (!validId(editId)||receipt?.message_id!==editId))throw new Error('Webhook message mismatch');
  if(!belongs(hook,env,guild,channel,name))throw new Error('Unexpected webhook destination');
  if(stillEnabled && !await stillEnabled())return null;
  if(!receipt && editId)throw new Error('Unknown webhook edit');
  if(!receipt){
    receipt=await db.prepare('INSERT OR IGNORE INTO news_receipts VALUES(?,?,?,?,NULL) RETURNING *')
      .bind(channel,key,hook.id,Date.now()).first();
    if(!receipt)throw new Error('Concurrent webhook send');
  }
  const path='/webhooks/'+hook.id+'/'+encodeURIComponent(hook.token)+(editId?'/messages/'+editId:'?wait=true');
  const components=payload.flags===32768;
  const route=components?path+(editId?'?':'&')+'with_components=true':path;
  const response=await fetch('https://discord.com/api/v10'+route,{method:editId?'PATCH':'POST',redirect:'manual',
    headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(15000),
    body:JSON.stringify({...payload,...(components&&editId?{content:null,embeds:[]}:{}),allowed_mentions:{parse:[]}})});
  if(!response.ok){
    // 4xx 는 발송이 거절된 응답이다. 응답 유실 또는 5xx 때에는 예약을 보존한다.
    if(!editId && [400,401,403,404,429].includes(response.status))
      await db.prepare('DELETE FROM news_receipts WHERE channel_id=? AND delivery_key=? AND hook_id=? AND created_at=? AND message_id IS NULL').bind(channel,key,hook.id,receipt.created_at).run();
    const error=new Error('Webhook request failed');
    error.status=response.status;
    error.code='webhook_'+response.status;
    if(response.status===429)error.retryAfter=await discordRetryAfter(response);
    else await response.body?.cancel();
    throw error;
  }
  const message=JSON.parse(await readLimitedText(response,65536));
  if(!validId(message.id)||message.webhook_id!==hook.id||message.channel_id!==channel)throw new Error('Unconfirmed webhook response');
  await db.prepare('UPDATE news_receipts SET message_id=? WHERE channel_id=? AND delivery_key=?').bind(message.id,channel,key).run();
  return message.id;
}
