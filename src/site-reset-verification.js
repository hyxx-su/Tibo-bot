import {supportsCompletion} from './reset-evidence.js';
import {publishedTimestamp} from './reset-time.js';

const resetPlan={
  regular:/^(?:(?:we(?:'ll| will) (?:do|apply) (?:a |the )?)?(?:global (?:codex )?reset|(?:codex )?(?:usage|rate) limit reset)|we(?:'ll| will) reset (?:everyone's |all )?(?:codex )?(?:usage |rate )?limits)\b/i,
  banked:/^(?:(?:a |the )?banked reset(?: credit)?|we(?:'ll| will) (?:grant|give|credit) (?:everyone )?a banked reset)\b/i,
};
const explicitCompletion={
  regular:/^(?:(?:the |a )?(?:global |codex |usage limit |rate limit )reset (?:is|was|has been) (?:done|complete|completed|fully applied)|(?:all |everyone's )?(?:codex )?(?:usage |rate )?limits (?:have been|were) reset)$/i,
  banked:/^(?:the |a )?banked reset(?: credit)? (?:is (?:online|available)|(?:has been|was) (?:granted|credited|issued)(?: to everyone)?)$/i,
};
const quotedCompletion=/^(?:(?:(?:it )?took (?:a (?:little )?while|a (?:little )?bit|longer)(?: longer)? to propagate,? but )?all done|(?:it(?:'s| is) |reset )?all propagated|fully propagated|done and dusted)$/i;
const qualified=/[?]|\b(?:if|unless|maybe|might|perhaps|seems?|hope|not\b(?! a specific time\b)|never|isn't|wasn't|except|some (?:users|accounts|plans)|partially|still (?:working|pending|propagating)|cancelled|canceled|postponed|only (?:for|on)|test accounts?)\b/i;

function directlyQuotedPlan(event,post) {
  const ids=event.observationPostIds;
  if(ids!==undefined&&!Array.isArray(ids))return false;
  return (post.context??[]).some(source=>{
    if(source.relation!=='quote'||source.author!=='thsottiaux'||(source.via!==undefined&&source.via!==post.id)||
      !/^\d{1,20}$/.test(source.id)||!/^\d{1,20}$/.test(post.id)||BigInt(source.id)>=BigInt(post.id)||(ids&&!ids.includes(source.id)))return false;
    const text=source.text?.trim()??'';
    const lead=resetPlan[event.type]?.exec(text);
    if(!lead||qualified.test(text)||/\b(?:won't|without|but|possibly)\b/i.test(text))return false;
    const when=text.slice(lead[0].length).trimStart();
    return /^(?:is |has been )?(?:scheduled |planned )?(?:for |by )?(?:today|tonight|tomorrow|this evening|next week)\b/i.test(when);
  });
}

function confirmsPriorReset(type,statement) {
  return explicitCompletion[type]?.test(statement)||quotedCompletion.test(statement);
}

function mixedCompletion(type,post,analysis) {
  // 한 글의 두 회차를 구분한다. 첫 문장의 완료와 후속 예고가 모두 현 작성자의 발언이어야 한다.
  const first=/^\s*([^.!?\n]+)[.!\n]+\s*/.exec(post.text);
  if(!first||qualified.test(post.text)||!confirmsPriorReset(type,first[1].trim()))return false;
  const rest=post.text.slice(first[0].length);
  const next=type==='regular'
    ? /^(?:tomorrow,? we (?:will )?reset again|we(?:'ll| will) reset (?:again tomorrow|tomorrow)|another global reset tomorrow)\s*(?:[.!\n]|$)/i
    : /^(?:another banked reset tomorrow|tomorrow,? we(?:'ll| will) (?:grant|issue) another banked reset)\s*(?:[.!\n]|$)/i;
  return next.test(rest)&&typeof analysis.evidence==='string'&&Boolean(analysis.evidence.trim())&&rest.includes(analysis.evidence);
}

// 사이트의 실행 표시는 후보일 뿐이다. 이미 검증해 저장한 X 분석과 원문을 재사용한다.
export function verifySiteReset(event,post,analysis) {
  const result=(verification,reason)=>({verification,reason});
  if(!post||!analysis||analysis.status==='unavailable')return result('pending','analysis_missing');
  if(analysis.status==='unrelated')return result('rejected','unrelated_post');
  if(!['x_post','timeline_x'].includes(event.sourceType))return result('pending','observation_unconfirmed');
  const observed=event.observationPostIds!==undefined;
  const hasPlan=(observed||analysis.status==='scheduled')&&directlyQuotedPlan(event,post);
  if(observed&&!hasPlan)return result('pending','observation_unconfirmed');
  const mixed=analysis.status==='scheduled'&&hasPlan&&mixedCompletion(event.type,post,analysis);
  if(analysis.status!=='completed'&&!mixed)return result('pending','completion_unconfirmed');
  if(analysis.reset_type!==event.type)return result('pending','type_mismatch');
  if(typeof analysis.evidence!=='string'||!analysis.evidence.trim()||!post.text.includes(analysis.evidence))return result('pending','completion_evidence_missing');
  if(!mixed&&!supportsCompletion(post.text,analysis.evidence))return result('pending','completion_evidence_missing');
  if(observed&&!mixed){
    const statement=post.text.trim().split(/[.!?\n]/,1)[0].trim();
    if(qualified.test(post.text)||!confirmsPriorReset(event.type,statement))return result('pending','completion_evidence_missing');
  }
  const sources=[post,...(post.context??[]).filter(source=>!source.author||source.author==='thsottiaux')];
  if(typeof analysis.type_evidence!=='string'||!analysis.type_evidence.trim()||!sources.some(source=>typeof source.text==='string'&&source.text.includes(analysis.type_evidence)))return result('pending','type_evidence_missing');
  const published=publishedTimestamp(post),announced=Date.parse(event.announcedAt);
  if(!Number.isFinite(published)||!Number.isFinite(announced)||Math.abs(published-announced)>=60000)return result('pending','announcement_time_mismatch');
  return result('verified',mixed?'x_completion_and_schedule':'x_completion_confirmed');
}
