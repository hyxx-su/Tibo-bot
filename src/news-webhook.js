import {discordApi,validId} from './discord-api.js';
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

export async function webhookDelivery(env,{guild,channel,key,name,payload,editId,marker,stillEnabled}) {
  assertTestDestination(env,guild,channel);
  const db=env.DB;
  const read=()=>db.prepare('SELECT * FROM news_receipts WHERE channel_id=? AND delivery_key=?').bind(channel,key).first();
  let receipt=await read();
  if(receipt?.message_id && !editId)return receipt.message_id;
  const hook=receipt?await discordApi(env,'/webhooks/'+receipt.hook_id):await findNewsHook(env,guild,channel,name);
  if(editId && (!validId(editId)||receipt?.message_id!==editId))throw new Error('Webhook message mismatch');
  if(!belongs(hook,env,guild,channel,name))throw new Error('Unexpected webhook destination');
  if(stillEnabled && !await stillEnabled())return null;
  if(!receipt && editId)throw new Error('Unknown webhook edit');
  if(!receipt){
    receipt=await db.prepare('INSERT OR IGNORE INTO news_receipts VALUES(?,?,?,?,NULL) RETURNING *')
      .bind(channel,key,hook.id,Date.now()).first();
    if(!receipt)throw new Error('Concurrent webhook send');
  }else if(!editId){
    // Discord 웹후크에는 nonce 보장이 없다. 응답 유실 시 소유 웹후크와 원문 표식이 모두 맞는 메시지만 복구한다.
    const history=await discordApi(env,'/channels/'+channel+'/messages?limit=100');
    const match=history.find(m=>m.webhook_id===hook.id &&
      (!m.timestamp || Date.parse(m.timestamp)>=receipt.created_at-5000) &&
      (m.content?.split('\n').includes(marker) || m.embeds?.some(e=>e.footer?.text===marker) ||
       m.components?.some(card=>card.type===17 && card.components?.some(part=>part.type===10 &&
         (part.content==='-# '+marker || part.content.startsWith('-# '+marker+' · 주요 소식 '))))));
    if(!match)throw new Error('Unconfirmed webhook delivery');
    await db.prepare('UPDATE news_receipts SET message_id=? WHERE channel_id=? AND delivery_key=?').bind(match.id,channel,key).run();
    return match.id;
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
      await db.prepare('DELETE FROM news_receipts WHERE channel_id=? AND delivery_key=? AND message_id IS NULL').bind(channel,key).run();
    const error=new Error('Webhook request failed');
    error.code='webhook_'+response.status;
    error.retryAfter=Number(response.headers.get('Retry-After'))||undefined;
    await response.body?.cancel();
    throw error;
  }
  const message=JSON.parse(await readLimitedText(response,65536));
  if(!validId(message.id)||message.webhook_id!==hook.id||message.channel_id!==channel)throw new Error('Unconfirmed webhook response');
  await db.prepare('UPDATE news_receipts SET message_id=? WHERE channel_id=? AND delivery_key=?').bind(message.id,channel,key).run();
  return message.id;
}
