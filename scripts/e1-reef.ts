// Preflight is local only. Never send the output path, requests, or credentials to Reef.
import path from "node:path";
import { getFinDataDir } from "../src/server/auth";
import { localReef } from "../src/server/reef";

export async function checkE1Source(output: string, port: number, minRows = 0) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid Reef port");
  const id = Bun.SHA256.hash(path.resolve(output), "hex");
  const endpoint = "http://127.0.0.1:" + port + "/api/fin/source?id=" + id;
  const response = await fetch(endpoint, { signal: AbortSignal.timeout(5000), redirect: "error" });
  if (!response.ok) throw new Error("Reef에 등록되지 않은 E1 결과 경로입니다. FIN_RUN_DIR과 결과 폴더를 확인하세요.");
  const result = await response.json() as { id: string; state: string; count: number };
  if (!["current", "baseline", "skills", "previous", "archive"].includes(result.id) || !Number.isInteger(result.count) ||
      result.count < minRows || (minRows > 0 && !["connected", "complete"].includes(result.state))) {
    throw new Error("Reef가 E1 진행 기록을 읽지 못했습니다.");
  }
  return result;
}

export async function verifyE1Reef(output: string, minRows = 0) {
  const port = process.env.FIN_E1_REEF_PORT ?? localReef(getFinDataDir())?.port;
  if (port == null) {
    if (!minRows) console.error("[E1] Reef 미설정 · 로컬 파일에만 기록합니다.");
    return;
  }
  try {
    const run = await checkE1Source(output, Number(port), minRows);
    console.error("[E1] Reef", run.id, minRows ? run.count + "건 확인" : "결과 경로 확인");
  } catch (error) {
    // Once collection has started, preserve the run even if the dashboard is offline.
    if (!minRows && process.env.FIN_E1_REEF_PORT) throw error;
    console.error("[E1] Reef 연동 경고 · 로컬 수집 유지", (error as Error).message);
  }
}
