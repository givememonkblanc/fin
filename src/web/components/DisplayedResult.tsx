import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { apiFetch } from "../api";

export const TrackingEnabled = createContext(false);

// Mounting an offscreen result or receiving a WebSocket update is not a display.
export function DisplayedResult({ id, version, children }: {
  id: string; version?: string | number; children: ReactNode;
}) {
  const enabled = useContext(TrackingEnabled);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!enabled || !version || !element || !window.IntersectionObserver) return;
    let active = true;
    let disposed = false;
    let retries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observe = () => {
      clearTimeout(timer);
      observer.disconnect();
      if (active && document.visibilityState === "visible") observer.observe(element);
    };
    const observer = new IntersectionObserver(entries => {
      if (!active || document.visibilityState !== "visible" || (entries.at(-1)?.intersectionRatio ?? 0) < 0.5) return;
      active = false;
      observer.disconnect();
      void apiFetch("/api/reef/displayed", {
        method: "POST", body: JSON.stringify({ id, version }), signal: AbortSignal.timeout(5000),
      }).catch(error => {
        if (disposed || error.message === "UNAUTHORIZED") return;
        active = true;
        // Recheck visibility before each retry. Fin deduplicates a lost response.
        if (retries < 3) timer = setTimeout(observe, 1000 * 2 ** retries++);
      });
    }, { threshold: 0.5 });
    window.addEventListener("online", observe);
    document.addEventListener("visibilitychange", observe);
    observe();
    return () => {
      disposed = true;
      active = false;
      clearTimeout(timer);
      window.removeEventListener("online", observe);
      observer.disconnect();
      document.removeEventListener("visibilitychange", observe);
    };
  }, [enabled, id, version]);
  return enabled && version ? <span ref={ref}>{children}</span> : <>{children}</>;
}
