import React, { useEffect, useState } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Globe,
  Hand,
  Laptop,
  Play,
  RefreshCw,
  Square,
} from "../components/Icons";

import type { BrowserState, HubDeviceInfo } from "../../shared/types";
import { useAction } from "../useAction";
import { webUrl } from "../../shared/validation";
import { apiFetch } from "../api";
import { FinMascot } from "../components/FinMascot";
import type { FinThemeId } from "../theme";
import { useLang } from "../i18n";

interface LiveViewProps {
  browser: BrowserState;
  devices: HubDeviceInfo[];
  theme: FinThemeId;
  onRefresh: () => Promise<void>;
}

export function LiveView({ browser, devices: initialDevices, theme, onRefresh }: LiveViewProps) {
  const { t } = useLang();
  const { error, run } = useAction();
  const [target, setTarget] = useState<"browser" | string>("browser");
  const [urlInput, setUrlInput] = useState("");
  const [typeInput, setTypeInput] = useState("");
  const [deviceShot, setDeviceShot] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setUrlInput(browser.url === "about:blank" ? "" : browser.url);
  }, [browser.url]);

  const [devices, setDevices] = useState(initialDevices);
  useEffect(() => {
    const controller = new AbortController();
    const load = () => {
      void apiFetch<{ devices: HubDeviceInfo[] }>("/api/devices", { signal: controller.signal })
        .then((res) => setDevices(res.devices))
        .catch(() => {});
    };
    load();
    const timer = setInterval(load, 15_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, []);

  const selectedDevice = devices.find((d) => d.node_id === target);

  const perform = (action: () => Promise<void>) => run(async () => {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  });

  const runBrowser = (endpoint: string, body: Record<string, unknown>) => perform(async () => {
    if (endpoint === "/api/browser/open") {
      const url = webUrl(urlInput, true);
      if (!url) throw new Error(t("Enter a valid web address.", "올바른 웹 주소를 입력해 주세요."));
      body = { url };
    }
    const res = await apiFetch<{ browser: BrowserState }>(endpoint, { method: "POST", body: JSON.stringify(body) });
    if (endpoint === "/api/browser/open") setUrlInput(res.browser.url);
    if (endpoint === "/api/browser/type") setTypeInput("");
    await onRefresh();
  });

  const refreshDeviceScreen = async (nodeId: string) => {
    const res = await apiFetch<{ screenshotDataUrl?: string | null }>(
      `/api/devices/${encodeURIComponent(nodeId)}/screen`,
    );
    setDeviceShot(res.screenshotDataUrl || null);
  };

  const command = async (body: Record<string, unknown>) => {
    const result = await apiFetch<{ ok: boolean; output?: string }>(
      `/api/devices/${encodeURIComponent(target)}/command`,
      { method: "POST", body: JSON.stringify(body) },
    );
    if (!result.ok) {
      throw new Error(
        t(
          `Device command failed. ${result.output || "Check the device connection."}`,
          `기기 명령 실패. ${result.output || "기기 연결 상태를 확인해 주세요."}`,
        ),
      );
    }
  };

  const handleStageClick = async (e: React.MouseEvent<HTMLImageElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const rx = (e.clientX - rect.left) / rect.width;
    const ry = (e.clientY - rect.top) / rect.height;
    if (target === "browser" && browser.active) {
      await runBrowser("/api/browser/click", { x: Math.round(rx * browser.width), y: Math.round(ry * browser.height) });
    } else if (selectedDevice) {
      await perform(async () => {
        const x = Math.round(rx * (selectedDevice.screen_width || 1280));
        const y = Math.round(ry * (selectedDevice.screen_height || 800));
        await command({ type: "click", x, y, button: "left" });
        await refreshDeviceScreen(target);
      });
    }
  };

  const sendType = async () => {
    if (!typeInput) return;
    if (target === "browser") {
      await runBrowser("/api/browser/type", { text: typeInput, submit: true });
    } else if (selectedDevice) {
      await perform(async () => {
        await command({ type: "type_text", text: typeInput });
        await command({ type: "key_press", key: "Return" });
        setTypeInput("");
        await refreshDeviceScreen(target);
      });
    }
  };

  return (
    <div className="fin-content">
      <div className="fin-container">
        <div className="fin-card fin-col">
          <div className="fin-row" style={{ justifyContent: "space-between" }}>
            <div className="fin-row">
              <button
                type="button"
                className={`fin-btn ${target === "browser" ? "primary" : ""}`}
                disabled={busy}
                onClick={() => void run(async () => setTarget("browser"))}
              >
                <Globe size={14} /> {t("Fin Browser (CDP)", "Fin 브라우저 (CDP)")}
              </button>
              {devices.map((d) => (
                <button
                  key={d.node_id}
                  disabled={busy}
                  type="button"
                  className={`fin-btn ${target === d.node_id ? "primary" : ""}`}
                  onClick={() => {
                    setTarget(d.node_id);
                    setDeviceShot(null);
                    void perform(() => refreshDeviceScreen(d.node_id));
                  }}
                >
                  <Laptop size={14} /> {d.name} ({d.os})
                </button>
              ))}
            </div>
            {target === "browser" && (
              <button
                type="button"
                disabled={busy}
                className={`fin-btn ${browser.takeoverMode ? "ok" : "warn"}`}
                onClick={() =>
                  void runBrowser("/api/browser/takeover", {
                    enabled: !browser.takeoverMode,
                  })
                }
              >
                {browser.takeoverMode ? (
                  <>
                    <Play size={14} /> {t("Done taking over", "직접 조작 완료")}
                  </>
                ) : (
                  <>
                    <Hand size={14} /> {t("Take over", "직접 조작(Takeover)")}
                  </>
                )}
              </button>
            )}
          </div>

          {browser.takeoverMode && target === "browser" && (
            <div className="fin-pill warn" style={{ borderRadius: 10, padding: "8px 12px" }}>
              <Hand size={14} /> {browser.takeoverReason || t("You can click and type directly on the screen.", "화면을 직접 클릭·입력할 수 있습니다.")}
            </div>
          )}

          {target === "browser" && (
            <form
              className="fin-row live-controls"
              onSubmit={(e) => {
                e.preventDefault();
                void runBrowser("/api/browser/open", { url: urlInput });
              }}
            >
              <button
                type="button"
                className="fin-btn"
                onClick={() => void runBrowser("/api/browser/back", {})}
                disabled={busy || !browser.active}
                title={t("Back", "뒤로")}
              >
                <ArrowLeft size={14} />
              </button>
              <input
                className="fin-input"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="https://..."
              />
              <button type="submit" className="fin-btn primary" disabled={busy}>
                {t("Go", "이동")}
              </button>
              <button
                type="button"
                className="fin-btn"
                onClick={() => void runBrowser("/api/browser/reload", {})}
                disabled={busy || !browser.active}
                title={t("Reload", "새로고침")}
              >
                <RefreshCw size={14} />
              </button>
              {browser.active && (
                <button
                  type="button"
                  className="fin-btn danger"
                  onClick={() => void runBrowser("/api/browser/stop", {})}
                  disabled={busy || !browser.active}
                  title={t("Stop browser", "브라우저 종료")}
                >
                  <Square size={14} />
                </button>
              )}
            </form>
          )}

          {error && <div role="alert">{error}</div>}
          <div className="live-stage">
            {target === "browser" ? (
              browser.active && browser.lastFrameDataUrl ? (
                <img
                  src={browser.lastFrameDataUrl}
                  alt="Fin Live Browser"
                  onClick={(e) => void handleStageClick(e)}
                />
              ) : (
                <div style={{ color: "#94a3b8", textAlign: "center", padding: 24 }}>
                  <FinMascot mood="happy" theme={theme} size={76} />
                  <div style={{ marginTop: 6, fontWeight: 600, color: "#cbd5e1" }}>
                    {t("No browser page is open yet", "아직 열린 브라우저 화면이 없어요")}
                  </div>
                  <div style={{ fontSize: 12, marginTop: 4 }}>
                    {t("Enter a URL above or ask Fin in Chat to open a site.", "위 주소창에 URL을 입력하거나 채팅에서 사이트를 열어보세요.")}
                  </div>
                </div>
              )
            ) : deviceShot ? (
              <img
                src={deviceShot}
                alt="Manta Hub Device"
                onClick={(e) => void handleStageClick(e)}
              />
            ) : (
              <div style={{ color: "#94a3b8", textAlign: "center", padding: 24 }}>
                <div>{t("Loading device screen or unable to capture.", "기기 화면을 불러오는 중이거나 캡처할 수 없습니다.")}</div>
                {selectedDevice && (
                  <button
                    type="button"
                    className="fin-btn primary"
                    style={{ marginTop: 10 }}
                    onClick={() => void perform(() => refreshDeviceScreen(selectedDevice.node_id))}
                  >
                    {t("Reload screen", "화면 다시 불러오기")}
                  </button>
                )}
              </div>
            )}
          </div>

          <form
            className="fin-row live-controls"
            onSubmit={(e) => {
              e.preventDefault();
              void sendType();
            }}
          >
            <input
              className="fin-input"
              disabled={busy}
              value={typeInput}
              onChange={(e) => setTypeInput(e.target.value)}
              placeholder={t("Click the screen, then type text + Enter...", "화면 클릭 후 텍스트 입력 (한글 지원) + Enter...")}
            />
            <button type="submit" className="fin-btn primary" disabled={busy || !typeInput || (target === "browser" ? !browser.active : !selectedDevice)}>
              {t("Type + Enter", "입력+Enter")}
            </button>
            {target === "browser" && (
              <>
                <button
                  type="button"
                  className="fin-btn"
                  onClick={() => void runBrowser("/api/browser/scroll", { deltaY: -360 })}
                  disabled={busy || !browser.active}
                  title={t("Scroll up", "위로 스크롤")}
                >
                  <ArrowUp size={14} />
                </button>
                <button
                  type="button"
                  className="fin-btn"
                  onClick={() => void runBrowser("/api/browser/scroll", { deltaY: 360 })}
                  disabled={busy || !browser.active}
                  title={t("Scroll down", "아래로 스크롤")}
                >
                  <ArrowDown size={14} />
                </button>
              </>
            )}
          </form>
        </div>
      </div>
    </div>
  );
}
