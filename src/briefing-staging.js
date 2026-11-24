// 운영 Gateway·명령·감시 작업을 연결하지 않는 테스트 서버 전용 진입점.
import {scheduleBriefings,processBriefJob} from './briefing.js';
import {validId} from './discord-api.js';

function isolated(env) {
  return validId(env.X_NEWS_TEST_GUILD_ID) && validId(env.X_NEWS_TEST_CHANNEL_ID);
}

export default {
  async scheduled(controller,env) {
    if(!isolated(env))throw new Error('Staging destination missing');
    await scheduleBriefings(env,controller.scheduledTime);
  },
  async queue(batch,env) {
    if(!isolated(env))throw new Error('Staging destination missing');
    for(const message of batch.messages){
      if(message.body?.kind==='brief-send' && message.body.guild!==env.X_NEWS_TEST_GUILD_ID)message.ack();
      else if(!await processBriefJob(message,env))message.ack();
    }
  },
};
