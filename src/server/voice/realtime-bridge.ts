import crypto from "node:crypto";

import type { ServerWebSocket } from "bun";

import type { FinEvent, PhoneCallLine, PhoneCallRecord } from "../../shared/types";
import { constantTimeEqual } from "../auth";
import type { FinDatabase } from "../db";

export interface TwilioWsData {
  kind: "twilio_media";
  callId: string;
}

/**
 * Zero-dependency Bidirectional Voice Bridge:
 *   Twilio Media Streams WebSocket (8kHz G.711 u-law)
 *     <==> OpenAI Realtime API WebSocket (native `g711_ulaw`, no transcoding!)
 * Streams live Korean transcripts from both Fin and the callee directly into Fin's UI.
 */
export class TwilioRealtimeBridge {
  private readonly upstreamByTwilio = new Map<ServerWebSocket<unknown>, WebSocket>();
  private readonly streamSidByTwilio = new Map<ServerWebSocket<unknown>, string>();
  private readonly streamTokens = new Map<string, { value: string; purpose: "webhook" | "stream" }>();

  constructor(
    private readonly db: FinDatabase,
    private readonly emit: (ev: FinEvent) => void,
    private readonly realtimeWsUrlOverride?: string,
  ) {}

  issueToken(callId: string, purpose: "webhook" | "stream"): string {
    const value = crypto.randomBytes(24).toString("hex");
    this.streamTokens.set(callId, { value, purpose });
    setTimeout(() => {
      if (this.streamTokens.get(callId)?.value === value) this.revokeToken(callId);
    }, 5 * 60_000).unref();
    return value;
  }

  verifyToken(callId: string, purpose: "webhook" | "stream", candidate?: string | null): boolean {
    const expected = this.streamTokens.get(callId);
    return !!candidate && expected?.purpose === purpose && constantTimeEqual(candidate, expected.value);
  }

  revokeToken(callId: string): void {
    this.streamTokens.delete(callId);
  }

  /** Generates TwiML instructing Twilio to connect an authenticated live Media Stream to Fin. */
  buildStreamTwiml(callId: string, publicBaseUrl: string): string {
    const wsBase = publicBaseUrl
      .replace(/\/+$/, "")
      .replace(/^https:\/\//i, "wss://")
      .replace(/^http:\/\//i, "ws://");
    // Twilio Stream URLs do not support a query string. Rotate the webhook credential here.
    const st = this.issueToken(callId, "stream");
    const streamUrl = `${wsBase}/ws/twilio-media/${encodeURIComponent(callId)}/${st}`;
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="${streamUrl}" /></Connect></Response>`;
  }

  handleOpen(twilioWs: ServerWebSocket<unknown>, callId: string): void {
    const call = this.db.getCall(callId);
    if (!call) {
      twilioWs.close(1008, "Unknown call");
      return;
    }

    const apiKey = process.env.OPENAI_API_KEY?.trim() || "";
    const wsUrl =
      this.realtimeWsUrlOverride ||
      process.env.FIN_REALTIME_WS_URL?.trim() ||
      "wss://api.openai.com/v1/realtime?model=gpt-4o-realtime-preview";

    this.appendTranscript(callId, "in_progress", {
      speaker: "system",
      text: "양방향 실시간 AI 음성 스트림 연결 중...",
      ts: Date.now(),
    });

    const headers: Record<string, string> = { "OpenAI-Beta": "realtime=v1" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    // Bun's WebSocket supports custom headers natively!
    const upstream = new (WebSocket as unknown as new (
      url: string,
      opts?: { headers?: Record<string, string> },
    ) => WebSocket)(wsUrl, { headers });

    this.upstreamByTwilio.set(twilioWs, upstream);

    const owner = this.db.getVault().ownerName || "사용자";
    upstream.addEventListener("open", () => {
      upstream.send(
        JSON.stringify({
          type: "session.update",
          session: {
            turn_detection: { type: "server_vad" },
            input_audio_format: "g711_ulaw",
            output_audio_format: "g711_ulaw",
            voice: "alloy",
            input_audio_transcription: { model: "whisper-1" },
            instructions:
              `당신은 ${owner}님의 개인 AI 비서 핀(Fin)입니다. ` +
              `${call.calleeName}에 대신 전화를 걸었습니다. ` +
              `목표: "${call.goal}". ` +
              (call.inquiry ? "승인된 시각·인원·좌석의 이용 가능 여부만 문의하세요. 다른 조건에 동의하거나 예약자 정보를 제공하거나 예약을 진행하지 마세요. " : "") +
              `첫 마디에 자신이 ${owner}님의 AI 비서임을 밝히고, 자연스럽고 정중한 한국어로 목표를 달성하세요.`,
          },
        }),
      );
      // Prompt Fin to greet first once line connects
      upstream.send(
        JSON.stringify({
          type: "response.create",
          response: {
            modalities: ["audio", "text"],
            instructions: `상대방(${call.calleeName})에게 정중하게 첫 인사를 건네고 용건을 말씀하세요.`,
          },
        }),
      );
    });

    upstream.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        const type = String(msg.type || "");

        // Forward AI voice audio (base64 g711_ulaw) directly back to Twilio phone line
        if (type === "response.audio.delta" && typeof msg.delta === "string") {
          const streamSid = this.streamSidByTwilio.get(twilioWs);
          if (streamSid) {
            twilioWs.send(
              JSON.stringify({
                event: "media",
                streamSid,
                media: { payload: msg.delta },
              }),
            );
          }
        } else if (
          type === "response.audio_transcript.done" &&
          typeof msg.transcript === "string" &&
          msg.transcript.trim()
        ) {
          this.appendTranscript(callId, "in_progress", {
            speaker: "fin",
            text: msg.transcript.trim(),
            ts: Date.now(),
          });
        } else if (
          type === "conversation.item.input_audio_transcription.completed" &&
          typeof msg.transcript === "string" &&
          msg.transcript.trim()
        ) {
          this.appendTranscript(callId, "in_progress", {
            speaker: "callee",
            text: msg.transcript.trim(),
            ts: Date.now(),
          });
        }
      } catch {
        // ignore malformed frames
      }
    });

    upstream.addEventListener("close", () => {
      this.finishCall(callId);
    });
  }

  handleTwilioMessage(twilioWs: ServerWebSocket<unknown>, callId: string, raw: string): void {
    try {
      const msg = JSON.parse(raw) as {
        event?: string;
        start?: { streamSid?: string };
        media?: { payload?: string };
      };
      const upstream = this.upstreamByTwilio.get(twilioWs);

      if (msg.event === "start" && msg.start?.streamSid) {
        this.streamSidByTwilio.set(twilioWs, msg.start.streamSid);
        this.appendTranscript(callId, "in_progress", {
          speaker: "system",
          text: `통화 연결됨 (Stream ${msg.start.streamSid.slice(0, 10)})`,
          ts: Date.now(),
        });
      } else if (msg.event === "media" && msg.media?.payload && upstream?.readyState === WebSocket.OPEN) {
        upstream.send(
          JSON.stringify({
            type: "input_audio_buffer.append",
            audio: msg.media.payload,
          }),
        );
      } else if (msg.event === "stop") {
        upstream?.close();
        this.finishCall(callId);
      }
    } catch {
      // ignore
    }
  }

  handleClose(twilioWs: ServerWebSocket<unknown>, callId: string): void {
    const upstream = this.upstreamByTwilio.get(twilioWs);
    this.upstreamByTwilio.delete(twilioWs);
    this.streamSidByTwilio.delete(twilioWs);
    try {
      upstream?.close();
    } catch {
      // ignore
    }
    this.finishCall(callId);
  }

  private appendTranscript(
    callId: string,
    status: PhoneCallRecord["status"],
    line: PhoneCallLine,
  ): void {
    const latest = this.db.getCall(callId);
    if (!latest || latest.endedAt || latest.status === "unknown") return;
    const next: PhoneCallRecord = {
      ...latest,
      status,
      transcript: [...latest.transcript, line],
    };
    this.db.upsertCall(next);
    this.emit({ type: "call_updated", call: next });
  }

  private finishCall(callId: string): void {
    const latest = this.db.getCall(callId);
    // A media socket closing does not prove the phone call completed.
    if (!latest || latest.mode !== "simulator" || latest.status === "completed") return;
    const spokenLines = latest.transcript.filter((l) => l.speaker !== "system");
    const lastExcerpt = spokenLines
      .slice(-2)
      .map((l) => `${l.speaker === "fin" ? "Fin" : latest.calleeName}: ${l.text}`)
      .join(" / ");
    const updated: PhoneCallRecord = {
      ...latest,
      status: "completed",
      endedAt: Date.now(),
      summary:
        lastExcerpt.length > 0
          ? `[실시간 음성 통화 완료] ${latest.calleeName} — ${lastExcerpt}`
          : `[실시간 음성 통화 종료] ${latest.calleeName} (${latest.goal})`,
      transcript: [
        ...latest.transcript,
        { speaker: "system", text: "실시간 음성 통화가 종료되었습니다.", ts: Date.now() },
      ],
    };
    this.db.upsertCall(updated);
    this.emit({ type: "call_updated", call: updated });
  }
}
