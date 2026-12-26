import React, { createContext, useContext, useEffect, useState } from "react";
import {
  bookingTasks,
  bookingWaits,
  callStatusLabels,
  type BookingTask,
  type PhoneCallRecord,
} from "../shared/types";
import type { FinThemeId } from "./theme";

export type Lang = "en" | "ko";

const STORAGE_KEY = "fin_lang";

function readInitialLang(): Lang {
  if (typeof window === "undefined") return "en";
  const param = new URLSearchParams(window.location.search).get("lang");
  if (param === "ko" || param === "en") return param;
  const saved = window.localStorage.getItem(STORAGE_KEY);
  return saved === "ko" ? "ko" : "en";
}

let currentLang: Lang = readInitialLang();

export function getLang(): Lang {
  return currentLang;
}

export function localeFor(lang: Lang): string {
  return lang === "ko" ? "ko-KR" : "en-US";
}

const THEME_LABELS_EN: Record<FinThemeId, string> = {
  ocean: "Ocean",
  mint: "Mint",
  peach: "Mochi",
  lavender: "Luna",
};

const THEME_LABELS_KO: Record<FinThemeId, string> = {
  ocean: "오션",
  mint: "민트",
  peach: "모찌",
  lavender: "루나",
};

export function themeLabel(id: FinThemeId, lang: Lang): string {
  return lang === "ko" ? THEME_LABELS_KO[id] : THEME_LABELS_EN[id];
}

const CALL_STATUS_EN: Record<PhoneCallRecord["status"], string> = {
  awaiting_approval: "Awaiting approval",
  dialing: "Dialing",
  in_progress: "In progress",
  completed: "Completed",
  failed: "Failed",
  rejected: "Rejected",
  busy: "Busy",
  no_answer: "No answer",
  canceled: "Canceled",
  unknown: "Unconfirmed",
};

export function callStatusLabel(status: PhoneCallRecord["status"], lang: Lang): string {
  return lang === "ko" ? callStatusLabels[status] : CALL_STATUS_EN[status];
}

const BOOKING_TASKS_EN: Record<BookingTask, string> = {
  fin_lookup: "Check peer, time & party",
  fin_watch: "Register watcher",
  fin_signal: "Detect condition",
  fin_stock: "Recheck availability",
  fin_proposal: "Propose schedule",
  fin_consent: "Mutual approval",
  fin_dial: "Approve call",
  fin_call: "Finish call",
  fin_receipt: "Verify confirmation code",
};

export function bookingTaskLabel(task: BookingTask, lang: Lang): string {
  return lang === "ko" ? bookingTasks[task] : BOOKING_TASKS_EN[task];
}

const BOOKING_WAITS_EN: Record<keyof typeof bookingWaits, string> = {
  input: "more details",
  signal: "watch condition",
  retry: "next availability check",
  review: "request review",
  owner: "your approval",
  peer: "friend's approval",
  both: "both approvals",
  number: "venue phone number",
  dial: "call approval",
  call: "call outcome",
  receipt: "confirmation code",
};

export function bookingWaitLabel(wait: keyof typeof bookingWaits, lang: Lang): string {
  return lang === "ko" ? bookingWaits[wait] : BOOKING_WAITS_EN[wait];
}

export function bookingResultLabel(call: PhoneCallRecord, lang: Lang): string {
  const b = call.booking;
  if (!b) return "";
  if (lang === "ko") {
    const status =
      call.status === "completed" && b.reference
        ? "예약 확정 · 확인번호 " + b.reference
        : callStatusLabels[call.status] + " · 예약 미확인";
    return [call.calleeName, b.slot, b.partySize + "명", status].join(" · ");
  }
  const status =
    call.status === "completed" && b.reference
      ? "Booking confirmed · Ref " + b.reference
      : CALL_STATUS_EN[call.status] + " · Unconfirmed";
  return [call.calleeName, b.slot, `${b.partySize} ${b.partySize === 1 ? "guest" : "guests"}`, status].join(" · ");
}

export type BrowserActionKey = "open" | "click" | "snapshot" | "scroll" | "type";

const BROWSER_ACTION_LABELS: Record<BrowserActionKey, [string, string]> = {
  open: ["Open page", "페이지 열기"],
  click: ["Click page", "화면 클릭"],
  snapshot: ["Inspect page", "화면 확인"],
  scroll: ["Scroll page", "화면 스크롤"],
  type: ["Type text", "내용 입력"],
};

export function browserActionKey(title: string): BrowserActionKey | undefined {
  const match = /^(?:Manta 실행 승인: )?mcp__fin__fin_browser_(\w+)$/.exec(title);
  if (!match) return undefined;
  return match[1] in BROWSER_ACTION_LABELS ? (match[1] as BrowserActionKey) : undefined;
}

export function browserActionLabel(key: BrowserActionKey, lang: Lang): string {
  return BROWSER_ACTION_LABELS[key][lang === "ko" ? 1 : 0];
}

/** Localizes built-in default thread titles while leaving user-renamed titles untouched. */
export function threadTitleLabel(title: string, lang: Lang): string {
  if (lang === "en") {
    if (title === "핀과 시작하기") return "Getting started";
    if (title === "새 대화") return "New chat";
  } else {
    if (title === "Getting started") return "핀과 시작하기";
    if (title === "New chat") return "새 대화";
  }
  return title;
}

type LangContextValue = {
  lang: Lang;
  setLang: (lang: Lang) => void;
  toggleLang: () => void;
  t: (en: string, ko: string) => string;
};

const LangContext = createContext<LangContextValue>({
  lang: "en",
  setLang: () => {},
  toggleLang: () => {},
  t: (en) => en,
});

export function LangProvider({ children }: { children: React.ReactNode }) {
  const [lang, setLangState] = useState<Lang>(() => currentLang);

  const setLang = (next: Lang) => {
    currentLang = next;
    setLangState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {}
  };

  useEffect(() => {
    currentLang = lang;
    document.documentElement.lang = lang;
  }, [lang]);

  const value: LangContextValue = {
    lang,
    setLang,
    toggleLang: () => setLang(lang === "en" ? "ko" : "en"),
    t: (en, ko) => (lang === "ko" ? ko : en),
  };

  return <LangContext.Provider value={value}>{children}</LangContext.Provider>;
}

export function useLang(): LangContextValue {
  return useContext(LangContext);
}
