import test from 'node:test';
import assert from 'node:assert/strict';
import {analyzeReset,postNotification,resetNotification} from '../src/reset-analysis.js';
import {resolveQuoteContext} from '../src/watch-store.js';
import {verifySiteReset} from '../src/site-reset-verification.js';

const date='2026-11-01T06:00:00Z';
const post={id:'300',date,text:'Agreed.',context:[{id:'200',author:'someone',relation:'quote',text:'Usage reset tomorrow at 9am PST.',date}]};
const base={status:'unrelated',reset_type:'unknown',type_evidence:'',title_ko:'앞선 제안에 동의',bullets:['Tibo가 인용된 제안에 동의했다.'],evidence:'',time_expression:''};
const originalFetch=globalThis.fetch;
let output=base;
try{
  globalThis.fetch=async(url,options)=>{
    const input=JSON.parse(JSON.parse(options.body).contents[0].parts[0].text);
    if(input.context)assert.deepEqual(input.context,post.context);
    const value=input.context?output:{reading:'needs_context',title_ko:'',summary_ko:'',evidence:''};
    return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify(value)}]}}]});
  };
  await test('요약 요청에 타인 원문과 작성자·관계를 전달한다',async()=>{
    const result=await analyzeReset({GEMINI_API_KEY:'fixture'},post);
    assert.equal(result.status,'unrelated');assert.deepEqual(result.bullets,base.bullets);
  });
  await test('타인 원문만 초기화 근거로 선택한 모델 결과는 거부한다',async()=>{
    output={...base,status:'scheduled',evidence:'Usage reset',time_expression:'tomorrow at 9am PST'};
    await assert.rejects(analyzeReset({GEMINI_API_KEY:'fixture'},post),/Reset evidence missing/);
  });
  await test('현재 글의 예정 근거가 있어도 타인의 시각을 환산하지 않는다',async()=>{
    output={...base,status:'scheduled',evidence:'We will reset usage.',time_expression:'tomorrow at 9am PST'};
    const result=await analyzeReset({GEMINI_API_KEY:'fixture'},{...post,text:'We will reset usage.'});
    assert.equal(result.time,null);assert.equal(result.time_expression,'');
  });
  await test('완료가 현재 글에 있어도 타인 문장만으로 유형을 확정하지 않는다',async()=>{
    output={...base,status:'completed',reset_type:'regular',evidence:'Finished.',type_evidence:'Usage reset'};
    await assert.rejects(analyzeReset({GEMINI_API_KEY:'fixture'},{...post,text:'Finished.'}),/Reset type evidence missing/);
  });
}finally{globalThis.fetch=originalFetch;}

const parentText='Did everyone receive two extra quota resets this week?';
const reply=text=>({id:'305',date,text,context:[{id:'304',author:'fixturereader',relation:'thread',date,text:parentText}]});
function summary(text,title,bullet){
  return {status:'unrelated',reset_type:'unknown',type_evidence:'',evidence:'',time_expression:'',
    title_ko:title,title_evidence:[text],summary_items:[{text:bullet,evidence:[parentText,text]}]};
}
function standalone(text,title,bullet){
  return {reading:'standalone',evidence:text,title_ko:title,summary_ko:bullet};
}
function modelReplies(t,...values){
  const inputs=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const body=JSON.parse(options.body);
    inputs.push(JSON.parse(body.contents[0].parts[0].text));
    assert.ok(values.length,'예정된 횟수보다 모델을 더 호출함');
    return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify(values.shift())}]}}],usageMetadata:{totalTokenCount:25}});
  });
  return inputs;
}

for(const [text,title,bullet,firstEvidence] of [
  ['🧐','🧐로 답한 Tibo','🧐 이모지로 답했다.',parentText],
  ['Our checks run faster now.','점검 속도가 빨라졌다는 Tibo','Tibo는 이제 점검이 더 빠르다고 말했다.','Our checks run faster now.'],
])test('타인의 리셋 주제와 독립된 답변은 일반 알림을 보낸다 '+text,async t=>{
  const post=reply(text),draft=summary(text,'사용량 리셋 언급','사용량 리셋을 언급했다.');
  const edited='@fixturereader가 추가 리셋을 받았는지 물었다. '+bullet;
  const repair={replacements:[{field:'bullet_0',text:edited,evidence:[parentText,text]}]};
  const inputs=modelReplies(t,{...draft,status:'mentioned',evidence:firstEvidence},standalone(text,title,bullet),repair);
  const reserve=t.mock.fn(async()=>true);
  const result=await analyzeReset({GEMINI_API_KEY:'fixture'},post,{reserveReview:reserve});
  assert.equal(inputs.length,3);assert.deepEqual(inputs[0].context,post.context);assert.deepEqual(inputs[1],{text});
  assert.deepEqual(inputs[2].targets.map(target=>target.field),['bullet_0']);
  assert.equal(reserve.mock.callCount(),2);
  assert.equal(result.metrics.calls,3);assert.equal(result.usage.totalTokenCount,75);
  assert.equal(result.status,'unrelated');assert.equal(resetNotification(post,result),null);
  const url='https://x.com/thsottiaux/status/'+post.id;
  assert.equal(postNotification(post,result),`**[${title}](<${url}>)**\n- ${edited}\n${url}`);
});

test('예약 재분석에서 문맥 편집 예산을 소진하면 독립 요약을 유지한다',async t=>{
  const post=reply('Our trace runs quietly.'),value=standalone(post.text,'조용히 실행되는 추적','추적이 조용히 실행된다고 말했다.');
  const inputs=modelReplies(t,value),reserve=t.mock.fn(async()=>false);
  const result=await analyzeReset({GEMINI_API_KEY:'fixture'},post,{reviewCode:'analysis_evidence',reserveReview:reserve});
  assert.equal(reserve.mock.callCount(),1);assert.deepEqual(inputs,[{text:post.text}]);assert.equal(result.metrics.calls,1);
  assert.equal(result.summary_ko,value.summary_ko);assert.equal(result.status,'unrelated');
});

for(const [name,author,evidence] of [
  ['상대 작성자가 없는 편집','누군가',[parentText,'🧐']],
  ['Tibo 반응만 인용한 편집','@fixturereader',['🧐']],
  ['상대 글만 인용한 편집','@fixturereader',[parentText]],
])test('근거가 부족한 문맥 편집은 독립 요약을 유지한다 '+name,async t=>{
  const post=reply('🧐'),value=standalone(post.text,'🧐로 답한 Tibo','🧐로 답했다.');
  const edit={field:'bullet_0',text:author+'의 글에 🧐로 답했다.',evidence};
  const inputs=modelReplies(t,value,{replacements:[edit]});
  const result=await analyzeReset({GEMINI_API_KEY:'fixture'},post,{reviewCode:'analysis_evidence'});
  assert.equal(inputs.length,2);assert.equal(result.metrics.calls,2);
  assert.equal(result.title_ko,value.title_ko);assert.equal(result.summary_ko,value.summary_ko);
  assert.equal(result.status,'unrelated');assert.equal(resetNotification(post,result),null);
});

test('부모가 인용한 제삼자의 글은 답글 문맥 편집에 쓰지 않는다',async t=>{
  const post=reply('🧐');post.context[0].relation='thread-quote';
  const value=standalone(post.text,'🧐로 답한 Tibo','🧐로 답했다.');
  const inputs=modelReplies(t,value);
  const result=await analyzeReset({GEMINI_API_KEY:'fixture'},post,{reviewCode:'analysis_evidence'});
  assert.deepEqual(inputs,[{text:post.text}]);assert.equal(result.summary_ko,value.summary_ko);
});

test('선행 글이 여럿이면 임의의 발언을 답글 대상으로 연결하지 않는다',async t=>{
  const post=reply('🧐');
  post.context.push({id:'303',author:'anotherreader',relation:'thread',date,text:'Which system are you discussing?'});
  const value=standalone(post.text,'🧐로 답한 Tibo','🧐로 답했다.');
  const inputs=modelReplies(t,value);
  const result=await analyzeReset({GEMINI_API_KEY:'fixture'},post,{reviewCode:'analysis_evidence'});
  assert.deepEqual(inputs,[{text:post.text}]);assert.equal(result.summary_ko,value.summary_ko);
});

for(const scheduled of [false,true])test('생략형 완료는 문맥으로 검증한다 '+(scheduled?'예약 재분석':'신규 분석'),async t=>{
  const post=reply('Already applied to every account.');
  const verified={...summary(post.text,'모든 계정에 반영 완료','모든 계정에 이미 적용됐다고 답했다.'),status:'completed',evidence:post.text};
  const needsContext={reading:'needs_context',title_ko:'',summary_ko:'',evidence:''};
  const inputs=scheduled?modelReplies(t,needsContext,verified):modelReplies(t,verified,needsContext);
  const result=await analyzeReset({GEMINI_API_KEY:'fixture'},post,scheduled?{reviewCode:'analysis_evidence'}:{});
  assert.equal(inputs.length,2);assert.deepEqual(inputs[scheduled?0:1],{text:post.text});
  assert.deepEqual(inputs[scheduled?1:0].context,post.context);assert.equal(result.metrics.calls,2);
  assert.equal(result.evidence,post.text);assert.equal(result.status,'completed');
  assert.match(resetNotification(post,result),/초기화 관련 내용 감지/);
});

test('생략형 재검토에서 부모만 제시한 유형은 비우고 현재 발언의 완료 근거를 검증한다',async t=>{
  const post=reply('It went through for everybody.');
  const verified={...summary(post.text,'모두에게 적용 완료','모두에게 적용됐다고 말했다.'),status:'completed',reset_type:'regular',type_evidence:'quota resets',evidence:post.text};
  const needsContext={reading:'needs_context',title_ko:'',summary_ko:'',evidence:''};
  modelReplies(t,needsContext,verified,needsContext,{...verified,evidence:parentText},needsContext,{...verified,type_evidence:'made up type'});
  const run=()=>analyzeReset({GEMINI_API_KEY:'fixture'},post,{reviewCode:'analysis_type_evidence'});
  const result=await run();
  assert.equal(result.status,'completed');assert.equal(result.evidence,post.text);
  assert.equal(result.reset_type,'unknown');assert.equal(result.type_evidence,'');
  await assert.rejects(run,error=>error.code==='analysis_evidence');
  await assert.rejects(run,error=>error.code==='analysis_type_evidence');
});

test('문맥이 필요한 답글의 원래 리셋 근거가 거부됐다면 그 오류를 유지한다',async t=>{
  const post=reply('Every last one of them.');
  const draft={...summary(post.text,'전부라고 답한 Tibo','전부라고 답했다.'),status:'completed',evidence:parentText};
  const inputs=modelReplies(t,draft,{reading:'needs_context',title_ko:'',summary_ko:'',evidence:''});
  await assert.rejects(analyzeReset({GEMINI_API_KEY:'fixture'},post),error=>error.code==='analysis_evidence'&&error.calls===2);
  assert.equal(inputs.length,2);assert.deepEqual(inputs[1],{text:post.text});
});

test('재검토 예산이 소진되면 기존 근거 오류를 보존한다',async t=>{
  const post=reply('🧐'),draft=summary(post.text,'이모지로 답변','🧐로 답했다.');
  const inputs=modelReplies(t,{...draft,status:'mentioned',evidence:parentText});
  const reserve=t.mock.fn(async()=>false);
  await assert.rejects(analyzeReset({GEMINI_API_KEY:'fixture'},post,{reserveReview:reserve}),error=>error.code==='analysis_evidence'&&error.calls===1);
  assert.equal(reserve.mock.callCount(),1);assert.equal(inputs.length,1);
});

for(const [name,overrides] of [
  ['상대방 글을 근거로 사용',{evidence:parentText}],
  ['현재 발언을 일부만 인용',{evidence:'checks'}],
  ['제목에 초기화 완료를 추가',{title_ko:'초기화 완료'}],
  ['요약에 사용량 복원을 추가',{summary_ko:'사용량이 복원됐다고 말했다.'}],
])test('독립 답글 검증에서 발송을 보류한다 '+name,async t=>{
  const post=reply('The checks are faster.');
  const value=standalone(post.text,'더 빨라진 점검','점검이 더 빠르다고 말했다.');
  const inputs=modelReplies(t,{...value,...overrides});
  await assert.rejects(analyzeReset({GEMINI_API_KEY:'fixture'},post,{reviewCode:'analysis_evidence'}),error=>error.code==='analysis_summary_evidence'&&error.calls===1);
  assert.deepEqual(inputs,[{text:post.text}]);
});

test('타인 인용에는 저장된 Tibo 예고 조회를 추가하지 않는다',async()=>{
  const db={prepare(){throw new Error('Unexpected DB read');}};
  assert.deepEqual(await resolveQuoteContext(db,post),post);
});
test('저장 문맥을 보충해도 타인 작성자를 Tibo로 바꾸지 않는다',async()=>{
  let reads=0;
  const db={prepare(){reads++;return {bind(id){assert.equal(id,'200');return {async first(){return {
    context_json:JSON.stringify([{id:'199',author:'someone',text:'A new theme.',date},{id:'198',text:'Legacy Tibo message.',date}]),analysis_json:null,
  };}};}};}};
  const ownQuote={...post,context:[{...post.context[0],author:'thsottiaux'}]};
  const result=await resolveQuoteContext(db,ownQuote);
  assert.equal(reads,1);assert.equal(result.context[1].author,'someone');assert.equal(result.context[2].author,'thsottiaux');
});
test('사이트의 초록색 완료 알림도 타인 문장의 유형 근거를 거부한다',()=>{
  const event={sourceType:'x_post',type:'regular',announcedAt:date};
  const analysis={status:'completed',reset_type:'regular',evidence:'Finished.',type_evidence:'Usage reset'};
  assert.equal(verifySiteReset(event,{...post,text:'Finished.'},analysis).reason,'type_evidence_missing');
  assert.equal(verifySiteReset(event,{...post,text:'Finished.',context:[{...post.context[0],author:'thsottiaux'}]},analysis).verification,'verified');
});
