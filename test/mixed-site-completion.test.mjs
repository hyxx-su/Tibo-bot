import test from 'node:test';
import assert from 'node:assert/strict';
import {verifySiteReset} from '../src/site-reset-verification.js';

const date='2026-12-01T01:02:00Z';
const event={type:'regular',announcedAt:date,sourceType:'timeline_x',observationPostIds:['101']};
const quote={id:'101',via:'200',relation:'quote',author:'thsottiaux',text:'Global reset tomorrow at noon.'};
const schedule='Tomorrow, we reset again.';
const post={id:'200',date,text:'All done. '+schedule,context:[quote]};
const analysis={status:'scheduled',reset_type:'regular',evidence:schedule,type_evidence:'Global reset'};
const check=(e=event,p=post,a=analysis)=>verifySiteReset(e,p,a);

test('같은 작성자의 직접 인용과 독립 사이트 기록은 이번 완료와 다음 예고를 함께 뒷받침한다',()=>{
  assert.deepEqual(check(),{verification:'verified',reason:'x_completion_and_schedule'});
  const primary={...event,sourceType:'x_post'};delete primary.observationPostIds;
  assert.deepEqual(check(primary),check());
  assert.equal(analysis.status,'scheduled');
  assert.equal(check(event,{...post,context:[{...quote,via:undefined}]}).verification,'verified');
});

test('저장형 초기화권 지급과 다음 지급 예고도 정기 사용량 초기화와 구별한다',()=>{
  const future='Another banked reset tomorrow.';
  const grant={...post,text:'The banked reset was credited. '+future,context:[{...quote,text:'Banked reset tomorrow.'}]};
  const ai={...analysis,reset_type:'banked',evidence:future,type_evidence:'banked reset'};
  assert.equal(check({...event,type:'banked'},grant,ai).reason,'x_completion_and_schedule');
  assert.notEqual(check(event,grant,ai).verification,'verified');
});

test('관측과 연결된 X 글은 같은 작성자가 직접 인용한 동일 유형의 이전 예고만 허용한다',()=>{
  for(const changed of [{via:'199'},{relation:'thread'},{relation:'thread-quote'},{author:'other'},{author:undefined},{id:'199'},{text:'Global reset tomorrow?'},
    {text:'Banked reset tomorrow.'},{text:'Global reset of the build system tomorrow.'},{text:'Global reset tomorrow, but only on test accounts.'},{text:'The release is tomorrow.'}]){
    assert.notEqual(check(event,{...post,context:[{...quote,...changed}]}).verification,'verified',JSON.stringify(changed));
  }
  for(const id of ['200','201'])assert.notEqual(check({...event,observationPostIds:[id]},{...post,context:[{...quote,id}]}).verification,'verified');
  for(const ids of [[],null,'101'])assert.notEqual(check({...event,observationPostIds:ids}).verification,'verified');
});

test('무관한 완료와 요청·부정·부분 반영 또는 다음 예고만으로 완료 카드를 보내지 않는다',()=>{
  for(const text of [schedule,'All done.','Are we all done? '+schedule,'If this works, all done. '+schedule,'Not all done. '+schedule,
    'The model deployment is all done. '+schedule,'The model shipped. All done. '+schedule,'All done for some accounts. '+schedule,
    'All done. Please reset again tomorrow.','All done. '+schedule+' Still working on the remaining accounts.']){
    assert.notEqual(check(event,{...post,text}).verification,'verified',text);
  }
  assert.notEqual(check(event,post,{...analysis,evidence:'Another reset soon.'}).verification,'verified');
  assert.notEqual(check({...event,announcedAt:'2026-12-01T01:04:00Z'}).verification,'verified');
});

test('사이트 관측이 필요한 단일 완료도 현재 글의 완료 문구 및 직접 인용한 예고를 확인한다',()=>{
  const done={...analysis,status:'completed',evidence:'Fully propagated.'};
  assert.equal(check(event,{...post,text:done.evidence},done).reason,'x_completion_confirmed');
  const text='A new feature has landed.';
  assert.notEqual(check(event,{...post,text},{...done,evidence:text}).verification,'verified');
  assert.notEqual(check(event,{...post,text:done.evidence,context:[]},done).verification,'verified');
});
