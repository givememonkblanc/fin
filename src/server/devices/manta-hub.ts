import { validateInput } from "../tools/contract";
import { inputs } from "../tools/inputs";
import type { HubDeviceInfo } from "../../shared/types";

export function deviceSummary(args: Record<string, unknown>): string {
  const command = args.command as Record<string, unknown> | undefined;
  return `기기 ${String(args.nodeId || "미지정")} · ${String(command?.type || "동작 미지정")} 1회 실행 (15분 내 승인)`;
}

/** Connects Fin directly to `manta-hub` to inspect and control personal PCs / Android devices. */
export class MantaHubClient {
  private baseUrl: string;
  private token: string;
  private readonly controller = new AbortController();
  private cachedDevices: HubDeviceInfo[] = [];

  constructor(baseUrl: string, token = "") {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
  }

  configure(baseUrl: string, token: string): void {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
    this.cachedDevices = [];
  }

  stop(): void {
    this.controller.abort();
  }

  get stopped(): boolean {
    return this.controller.signal.aborted;
  }

  getCachedDevices(): HubDeviceInfo[] {
    return this.cachedDevices;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }

  async listDevices(): Promise<HubDeviceInfo[]> {
    if (!this.baseUrl) return [];
    try {
      const { baseUrl, token } = this;
      const res = await fetch(`${baseUrl}/api/devices`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(800),
      });
      if (!res.ok) return this.cachedDevices;
      const data = (await res.json()) as (HubDeviceInfo | {capabilities:Omit<HubDeviceInfo,"online">; online:boolean})[];
      if (baseUrl === this.baseUrl && token === this.token) {
        this.cachedDevices = data.map(d => "capabilities" in d ? {...d.capabilities, online:d.online} : d)
          .filter(d => typeof d.node_id === "string" && d.node_id);
      }
      return this.cachedDevices;
    } catch {
      return this.cachedDevices;
    }
  }

  async getScreen(nodeId: string): Promise<string | null> {
    const res = await fetch(
      `${this.baseUrl}/api/devices/${encodeURIComponent(nodeId)}/screen`,
      { headers: this.headers(), signal: AbortSignal.timeout(6000) },
    );
    if (!res.ok) return null;
    const mime = res.headers.get("content-type")?.split(";")[0];
    if (!mime || !["image/png","image/jpeg","image/webp","image/gif"].includes(mime)) return null;
    return `data:${mime};base64,${Buffer.from(await res.arrayBuffer()).toString("base64")}`;
  }

  async sendCommand(
    nodeId: string,
    command: Record<string, unknown>,
  ): Promise<{ ok: boolean; output: string; screenshotDataUrl?: string }> {
    if (validateInput(inputs.device_action,{nodeId,command})) {
      return {ok:false,output:"기기 명령과 필수 인자를 확인해 주세요."};
    }
    // The approved Fin payload uses type. Rust NodeCommand is tagged with action.
    const {type,...params} = command;
    if (type === "click") params.button ??= "left";
    const res = await fetch(
      `${this.baseUrl}/api/devices/${encodeURIComponent(nodeId)}/command`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({action:type,...params}),
        redirect: "error",
        signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(15_000)]),
      },
    );
    if (!res.ok) {
      return { ok: false, output: `Hub error HTTP ${res.status}` };
    }
    const data = (await res.json()) as {
      ok?: boolean;
      output?: string;
      image_base64?: string;
      image_mime?: string;
    };
    return {
      ok: data.ok === true,
      output: String(data.output || ""),
      screenshotDataUrl: data.image_base64
        ? `data:${data.image_mime || "image/png"};base64,${data.image_base64}`
        : undefined,
    };
  }
}
