import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function getFinDataDir(): string {
  const override = process.env.FIN_DATA_DIR?.trim();
  if (override) return override;
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "fin");
  }
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(base, "fin");
}

export function ensurePrivateDir(dir: string): void {
  if (process.platform === "win32") {
    fs.mkdirSync(dir, { recursive: true });
  } else {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

export function loadOrCreateAuthToken(dataDir: string): string {
  const fromEnv = process.env.FIN_TOKEN?.trim();
  if (fromEnv) return fromEnv;

  ensurePrivateDir(dataDir);
  const tokenFile = path.join(dataDir, "token");
  if (fs.existsSync(tokenFile)) {
    const existing = fs.readFileSync(tokenFile, "utf8").trim();
    if (existing.length >= 16) return existing;
  }

  const token = crypto.randomBytes(24).toString("hex");
  if (process.platform === "win32") {
    fs.writeFileSync(tokenFile, token, "utf8");
  } else {
    fs.writeFileSync(tokenFile, token, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tokenFile, 0o600);
  }
  return token;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function isAuthorizedRequest(req: Request, expectedToken: string): boolean {
  const auth = req.headers.get("authorization") || "";
  if (auth.startsWith("Bearer ")) {
    if (constantTimeEqual(auth.slice(7).trim(), expectedToken)) return true;
  }
  const url = new URL(req.url);
  const qToken = url.searchParams.get("token");
  if (qToken && constantTimeEqual(qToken, expectedToken)) return true;
  return false;
}
