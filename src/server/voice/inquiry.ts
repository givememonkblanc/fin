import type { SeatingInquiry } from "../../shared/types";

// Undefined is an ordinary phone call. A partially specified inquiry must never fall back to it.
export function parseInquiry(input: { slot?: unknown; partySize?: unknown; seating?: unknown }): SeatingInquiry | null | undefined {
  const { slot, partySize, seating } = input;
  if (slot === undefined && partySize === undefined && seating === undefined) return undefined;
  if (typeof slot !== "string" || !/^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d KST$/.test(slot)) return null;
  const day = slot.slice(0, 10);
  const date = new Date(day + "T00:00:00Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) return null;
  if (typeof partySize !== "number" || !Number.isSafeInteger(partySize) || partySize < 1) return null;
  if (typeof seating !== "string" || !seating.trim() || /[\x00-\x1f\x7f]/.test(seating)) return null;
  return { slot, partySize, seating: seating.trim() };
}

export function inquiryGoal({ slot, partySize, seating }: SeatingInquiry): string {
  return `${slot} ${partySize}명 ${seating} 이용 가능 여부만 문의, 예약 금지`;
}

type Availability = "available" | "unavailable" | "unverified";

// Interpret only a completed inquiry's callee speech. Alternative offers do not answer the original question.
export function inquiryAvailability(reply:string, inquiry:SeatingInquiry):Availability {
  const text=reply.normalize("NFKC").trim();
  if (!text || text.length>2000) return "unverified";
  const correction=text.split(/정정(?:합니다|할게요|하겠습니다)|잘못\s*말씀드렸(?:어요|습니다)/).at(-1)!;
  const answers=new Set<Availability>();
  for (let clause of correction.split(/[.!。\n]+|(?:지만|는데|하고|이고|였고|하고요|렵고)(?=[,\s])/)) {
    clause=clause.replace(/^[,\s]+/,"").trim();
    if (!clause || /예약.{0,12}(?:안\s*했|하지\s*않|안\s*되|불가)/.test(clause) && !/자리|좌석/.test(clause)) continue;
    if (/(?:다른|다음|이전)\s*(?:시간|시각|날짜|지점|매장|좌석|자리)|(?:시간|분)\s*(?:뒤|후|늦게|일찍)|처음엔/.test(clause)) continue;
    if (/[?？]|확인.{0,10}(?:안\s*(?:되|돼|됩)|필요|없|어렵|해야|못|불가)|확답|미정|불확실|모르|다시\s*확인|아직|아마|가능성|확실하지|같(?:아요|습니다)|가능할|가능하면|예정|상담|문의해/.test(clause)) {
      answers.add("unverified"); continue;
    }
    if (/포장|배달|주차|선착순|일행을\s*나|대기\s*후|취소가\s*나면|가능하다고\s*들/.test(clause)) {
      answers.add("unverified"); continue;
    }
    const counts=[...clause.matchAll(/(\d+|한|두|세|네|다섯|여섯|일곱|여덟|아홉|열)\s*(?:명|분)(?!\s*(?:전|후))/g)];
    const mismatch=counts.some(([,n])=>(Number(n)||["","한","두","세","네","다섯","여섯","일곱","여덟","아홉","열"].indexOf(n))!==inquiry.partySize);
    const seats=clause.match(/창가석|테라스석|룸석|카운터석|야외석|일반석|별실/g) ?? [];
    if (mismatch || seats.some(s=>s!==inquiry.seating) || /(?:내일|모레|오늘|\d+\s*시|\d+:\d+)|조건부|경우|일부|나눠|취소되면/.test(clause)) {
      answers.add("unverified"); continue;
    }
    // A refusal for another party, seat or time does not answer this inquiry either.
    if (/가능(?:하|해|한|합)?.{0,4}(?:않|아니)|불가|안\s*(?:돼|됩|되)|가능하지\s*않|만석|꽉\s*찼|부족|모자|(?:자리|좌석|여석|잔여석|공석|빈석|수량|재고|여유)(?:가|이|는|은)?\s*없(?:어요|습니다)|대기만|마감|매진/.test(clause)) {
      answers.add("unavailable"); continue;
    }
    if (/(?:^|[\s,가은는도만])(?:가능(?:합니다|해요|해|하다|하고|한데)?|앉을\s*수\s*(?:있어요|있습니다)|자리(?:가|는)?\s*있(?:어요|습니다))$/.test(clause))
      answers.add("available");
  }
  return answers.size===1 ? [...answers][0] : "unverified";
}

export function inquiryResult(inquiry:SeatingInquiry, speech:string, structured=false) {
  const state=inquiryAvailability(speech,inquiry);
  const label={available:"이용 가능",unavailable:"이용 불가",unverified:"가능 여부 미확인"}[state];
  return [inquiry.slot,inquiry.partySize+"명",inquiry.seating,label,"예약하지 않음"].join(" · ") +
    (structured ? "\navailability="+state : "");
}
