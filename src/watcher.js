export {sendNotification} from './notifications.js';
import {seedLegacyGuild,pendingSetupJobs} from './guild-settings.js';
import {queueDeliveries,queuePostNotification,pendingDeliveries,processDeliveryJob} from './deliveries.js';
import {collectTimelinePage,compareTiboHead} from './collector.js';
import {tiboFeedIds,verifiedTiboPost} from './tibo-feed.js';
import {analyzeReset,literalReplyAnalysis,resetNotification,postNotification} from './reset-analysis.js';
import {acquirePoll,recordPage,pendingJobs,claimPost,advancePost,retryPost,analysisRetryPolicy,reserveAnalysis,deferAnalysis,resolveQuoteContext} from './watch-store.js';

const log=data=>console.log(JSON.stringify({service:'tibo-bot',...data}));
export const watchEnabled=env=>env.WATCH_ENABLED==='true';

async function dispatchPending(env) {
  const groups=await Promise.all([pendingJobs(env.DB,Date.now()),pendingDeliveries(env.DB,Date.now(),env.SITE_RESETS_ENABLED==='true')]);
  const jobs=groups.flat();
  if(jobs.length)await env.PROBE_JOBS.sendBatch(jobs);
}

async function checkTiboFeed(env,now,rssIds) {
  const state=await env.DB.prepare('SELECT baseline_id FROM watch_state WHERE id=1').first();
  if(!state?.baseline_id)return;
  let siteIds=[];
  if(env.SITE_RESETS_ENABLED==='true'){
    try{siteIds=await tiboFeedIds(now);}
    catch(error){
      if(!rssIds.length)throw error;
      log({event:'watch-feed-check-failed'});
    }
  }
  // 사이트와 RSS에 같은 글이 있더라도 조회 예산과 검증 순서를 한 번만 사용한다.
  const ids=[...new Set([...siteIds,...rssIds])].filter(id=>BigInt(id)>BigInt(state.baseline_id));
  if(!ids.length)return;
  const {results}=await env.DB.prepare('SELECT id FROM watched_posts WHERE id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(ids)).all();
  const missing=ids.filter(id=>!results.some(row=>row.id===id));
  // 삭제되거나 확인할 수 없는 글이 뒤의 후보를 영구히 막지 않게 한다.
  const offset=missing.length>4?Math.floor(now/300000)*4%missing.length:0;
  const signal=AbortSignal.timeout(12000);
  const posts=[];
  for(const id of missing.slice(offset).concat(missing.slice(0,offset)).slice(0,4)){
    if(signal.aborted)break;
    try{
      const post=await verifiedTiboPost(id,signal,env.X_PROFILE_IDS?.thsottiaux);
      if(post)posts.push(post);
    }catch{continue;}
  }
  // 일부 글만 담긴 피드이므로 기본 목록의 기준점, 복구 커서, 성공 시각은 건드리지 않는다.
  const added=posts.length?(await recordPage(env.DB,posts,now,false)).added:0;
  log({event:'watch-feed-check',candidates:missing.length,verified:posts.length,added});
  return added;
}

async function poll(env,job) {
  const token=crypto.randomUUID();
  const state=await acquirePoll(env.DB,Date.now(),token);
  if(!state)return;
  let rssIds=[];
  try{
    await seedLegacyGuild(env);
    await dispatchPending(env);
    const setupJobs=await pendingSetupJobs(env.DB,Date.now());
    if(setupJobs.length)await env.PROBE_JOBS.sendBatch(setupJobs);
    let pending=await env.DB.prepare('SELECT cursor,newest FROM tibo_page_recovery WHERE id=1').first();
    // 기준점은 마지막 페이지까지 저장한 뒤 이동한다. 중간에 중단되면 동일 페이지를 다시 읽어도 글 ID로 중복 제거된다.
    for(let step=0;step<2;step++){
      let page;
      try{page=await collectTimelinePage(env.NITTER_BASE_URL,pending?.cursor,undefined,{profileId:env.X_PROFILE_IDS?.thsottiaux,db:env.DB,highWater:state.high_water_id});}
      catch(error){
        if(pending && /^(?:Post source unavailable: (?:400|404|410)|Post source returned no complete post)$/.test(error.message)){
          await env.DB.prepare('DELETE FROM tibo_page_recovery WHERE cursor=? AND EXISTS(SELECT 1 FROM watch_state WHERE id=1 AND poll_token=?)').bind(pending.cursor,token).run();
        }
        throw error;
      }
      const result=await recordPage(env.DB,page.posts,Date.now(),false);
      const newest=page.posts.reduce((max,p)=>BigInt(p.id)>BigInt(max)?p.id:max,pending?.newest??result.cutoff);
      const tail=page.posts.filter(p=>!p.pinned&&!p.threadParent).at(-1);
      // RSS에는 다음 장이 없다. 이전 확인 지점까지 이어지지 않으면 새 글만 저장하고 복구를 계속한다.
      if(page.snapshot&&!result.baseline&&(!tail||BigInt(tail.id)>BigInt(result.cutoff)))throw new Error('Timeline gap');
      const more=!result.baseline&&page.nextCursor&&(!tail||BigInt(tail.id)>BigInt(result.cutoff));
      if(more && page.nextCursor===pending?.cursor){
        await env.DB.prepare('DELETE FROM tibo_page_recovery WHERE cursor=? AND EXISTS(SELECT 1 FROM watch_state WHERE id=1 AND poll_token=?)').bind(pending.cursor,token).run();
        throw new Error('Timeline cursor did not advance');
      }
      // 임대가 만료된 앞선 Worker가 다음 Worker의 진행 위치를 덮어쓰지 못하게 한다.
      const owns='EXISTS(SELECT 1 FROM watch_state WHERE id=1 AND poll_token=?)';
      if(more){
        await env.DB.prepare('INSERT INTO tibo_page_recovery SELECT 1,?,? WHERE '+owns+
          ' ON CONFLICT(id) DO UPDATE SET cursor=excluded.cursor,newest=excluded.newest').bind(page.nextCursor,newest,token).run();
        pending={cursor:page.nextCursor,newest};
      }else{
        await env.DB.batch([
          env.DB.prepare('DELETE FROM tibo_page_recovery WHERE '+owns).bind(token),
          env.DB.prepare('UPDATE watch_state SET high_water_id=?,last_success=?,last_error=NULL WHERE id=1 AND poll_token=?').bind(newest,Date.now(),token),
        ]);
      }
      log({event:'watch-poll',source:page.source,baseline:result.baseline,added:result.added,more:Boolean(more)});
      if(!more){
        if(step===0&&!pending&&!result.baseline&&!result.added&&new Date(job.scheduledTime).getUTCMinutes()%5===0){
          let extra;
          try{extra=await compareTiboHead(page,env.DB);}
          catch{log({event:'watch-head-check-failed'});}
          rssIds=extra?.candidateIds??[];
          if(extra?.posts.length){
            const checked=await recordPage(env.DB,extra.posts,Date.now(),false);
            log({event:'watch-head-check',added:checked.added});
          }
        }
        break;
      }
    }
    await dispatchPending(env);
  }catch{
    await env.DB.prepare('UPDATE watch_state SET last_error=? WHERE id=1 AND poll_token=?').bind('poll_failed',token).run();
    throw new Error('Watch poll failed');
  }finally{
    // 기본 목록의 직접 연결 문맥을 먼저 저장하고, 실패했을 때도 보조 목록과 대기열은 유지한다.
    if(rssIds.length||(env.SITE_RESETS_ENABLED==='true'&&new Date(job.scheduledTime).getUTCMinutes()%5===0)){
      try{if(await checkTiboFeed(env,Date.now(),rssIds))await dispatchPending(env);}
      catch{log({event:'watch-feed-check-failed'});}
    }
    await env.DB.prepare('UPDATE watch_state SET poll_lease_until=0,poll_token=NULL WHERE id=1 AND poll_token=?').bind(token).run();
  }
}

async function processPostStage(env,job) {
  const token=crypto.randomUUID();
  const row=await claimPost(env.DB,job.postId,job.phase,Date.now(),token);
  if(!row)return;
  let next;
  try{
    const post={id:row.id,text:row.body,date:row.published_at,context:JSON.parse(row.context_json??'[]')};
    if(row.phase==='link'){
      // 짧은 완료 공지와 오탈자도 누락하지 않도록 모든 미분석 새 글을 판별한다.
      const needsAnalysis=!row.analysis_json;
      if(needsAnalysis){
        next='analyze';await advancePost(env.DB,row,token,next);
      }else{
        await queuePostNotification(env,row,postNotification(post,JSON.parse(row.analysis_json)),'link');
        next='done';await advancePost(env.DB,row,token,next);
        await dispatchPending(env);
      }
    }else if(row.phase==='analyze'){
      let analysis=literalReplyAnalysis(post);
      if(!analysis){
        const limit=Math.min(100,Math.max(1,Number(env.RESET_ANALYSIS_DAILY_LIMIT)||100));
        if(!await reserveAnalysis(env.DB,Date.now(),limit)){
          await queueDeliveries(env,row,`https://x.com/thsottiaux/status/${row.id}`,'link');
          await deferAnalysis(env.DB,row,token,Date.now());await dispatchPending(env);log({event:'watch-analysis-budget'});return;
        }
        analysis=await analyzeReset(env,await resolveQuoteContext(env.DB,post),{reviewCode:row.last_error,reserveReview:()=>reserveAnalysis(env.DB,Date.now(),limit)});
      }
      next=analysis.status==='unrelated'?'link':'reset';
      await advancePost(env.DB,row,token,next,{analysis});
      log({event:'watch-analysis',postId:row.id,analysis_ms:analysis.metrics?.analysis_ms,review:analysis.metrics?.review,ai_calls:analysis.metrics?.calls,summary_review:analysis.metrics?.summary_review,inputTokens:analysis.usage?.promptTokenCount,outputTokens:analysis.usage?.candidatesTokenCount,thinkingTokens:analysis.usage?.thoughtsTokenCount,discovery_to_analysis_ms:Date.now()-row.discovered_at,status:analysis.status,timeResolved:Boolean(analysis.time),totalTokens:analysis.usage?.totalTokenCount});
    }else if(row.phase==='reset'){
      const content=resetNotification(post,JSON.parse(row.analysis_json));
      if(!content)throw new Error('Reset notification missing');
      await queuePostNotification(env,row,content,'reset');
      next='done';await advancePost(env.DB,row,token,next);
      await dispatchPending(env);
    }
    log({event:'watch-post',phase:row.phase,next});
  }catch(error){
    if(row.phase==='analyze'){
      await queueDeliveries(env,row,`https://x.com/thsottiaux/status/${row.id}`,'link');
      await dispatchPending(env);
    }
    const policy=analysisRetryPolicy(row,error);
    if(row.phase==='analyze'&&policy.terminal){
      next='link';await advancePost(env.DB,row,token,next,{analysis:{status:'unavailable',failure_code:error.code??'processing_failed'}});
      log({event:'watch-analysis-fallback',postId:row.id,code:error.code??'processing_failed',analysis_ms:error.durationMs,ai_calls:error.calls});
    }else{
      const action=await retryPost(env.DB,row,token,Date.now(),error);
      log({event:'watch-post',postId:row.id,phase:row.phase,action,code:error.code??'processing_failed',analysis_ms:error.durationMs,ai_calls:error.calls,recovery:policy.recovery});
      if(action==='retry'&&row.phase==='analyze'&&!policy.recovery){
        // 짧은 지연만 Queue에 넣는다. 장기 대기와 발행 실패는 Cron이 next_attempt로 복구한다.
        try{await env.PROBE_JOBS.send({kind:'watch-post',postId:row.id,phase:row.phase},{delaySeconds:policy.delaySeconds});}
        catch{log({event:'watch-dispatch-deferred'});}
      }
      return;
    }
  }
  return next;
}
async function processPost(env,job) {
  // 단계별 저장·재획득을 유지하면서 Queue 대기를 줄인다. 중복 실행은 claim으로 차단한다.
  for(let step=0;step<3;step++){
    const next=await processPostStage(env,job);
    if(!next||next==='done')return;
    job={kind:'watch-post',postId:job.postId,phase:next};
  }
  try{await env.PROBE_JOBS.send(job);}catch{log({event:'watch-dispatch-deferred'});}
}

async function replayPost(env,postId) {
  if(!/^\d{1,20}$/.test(postId??''))throw new Error('Invalid replay post');
  const page=await collectTimelinePage(env.NITTER_BASE_URL,null,undefined,{profileId:env.X_PROFILE_IDS?.thsottiaux,db:env.DB});
  const post=page.posts.find(post=>post.id===postId);
  if(!post)throw new Error('Replay post not on current timeline');
  // 계정 관리 권한이 필요한 Queue에서 지정한 실제 글만 재수집한다. 완료 이력은 덮어쓰지 않는다.
  await env.DB.prepare("INSERT OR IGNORE INTO watched_posts (id,body,published_at,phase,discovered_at,context_json) VALUES (?,?,?,'link',?,?)")
    .bind(post.id,post.text,post.date,Date.now(),JSON.stringify(post.context??[])).run();
  await dispatchPending(env);
  log({event:'watch-replay',found:true});
}

async function reviewBankedPost(env,postId) {
  if(!/^\d{1,20}$/.test(postId??''))throw new Error('Invalid banked review post');
  const row=await env.DB.prepare("SELECT * FROM watched_posts WHERE id=? AND phase='done' AND lease_until=0").bind(postId).first();
  if(!row)return;
  const previous=JSON.parse(row.analysis_json??'null');
  // 관리자 Queue의 명시적 요청에만 적용한다. 사이트 표시는 완료 판단에 전달하지 않는다.
  if(previous?.banked_review_version===1||previous?.reset_type!=='banked'||!['in_progress','mentioned'].includes(previous.status)||!/^Banked\s+[1-9]\d*\s*\/\s*[1-9]\d*[.!]?$/i.test(row.body.trim()))return;
  if(!await reserveAnalysis(env.DB,Date.now(),Math.min(100,Math.max(1,Number(env.RESET_ANALYSIS_DAILY_LIMIT)||100))))throw new Error('Review analysis budget');
  const post=await resolveQuoteContext(env.DB,{id:row.id,text:row.body,date:row.published_at,context:JSON.parse(row.context_json??'[]')});
  const analysis={...await analyzeReset(env,post,{reserveReview:()=>reserveAnalysis(env.DB,Date.now(),Math.min(100,Math.max(1,Number(env.RESET_ANALYSIS_DAILY_LIMIT)||100)))}),banked_review_version:1,banked_review_id:crypto.randomUUID()};
  const saved=JSON.stringify(analysis),content=postNotification(post,analysis);
  // 읽은 뒤 분석이 바뀌었다면 덮어쓰지 않는다. 기존 메시지 ID를 보존해 수정 발송한다.
  await env.DB.batch([
    env.DB.prepare("UPDATE watched_posts SET analysis_json=? WHERE id=? AND phase='done' AND lease_until=0 AND analysis_json=?").bind(saved,row.id,row.analysis_json),
    env.DB.prepare("UPDATE post_deliveries SET content=?,phase='pending',attempts=0,next_attempt=0,last_error=NULL WHERE post_id=? AND kind IN ('link','reset') AND phase='done' AND message_id IS NOT NULL AND lease_until=0 AND EXISTS(SELECT 1 FROM watched_posts WHERE id=? AND analysis_json=?)").bind(content,row.id,row.id,saved),
  ]);
  await dispatchPending(env);
  log({event:'watch-banked-reviewed',status:analysis.status});
}

async function reanalyzePost(env,postId) {
  if(!/^\d{1,20}$/.test(postId??''))throw new Error('Invalid reanalysis post');
  const page=await collectTimelinePage(env.NITTER_BASE_URL,null,undefined,{profileId:env.X_PROFILE_IDS?.thsottiaux,db:env.DB}).catch(()=>null);
  const post=page?.posts.find(source=>source.id===postId)??await verifiedTiboPost(postId,AbortSignal.timeout(12000));
  if(!post)throw new Error('Reanalysis post not verified');
  // 관리자 Queue의 지정 글 한 건만 재분석한다. 기존 링크 메시지를 수정하므로 중복 발송하지 않는다.
  await env.DB.prepare("UPDATE watched_posts SET body=?,published_at=?,context_json=?,phase='analyze',attempts=0,next_attempt=0,last_error=NULL WHERE id=? AND phase='done' AND message_id IS NOT NULL AND reset_message_id IS NULL AND analysis_json IS NULL AND lease_until=0")
    .bind(post.text,post.date,JSON.stringify(post.context??[]),post.id).run();
  await dispatchPending(env);
  log({event:'watch-reanalyze'});
}

export async function scheduleWatch(env) {
  if(watchEnabled(env))await env.PROBE_JOBS.send({kind:'watch-poll'});
}

export async function processWatchJob(message,env) {
  const job=message.body;
  if(job?.kind==='watch-delivery')return processDeliveryJob(message,env);
  if(!['watch-poll','watch-post','watch-replay','watch-reanalyze'].includes(job?.kind))return false;
  if(!watchEnabled(env)){message.ack();return true;}
  try{
    if(job.kind==='watch-poll')await poll(env,job);
    else if(job.kind==='watch-reanalyze'){if(job.reviewBanked===true)await reviewBankedPost(env,job.postId);else await reanalyzePost(env,job.postId);}
    else if(job.kind==='watch-replay')await replayPost(env,job.postId);
    else await processPost(env,job);
    message.ack();
  }catch{
    log({event:'watch-job-failed',kind:job.kind});
    // 다음 Cron이 수집과 D1 미완료 작업을 재개하므로 동일 수집원을 즉시 두드리지 않는다.
    if(job.reviewBanked===true&&message.attempts<3)message.retry({delaySeconds:600});
    else if(job.cursor&&message.attempts<3)message.retry({delaySeconds:60});else message.ack();
  }
  return true;
}
