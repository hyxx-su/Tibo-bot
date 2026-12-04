import {parseArgs} from 'node:util';
import {readFile} from 'node:fs/promises';

const {values}=parseArgs({options:{'application-id':{type:'string'},'guild-id':{type:'string'},global:{type:'boolean',default:false}}});
const applicationId=values['application-id']??process.env.DISCORD_APPLICATION_ID;
const guildId=values['guild-id']??process.env.DISCORD_TEST_GUILD_ID;
let token=process.env.DISCORD_BOT_TOKEN?.trim();
if(!token&&process.env.DISCORD_BOT_TOKEN_FILE)token=(await readFile(process.env.DISCORD_BOT_TOKEN_FILE,'utf8')).trim();
if(!/^\d{1,20}$/.test(applicationId??'')||(!values.global&&!/^\d{1,20}$/.test(guildId??''))||!token){console.error('앱 ID·서버 ID와 비공개 봇 토큰이 필요합니다. README의 명령 등록 절차를 확인하세요.');process.exit(2);}
const headers={Authorization:'Bot '+token,'Content-Type':'application/json'};
const identity=await fetch('https://discord.com/api/v10/oauth2/applications/@me',{redirect:'manual',headers,signal:AbortSignal.timeout(15000)});
if(!identity.ok){console.error('봇 인증 실패: HTTP '+identity.status);process.exit(1);}
if((await identity.json()).id!==applicationId){console.error('지정한 앱의 토큰이 아닙니다. 명령을 등록하지 않았습니다.');process.exit(1);}
// 운영 명령을 갱신한 뒤 종료한 이름만 지정 범위에서 제거한다.
const commands=[
  {name:'채널',description:'게시글·리셋 확인 알림의 채널을 각각 설정하거나 끕니다.',type:1,default_member_permissions:'32',contexts:[0],integration_types:[0],options:[{type:3,name:'종류',description:'설정할 알림 종류 (생략하면 둘 다)',required:false,choices:[{name:'Tibo 게시글',value:'posts'},{name:'리셋 확인',value:'resets'},{name:'Tibo 게시글과 리셋 확인',value:'both'},{name:'X 브리핑',value:'briefing'}]},{type:7,name:'채널',description:'알림을 받을 텍스트 채널',required:false,channel_types:[0,5]},{type:5,name:'끄기',description:'선택한 종류의 알림 끄기',required:false},{type:3,name:'계정',description:'브리핑에 포함할 X 계정 전체 목록 (쉼표로 구분, 최대 11개)',max_length:200,required:false}]},
  {name:'브리핑',description:'Daily News의 수신 여부와 전용 채널을 설정합니다.',type:1,default_member_permissions:'32',contexts:[0],integration_types:[0],options:[
    {type:1,name:'채널',description:'Daily News를 켜고 전용 수신 채널을 지정합니다.',options:[
      {type:7,name:'채널',description:'브리핑을 받을 채널',required:true,channel_types:[0,5]},
    ]},
    {type:1,name:'켜기',description:'지정한 브리핑 채널 또는 Tibo 게시글 채널에서 Daily News를 받습니다.'},
    {type:1,name:'끄기',description:'이 서버의 Daily News 발송을 중지합니다.'},
  ]},
  {name:'상태',description:'자동 새 글 알림의 최근 수집 시각과 처리 상태를 확인합니다.',type:1},
];
const commandsUrl=`https://discord.com/api/v10/applications/${applicationId}${values.global?'':`/guilds/${guildId}`}/commands`;
const existingResponse=await fetch(commandsUrl,{redirect:'manual',headers,signal:AbortSignal.timeout(15000)});
if(!existingResponse.ok){console.error('기존 명령 조회 실패: HTTP '+existingResponse.status);process.exit(1);}
const existing=await existingResponse.json();
for(const command of commands){
if(!values.global){delete command.contexts;delete command.integration_types;}
// 기존 명령 ID를 유지하면 서버가 설정한 명령별 권한도 이름 변경에 따라간다.
const previous=command.name==='채널'&&!existing.some(entry=>entry.type===1&&entry.name==='채널')?existing.find(entry=>entry.type===1&&entry.name==='알림설정'):null;
const response=await fetch(previous?`${commandsUrl}/${previous.id}`:commandsUrl,{
  method:previous?'PATCH':'POST',redirect:'manual',headers,signal:AbortSignal.timeout(15000),
  body:JSON.stringify(command),
});
if(!response.ok){console.error('명령 등록 실패: HTTP '+response.status);process.exit(1);}
const registered=await response.json();
if(previous)previous.name=registered.name;
console.log(JSON.stringify({commandId:registered.id,name:registered.name,httpStatus:response.status}));
}
for(const retired of existing.filter(command=>command.type===1&&['검증','알림설정'].includes(command.name))){
  const removed=await fetch(`${commandsUrl}/${retired.id}`,{method:'DELETE',redirect:'manual',headers,signal:AbortSignal.timeout(15000)});
  if(!removed.ok){console.error('이전 명령 제거 실패: HTTP '+removed.status);process.exit(1);}
  console.log(JSON.stringify({removed:retired.name,httpStatus:removed.status}));
}
