import {discussingResult} from "./conversation";
import { routeSkills } from "../skills/catalog";
import { hasDate, hasTime, requestedSlot, timePreference } from "./request-time";
export { requestedSlot } from "./request-time";
import { ActionGraph } from "./action-graph";
import type { A2APeer, BookingSource, SeatingInquiry } from "../../shared/types";

export function mentionsPeer(prompt: string, peerName: string) {
  const name = peerName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${name}(?:이랑|하고|에게|한테|랑|와|과|님)?(?=$|[^\\p{L}\\p{N}])`, "iu").test(prompt);
}

export function requestedPeers<T extends Pick<A2APeer,"id"|"name"|"group">>(peers: T[], request: string) {
  const named = peers.filter(p => mentionsPeer(request, p.name));
  if (new Set(named.map(p => p.name)).size > 1) return [];
  const specific = named.filter(p => p.group &&
    ["", "의", "에서", "에"].some(suffix => mentionsPeer(request, p.group + suffix)));
  return specific.length ? specific : named;
}

const numerals = ["", "한", "두", "세", "네", "다섯", "여섯", "일곱", "여덟", "아홉", "열"];
function partyCounts(text: string) {
  const matches = [...text.matchAll(/(\d+|(?<![\p{L}\p{N}])(?:한|두|세|네|다섯|여섯|일곱|여덟|아홉|열))\s*(?:명|인(?![증식]))/gu)];
  const counts = matches.map(([,n]) => /^\d+$/.test(n) ? Number(n) : numerals.indexOf(n));
  if (matches.length === 2) {
    const [a,b] = matches;
    const between = text.slice(a.index! + a[0].length, b.index).trim();
    const before = text.slice(0,a.index).trimEnd();
    const tail = text.slice(b.index! + b[0].length).trimStart();
    if (/(?:성인|어른)$/.test(before) && /^(?:과|와|에|,|\+)\s*(?:어린이|아이|아동)$/.test(between) &&
        /^(?:입니다|이에요|이요|으로|[,.!]|$)/.test(tail)) return [counts[0]+counts[1]];
    if (/^(?:이?라고\s*했는데|중|에서)$/.test(between) &&
        /^(?:빠졌어요|빠졌습니다|불참입니다|취소했습니다)(?:[.!]|$)/.test(tail) &&
        !/다시\s*(?:참석|합류)|취소\s*철회/.test(tail)) return [counts[0]-counts[1]];
    if (/^(?:말고|대신|이?\s*아니라|정정|에서)\s*[,，:]?$/.test(between) &&
        (between !== "에서" || /^\s*(?:으로|로)\s*(?:바꿔|변경|정정)/.test(text.slice(b.index! + b[0].length)))) counts.shift();
  }
  return counts;
}

export function partyReply(text: string) {
  if (!/^\s*(?:(?:총|전체)\s*)?(?:\d+|[가-힣]{1,2})\s*명(?:입니다|이에요|이요|이야|으로요)?[.!]?\s*$/.test(text)) return;
  const [size] = partyCounts(text);
  return Number.isSafeInteger(size) && size > 0 ? size : undefined;
}

function seatNames(request:string) {
  return request.match(/창가석|룸석|테라스석|별실|일반석|단체석|바깥석|실내석|야외석|카운터석|바 좌석|(?:조용한|안쪽|좌식|출입구 근처|창가|야외|테라스) 자리/g) ?? [];
}

// The model and its watch continuation share the same instruction and claim.
export class ActionTurn extends ActionGraph {
  private claimed = false;
  get canProposeBooking() {
    return !this.downstreamAttempt && !this.claimed && !this.proposalId && !this.phoneId && !this.stopped && !this.blocked &&
      this.current() && this.cleanBudget && this.attempts <= 8;
  }
  private clarifiedParty?: number;
  get confirmedPartyReply() { return this.clarifiedParty; }
  private clarifiedUrl?: string;
  private clarifiedInterval?: number;
  private clarifiedTarget?: string;
  inquiryReply?: {callId:string; speech:string};
  private externalAttempt = false;
  recoveryTool?: "a2a_schedule" | "watcher_add" | "phone_call";
  private downstreamAttempt = false;
  noteAction(name?:string) {
    this.externalAttempt = true;
    if (name !== "watcher_add") this.downstreamAttempt = true;
    this.bookingFlow?.noReplay();
  }
  get canResumeRead() {
    return !this.externalAttempt && this.cleanBudget && this.current() && !this.stopped && !this.blocked &&
      !this.watch && !this.claimed && !this.proposalId && !this.phoneId;
  }
  private clarifiedDate?: string;
  private clarifiedSlot?: string;
  private clarifiedRank?: string;
  private clarifiedPeer?: string;
  private clarifiedVenue?: string;
  private venues: {venue:string; phone:string; url?:string}[] = [];

  resolvePeers<T extends Pick<A2APeer,"id"|"name"|"group">>(contacts:T[]) {
    const named = requestedPeers(contacts,this.request);
    if (!this.clarifiedPeer || named.length===1) return named;
    if (!named.length && contacts.some(c=>mentionsPeer(this.request,c.name))) return [];
    const choices = named.length ? named : contacts;
    const reply=this.clarifiedPeer;
    if (contacts.some(p=>mentionsPeer(reply,p.name) && !choices.some(c=>c.name===p.name))) return [];
    return choices.filter(p=>p.group && ["", "에서", "의"].some(s=>mentionsPeer(reply,p.group!+s)) &&
      (named.length || mentionsPeer(reply.replace(/입니다[.!]?$/,""),p.name)));
  }
  private contacts: Pick<A2APeer,"id"|"name"|"group">[] = [];
  private candidate?: {peerId:string; slot:string};
  private readonly common = new Map<string, string[]>();
  private readonly directory = new Map<string, {name:string;group:string}>();

  // Attached only to a conditional booking. The server owns the next allowed write.
  bookingFlow?: import("./booking-flow").BookingFlow;
  bookingInputsReady() {
    return !!this.meetingCandidate() && !!this.partySize();
  }

  meetingTopic(name:string) {
    if (this.bookingWatch || !this.skills.some(s=>s.name==="schedule")) return;
    const peer = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const reason = new RegExp("(?:^|\\s)"+peer+"(?:\\s*\\([^()]{1,40}\\))?(?:하고|이랑|랑|와|과)\\s+([\\p{L}\\d ·-]{1,60}?)\\s+때문에","gu");
    const topics = [...this.request.matchAll(reason)].map(m=>m[1].trim());
    const explicit = [...this.request.matchAll(/(?:^|\s)주제(?:는|은|로|:)\s*([^.!?\n]{1,60}?)(?:이야|입니다|예요|이에요)?[.!?]?\s*$/g)];
    for (const m of explicit) topics.push(m[1].trim());
    if (topics.length !== 1 || /주제.{0,15}(?:제외|정정|변경)|(?:주제|목적|이유|내용)(?:를|을|는|은)?\s*보내지|비공개|비밀|숨겨|알리지|공유하지|밝히지/.test(this.request) ||
        /말고|아니라|대신|정정/.test(topics[0])) return;
    return topics[0];
  }

  missingActionField() {
    if (this.skills.length !== 1) return;
    if (this.skills[0].name === "watch") {
      if (!/https?:\/\//i.test(this.request) && !this.clarifiedUrl) return "url";
      if (!this.clarifiedTarget && /지정할\s*(?:문구|표시|키워드)|(?:문구|키워드).{0,8}물어/.test(this.request) &&
          !/["'“‘][^"'”’]+["'”’]/.test(this.request)) return "targetValue";
      if (!this.clarifiedInterval && /(?:일정한|정해진)\s*(?:주기|간격)|(?:주기|간격).{0,8}물어/.test(this.request) &&
          !/\d+\s*(?:초|분|시간)/.test(this.request)) return "intervalSec";
    }
    if (this.skills[0].name === "phone" && this.onlyLookup && this.venues.length && seatNames(this.request).length) {
      if (this.selectedVenues().length!==1 && !this.clarifiedVenue) return "venue";
      if (!hasDate(this.request) && !hasTime(this.request) && !this.clarifiedSlot) return "slot";
      if (!this.partySize() && !partyCounts(this.request).length) return "partySize";
    }
    if (this.skills[0].name === "schedule" && this.onlyLookup && this.contacts.length && !this.meetingCandidate()) {
      if (this.resolvePeers(this.contacts).length !== 1 && !this.clarifiedPeer) return "peerId";
      if (!hasDate(this.request) && hasTime(this.request) && !this.clarifiedDate) return "date";
      if (hasTime(this.request) && !timePreference(this.request) && !this.clarifiedRank &&
          /먼저|물어|이른|늦은|선택|정하지|어느|선호/.test(this.request)) return "preference";
    }
  }

  // Return only a pending, fully grounded step. A failed or pending write must never be replayed.
  resumeAction() {
    if (!this.canResumeRead || this.skills.length!==1 || this.recoveryTool) return;
    const skill=this.skills[0].name;
    const clauses = this.request.split(/[.!?。\n]+/).filter(c => !/캘린더\s*초대/.test(c) || /약속|조율|제안|연락/.test(c));
    const restricted = clauses.filter(c => {
      // An explicit ban on a separate action still applies, but does not cancel this one.
      if (skill==="schedule" && /^\s*(?:전화|발신)(?:는|은|을|를)?\s*하지\s*마(?:세요|요)?\s*$/.test(c)) return false;
      if (skill==="phone" && /^\s*예약(?:은|을)?\s*하지\s*마(?:세요|요)?\s*$/.test(c)) return false;
      if (skill==="watch" && /^\s*(?:구매|결제)(?:는|은|을|를)?\s*하지\s*마(?:세요|요)?\s*$/.test(c)) return false;
      return true;
    });
    if (restricted.some(c => /하지\s*마|보내지\s*마|진행\s*금지|그만|보류해|취소해|조회만|확인만|알려만/.test(c) ||
        (skill!=="phone" && /가능한지/.test(c)))) return;
    if (skill==="watch" && !this.attempts) {
      const args=this.explicitWatch();
      if (args) return {tool:"watcher_add" as const, data:JSON.stringify(args), label:"감시 등록"};
    }
    if (!this.attempts) return;
    if (skill==="schedule" && this.meetingCandidate() &&
        /(?:잡|정|제안|조율|합의|맞춰|진행|부탁|만나|연락).{0,20}(?:해|하|줘|주|주세요|부탁|요청|주세요|줘요)/.test(this.request)) {
      return {tool:"a2a_schedule" as const, data:this.lookupSummary(), label:"약속 제안"};
    }
    if (skill==="watch" && !this.missingActionField() && Object.values(this.watchEvidence()).some(Boolean)) {
      return {tool:"watcher_add" as const, data:JSON.stringify(this.watchEvidence()), label:"감시 등록"};
    }
    if (skill==="phone" && /(?:전화|발신|통화)(?:를|로|해서)?\s*(?:해|걸어|부탁|주세요|문의해|확인해|물어봐)/.test(this.request) &&
        !/(?:전화|발신|통화).{0,12}(?:금지|말아|말고|하지\s*말|걸지|원치|안\s*돼|취소|않|할까|해도)/.test(this.request)) {
      const data=this.lookupSummary();
      if (data && JSON.parse(data).inquiryArgs) return {tool:"phone_call" as const, data, label:"문의 발신 승인 요청"};
    }
  }

  watchEvidence() {
    return {url:this.clarifiedUrl, intervalSec:this.clarifiedInterval, targetValue:this.clarifiedTarget};
  }

  missingBookingField() {
    if (!this.onlyLookup || !this.contacts.length) return;
    const peers = this.resolvePeers(this.contacts);
    if (peers.length !== 1 && !this.clarifiedPeer) return "peerId";
    if (peers.length !== 1) return;
    if (!hasDate(this.request) && !hasTime(this.request) && !this.clarifiedSlot) return "slot";
    if (this.meetingCandidate() && !partyCounts(this.request).length && !this.clarifiedParty) return "partySize";
  }

  explicitWatch() {
    const urls: string[]=this.request.match(/https?:\/\/[^\s<>"'“”‘’]+/gi) ?? [];
    if (this.clarifiedUrl) urls.push(this.clarifiedUrl);
    if (urls.length!==1 || this.missingActionField()) return;
    const text=this.request.replace(urls[0]," ");
    if (!/알려|통지|알림/.test(text) || /말고|대신|취소|중단|하지\s*말|등록하지|감시하지|금지|보류|하지\s*않|알리지|원치|그만|등록할까|가능해|방법/.test(text)) return;
    const intervalSec=this.clarifiedInterval ?? this.watchInterval(text);
    if (!intervalSec) return;
    if (this.clarifiedTarget) {
      const directions = [...text.matchAll(/(사라지|없어지|나타나|나오|보이|뜨)면/g)];
      if (directions.length !== 1) return;
      return {url:urls[0], targetValue:this.clarifiedTarget, intervalSec,
        kind:/사라지|없어지/.test(directions[0][1]) ? "keyword_absent" : "keyword_present"};
    }
    const condition=this.recoveryWatch(text);
    if (condition) return {url:urls[0],...condition};
    if (/["'“‘”’]|가격|금액|원\s*(?:이하|미만)|키워드/.test(text) ||
        !/(?:내용|본문|텍스트|문구|페이지|글자)(?:이|가|의|에)?\s*(?:조금이라도|이전과|처음과|첫\s*확인\s*때와)?\s*(?:(?:바뀌|달라지|변하|변경되)면|(?:바뀔|달라질|변할|변경될)\s*때)/.test(text)) return;
    return {url:urls[0],kind:"text_change",intervalSec};
  }

  private watchInterval(text:string) {
    const intervals=[...text.matchAll(/(?<![\d.,+\-])(\d+)\s*(초|분)\s*마다/g)];
    if (intervals.length!==1) return;
    const [,n,unit]=intervals[0];
    const seconds=Number(n)*(unit==="분"?60:1);
    if (seconds>=15 && seconds<=86400) return seconds;
  }

  private recoveryWatch(text=this.request) {
    const phrases = [...text.matchAll(/["'“‘]([^"'”’]+)["'”’]\s*(?:문구|표시|글자|메시지|텍스트)?(?:이|가|을|를)?\s*(보이|나타나|뜨|사라지|없어지)면/g)];
    const intervalSec=this.clarifiedInterval ?? this.watchInterval(text);
    if (phrases.length !== 1 || !intervalSec) return;
    const [,targetValue,verb] = phrases[0];
    const kind = /사라지|없어지/.test(verb) ? "keyword_absent" : "keyword_present";
    return {kind, targetValue, intervalSec};
  }

  matchesRecoveryWatch(args:{kind?:unknown; targetValue?:unknown; intervalSec?:unknown}) {
    const expected = this.recoveryWatch();
    return expected && expected.kind === args.kind && expected.targetValue === args.targetValue &&
      expected.intervalSec === args.intervalSec;
  }

  // A delayed proposal may reuse only an explicit, single store and the selected meeting.
  bookingDraft() {
    const candidate=this.meetingCandidate(), partySize=this.partySize();
    if (!candidate || !partySize || !this.bookingWatch || !this.canResumeWatch()) return;
    const text=this.request.replace(/https?:\/\/\S+|["'“‘][^"'”’]+["'”’]/g," ");
    if (!/조율|약속.{0,8}(?:잡|제안)|일정.{0,8}(?:맞춰|합의)/.test(text) ||
        /취소|보류|금지|하지\s*마|하지\s*말|보내지|조회만|확인만|제안하지|연락하지|하지\s*않|대신|말고|잡지\s*(?:마|말)|연락\s*금지|제안\s*금지/.test(text)) return;
    const [shop] = this.selectedVenues();
    const inline=/(?:^|(?:승인|확정)\s*(?:후|다음)\s+|(?:매장|식당)(?:은|는|명)?[ :]+)([\p{L}\d·-]{2,40})\s+(0\d{1,2}[- ]?\d{3,4}[- ]?\d{4})(?!\d)/u.exec(text);
    const venue=shop?.venue ?? inline?.[1], phoneNumber=shop?.phone ?? inline?.[2];
    if (!venue || !phoneNumber || !text.includes(venue) || !this.request.includes(venue)) return;
    return {...candidate,partySize,venue,phoneNumber};
  }

  canResumeWatch() {
    const [shop, other] = this.selectedVenues();
    const urls = this.request.match(/https?:\/\/[^\s<>"'“”‘’]+/gi) ?? [];
    const numbers = this.request.match(/(?<!\d)0\d{1,2}[- ]?\d{3,4}[- ]?\d{4}(?!\d)/g) ?? [];
    if (!this.recoveryWatch() || urls.length !== 1 || numbers.length > 1 || other || !this.bookingInputsReady()) return false;
    if (!this.venues.length) return numbers.length === 1;
    return !!shop?.phone && (!shop.url || shop.url === urls[0]) &&
      (!numbers.length || numbers[0]!.replace(/\D/g,"") === shop.phone.replace(/\D/g,""));
  }

  blocked = "";
  readonly skills: ReturnType<typeof routeSkills>["selected"];
  readonly bookingWatch: boolean;

  declineBrowser() {
    this.stop("declined", "거부한 동작은 실행하지 않고 여기서 멈췄어요.");
  }

  reporting = false;
  readonly discussion:boolean;
  constructor(readonly request: string, current: () => boolean, readonly started = Date.now(), readonly pageUrl?: string) {
    super(current);
    this.discussion = discussingResult(request);
    const route = routeSkills(this.discussion ? "" : pageUrl ? "웹 페이지. " + request : request);
    this.skills = route.selected;
    this.bookingWatch = route.bookingWatch;
  }

  // Accept identity evidence only from the server-registered directory, never from model arguments.
  observeDirectory(output: string) {
    this.candidate = undefined;
    this.directory.clear();
    this.venues = [];
    this.contacts = [];
    this.common.clear();
    let result;
    try { result = JSON.parse(output); } catch { return; }
    if (typeof result?.candidate?.peerId === "string" && typeof result.candidate.slot === "string") {
      this.common.set(result.candidate.peerId, [result.candidate.slot]);
    }
    if (Array.isArray(result?.ownerFree) && result.peerFree && typeof result.peerFree === "object") {
      const owner = new Set(result.ownerFree);
      for (const [id, slots] of Object.entries(result.peerFree)) {
        if (Array.isArray(slots)) this.common.set(id,slots.filter(s => typeof s === "string" && owner.has(s)));
      }
    }
    for (const list of [result?.directory, result?.peers]) {
      if (!Array.isArray(list)) continue;
      for (const row of list) {
        if (typeof row?.venue === "string" && row.venue && typeof row.phone === "string") {
          this.venues.push({venue:row.venue, phone:row.phone,
            url: typeof row.url === "string" && this.request.includes(row.url) ? row.url : undefined});
        }
        if (typeof row?.peerId !== "string" || typeof row.name !== "string") continue;
        const group = typeof row.group === "string" ? row.group.trim() : undefined;
        if (group) this.directory.set(row.peerId, {name:row.name, group});
        this.contacts.push({id:row.peerId, name:row.name, group});
      }
    }
    return this.lookupSummary();
  }

  private selectedVenues() {
    const named=this.venues.filter(v=>this.request.includes(v.venue));
    return named.length ? named : this.venues.filter(v=>this.clarifiedVenue?.includes(v.venue));
  }

  // Clarifications can finish a previous lookup without fetching or disclosing both calendars again.
  lookupSummary() {
    if (!this.current() || this.stopped) return;
    this.candidate = undefined;
    const venues = this.selectedVenues();
    const peers = this.resolvePeers(this.contacts);
    if (this.skills.some(s=>s.name==="phone") && this.venues.length && !this.contacts.length) {
      const slot=this.requestedTime(), partySize=this.partySize();
      const seats=[...new Set(seatNames(this.request))];
      const missing = venues.length!==1 ? "venue" : !slot ? "slot" : !partySize ? "partySize" : undefined;
      const inquiryArgs = !missing && seats.length===1 ? {
        calleeName:venues[0].venue,phoneNumber:venues[0].phone,slot,partySize,seating:seats[0],
      } : undefined;
      return JSON.stringify({directory:venues, inquiryArgs, missing:seats.length ? missing : undefined,
        ...(seats.length && missing ? {nextTool:"clarify",clarifyArgs:{field:missing}} : {})});
    }
    if (peers.length !== 1) return;
    const peerId = peers[0].id;
    const slot = this.requestedTime(peerId);
    if (!slot || !this.common.get(peerId)?.includes(slot)) return;
    this.candidate = {peerId,slot};
    const partySize=this.bookingWatch ? this.partySize() : undefined;
    const condition=this.bookingWatch && !this.watch ? this.recoveryWatch() : undefined;
    const urls: string[]=this.request.match(/https?:\/\/[^\s<>"'“”‘’]+/gi) ?? [];
    const watchArgs=condition && partySize && urls.length===1 ? {url:urls[0],...condition,forBooking:true} : undefined;
    // The model needs only the selected time, never both calendars.
    return JSON.stringify({
      directory: [{peerId, name:peers[0].name, group:peers[0].group}, ...venues],
      candidate:{peerId,slot,peerConfirmed:false}, scheduleArgs:{candidate:"current",topic:this.meetingTopic(peers[0].name)},
      ...(this.bookingWatch && {partySize,watchArgs, missing:partySize ? undefined : "partySize"}),
      nextTool: this.bookingWatch && !this.watch ? (partySize ? "watcher_add" : "clarify") : "a2a_schedule",
    });
  }

  meetingCandidate() {
    return this.current() && !this.stopped && this.candidate ? {...this.candidate} : undefined;
  }

  matchesPeer(peers: A2APeer[], id: string) {
    const contacts = peers.map(p => {
      const match = this.directory.get(p.id);
      return !p.group && match?.name === p.name ? {...p, group:match.group} : p;
    });
    const candidates = this.resolvePeers(contacts);
    return candidates.length === 1 && candidates[0].id === id;
  }

  refuse(reason: string, field?: string, next: "ask_user" | "correct_input" = "ask_user") {
    this.blocked = reason;
    return {ok:false, output:reason, ...(field ? {field, next} : {})};
  }

  // Claim synchronously before any network await. A lost reply must not cause a second send.
  claim() {
    if (this.stopped || !this.current()) return this.refuse("새 요청이 있어 이전 요청의 실행을 중단했습니다.");
    if (this.claimed) return this.refuse("이미 실행을 요청했습니다. 추가 요청을 보내지 않았습니다.");
    this.claimed = true;
    this.blocked = "";
  }

  source?: import("../../shared/types").BookingSource;
  waitingField?: string;

  canClarify(field:string) {
    return !(this.claimed || this.watch || this.hasReply(field) ||
        (field==="venue" && (!this.venues.length || this.selectedVenues().length===1)) ||
        (field==="peerId" && (this.clarifiedPeer || this.resolvePeers(this.contacts).length === 1)) ||
        (field==="date" && (hasDate(this.request) || !hasTime(this.request))) ||
        (field==="slot" && (hasDate(this.request) || hasTime(this.request))) ||
        (field==="preference" && (this.meetingCandidate() || timePreference(this.request) || !hasTime(this.request))) ||
        (["intervalSec","targetValue"].includes(field) && this.missingActionField() !== field) ||
        (field==="url" && /https?:\/\//i.test(this.request)) ||
        (field==="partySize" && (this.clarifiedParty || partyCounts(this.request).length ||
          (!seatNames(this.request).length && !/좌석|예약/.test(this.request)))));
  }

  ask(field: string) {
    const questions: Record<string,string> = {
      venue:"어느 매장에 문의할까요? 등록된 매장 이름을 알려주세요.",
      peerId:"누구와 조율할까요? 친구의 이름과 소속을 함께 알려주세요.",
      partySize:"몇 명인지 알려주세요. 예를 들어 ‘3명’이라고 답해 주세요.",
      date:"날짜를 YYYY-MM-DD로 알려주세요.",
      slot:"날짜와 시각을 YYYY-MM-DD HH:mm으로 알려주세요. 한국 시각 기준입니다.",
      preference:"가장 이른 시간과 가장 늦은 시간 중 어느 쪽을 원하시나요?",
      url:"감시할 웹 주소를 하나만 알려주세요.",
      intervalSec:"몇 초마다 확인할까요? 15초에서 86400초 사이로 알려주세요.",
      targetValue:"감시할 정확한 문구를 따옴표 안에 적어 주세요.",
    };
    if (!Object.hasOwn(questions,field) || !this.canClarify(field)) {
      return this.refuse("현재 요청에서 이 항목을 추가로 확인할 수 없습니다.");
    }
    this.waitingField = field;
    return this.stop("waiting_input", questions[field]);
  }

  // Persist only user message IDs and server-issued fields. Revalidate all answers after a restart.
  restoreAnswers(answers: NonNullable<BookingSource["clarification"]>["earlier"],
    read: (id: string) => {content:string; started:number} | null) {
    let last = this.started;
    for (const {field, sourceId} of answers ?? []) {
      const row = read(sourceId);
      if (!row || row.started < last || row.started - this.started > 300_000 || this.hasReply(field)) return false;
      this.observeClarification(field, JSON.stringify(row.content));
      if (!this.hasReply(field)) return false;
      last = row.started;
    }
    return true;
  }

  // A registered clarification tool supplies the user's answer. Ignore all model-supplied answer text.
  observeClarification(field: unknown, output: string) {
    let answer;
    try { answer = JSON.parse(output); } catch { return; }
    if (typeof answer !== "string") return;
    const reply=answer.trim();
    if (field==="date" && !this.clarifiedSlot && !hasDate(this.request)) {
      const day=/^(\d{4}-\d\d-\d\d)(?:(?:으?로|에)\s*해\s*주세요|입니다)?[.!]?$/.exec(reply)?.[1];
      if (day && requestedSlot(day+" 00:00")) this.clarifiedDate ??= day;
    }
    if (field==="slot" && !this.clarifiedDate && !hasDate(this.request) && !hasTime(this.request)) {
      const slot=/^(\d{4}-\d\d-\d\d \d\d:\d\d)(?: KST)?(?:(?:으?로|에)\s*해\s*주세요|입니다)?[.!]?$/.exec(reply)?.[1];
      if (slot) this.clarifiedSlot ??= requestedSlot(slot);
    }
    if (field==="preference" && !timePreference(this.request) && !/가장|제일|첫\s*시간|맨\s*끝/.test(this.request)) {
      if (/^(?:가장\s*)?(?:늦은|이른|빠른)\s*시간(?:으로\s*해\s*주세요|입니다)?[.!]?$/.test(reply))
        this.clarifiedRank ??= reply.includes("늦은") ? "가장 늦은" : "가장 이른";
      if (/^먼저\s*시작하는\s*쪽(?:이에요|입니다)?[.!]?$/.test(reply)) this.clarifiedRank ??= "가장 이른";
    }
    if ((field==="peerId" || field==="venue") && reply.length<=100 && !/말고|아니|대신|제외|취소|마세요|또는|하지|금지|빼고/.test(reply)) {
      if (field==="peerId") this.clarifiedPeer ??= reply;
      else this.clarifiedVenue ??= reply;
    }
    if (field === "partySize" && this.clarifiedParty === undefined && !partyCounts(this.request).length) {
      this.clarifiedParty = partyReply(answer);
    }
    if (field==="intervalSec" && this.missingActionField()===field) {
      const match=/^(\d{1,5})\s*(초|분)(?:마다|(?:\s*간격)?으로)?(?:요|입니다)?[.!]?$/.exec(reply);
      const seconds=match && Number(match[1])*(match[2]==="분"?60:1);
      if (seconds && seconds>=15 && seconds<=86400) this.clarifiedInterval=seconds;
    }
    if (field==="targetValue" && this.missingActionField()===field) {
      this.clarifiedTarget=/^(?:(?:정확한\s*)?(?:문구|표시|키워드)는?\s*)?["'“‘]([^"'”’\r\n]{1,200})["'”’](?:입니다|이에요|예요)?[.!]?$/.exec(reply)?.[1].trim();
    }
    if (field === "url" && !this.clarifiedUrl && !/https?:\/\//i.test(this.request)) {
      this.clarifiedUrl = /^(?:주소는\s+)?(https?:\/\/\S+?)(?:\s+입니다[.!]?)?$/i.exec(answer.trim())?.[1];
    }
  }

  hasReply(field: string) {
    switch (field) {
      case "date": return !!this.clarifiedDate;
      case "slot": return !!this.clarifiedSlot;
      case "preference": return !!this.clarifiedRank;
      case "url": return !!this.clarifiedUrl;
      case "targetValue": return !!this.clarifiedTarget;
      case "intervalSec": return !!this.clarifiedInterval;
      case "peerId": return !!this.clarifiedPeer;
      case "venue": return !!this.clarifiedVenue;
      case "partySize": return !!this.clarifiedParty;
      default: return false;
    }
  }

  checkWatch(url: string, args?:Record<string,unknown>) {
    if (args && this.bookingWatch && (args.forBooking!==true || !this.matchesRecoveryWatch(args)))
      return this.refuse("감시할 문구와 방향, 주기를 원래 요청에서 확인해 주세요.");
    if (args && this.skills.length===1 && this.skills[0].name==="watch") {
      const expected = this.explicitWatch();
      if (expected && (expected.kind!==args.kind || (args.intervalSec !== undefined && expected.intervalSec!==args.intervalSec) ||
          ("targetValue" in expected && expected.targetValue!==args.targetValue)))
        return this.refuse("요청한 감시 조건과 일치하지 않습니다.");
      const field=this.missingActionField();
      if (field) return this.refuse("감시 조건을 먼저 확인해 주세요.",field);
      if (this.clarifiedInterval && args.intervalSec!==this.clarifiedInterval)
        return this.refuse("사용자가 알려 준 간격과 다릅니다.","intervalSec","correct_input");
      if (this.clarifiedTarget && (args.targetValue!==this.clarifiedTarget || !["keyword_absent","keyword_present"].includes(String(args.kind))))
        return this.refuse("사용자가 알려 준 감시 문구와 다릅니다.","targetValue","correct_input");
    }
    const urls: string[] = this.request.match(/https?:\/\/[^\s<>"'“”‘’]+/gi) ?? [];
    if (this.clarifiedUrl) urls.push(this.clarifiedUrl);
    if (urls.length !== 1 || urls[0] !== url) {
      return this.refuse("감시할 URL을 하나만 확인해 주세요. 요청에 없는 주소는 등록할 수 없습니다.", "url");
    }
  }

  requestedTime(peerId?: string, calendar?:readonly string[]) {
    if (this.clarifiedSlot) return this.clarifiedSlot;
    const text = [this.clarifiedDate,this.request,this.clarifiedRank].filter(Boolean).join(" ");
    return requestedSlot(text, this.started, calendar ?? (peerId ? this.common.get(peerId) : undefined));
  }

  checkDetails(slot: string, partySize?: number, peerId?: string) {
    const common = peerId ? this.common.get(peerId) : undefined;
    const expected = this.requestedTime(peerId);
    if (!expected || (common && !common.includes(expected))) {
      return this.refuse("요청한 날짜와 시각을 확인해 주세요. 가능한 날짜와 시각을 한 가지로 알려주세요.", "slot");
    }
    if (expected !== slot) {
      return this.refuse(`요청한 날짜와 시각은 ${expected}입니다. slot을 이 값으로 고쳐 주세요.`, "slot", "correct_input");
    }
    if (partySize !== undefined && !this.matchesParty(partySize)) {
      const count = this.partySize();
      return count ? this.refuse(`요청 인원은 ${count}명입니다. partySize를 고쳐 주세요.`, "partySize", "correct_input")
        : this.refuse("요청 인원을 한 가지로 확인해 주세요.", "partySize");
    }
  }

  placeCandidates?: import("../../shared/places").Place[];
  wantsPlaceCall() {
    const request = this.request.replace(/예약(?:은|을)?\s*(?:하지\s*마|금지|말고)/g, "");
    return /전화(?:로|해서|해|를?\s*걸)|통화해|물어봐|문의(?:해|만|하|해줘)|연락해/.test(request) &&
      !/하지\s*마|금지|말고|취소|검색만|조회만|찾기만|알려만|걸지|연락하지|묻지|물어보지|안\s*(?:돼|해|걸)|전화\s*번호만|\d{2,3}[- ]?\d{3,4}[- ]?\d{4}/.test(request);
  }
  seatingRequest(): SeatingInquiry | undefined {
    const slot = this.requestedTime(), partySize = this.partySize();
    const seats = [...new Set(seatNames(this.request))];
    if (slot && partySize && seats.length === 1 && Date.parse(slot.replace(" KST","+09:00").replace(" ","T")) > this.started)
      return {slot, partySize, seating:seats[0]};
  }

  private partySize() {
    const sizes = this.clarifiedParty === undefined ? partyCounts(this.request) : [this.clarifiedParty];
    return sizes.length === 1 && Number.isSafeInteger(sizes[0]) && sizes[0] > 0 ? sizes[0] : undefined;
  }

  matchesParty(partySize: number) {
    return this.partySize() === partySize;
  }

  checkNumber(phoneNumber: string, venue?: string) {
    const numbers = this.request.match(/(?<!\d)0\d{1,2}[- ]?\d{3,4}[- ]?\d{4}(?!\d)/g);
    const digits = (s: string) => s.replace(/\D/g, "");
    if (this.bookingWatch && !numbers && !this.venues.length && phoneNumber)
      return this.refuse("매장 전화번호를 요청이나 등록 정보에서 확인해 주세요.", "phoneNumber");
    if (this.placeCandidates && !this.placeCandidates.some(p=>p.name===venue && digits(p.phone)===digits(phoneNumber))) {
      return this.refuse("검색한 매장 정보와 전화번호가 일치하지 않습니다.", "phoneNumber");
    }
    if (venue && this.venues.length) {
      const choices=this.selectedVenues();
      if (choices.length !== 1 || choices[0].venue !== venue || digits(choices[0].phone)!==digits(phoneNumber))
        return this.refuse("매장과 전화번호를 조회 결과에서 한 가지로 확인해 주세요.", "phoneNumber");
    }
    if (numbers && (numbers.length !== 1 || digits(numbers[0]) !== digits(phoneNumber))) {
      return this.refuse("요청에 적힌 전화번호와 다릅니다. 발신할 번호를 확인해 주세요.");
    }
  }

  checkPhone(phoneNumber: string, inquiry?: SeatingInquiry, venue?:string) {
    if (/(?:전화|발신|통화)(?:를|는)?\s*(?:(?:걸지|하지)\s*(?:마|말)|금지|취소)/.test(this.request)) {
      return this.refuse("발신을 원하지 않는 요청이 있어 전화를 준비하지 않았습니다.");
    }
    const wrongNumber = this.checkNumber(phoneNumber,venue);
    if (wrongNumber) return wrongNumber;
    if (inquiry) {
      const mismatch = this.checkDetails(inquiry.slot, inquiry.partySize);
      if (mismatch) return mismatch;
      if (/(?:가능\s*여부|문의|예약|해\s*주세요|[.!?])/.test(inquiry.seating)) {
        return this.refuse("좌석 조건에는 좌석 이름만 넣고 문의 문구는 빼 주세요.", "seating", "correct_input");
      }
      const seating = seatNames(this.request);
      if (!this.request.includes(inquiry.seating) || seating.some(s => s !== inquiry.seating) || /^(?:석|좌석|자리|실)$/.test(inquiry.seating) ||
          /(?:말고|제외|대신|아니라|빼고)/.test(this.request.split(inquiry.seating)[1]?.trim().slice(0,4) ?? "")) {
        return this.refuse("문의할 좌석 조건을 한 가지로 확인해 주세요.", "seating");
      }
    } else if ((seatNames(this.request).length && /문의|되는지|가능|앉을/.test(this.request)) || /예약\s*(?:하지\s*마|금지)|(?:좌석|창가석|테라스석|별실).{0,30}(?:문의|확인)만|(?:창가석|테라스석|룸석|좌석|별실).{0,40}(?:가능|문의|되는지)/.test(this.request)) {
      return this.refuse("문의 전용 통화에는 날짜와 시각, 인원, 좌석 조건이 필요합니다. 예약 전화는 요청하지 않았습니다.");
    }
    if (/(?:양쪽|두\s*사람|둘\s*다|양측).{0,12}승인.{0,25}예약/.test(this.request)) {
      return this.refuse("두 분이 승인한 약속의 예약 전화 카드를 사용해 주세요.");
    }
  }
}
