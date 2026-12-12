// 완료로 발췌된 단어 앞의 부정·조건과 뒤의 범위 제한도 같은 문장 안에서 확인한다.
const uncertain=/\b(?:if|unless|once|when|whether|maybe|might|perhaps|possibly|could|would|please|want|wish|hoping|hope(?:fully)?|expect(?:ed)?|should|not(?:\s+yet)?|never|cannot|no longer|still (?:working|pending|rolling out|propagating|being applied)|cancelled|canceled|postponed)\b|\b\w+n['’]t\b|(?:아직|예정|진행 중|취소|연기|않았|아니|안 됐|안됐|되면|된다면|가능성)/iu;
const futureOrPast=/\b(?:will|going to|tomorrow|next (?:week|month)|yesterday|last (?:night|week|month|year)|\d+ (?:hours?|days?|weeks?|months?) ago|in \d+ (?:minutes?|hours?|days?))\b|['’]ll\b|(?:어제|내일|지난주|지난달|지난 달|지난 주)/i;
const partial=/\b(?:some|a few|selected|certain|test|remaining) (?:accounts?|users?|plans?|teams?)\b|\b(?:partial(?:ly)?|except|only for|for [a-z]+ only|not everyone)\b|(?:일부|계정만|제외)/i;
const affirmative=/\b(?:done|finished|completed?|applied|propagated|granted|credited|distributed|banked (?:\d+\s*\/\s*\d+|reset (?:is (?:available|online)|has been added))|we (?:have|gave|added) [^.!?]{0,80}banked reset|issued|rolled out|went through|restored|(?:we |just )?reset (?:everyone|all)|(?:were|been|just|already) reset|all set|delivered)\b|(?:완료|반영됐|적용됐|초기화됐|지급됐)/i;

export function supportsCompletion(text,evidence) {
  if(typeof text!=='string'||typeof evidence!=='string'||!evidence.trim())return false;
  const index=text.indexOf(evidence);
  if(index<0)return false;
  const left=text.slice(0,index).split(/[.!?。！？\n]/).at(-1);
  const right=/[.!?。！？\n]\s*$/.test(evidence)?'':text.slice(index+evidence.length).match(/^[^.!?。！？\n]*[.!?。！？]?/)[0];
  const statement=(left+evidence+right).trim().replace(/https?:\/\/\S+/gi,'');
  if(/[?？]/.test(statement)||uncertain.test(statement)||futureOrPast.test(statement)||partial.test(statement))return false;
  const rest=text.slice(index+evidence.length+right.length);
  if(/\b(?:still (?:propagating|rolling out|being applied)|not (?:yet )?(?:done|complete|finished|applied)|no (?:update|confirmation) (?:yet )?for (?:the )?(?:other|remaining))\b/i.test(rest))return false;
  // 의문문 자체가 아닌, 같은 게시글에서 바로 이어진 명시적인 긍정 답변만 인정한다.
  if(/^yes,? (?:it is|it has|we did|they are)[!.]*$/i.test(statement))
    return /\b(?:reset|limits?)\b[^?]*\?\s*$/i.test(text.slice(0,index));
  // landed는 제품 출시에도 쓰인다. 초기화가 주어인 완료문만 인정하고 뒤따르는 적용 범위 제한도 확인한다.
  if(/(?:^|[.!。！]\s+)(?:the )?(?:(?:global|codex|usage limit|banked) )?reset (?:has )?(?:just )?landed[.!。！\s]*$/i.test(statement))
    return !partial.test(rest)&&!uncertain.test(rest)&&!futureOrPast.test(rest);
  // reset이라는 단어 없이 사용량이 다시 채워졌다고 직접 밝힌 경우도 있다.
  return affirmative.test(statement)||/\b(?:usage (?:allowances?|limits?)|codex (?:limits?|credits?)) (?:(?:was|were|have been|has been) )?(?:just )?replenished\b/i.test(statement);
}
