// Request dates use the receipt instant, not the time when a watcher fires.
function calendarDates(text: string) {
  return [...text.matchAll(/(?<!\d)(\d{4})(?:[-./]|년\s*)(\d{1,2})(?:[-./]|월\s*)(\d{1,2})일?(?!\d)|다음\s*주\s*오늘(?:과\s*같은\s*요일)?|(?:하루|이틀|사흘|나흘|닷새|일주일|(?<!\d)\d+일)\s*(?:뒤|후)|오늘|내일모레|내일|모레|글피/g)]
    .filter(d => !/^오늘\s+(?:부탁|요청|문의)[^\d.!?]{0,18}(?:입니다|드립니다|있어요)[.!?]/.test(text.slice(d.index)));
}

function relativeDays(token: string) {
  if (/^(다음|일주일)/.test(token)) return 7;
  if (/^\d/.test(token)) return parseInt(token, 10);
  const days = ["오늘","하루","이틀","사흘","나흘","닷새"];
  if (token === "내일") return 1;
  if (token === "내일모레" || token === "모레") return 2;
  if (token === "글피") return 3;
  return days.findIndex(d => token.startsWith(d));
}

export function hasDate(text:string) { return calendarDates(text).length > 0; }
export function hasTime(text:string) { return /\d\s*(?::\d{2}|시(?!간))/.test(text); }
export function timePreference(text:string) {
  const first = /(?:가장|제일)\s*(?:이른|빠른|일찍)|첫\s*시간|먼저\s*시작하는\s*쪽/.test(text);
  const last = /(?:가장|제일)\s*(?:늦은|늦게|마지막)|맨\s*끝\s*시간/.test(text);
  return first === last ? undefined : first ? "earliest" : "latest";
}

// Anchor relative days to the incoming request, including when a watch crosses midnight.
export function requestedSlot(text: string, now = Date.now(), common?: readonly string[]): string | undefined {
  // URL path components are data, not appointment dates.
  text = text.replace(/https?:\/\/\S+/gi," ");
  if (/(?:오전|오후|저녁|아침)\s*\d{1,2}시(?:\s*(?:반|\d{1,2}분))?\s*\((?:오전|오후)\)/.test(text)) return;
  // Move postfix AM/PM to its hour, before extracting the times.
  text = text.replace(/(\d{1,2}시(?:\s*(?:반|\d{1,2}분))?)\s*\((오전|오후)\)/g, "$2 $1");
  const dates = calendarDates(text);
  const date = dates.at(-1);
  if (!date) return;
  if (dates.length > 1 && (dates.length > 2 ||
      !/(?:말고|아니라|정정)\s*[,，:]?\s*$/.test(text.slice(dates[0].index!, date.index)))) return;
  const afterDate = text.slice(date.index! + date[0].length);
  if (/(?:UTC|GMT|PST|EST|JST)\b|현지\s*시각/i.test(afterDate)) return;
  const times = [...afterDate.matchAll(/(오전|오후|저녁|아침)?\s*(?<!\d)(\d{1,2})(?::(\d{2})(?!\d)|시(?!간)\s*(?:(\d{1,2})분|(반))?)/g)];
  if (times.length === 2 && /^(?:가?\s*아니라|말고|대신|정정)\s*[,，:]?$/.test(
    afterDate.slice(times[0].index! + times[0][0].length, times[1].index).trim())) times.shift();
  if (times.length === 2 && common) {
    const [a,b] = times;
    const between = afterDate.slice(a.index! + a[0].length,b.index).trim();
    let tail = afterDate.slice(b.index! + b[0].length).trimStart();
    // Each form must establish both inclusive bounds. Do not sort arbitrary alternatives.
    const ascending = /^(?:부터|~|〜|–|-)$/.test(between) && /^(?:사이|까지|중)/.test(tail);
    const reversed = /^(?:시작)?까지\s*(?:괜찮|가능)(?:아요|습니다|합니다|해요|하고|고)?[.?!,]?$/.test(between) && /^(?:전|이전)은?\s*제외/.test(tail);
    const constrained = /^보다\s*이르면\s*(?:못\s*가고|안\s*되고)[, ]*$/.test(between) && /^뒤에\s*시작해도\s*늦/.test(tail);
    if (!ascending && !reversed && !constrained) return;
    if (reversed) tail = tail.replace(/^(?:전|이전)은?\s*제외/, "");
    tail = tail.replace(/뒤로\s*미루지\s*말고\s*첫\s*시간/, "첫 시간");
    const rank = timePreference(text);
    if (!rank || /제외|빼고|말고|아닌|아니라|불가|않|싫|취소/.test(tail)) return;
    const [start,end] = reversed ? [b,a] : [a,b];
    const from = requestedSlot(date[0]+" "+start[0],now);
    const period = start[1] && !end[1] && +end[2] <= 12 && +end[2] > +start[2] ? start[1] : "";
    const to = requestedSlot(date[0]+" "+period+end[0],now);
    if (!from || !to || from >= to) return;
    return common.filter(s => s >= from && s <= to && requestedSlot(s,now) === s).sort().at(rank === "earliest" ? 0 : -1);
  }
  if (times.length !== 1) return;
  const tail = afterDate.slice(times[0].index! + times[0][0].length).trimStart();
  if (/^(?:은|는|이|가|에)?\s*(?:말고|제외|빼고|아니라|불가|아닌|대신)/.test(tail)) return;
  if (/^(?:부터|까지|이전|이후|전은|뒤에|보다\s*이르|~|〜|전후|쯤|경에|내외)/.test(tail)) return;
  const [,period,h,mm,minutes,half] = times[0];
  const hour = Number(h), minute = half ? 30 : Number(mm ?? minutes ?? 0);
  if (hour > 23 || minute > 59 || (period && (hour < 1 || hour > 12))) return;
  if (!period && !mm && hour <= 12) return;
  const hour24 = period ? hour % 12 + (/오후|저녁/.test(period) ? 12 : 0) : hour;
  const pad = (v: string | number) => String(v).padStart(2,"0");
  const offset = date[1] ? -1 : relativeDays(date[0]);
  if (!Number.isFinite(offset) || offset > 3660) return;
  const day = offset < 0 ? date[1] + "-" + pad(date[2]) + "-" + pad(date[3])
    : new Date(now + (9 + 24 * offset) * 3600_000).toISOString().slice(0, 10);
  const instant = new Date(day + "T00:00:00Z");
  if (!Number.isFinite(instant.getTime()) || instant.toISOString().slice(0,10) !== day) return;
  // An anchor followed by a shift is not itself an authorized time.
  if (/^(?:에서|보다|기준으로|후에|뒤에|전으로)/.test(tail)) {
    const change = /^(?:에서|보다|기준으로)\s*(?:정확히\s*)?(한|두|세|네|\d{1,2})\s*(시간|분)\s*(?:을\s*)?(당겼|당겨|앞당겼|앞당겨|늦췄|늦춰|미뤘|미뤄)(?:습니다|주세요|줘|요|어)?(?=[\s,.!]|$)/.exec(tail);
    if (!change || /(?:말고|않|다시|추가로|취소|정정|또는)/.test(tail.split(/[.!]/)[0])) return;
    const n = Number(change[1]) || ["","한","두","세","네"].indexOf(change[1]);
    if (n < 1 || n > (change[2] === "시간" ? 23 : 59)) return;
    const delta = n * (change[2] === "시간" ? 60 : 1) * (/당/.test(change[3]) ? -1 : 1);
    instant.setUTCHours(hour24, minute + delta);
    return instant.toISOString().slice(0,16).replace("T"," ") + " KST";
  }
  return day + " " + pad(hour24) + ":" + pad(minute) + " KST";
}

