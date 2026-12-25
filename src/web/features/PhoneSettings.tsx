import { useState } from "react";
import { Lock, Save } from "../components/Icons";
import type { PublicVault, VaultProfile } from "../../shared/types";
import { apiFetch } from "../api";
import { useAction } from "../useAction";

const fields = [
  ["katGroupId", "그룹 ID", "KATCLOUD_GROUP_ID"],
  ["katAgentId", "발신 에이전트 ID", "KATCLOUD_AGENT_ID"],
  ["katChannelId", "발신 채널 ID", "KATCLOUD_CALLER_CHANNEL_ID"],
  ["katGoalField", "통화 목적 입력 칸", "KATCLOUD_GOAL_FIELD"],
] as const;

export function PhoneSettings({ vault, onRefresh }: { vault: PublicVault; onRefresh: () => Promise<void> }) {
  const [edits, set] = useState<Partial<VaultProfile>>({});
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const { error, run } = useAction();
  const form = { ...vault, ...edits };
  const change = (patch: Partial<VaultProfile>) => {
    set({ ...edits, ...patch });
    setSaved(false);
  };
  const locked = (key: string) => vault.katEnv?.includes(key);
  async function save() {
    setBusy(true);
    try {
      await apiFetch("/api/vault", { method: "PUT", body: JSON.stringify(edits) });
      set({});
      await onRefresh();
      setSaved(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="fin-card fin-col phone-config"
      onSubmit={(e) => {
        e.preventDefault();
        void run(save);
      }}
    >
      <div className="fin-card-title">
        <Lock />
        전화 연결 · KAT Cloud
      </div>
      <fieldset disabled={busy}>
        <label>
          발신 방식
          <select
            className="fin-input"
            value={form.phoneProvider}
            onChange={(e) => change({ phoneProvider: e.target.value as VaultProfile["phoneProvider"] })}
          >
            <option value="auto">기본 설정 · Twilio 구성 시 실제 발신, 그 외 모의 전화</option>
            <option value="simulator">모의 전화만 사용</option>
            <option value="katcloud">KAT Cloud · 승인 후 실제 발신</option>
          </select>
        </label>
        <label>
          API 키 {locked("katApiKey") && "· 서버에서 관리"}
          <input
            className="fin-input"
            type="password"
            autoComplete="new-password"
            disabled={locked("katApiKey")}
            value={edits.katApiKey ?? ""}
            onChange={(e) => change({ katApiKey: e.target.value.trim() || undefined })}
            placeholder={
              edits.katApiKey === ""
                ? "저장 시 삭제"
                : vault.configured.katApiKey
                  ? "설정됨 · 원문 비공개"
                  : "KATCLOUD_API_KEY"
            }
          />
        </label>
        {vault.configured.katApiKey && !locked("katApiKey") && (
          <button
            type="button"
            className="fin-btn soft"
            onClick={() => change({ katApiKey: edits.katApiKey === "" ? undefined : "" })}
          >
            {edits.katApiKey === "" ? "삭제 취소" : "저장된 키 삭제"}
          </button>
        )}
        <div className="phone-fields">
          {fields.map(([key, title, env]) => (
            <label key={key}>
              {title} {locked(key) && "· 서버에서 관리"}
              <input
                className="fin-input"
                disabled={locked(key)}
                inputMode={key === "katGoalField" ? "text" : "numeric"}
                placeholder={env}
                value={form[key]}
                onChange={(e) => change({ [key]: e.target.value.trim() })}
              />
            </label>
          ))}
        </div>
        <div className="fin-muted">
          KAT Cloud에서 활성화한 발신용 에이전트에 문자열 입력 칸을 만드세요. Fin이 승인된 통화 목적을 이 칸에
          전달합니다. 녹음·받아쓰기는 KAT 그룹 설정을 따릅니다. 실제 발신 시 요금이 발생할 수 있습니다.
        </div>
        {error && <div role="alert">{error}</div>}
        <button className="fin-btn primary" type="submit">
          <Save size={16} />
          {saved ? "저장 완료" : "전화 설정 저장"}
        </button>
      </fieldset>
    </form>
  );
}
