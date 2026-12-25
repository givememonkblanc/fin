import net from "node:net";
import path from "node:path";

import type { BrowserState } from "../../shared/types";
import { ensurePrivateDir } from "../auth";
import { CdpClient, findChromiumBinary } from "./cdp";

export interface InteractiveElement {
  index: number;
  tag: string;
  role: string;
  text: string;
  href?: string;
  x: number;
  y: number;
}

export interface PageSnapshot {
  url: string;
  title: string;
  textExcerpt: string;
  elements: InteractiveElement[];
  humanGateDetected?: string;
  loading?: boolean;
  screenshotDataUrl?: string;
}

const busyPage = `document.readyState === 'loading' || !!document.querySelector('[aria-busy="true"]:not([hidden])')`;
const VIEWPORT_W = 1280;
const VIEWPORT_H = 800;

function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 9222;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function isAllowedBrowserUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" || raw === "about:blank";
  } catch {
    return false;
  }
}

/**
 * Managed native Chromium session controlled strictly via CDP over WebSocket.
 * Streams live JPEG screenshots and supports direct Human Takeover (click/type/scroll).
 */
export class BrowserSession {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private cdp: CdpClient | null = null;
  private starting?: Promise<void>;
  private debugPort: number | null = null;
  private readonly profileDir: string;
  private readonly onFrame: (state: BrowserState) => void;
  private state: BrowserState = {
    active: false,
    url: "about:blank",
    title: "Idle",
    width: VIEWPORT_W,
    height: VIEWPORT_H,
    takeoverMode: false,
    updatedAt: Date.now(),
  };

  constructor(dataDir: string, onFrame: (state: BrowserState) => void) {
    this.profileDir = path.join(dataDir, "browser-profile");
    this.onFrame = onFrame;
  }

  getState(): BrowserState {
    return { ...this.state };
  }

  setTakeover(enabled: boolean, reason?: string): BrowserState {
    this.state = {
      ...this.state,
      takeoverMode: enabled,
      takeoverReason: enabled ? reason || "직접 조작 모드 활성" : undefined,
      updatedAt: Date.now(),
    };
    this.onFrame(this.getState());
    return this.getState();
  }

  async ensureStarted(): Promise<void> {
    if (this.cdp?.isOpen() && this.proc) return;
    this.starting ??= this.startBrowser().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private async startBrowser(): Promise<void> {
    await this.stop();

    const bin = findChromiumBinary();
    if (!bin) {
      throw new Error(
        "Chromium/Chrome binary not found. Set FIN_CHROME_PATH or install Chrome/Chromium.",
      );
    }
    ensurePrivateDir(this.profileDir);
    const port = await pickFreePort();
    this.debugPort = port;

    const isHeadlessShell = bin.includes("headless-shell") || bin.includes("headless_shell");
    const args = [
      bin,
      ...(isHeadlessShell ? [] : ["--headless=new"]),
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--password-store=basic",
      "--use-mock-keychain",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${this.profileDir}`,
      `--window-size=${VIEWPORT_W},${VIEWPORT_H}`,
      "--lang=ko-KR",
      "about:blank",
    ];
    this.proc = Bun.spawn(args, { stdout: "ignore", stderr: "ignore" });

    const wsUrl = await this.waitForPageTarget(port);
    this.cdp = await CdpClient.connect(wsUrl);
    await this.cdp.send("Page.enable");
    await this.cdp.send("Runtime.enable");
    await this.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: VIEWPORT_W,
      height: VIEWPORT_H,
      deviceScaleFactor: 1,
      mobile: false,
    });

    this.state = {
      ...this.state,
      active: true,
      updatedAt: Date.now(),
    };
    await this.captureFrame();
  }

  private async waitForPageTarget(port: number): Promise<string> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (res.ok) {
          const targets = (await res.json()) as Array<{
            type?: string;
            webSocketDebuggerUrl?: string;
          }>;
          const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
          if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
        }
      } catch {
        // retry until ready
      }
      await Bun.sleep(150);
    }
    throw new Error("Chromium CDP endpoint did not become ready in time");
  }

  async navigate(rawUrl: string): Promise<PageSnapshot> {
    const normalized = rawUrl.match(/^https?:\/\//i) ? rawUrl : `https://${rawUrl}`;
    if (!isAllowedBrowserUrl(normalized)) {
      throw new Error(`Unsupported URL protocol: ${rawUrl}`);
    }
    await this.ensureStarted();
    const nav = await this.cdp!.send("Page.navigate", { url: normalized });
    if (nav.errorText) throw new Error(`페이지를 열 수 없습니다. ${nav.errorText}`);
    await this.waitForSettle();
    return this.snapshotPage(true);
  }

  async click(x: number, y: number): Promise<PageSnapshot> {
    await this.ensureStarted();
    const cx = Math.max(0, Math.min(VIEWPORT_W, Math.round(x)));
    const cy = Math.max(0, Math.min(VIEWPORT_H, Math.round(y)));
    await this.cdp!.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: cx,
      y: cy,
    });
    await this.cdp!.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: cx,
      y: cy,
      button: "left",
      clickCount: 1,
    });
    await this.cdp!.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: cx,
      y: cy,
      button: "left",
      clickCount: 1,
    });
    await Bun.sleep(450);
    return this.snapshotPage(true);
  }

  async typeText(text: string, submit = false): Promise<PageSnapshot> {
    await this.ensureStarted();
    // Input.insertText supports Korean & all Unicode cleanly!
    await this.cdp!.send("Input.insertText", { text });
    if (submit) {
      return this.pressKey("Enter");
    } else {
      await Bun.sleep(250);
    }
    return this.snapshotPage();
  }

  async pressKey(key: string): Promise<PageSnapshot> {
    await this.ensureStarted();
    const keyMap: Record<string, { code: string; key: string; keyCode: number }> = {
      Enter: { code: "Enter", key: "Enter", keyCode: 13 },
      Backspace: { code: "Backspace", key: "Backspace", keyCode: 8 },
      Tab: { code: "Tab", key: "Tab", keyCode: 9 },
      Escape: { code: "Escape", key: "Escape", keyCode: 27 },
      ArrowDown: { code: "ArrowDown", key: "ArrowDown", keyCode: 40 },
      ArrowUp: { code: "ArrowUp", key: "ArrowUp", keyCode: 38 },
    };
    const spec = keyMap[key] || { code: key, key, keyCode: key.charCodeAt(0) || 0 };
    await this.cdp!.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      ...(key === "Enter" ? { text: "\r", unmodifiedText: "\r" } : {}),
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
      nativeVirtualKeyCode: spec.keyCode,
    });
    await this.cdp!.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
      nativeVirtualKeyCode: spec.keyCode,
    });
    await Bun.sleep(400);
    return this.snapshotPage();
  }

  async scroll(deltaY: number): Promise<PageSnapshot> {
    await this.ensureStarted();
    await this.cdp!.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: VIEWPORT_W / 2,
      y: VIEWPORT_H / 2,
      deltaX: 0,
      deltaY,
    });
    await Bun.sleep(300);
    return this.snapshotPage();
  }

  async goBack(): Promise<PageSnapshot> {
    await this.ensureStarted();
    await this.cdp!.send("Runtime.evaluate", { expression: "window.history.back()" });
    await Bun.sleep(500);
    return this.snapshotPage();
  }

  async reload(): Promise<PageSnapshot> {
    if (!this.state.active || !this.cdp) throw new Error("열린 브라우저가 없습니다.");
    await this.cdp.send("Page.reload", { ignoreCache: true });
    await this.waitForSettle();
    return this.snapshotPage();
  }

  async captureFrame(): Promise<string | undefined> {
    if (!this.cdp?.isOpen()) return undefined;
    const res = await this.cdp.send("Page.captureScreenshot", {
      format: "jpeg",
      quality: 72,
    });
    const b64 = typeof res.data === "string" ? res.data : "";
    if (!b64) return undefined;
    const dataUrl = `data:image/jpeg;base64,${b64}`;
    this.state = {
      ...this.state,
      active: true,
      lastFrameDataUrl: dataUrl,
      updatedAt: Date.now(),
    };
    this.onFrame(this.getState());
    return dataUrl;
  }

  /**
   * Renders a URL in an isolated temporary background CDP tab (`Target.createTarget` -> `closeTarget`)
   * so background SPA watchers never hijack or overwrite the user's active Live / Takeover tab.
   */
  async readUrlInBackgroundTab(rawUrl: string): Promise<{ title: string; textExcerpt: string }> {
    const normalized = rawUrl.match(/^https?:\/\//i) ? rawUrl : `https://${rawUrl}`;
    if (!isAllowedBrowserUrl(normalized)) {
      throw new Error(`Unsupported URL protocol: ${rawUrl}`);
    }
    await this.ensureStarted();
    if (!this.debugPort) throw new Error("CDP debug port unavailable");

    const created = (await this.cdp!.send("Target.createTarget", { url: "about:blank", background: true })) as {
      targetId?: string;
    };
    const targetId = created.targetId;
    if (!targetId) throw new Error("Failed to create background CDP target");

    let tabCdp: CdpClient | null = null;
    try {
      const listRes = await fetch(`http://127.0.0.1:${this.debugPort}/json/list`);
      const targets = (await listRes.json()) as Array<{
        id?: string;
        webSocketDebuggerUrl?: string;
      }>;
      const tab = targets.find((t) => t.id === targetId && t.webSocketDebuggerUrl);
      if (!tab?.webSocketDebuggerUrl) throw new Error("Background CDP target WS not found");

      tabCdp = await CdpClient.connect(tab.webSocketDebuggerUrl);
      await tabCdp.send("Page.enable");
      await tabCdp.send("Network.setCacheDisabled", { cacheDisabled: true });
      await tabCdp.send("Runtime.enable");
      const nav = await tabCdp.send("Page.navigate", { url: normalized });
      if (nav.errorText) throw new Error(String(nav.errorText));
      await this.waitForSettle(tabCdp);

      const evalRes = await tabCdp.send("Runtime.evaluate", {
        returnByValue: true,
        expression: `({ login: !!document.querySelector('input[type=password]'), status: performance.getEntriesByType('navigation')[0]?.responseStatus, title: document.title || '', text: (document.body?.innerText || '').replace(/\\s+/g, ' ').trim() })`,
      });
      const val = (evalRes.result as { value?: { login?: boolean; status?: number; title?: string; text?: string } } | undefined)?.value;
      if (!val?.status || val.status < 200 || val.status >= 300) throw new Error(`HTTP ${val?.status ?? "확인 실패"}`);
      if (val.login) throw new Error("로그인이 필요합니다. 감시 조건을 확인하지 못했습니다.");
      if (!val.text?.trim()) throw new Error("페이지 내용이 비어 있습니다.");
      return {
        title: String(val?.title || ""),
        textExcerpt: String(val?.text || ""),
      };
    } finally {
      tabCdp?.close();
      await this.cdp?.send("Target.closeTarget", { targetId }).catch(() => {});
    }
  }

  async snapshotPage(waitForContent = false): Promise<PageSnapshot> {
    await this.ensureStarted();
    // Poll only the DOM while the page explicitly signals work. Never repeat the click.
    if (waitForContent) {
      for (let i = 0; i < 12; i++) {
        const state = await this.cdp!.send("Runtime.evaluate", {
          returnByValue:true, expression: busyPage,
        });
        if (!(state.result as {value?:boolean})?.value) break;
        await Bun.sleep(150);
      }
    }
    const evalRes = await this.cdp!.send("Runtime.evaluate", {
      returnByValue: true,
      expression: `(() => {
        const title = document.title || '';
        const url = location.href || '';
        const text = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 3200);
        const elements = [];
        const collectFromDoc = (doc, offsetX, offsetY) => {
          const sel = 'a,button,input,select,textarea,[role="button"],[onclick],[tabindex]:not([tabindex="-1"])';
          const nodes = Array.from(doc.querySelectorAll(sel));
          for (const el of nodes) {
            if (elements.length >= 60) break;
            const rect = el.getBoundingClientRect();
            if (rect.width < 6 || rect.height < 6) continue;
            if (rect.bottom + offsetY < 0 || rect.top + offsetY > window.innerHeight) continue;
            const label = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('value') || el.getAttribute('name') || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
            if (!label && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && el.tagName !== 'SELECT') continue;
            elements.push({
              index: elements.length + 1,
              tag: el.tagName.toLowerCase(),
              role: el.getAttribute('role') || el.getAttribute('type') || el.tagName.toLowerCase(),
              text: label,
              href: el.tagName === 'A' ? (el.getAttribute('href') || '').slice(0, 120) : undefined,
              x: Math.round(offsetX + rect.left + rect.width / 2),
              y: Math.round(offsetY + rect.top + rect.height / 2),
            });
          }
          // Also include pointer-cursor clickable divs/spans (common in Korean SPA sites)
          if (elements.length < 60) {
            for (const el of Array.from(doc.querySelectorAll('div,span,li')).slice(0, 250)) {
              if (elements.length >= 60) break;
              if (el.closest(sel)) continue;
              const style = doc.defaultView?.getComputedStyle(el);
              if (!style || style.cursor !== 'pointer') continue;
              const rect = el.getBoundingClientRect();
              if (rect.width < 12 || rect.height < 12 || rect.bottom + offsetY < 0 || rect.top + offsetY > window.innerHeight) continue;
              const label = (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 50);
              if (!label) continue;
              elements.push({
                index: elements.length + 1,
                tag: el.tagName.toLowerCase(),
                role: 'clickable',
                text: label,
                x: Math.round(offsetX + rect.left + rect.width / 2),
                y: Math.round(offsetY + rect.top + rect.height / 2),
              });
            }
          }
        };
        collectFromDoc(document, 0, 0);
        for (const frame of Array.from(document.querySelectorAll('iframe')).slice(0, 4)) {
          try {
            if (frame.contentDocument) {
              const r = frame.getBoundingClientRect();
              collectFromDoc(frame.contentDocument, r.left + frame.clientLeft, r.top + frame.clientTop);
            }
          } catch {}
        }
        const lower = (title + ' ' + text.slice(0, 800)).toLowerCase();
        let humanGate = '';
        if (document.querySelector('iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[src*="turnstile"]') || /verify you are human|captcha|로봇이 아닙니다|보안문자/.test(lower)) {
          humanGate = 'CAPTCHA / 사람 확인 화면이 감지되었습니다. 직접 조작(Takeover)으로 완료한 뒤 재개해 주세요.';
        } else if (document.querySelector('input[type="password"]')) {
          humanGate = '비밀번호 로그인 화면이 감지되었습니다. 보안을 위해 직접 조작(Takeover)으로 로그인해 주세요.';
        }
        return { title, url, textExcerpt: text, elements, humanGate, loading: ${busyPage} };
      })()`,
    });

    const val = (evalRes.result as { value?: Record<string, unknown> } | undefined)?.value || {};
    const url = String(val.url || this.state.url);
    const title = String(val.title || "Untitled");
    const textExcerpt = String(val.textExcerpt || "");
    const elements = (Array.isArray(val.elements) ? val.elements : []) as InteractiveElement[];
    const humanGateDetected = typeof val.humanGate === "string" && val.humanGate ? val.humanGate : undefined;

    this.state = {
      ...this.state,
      active: true,
      url,
      title,
      takeoverMode: humanGateDetected ? true : this.state.takeoverMode,
      takeoverReason: humanGateDetected || this.state.takeoverReason,
      updatedAt: Date.now(),
    };

    const screenshotDataUrl = await this.captureFrame();
    return {
      url,
      title,
      textExcerpt,
      elements,
      humanGateDetected,
      loading: val.loading === true,
      screenshotDataUrl,
    };
  }

  private async waitForSettle(cdp = this.cdp!): Promise<void> {
    for (let i = 0; i < 16; i++) {
      try {
        const res = await cdp.send("Runtime.evaluate", {
          returnByValue: true,
          expression: "document.readyState",
        });
        const state = (res.result as { value?: string } | undefined)?.value;
        if (state === "complete" || state === "interactive") {
          await Bun.sleep(350);
          return;
        }
      } catch {
        // ignore transient errors during nav
      }
      await Bun.sleep(200);
    }
  }

  async stop(): Promise<void> {
    this.cdp?.close();
    this.cdp = null;
    this.debugPort = null;
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
    this.state = {
      ...this.state,
      active: false,
      url: "about:blank",
      title: "Idle",
      lastFrameDataUrl: undefined,
      takeoverMode: false,
      takeoverReason: undefined,
      updatedAt: Date.now(),
    };
    this.onFrame(this.getState());
  }
}
