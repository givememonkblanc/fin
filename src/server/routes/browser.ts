import { webUrl } from "../../shared/validation";
import type { ApiRouteContext } from "./api";
import { jsonResponse, readJsonBody } from "./http";

export async function handleBrowser(
  req: Request,
  pathname: string,
  { browser, hub, agent }: ApiRouteContext,
): Promise<Response> {
  // Browser CDP & Takeover
  if (pathname === "/api/browser/open" && req.method === "POST") {
    const body = await readJsonBody<{ url?: string }>(req);
    const url = webUrl(body.url || "", true);
    if (!url) return jsonResponse({ error: "올바른 웹 주소를 입력해 주세요." }, 400);
    const snapshot = await browser.navigate(url);
    return jsonResponse({ snapshot, browser: browser.getState() });
  }
  if (["click", "type", "back", "scroll", "key", "reload"].includes(pathname.split("/")[3]) && !browser.getState().active) {
    return jsonResponse({ error: "먼저 브라우저에서 페이지를 열어 주세요." }, 409);
  }
  if (pathname === "/api/browser/reload" && req.method === "POST") {
    const snapshot = await browser.reload();
    return jsonResponse({ snapshot, browser: browser.getState() });
  }
  if (pathname === "/api/browser/click" && req.method === "POST") {
    const body = await readJsonBody<{ x?: number; y?: number }>(req);
    const snapshot = await browser.click(Number(body.x || 0), Number(body.y || 0));
    return jsonResponse({ snapshot, browser: browser.getState() });
  }
  if (pathname === "/api/browser/type" && req.method === "POST") {
    const body = await readJsonBody<{ text?: string; submit?: boolean }>(req);
    const snapshot = await browser.typeText(String(body.text || ""), Boolean(body.submit));
    return jsonResponse({ snapshot, browser: browser.getState() });
  }
  if (pathname === "/api/browser/key" && req.method === "POST") {
    const body = await readJsonBody<{ key?: string }>(req);
    const snapshot = await browser.pressKey(String(body.key || "Enter"));
    return jsonResponse({ snapshot, browser: browser.getState() });
  }
  if (pathname === "/api/browser/scroll" && req.method === "POST") {
    const body = await readJsonBody<{ deltaY?: number }>(req);
    const snapshot = await browser.scroll(Number(body.deltaY || 320));
    return jsonResponse({ snapshot, browser: browser.getState() });
  }
  if (pathname === "/api/browser/back" && req.method === "POST") {
    const snapshot = await browser.goBack();
    return jsonResponse({ snapshot, browser: browser.getState() });
  }
  if (pathname === "/api/browser/frame" && req.method === "GET") {
    await browser.captureFrame();
    return jsonResponse({ browser: browser.getState() });
  }
  if (pathname === "/api/browser/takeover" && req.method === "POST") {
    const body = await readJsonBody<{ enabled?: boolean; reason?: string }>(req);
    if (!body.enabled) agent.finishTakeover();
    return jsonResponse({ browser: browser.setTakeover(Boolean(body.enabled), body.reason) });
  }
  if (pathname === "/api/browser/stop" && req.method === "POST") {
    agent.finishTakeover("브라우저를 닫아 직접 조작을 종료했습니다.");
    await browser.stop();
    return jsonResponse({ browser: browser.getState() });
  }

  // Manta Hub Devices
  if (pathname === "/api/devices" && req.method === "GET") {
    return jsonResponse({ devices: await hub.listDevices() });
  }
  const devScreenMatch = pathname.match(/^\/api\/devices\/([^/]+)\/screen$/);
  if (devScreenMatch && req.method === "GET") {
    const screen = await hub.getScreen(decodeURIComponent(devScreenMatch[1]));
    return jsonResponse({ screenshotDataUrl: screen });
  }
  const devCmdMatch = pathname.match(/^\/api\/devices\/([^/]+)\/command$/);
  if (devCmdMatch && req.method === "POST") {
    const body = await readJsonBody<Record<string, unknown>>(req);
    return jsonResponse(await hub.sendCommand(decodeURIComponent(devCmdMatch[1]), body));
  }

  return jsonResponse({ error: "Not found" }, 404);
}
