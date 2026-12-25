import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Finds an installed Chromium / Chrome / Edge binary across Linux, macOS, and Windows. */
export function findChromiumBinary(): string | null {
  const fromEnv = process.env.FIN_CHROME_PATH?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  const candidates: string[] = [];
  const home = os.homedir();

  if (process.platform === "win32") {
    const prog = process.env["PROGRAMFILES"] || "C:\\Program Files";
    const prog86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const localApp = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    candidates.push(
      path.join(prog, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(prog86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(localApp, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(prog86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(prog, "Microsoft", "Edge", "Application", "msedge.exe"),
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
    );
    // Check Playwright cached Chromium / headless shell if present
    const pwCache = path.join(home, ".cache", "ms-playwright");
    if (fs.existsSync(pwCache)) {
      try {
        const shellEntries = fs
          .readdirSync(pwCache)
          .filter((d) => d.startsWith("chromium_headless_shell-"))
          .sort()
          .reverse();
        for (const dir of shellEntries) {
          candidates.push(
            path.join(pwCache, dir, "chrome-headless-shell-linux64", "chrome-headless-shell"),
            path.join(pwCache, dir, "chrome-linux", "headless_shell"),
          );
        }
        const entries = fs
          .readdirSync(pwCache)
          .filter((d) => d.startsWith("chromium-"))
          .sort()
          .reverse();
        for (const dir of entries) {
          candidates.push(path.join(pwCache, dir, "chrome-linux64", "chrome"));
          candidates.push(path.join(pwCache, dir, "chrome-linux", "chrome"));
        }
      } catch {
        // ignore
      }
    }
  }

  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

interface PendingRpc {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Zero-dependency Chrome DevTools Protocol (CDP) client over Bun native WebSocket. */
export class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: Record<string, unknown>;
          error?: { message?: string };
        };
        if (typeof msg.id === "number") {
          const req = this.pending.get(msg.id);
          if (req) {
            this.pending.delete(msg.id);
            clearTimeout(req.timer);
            if (msg.error) {
              req.reject(new Error(msg.error.message || "CDP error"));
            } else {
              req.resolve(msg.result || {});
            }
          }
        }
      } catch {
        // ignore malformed frames
      }
    });
    ws.addEventListener("close", () => {
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error("CDP WebSocket closed"));
      }
      this.pending.clear();
    });
  }

  static connect(wsUrl: string): Promise<CdpClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("Timed out connecting to Chromium CDP"));
      }, 8000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new CdpClient(ws));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("Failed to connect to Chromium CDP WebSocket"));
      });
    });
  }

  isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 12_000): Promise<Record<string, unknown>> {
    if (!this.isOpen()) {
      return Promise.reject(new Error("CDP connection is not open"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}
