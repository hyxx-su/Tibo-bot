import {readFile} from 'node:fs/promises';
import {discordApi} from '../src/discord-api.js';

const token=process.env.DISCORD_BOT_TOKEN??(process.env.DISCORD_BOT_TOKEN_FILE?
  (await readFile(process.env.DISCORD_BOT_TOKEN_FILE,'utf8')).trim():null);
const id=process.env.DISCORD_APPLICATION_ID;
if(!token||!id)throw new Error('Discord 앱 ID와 봇 토큰이 필요합니다.');
const env={DISCORD_BOT_TOKEN:token};
const me=await discordApi(env,'/users/@me');
const app=await discordApi(env,'/applications/@me');
if(me.id!==id||app.id!==id)throw new Error('Discord 앱 ID가 일치하지 않습니다.');
if(process.argv.length===2){
  console.log('현재 봇 이름 %s · 앱 이름 %s · 서버 설치 권한 %s',me.username,app.name,app.integration_types_config?.['0']?.oauth2_install_params?.permissions);
}else if(process.argv.length===3&&process.argv[2]==='--apply-install'){
  const install={scopes:['bot','applications.commands'],permissions:'8'};
  const updated=await discordApi(env,'/applications/@me',{method:'PATCH',body:JSON.stringify({
    install_params:install,integration_types_config:{...app.integration_types_config,'0':{oauth2_install_params:install}},
  })});
  if(updated.integration_types_config?.['0']?.oauth2_install_params?.permissions!=='8')throw new Error('설치 권한을 다시 확인해 주세요.');
  console.log('서버 설치 권한 적용 완료.');
}else throw new Error('조회 또는 --apply-install만 지원합니다.');
