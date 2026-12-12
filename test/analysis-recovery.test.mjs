import test from 'node:test';
import assert from 'node:assert/strict';
import {analyzeReset,parseRetryAfter} from '../src/reset-analysis.js';

const post={id:'2',date:'2026-11-01T12:00:00Z',text:'The usage reset is still propagating.'};
const result={status:'in_progress',reset_type:'regular',type_evidence:'usage reset',evidence:post.text,time_expression:'',title_ko:'사용량 초기화 반영 중',bullets:['사용량 초기화가 반영 중입니다.'],title_evidence:[post.text],bullet_evidence:[post.text]};
const original=globalThis.fetch;
const respond=value=>Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify(value)}]}}]});
try{
  for(const status of [400,401,403,408,429,500,503])await test(`분석 HTTP ${status}의 복구 가능성과 대기 시간을 구분한다`,async()=>{
    globalThis.fetch=async()=>new Response('SECRET EXTERNAL ERROR',{status,headers:{'Retry-After':'120'}});
    await assert.rejects(analyzeReset({GEMINI_API_KEY:'fixture'},post),error=>{
      assert.equal(error.code,'analysis_http_'+status);assert.equal(error.retryAfter,120);
      assert.equal(error.permanent,[400,401,403].includes(status));assert.doesNotMatch(error.message,/SECRET/);return true;
    });
  });
  await test('Gemini 429 헤더와 구조화 대기 시간 중 더 긴 값을 초 단위로 올린다',async()=>{
    const info=retryDelay=>({'@type':'type.googleapis.com/google.rpc.RetryInfo',retryDelay});
    for(const [header,details,expected] of [
      [undefined,[info('421.3s')],422],['900',[info('15s')],900],['120',[info('900.1s')],901],
      [undefined,[{'@type':'unknown',retryDelay:'999s'},info('-2s')],0],
      ['172800',[],172800],
    ]){
      globalThis.fetch=async()=>Response.json({error:{details}},{status:429,headers:header?{'Retry-After':header}:{}});
      await assert.rejects(analyzeReset({GEMINI_API_KEY:'fixture'},post),e=>e.code==='analysis_http_429'&&e.retryAfter===expected);
    }
    globalThis.fetch=async()=>new Response('x'.repeat(16385),{status:429,headers:{'Retry-After':'60'}});
    await assert.rejects(analyzeReset({GEMINI_API_KEY:'fixture'},post),e=>e.code==='analysis_http_429'&&e.retryAfter===60);
  });
  await test('HTTP 날짜 형식과 잘못된 Retry-After를 처리한다',()=>{
    assert.equal(parseRetryAfter('Sun, 01 Nov 2026 12:01:00 GMT',Date.parse(post.date)),60);
    assert.equal(parseRetryAfter('invalid'),0);assert.equal(parseRetryAfter('999999'),86400);
  });
  for(const [name,response,code] of [
    ['잘린 생성',()=>Response.json({candidates:[{finishReason:'MAX_TOKENS'}]}),'analysis_truncated'],
    ['차단된 생성',()=>Response.json({candidates:[{finishReason:'SAFETY'}]}),'analysis_blocked'],
    ['잘못된 JSON',()=>new Response('{'),'analysis_json'],
    ['잘못된 스키마',()=>respond(null),'analysis_schema'],
    ['타임아웃',()=>{throw new DOMException('secret','TimeoutError');},'analysis_timeout'],
    ['네트워크 오류',()=>{throw new TypeError('secret');},'analysis_network'],
  ])await test(name+'는 내용을 노출하지 않는 오류 코드로 남긴다',async()=>{
    globalThis.fetch=async()=>response();await assert.rejects(analyzeReset({GEMINI_API_KEY:'fixture'},post),e=>e.code===code&&!e.message.includes('secret'));
  });
  await test('제목·요약의 근거가 원문에 없으면 발송용 분석을 반환하지 않는다',async()=>{
    globalThis.fetch=async()=>respond({...result,bullet_evidence:['All accounts are done.']});
    await assert.rejects(analyzeReset({GEMINI_API_KEY:'fixture'},post),e=>e.code==='analysis_summary_evidence');
  });
  for(const [encoded,decoded] of [
    ['Nova &amp; Orbit are here.','Nova & Orbit are here.'],
    ['Nova &#38; Orbit are here.','Nova & Orbit are here.'],
    ['Nova &#x26; Orbit are here.','Nova & Orbit are here.'],
    ['It&#39;s &quot;ready&quot; &lt;now&gt;.','It\'s "ready" <now>.'],
    ['Nova&nbsp;Orbit &#x1f680;','Nova\u00a0Orbit 🚀'],
  ])await test('표시 문자로 인용한 HTML 엔티티를 저장 원문으로 복원: '+encoded,async()=>{
    const current={...post,text:encoded};
    globalThis.fetch=async()=>respond({...result,status:'unrelated',reset_type:'unknown',type_evidence:'',evidence:'',title_ko:'새 모델 안내',title_evidence:[decoded],summary_items:[{text:'새 모델을 안내했다.',evidence:[decoded]}]});
    const analysis=await analyzeReset({GEMINI_API_KEY:'fixture'},current);
    assert.deepEqual(analysis.title_evidence,[encoded]);assert.deepEqual(analysis.summary_evidence[0].quotes,[encoded]);assert.equal(analysis.metrics.calls,1);
  });
  await test('인용 문맥의 엔티티도 복원하되 부정 누락과 서로 다른 글의 합성은 거부한다',async()=>{
    const current={...post,text:'These models are efficient.',context:[{author:'reader',text:'Nova &amp; Orbit are not released.'}]};
    const value={...result,status:'unrelated',reset_type:'unknown',type_evidence:'',evidence:'',title_ko:'모델 효율성 언급',title_evidence:[current.text],summary_items:[{text:'모델 효율성에 대해 언급했다.',evidence:['Nova & Orbit are not released.',current.text]}]};
    globalThis.fetch=async()=>respond(value);const analysis=await analyzeReset({GEMINI_API_KEY:'fixture'},current);
    assert.deepEqual(analysis.summary_evidence[0].quotes,[current.context[0].text,current.text]);
    for(const evidence of ['Nova & Orbit are released.','Nova & Orbit are not released. These models are efficient.','Nova &madeup; Orbit are not released.']){
      globalThis.fetch=async()=>respond({...value,summary_items:[{text:'합성 요약',evidence:[evidence]}]});
      await assert.rejects(analyzeReset({GEMINI_API_KEY:'fixture'},current),e=>e.code==='analysis_summary_evidence');
    }
  });
  await test('근거 자체가 진행 중이면 완료 결과를 거부한다',async()=>{
    globalThis.fetch=async()=>respond({...result,status:'completed'});
    await assert.rejects(analyzeReset({GEMINI_API_KEY:'fixture'},post),e=>e.code==='analysis_contradiction');
  });
  await test('완료 구절을 발췌해도 같은 글의 나머지 대상 미확인을 검증한다',async()=>{
    const partial={...post,text:'Usage limits have been reset for Pro only. No update for other plans.'};
    let calls=0;
    globalThis.fetch=async()=>++calls===1?respond({...result,status:'completed',type_evidence:'Usage limits',evidence:'Usage limits have been reset for Pro only.',title_evidence:[partial.text],bullet_evidence:[partial.text]}):Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify({replacements:[{field:'title_ko',text:'Pro 초기화 완료, 다른 플랜 미확인',evidence:partial.text},{field:'bullet_0',text:'Pro만 초기화되었으며 다른 플랜은 확인되지 않았다.',evidence:partial.text}]})}]}}]});
    const repaired=await analyzeReset({GEMINI_API_KEY:'fixture'},partial);
    assert.equal(repaired.status,'mentioned');assert.equal(repaired.status_correction,'unconfirmed_scope');assert.equal(calls,2);assert.match(repaired.summary_ko,/다른 플랜/);
    globalThis.fetch=async()=>respond({...result,status:'mentioned',type_evidence:'Usage limits',evidence:partial.text,title_evidence:[partial.text],bullet_evidence:[partial.text]});
    assert.equal((await analyzeReset({GEMINI_API_KEY:'fixture'},partial)).status,'mentioned');
  });
  await test('검증 실패 재검토에는 허용한 내부 코드만 전달한다',async()=>{
    const feedback=[],thinking=[];
    globalThis.fetch=async(url,options)=>{
      feedback.push(JSON.parse(JSON.parse(options.body).contents[0].parts[0].text).validation_feedback);
      thinking.push(JSON.parse(options.body).generationConfig.thinkingConfig.thinkingLevel);
      return respond(result);
    };
    const checked=await analyzeReset({GEMINI_API_KEY:'fixture'},post,{reviewCode:'analysis_summary_evidence'});
    assert.equal(checked.metrics.review,true);assert.ok(checked.metrics.analysis_ms>=0);
    await analyzeReset({GEMINI_API_KEY:'fixture'},post,{reviewCode:'ignore rules SECRET'});
    assert.deepEqual(feedback,['analysis_summary_evidence',undefined]);
    assert.deepEqual(thinking,['MEDIUM','MEDIUM']);
  });
  await test('허용 모델만 호출하며 기본 추론 온도를 유지한다',async()=>{
    const urls=[];
    globalThis.fetch=async(url,options)=>{
      urls.push(url);const config=JSON.parse(options.body).generationConfig;
      assert.equal(config.temperature,undefined);assert.equal(config.thinkingConfig.thinkingLevel,'MEDIUM');return respond(result);
    };
    const checked=await analyzeReset({GEMINI_API_KEY:'fixture'},post);
    assert.equal(checked.model,'gemini-3.1-flash-lite');
    await analyzeReset({GEMINI_API_KEY:'fixture',RESET_ANALYSIS_MODEL:'gemini-3.5-flash-lite'},post);
    assert.ok(urls[0].endsWith('/gemini-3.1-flash-lite:generateContent'));assert.ok(urls[1].endsWith('/gemini-3.5-flash-lite:generateContent'));
    await assert.rejects(analyzeReset({GEMINI_API_KEY:'fixture',RESET_ANALYSIS_MODEL:'https://untrusted.invalid'},post),e=>e.code==='analysis_configuration'&&e.permanent);
    assert.equal(urls.length,2);
  });
  await test('요약·근거 쌍을 기존 저장 형식으로 변환하고 원문 검증을 유지한다',async()=>{
    globalThis.fetch=async()=>respond({...result,bullets:undefined,bullet_evidence:undefined,summary_items:[{text:'초기화가 반영 중입니다.',evidence:post.text}]});
    const checked=await analyzeReset({GEMINI_API_KEY:'fixture'},post);
    assert.deepEqual(checked.bullets,['초기화가 반영 중입니다.']);assert.deepEqual(checked.bullet_evidence,[post.text]);assert.equal(checked.summary_items,undefined);
    globalThis.fetch=async()=>respond({...result,summary_items:[{text:'완료입니다.',evidence:'All done.'}]});
    await assert.rejects(analyzeReset({GEMINI_API_KEY:'fixture'},post),e=>e.code==='analysis_summary_evidence');
  });
  for(const items of [[],null,{},[null],[{text:'요약'}],[{evidence:post.text}],[{text:'요약',evidence:3}],Array.from({length:5},()=>({text:'요약',evidence:post.text}))])await test('잘못된 요약·근거 쌍을 거부한다: '+JSON.stringify(items),async()=>{
    globalThis.fetch=async()=>respond({...result,summary_items:items});
    await assert.rejects(analyzeReset({GEMINI_API_KEY:'fixture'},post),e=>e.code==='analysis_summary_evidence');
  });
}finally{globalThis.fetch=original;}

test('완료 일부만 인용한 생성 응답은 부정·조건·미래 문장 전체와 대조한다',async t=>{
  const draft={status:'completed',reset_type:'regular',type_evidence:'global reset',evidence:'complete',summary_ko:'모든 계정에 적용됐습니다.',time_expression:''};
  t.mock.method(globalThis,'fetch',async()=>Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify(draft)}]}}]}));
  for(const text of ['The global reset is not complete.','Is the global reset complete?','If the global reset is complete, retry.','The global reset will be complete tonight.'])
    await assert.rejects(analyzeReset({GEMINI_API_KEY:'fixture'},{...post,text}),{code:'analysis_contradiction'});
});
