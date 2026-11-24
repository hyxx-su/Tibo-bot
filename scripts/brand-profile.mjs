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
}else if(process.argv.length===3&&process.argv[2]==='--apply-global'){
  const avatar='data:image/png;base64,'+(await readFile(new URL('../site/public/x-news.png',import.meta.url))).toString('base64');
  const install={scopes:['bot','applications.commands'],permissions:'8'};
  const bot=await discordApi(env,'/users/@me',{method:'PATCH',body:JSON.stringify({username:'X News',avatar})});
  const updated=await discordApi(env,'/applications/@me',{method:'PATCH',body:JSON.stringify({
    icon:avatar,install_params:install,integration_types_config:{...app.integration_types_config,'0':{oauth2_install_params:install}},
  })});
  if(bot.username!=='X News'||!bot.avatar||!updated.icon||updated.integration_types_config?.['0']?.oauth2_install_params?.permissions!=='8')throw new Error('프로필 또는 설치 권한을 다시 확인해 주세요.');
  console.log('글로벌 봇 프로필과 서버 설치 권한 적용 완료. 개발자 포털에서 앱 이름을 확인해 주세요.');
}else throw new Error('조회 또는 --apply-global만 지원합니다.');
