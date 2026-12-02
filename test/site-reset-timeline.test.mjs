import test from 'node:test';
import assert from 'node:assert/strict';
import {parseResetTimeline,collectResetTimeline} from '../src/site-reset-timeline.js';

const now=Date.parse('2026-06-17T12:00:00Z');
const iso=time=>new Date(time).toISOString();
function post(time,fields={}){
  const id=(BigInt(time-1288834974657)<<22n).toString();
  return {id,url:'https://x.com/thsottiaux/status/'+id,type:'reset',group:'reset',scope:'global',
    preview:false,confirmed:false,source:'live',announced_at:iso(time),...fields};
}
const snapshot=events=>({updated_at:iso(now),events});
const earlier=post(now-86400000);
const current=post(now-3*60000);
const observation={...earlier,source:'operator-observed',confirmed:true,announcement_state:'announced',
  observation_result:'reset_observed',observed_at:iso(now-60000),announced_at:iso(now-60000)};

test('운영자 관측과 가까운 원문 후보만 남기고 관측이 참조한 이전 X ID를 별도 전달한다',()=>{
  const [event]=parseResetTimeline(snapshot([current,observation]),now);
  assert.deepEqual(event,{key:'site:regular:'+current.id,id:current.id,type:'regular',sourceType:'timeline_x',
    announcedAt:current.announced_at,url:current.url,observationPostIds:[earlier.id]});
  for(const rows of [[current],[observation],[current,{...observation,observed_at:iso(now-2*3600000)}],
    [current,{...observation,observation_result:'unknown'}],[current,{...observation,scope:'targeted'}],
    [current,{...observation,type:'credits',group:'credits',reset_kind:'banked'}],
    [current,{...observation,id:current.id,url:current.url}], [{...current,preview:true},observation]])
    assert.deepEqual(parseResetTimeline(snapshot(rows),now),[]);
});

test('같은 X 원문이 직접 확인으로 갱신되면 원문 ID와 발표 시각을 유지한다',()=>{
  const confirmed={...current,confirmed:true,announcement_state:'announced'};
  const before=parseResetTimeline(snapshot([observation,current]),now)[0];
  for(const rows of [[current,observation,confirmed],[confirmed,observation,current],[{...confirmed,source:'archive'}]]){
    const [after]=parseResetTimeline(snapshot(rows),now);
    assert.deepEqual(after,{key:before.key,id:before.id,type:'regular',sourceType:'timeline_x',url:before.url,announcedAt:before.announcedAt});
  }
});

test('저장형 지급은 확인된 원문과 유형으로 제한하고 지급 예고·진행·원문 없는 관측을 제외한다',()=>{
  const grant={...current,type:'credits',group:'credits',reset_kind:'banked',confirmed:true,banked_state:'available'};
  const eligible=parseResetTimeline(snapshot([grant]),now);
  assert.deepEqual(eligible.map(r=>[r.key,r.type]),[['site:banked:'+grant.id,'banked']]);
  for(const row of [{...grant,banked_state:'announced',banked_grant:true},{...grant,banked_state:'arriving'},
    {...grant,reset_kind:null,banked_grant:false},{...grant,url:null,source:'observed'},{...grant,scope:'business'}])
    assert.deepEqual(parseResetTimeline(snapshot([row]),now),[]);
});

test('URL의 작성자·글 ID와 원래 게시 시각을 확인한다',()=>{
  for(const row of [{...current,url:'https://x.com/other/status/'+current.id},
    {...current,url:current.url+'?next=unrelated'},{...current,url:earlier.url},
    {...current,announced_at:iso(now)},{...current,url:'https://example.org/'+current.id}]){
    assert.deepEqual(parseResetTimeline(snapshot([row,observation]),now),[]);
  }
});

test('오래되거나 일부만 들어온 응답을 정상적인 목록 철회로 처리하지 않는다',()=>{
  for(const d of [{updated_at:iso(now-3600000),events:[current]},snapshot([]),snapshot([null]),snapshot([{...current,scope:undefined}]),
    {...snapshot([current]),filters:{group:'credits'}},snapshot(Array(1001).fill(current))]){
    assert.throws(()=>parseResetTimeline(d,now));
  }
});

test('고정 공개 주소와 식별 헤더를 사용하고 리다이렉트·초과 크기·429를 처리한다',async t=>{
  let response=()=>Response.json(snapshot([observation,current]));
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'https://codex-reset.com/api/timeline');assert.equal(options.redirect,'manual');
    assert.match(options.headers['User-Agent'],/TiboBot.*https:\/\/github\.com\//);return response();
  });
  assert.equal((await collectResetTimeline(now))[0].id,current.id);
  response=()=>new Response('',{status:302});await assert.rejects(collectResetTimeline(now));
  response=()=>new Response('x'.repeat(1024*1024+1));await assert.rejects(collectResetTimeline(now),e=>e.code==='body_too_large');
  response=()=>new Response('',{status:429,headers:{'Retry-After':'150'}});await assert.rejects(collectResetTimeline(now),e=>e.retryAfter===150);
});
