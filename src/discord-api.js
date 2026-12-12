import {parseRetryAfter} from './gemini-retry.js';
import {readLimitedText} from './input.js';
export const validId=value=>typeof value==='string'&&/^\d{1,20}$/.test(value);

export function memberPermissions(guild,roles,member) {
  if(guild.owner_id===member.user?.id)return 8n;
  return roles.filter(role=>role.id===guild.id||member.roles?.includes(role.id)).reduce((bits,role)=>bits|BigInt(role.permissions),0n);
}

export function hasChannelPermissions(guild,roles,member,channel,required) {
  let permissions=memberPermissions(guild,roles,member);
  if(permissions&8n)return true;
  const overwrites=channel.permission_overwrites??[];
  const everyone=overwrites.find(o=>o.type===0&&o.id===guild.id);
  if(everyone)permissions=(permissions&~BigInt(everyone.deny))|BigInt(everyone.allow);
  let allow=0n,deny=0n;
  for(const o of overwrites)if(o.type===0&&member.roles?.includes(o.id)){allow|=BigInt(o.allow);deny|=BigInt(o.deny);}
  permissions=(permissions&~deny)|allow;
  const own=overwrites.find(o=>o.type===1&&o.id===member.user?.id);
  if(own)permissions=(permissions&~BigInt(own.deny))|BigInt(own.allow);
  return (permissions&required)===required;
}

export async function discordRetryAfter(response) {
  const now=Date.now(),limit=7*86400;
  const data=await readLimitedText(response,16384).then(JSON.parse).catch(()=>({}));
  // 본문이나 헤더 중 하나가 없거나 값이 서로 달라도 더 긴 유효 대기를 유지한다.
  return Math.max(parseRetryAfter(data?.retry_after,now,limit),parseRetryAfter(response.headers.get('Retry-After'),now,limit))||60;
}

export async function discordApi(env,path,options={}) {
  const response=await fetch('https://discord.com/api/v10'+path,{...options,redirect:'manual',headers:{Authorization:'Bot '+env.DISCORD_BOT_TOKEN,'Content-Type':'application/json'},signal:AbortSignal.timeout(15000)});
  if(!response.ok){
    const error=new Error('Discord API failed');error.status=response.status;
    if(response.status===429){
      error.retryAfter=await discordRetryAfter(response);
    }else if(response.status===404){
      const data=await readLimitedText(response,16384).then(JSON.parse).catch(()=>({}));
      if(data.code===10003)error.discordCode=10003;
    }else await response.body?.cancel();
    throw error;
  }
  return JSON.parse(await readLimitedText(response,1048576));
}
