export type FinThemeId = "ocean" | "mint" | "peach" | "lavender";

export interface FinThemeSpec {
  id: FinThemeId;
  label: string;
  accent: string;
  accentDark: string;
  bubbleBg: string;
  bubbleText: string;
  auraTop: string;
  auraMid: string;
  gradStart: string;
  gradMid: string;
  gradEnd: string;
  coreGlow: string;
  rimHighlight: string;
}

export const FIN_THEMES: Record<FinThemeId, FinThemeSpec> = {
  ocean: {
    id: "ocean",
    label: "오션",
    accent: "#4D6BFE",
    accentDark: "#314EE0",
    bubbleBg: "#DCE8FF",
    bubbleText: "#102347",
    auraTop: "rgba(96, 165, 250, 0.28)",
    auraMid: "rgba(139, 92, 246, 0.12)",
    gradStart: "#7CF0E6",
    gradMid: "#5B8BFF",
    gradEnd: "#7C5CFF",
    coreGlow: "#4D6BFE",
    rimHighlight: "#D8FFFC",
  },
  mint: {
    id: "mint",
    label: "민트",
    accent: "#16C666",
    accentDark: "#0FA352",
    bubbleBg: "#C9F7D9",
    bubbleText: "#0B3B20",
    auraTop: "rgba(52, 211, 153, 0.28)",
    auraMid: "rgba(110, 231, 183, 0.12)",
    gradStart: "#9CF7C6",
    gradMid: "#2DD87E",
    gradEnd: "#10B981",
    coreGlow: "#16C666",
    rimHighlight: "#E4FFF0",
  },
  peach: {
    id: "peach",
    label: "모찌",
    accent: "#F472B6",
    accentDark: "#DB2777",
    bubbleBg: "#FFDCEB",
    bubbleText: "#4A1230",
    auraTop: "rgba(244, 114, 182, 0.26)",
    auraMid: "rgba(251, 146, 60, 0.12)",
    gradStart: "#FFD1DC",
    gradMid: "#FF8FC2",
    gradEnd: "#C084FC",
    coreGlow: "#F472B6",
    rimHighlight: "#FFF0F6",
  },
  lavender: {
    id: "lavender",
    label: "루나",
    accent: "#7C5CFF",
    accentDark: "#5B3CE0",
    bubbleBg: "#E3DDFF",
    bubbleText: "#231454",
    auraTop: "rgba(167, 139, 250, 0.28)",
    auraMid: "rgba(96, 165, 250, 0.12)",
    gradStart: "#C7D2FE",
    gradMid: "#8B7CFF",
    gradEnd: "#6366F1",
    coreGlow: "#7C5CFF",
    rimHighlight: "#F1EEFF",
  },
};

const STORAGE_KEY = "fin_character_theme";

export function loadSavedTheme(): FinThemeId {
  const raw = localStorage.getItem(STORAGE_KEY) as FinThemeId | null;
  return raw && raw in FIN_THEMES ? raw : "ocean";
}

export function saveTheme(id: FinThemeId): void {
  localStorage.setItem(STORAGE_KEY, id);
}

export function applyThemeCssVars(id: FinThemeId): void {
  const t = FIN_THEMES[id];
  const root = document.documentElement;
  root.style.setProperty("--brand", t.accent);
  root.style.setProperty("--brand-dark", t.accentDark);
  root.style.setProperty("--user-bubble-bg", t.bubbleBg);
  root.style.setProperty("--user-bubble-text", t.bubbleText);
  root.style.setProperty("--aura-top", t.auraTop);
  root.style.setProperty("--aura-mid", t.auraMid);
}
