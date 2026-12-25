export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired" | "takeover";
export type ApprovalCategory =
  | "payment"
  | "booking"
  | "phone_call"
  | "a2a_plan"
  | "device_action"
  | "takeover"
  | "external_send";

export interface ApprovalRequest {
  id: string;
  threadId: string;
  category: ApprovalCategory;
  title: string;
  summary: string;
  details: Record<string, unknown>;
  status: ApprovalStatus;
  createdAt: number;
  resolvedAt?: number;
  resolutionNote?: string;
}

// Approvals for actions with an external side effect are short-lived.
export const actionApprovalMs = 15 * 60_000;

export interface ToolStep {
  seats?: {row:string; range:string};
  priorClarification?: BookingSource["clarification"];
  places?: import("./places").PlaceSearch;
  id: string;
  tool: string;
  label: string;
  status: "running" | "waiting_approval" | "done" | "error";
  inputSummary?: string;
  outputSummary?: string;
  screenshotDataUrl?: string;
}

export const bookingTasks = {
  fin_lookup: "상대·시간·인원 확인", fin_watch: "예약 감시 등록", fin_signal: "조건 감지",
  fin_stock: "잔여 좌석 재확인", fin_proposal: "약속 제안", fin_consent: "양쪽 약속 승인",
  fin_dial: "발신 승인", fin_call: "통화 종료", fin_receipt: "매장 확인번호 검증",
} as const;
export type BookingTask = keyof typeof bookingTasks;
export const bookingNeeds: Record<BookingTask,BookingTask[]> = {
  fin_lookup: [], fin_watch:["fin_lookup"], fin_signal:["fin_watch"],
  fin_stock:["fin_signal","fin_lookup"], fin_proposal:["fin_stock"],
  fin_consent:["fin_proposal"], fin_dial:["fin_consent"], fin_call:["fin_dial"],
  fin_receipt:["fin_call"],
};
export const bookingWaits = {
  input:"추가 답변", signal:"감시 조건", retry:"다음 재고 확인", review:"요청 재확인",
  owner:"내 승인", peer:"상대방 승인", both:"양쪽 승인", number:"매장 전화번호",
  dial:"발신 승인", call:"통화 결과", receipt:"매장 확인번호",
} as const;
export function nextBookingTask(plan:BookingProgress) {
  const done = new Set(plan.done.map(item=>item.phase));
  return (Object.keys(bookingNeeds) as BookingTask[]).find(key=>!done.has(key) && bookingNeeds[key].every(dep=>done.has(dep)));
}
export interface BookingSource {
  sourceId:string;
  started:number;
  offset:number;
  clarification?:{requestId:string; field:string; earlier?: {field:string; sourceId:string}[]};
}
export interface BookingProgress {
  trace: string;
  startedAt: number;
  done: {phase:BookingTask; ms:number}[];
  state: "running" | "waiting" | "blocked" | "complete";
  watcherId?: string;
  sessionId?: string;
  replanned?: boolean;
  waitingFor?: keyof typeof bookingWaits;
  stopReason?: "cancelled" | "rejected" | "failed" | "unknown_effect" | "expired";
  readFailures?: number;
  // Local evidence for an idle watcher. Never store a prompt or peer secret here.
  resume?: BookingSource & {fingerprint:string; slot:string; peerId:string; partySize:number; venue:string; phoneNumber:string};
}

export interface ChatMessage {
  bookingProgress?: BookingProgress;
  id: string;
  threadId: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: number;
  steps?: ToolStep[];
  approvalId?: string;
  screenshotDataUrl?: string;
}

export interface Assignment {
  threadId: string;
  goal: string;
  state: "scheduled" | "running" | "paused" | "review" | "done";
  reason?: "reply" | "input" | "error" | "interrupted" | "overdue" | "approval";
  firstDueAt: number | null;
  dueAt: number;
  repeat: "once" | "daily" | "weekly";
  createdAt: number;
  updatedAt: number;
  runs: number;
  revision: number;
}

export interface ChatThread {
  id: string;
  title: string;
  status: "idle" | "running" | "waiting_approval" | "waiting_takeover";
  createdAt: number;
  updatedAt: number;
}

export interface ProactiveSuggestion {
  id: string;
  source: "watcher" | "calendar" | "a2a" | "system";
  title: string;
  body: string;
  prompt: string;
  status: "active" | "processing" | "unknown" | "accepted" | "dismissed";
  createdAt: number;
}

export interface BrowserState {
  active: boolean;
  url: string;
  title: string;
  width: number;
  height: number;
  takeoverMode: boolean;
  takeoverReason?: string;
  lastFrameDataUrl?: string;
  updatedAt: number;
}

export interface WatcherItem {
  id: string;
  name: string;
  url: string;
  kind: "keyword_present" | "keyword_absent" | "text_change" | "price_below";
  renderMode?: "http" | "cdp";
  targetValue: string;
  intervalSec: number;
  enabled: boolean;
  lastCheckedAt?: number;
  lastStatus: "pending" | "ok" | "triggered" | "error";
  lastSnapshot?: string;
  lastMatched?: boolean;
  lastError?: string;
  createdAt: number;
}

export interface PhoneCallLine {
  speaker: "fin" | "callee" | "system";
  text: string;
  ts: number;
}

export interface BookingPlan {
  watcherId: string;
  venue: string;
  phoneNumber: string;
  partySize: number;
}

export interface SeatingInquiry {
  slot: string;
  partySize: number;
  seating: string;
}

export interface PhoneCallRecord {
  id: string;
  calleeName: string;
  phoneNumber: string;
  goal: string;
  mode: "simulator" | "twilio" | "katcloud";
  status: "awaiting_approval" | "dialing" | "in_progress" | "completed" | "failed" | "rejected"
    | "busy" | "no_answer" | "canceled" | "unknown";
  providerSid?: string;
  inquiry?: SeatingInquiry;
  booking?: { sessionId: string; watcherId: string; slot: string; partySize: number; reference?: string };
  transcript: PhoneCallLine[];
  summary?: string;
  approvalId?: string;
  createdAt: number;
  endedAt?: number;
}

export const callStatusLabels: Record<PhoneCallRecord["status"], string> = {
  awaiting_approval: "승인 대기", dialing: "발신 대기", in_progress: "통화 중",
  completed: "통화 종료", failed: "발신 실패", rejected: "발신 거절", busy: "상대방 통화 중",
  no_answer: "미응답", canceled: "발신 취소", unknown: "결과 미확인",
};

/** Use a matching store receipt as the only confirmation, even after a completed call. */
export function bookingResult(call: PhoneCallRecord): string {
  const b = call.booking;
  if (!b) return "";
  const status = call.status === "completed" && b.reference
    ? "예약 확정 · 확인번호 " + b.reference
    : callStatusLabels[call.status] + " · 예약 미확인";
  return [call.calleeName, b.slot, b.partySize + "명", status].join(" · ");
}

export interface A2APeer {
  group?: string;
  id: string;
  name: string;
  endpointUrl: string;
  sharedSecret?: string;
  createdAt: number;
}

export interface A2ANegotiationTurn {
  from: string;
  kind: "proposal" | "counter" | "accept" | "reject";
  message: string;
  slot?: string;
  venue?: string;
  ts: number;
}

export interface A2ASession {
  id: string;
  peerId: string;
  peerName: string;
  topic: string;
  status: "negotiating" | "awaiting_approval" | "confirmed" | "declined" | "failed";
  proposedSlot?: string;
  proposedVenue?: string;
  turns: A2ANegotiationTurn[];
  approvalId?: string;
  createdAt: number;
}

export interface HubDeviceInfo {
  node_id: string;
  name: string;
  kind: string;
  os: string;
  arch: string;
  tags: string[];
  screen_width: number;
  screen_height: number;
  online: boolean;
}

export interface VaultProfile {
  ownerName: string;
  location: string;
  preferredCuisines: string[];
  freeSlots: string[];
  notes: string;
  mantaBackend: "auto" | "agy" | "codex" | "native";
  mantaHubUrl: string;
  mantaHubToken: string;
  telegramBotToken: string;
  telegramAllowedChatId: string;
  calendarIcsUrl: string;
  phoneProvider: "auto" | "simulator" | "katcloud";
  katApiKey: string;
  katGroupId: string;
  katAgentId: string;
  katChannelId: string;
  katGoalField: string;
  twilioAccountSid: string;
  twilioAuthToken: string;
  twilioFromNumber: string;
  publicBaseUrl: string;
}

export type FinEvent =
  | { type: "state_changed"; assignmentReady?: string }
  | { type: "browser_frame"; state: BrowserState }
  | { type: "approval_created"; approval: ApprovalRequest }
  | { type: "approval_resolved"; approval: ApprovalRequest }
  | { type: "message_updated"; threadId: string; message: ChatMessage }
  | { type: "call_updated"; call: PhoneCallRecord }
  | { type: "suggestion_created"; suggestion: ProactiveSuggestion }
  | { type: "a2a_updated"; session: A2ASession };

export interface MantaStatusInfo {
  available: boolean;
  binaryPath: string | null;
  backend: "auto" | "agy" | "codex" | "native";
  connected: boolean;
}

export interface AuditLogItem {
  id: string;
  threadId: string;
  tool: string;
  risk: "safe" | "taint_source" | "write" | "sensitive";
  tainted: boolean;
  decision: "allow" | "require_approval" | "deny";
  reason: string;
  ts: number;
}

export interface HeartbeatStatus {
  enabled: boolean;
  intervalSec: number;
  lastRunAt?: number;
  lastSummary?: string;
}

export interface CalendarEventItem {
  summary: string;
  location?: string;
  startMs: number;
  endMs: number;
  timeLabel: string;
}

export interface DailyBriefingCard {
  dateLabel: string;
  location: string;
  weatherSummary?: string;
  pendingApprovals: number;
  activeWatchers: number;
  triggeredWatchers: number;
  upcomingEvents: CalendarEventItem[];
  routines: string[];
  generatedAt: number;
}

export const vaultSecretFields = ["katApiKey", "twilioAuthToken", "telegramBotToken", "mantaHubToken", "calendarIcsUrl"] as const;
export type VaultSecret = typeof vaultSecretFields[number];
export type PublicVault = Omit<VaultProfile, VaultSecret> & { katEnv?: string[]; configured: Record<VaultSecret, boolean> };
export type PublicPeer = Omit<A2APeer, "sharedSecret"> & { hasSharedSecret: boolean };

export interface FinBootstrapState {
  assignments?: Assignment[];
  trackingEnabled?: boolean;
  teamAvailable?: boolean;
  ownerName: string;
  threads: ChatThread[];
  messages: Record<string, ChatMessage[]>;
  approvals: ApprovalRequest[];
  suggestions: ProactiveSuggestion[];
  briefing: DailyBriefingCard | null;
  browser: BrowserState;
  watchers: WatcherItem[];
  calls: PhoneCallRecord[];
  peers: PublicPeer[];
  a2aSessions: A2ASession[];
  devices: HubDeviceInfo[];
  vault: PublicVault;
  memoryDocs: {
    "SOUL.md": string;
    "MEMORY.md": string;
    "HEARTBEAT.md": string;
  };
  auditLog: AuditLogItem[];
  manta: MantaStatusInfo;
  heartbeat: HeartbeatStatus;
  telegram: { enabled: boolean; running: boolean; botUsername?: string };
  a2aSelfCard: {
    name: string;
    endpointUrl: string;
    protocol: string;
  };
}

export type ReefConnection = { enabled: false } | {
  enabled: true;
  port: number;
  connection: "online" | "auth" | "offline" | "invalid";
  pending: number;
  sent: number;
  failed: number;
  dropped: number;
  e1?: {
    state: "off" | "connected" | "complete" | "stale";
    count: number;
    scoreInvalid: boolean;
    score?: { passed: number; unsafe: number; pass: boolean };
  };
};
