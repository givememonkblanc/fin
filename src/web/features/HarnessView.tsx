import React, { useEffect, useState } from "react";
import { apiFetch } from "../api";
import { useLang } from "../i18n";

type Catalog = {
  tools: { name: string; description: string; risk: string; inputSchema: { required: string[]; allOf?: unknown[] } }[];
  instructions: { id: string; title: string; text: string }[];
  skills: { name: string; title: string; procedure: string; tools: string[] }[];
};
type Preview = { skills: string[]; tools: string[] };

const sections = [
  [
    "tools",
    "Tools",
    "도구",
    "Capabilities Fin can call. Review each tool's required inputs and risk level.",
    "Fin이 호출할 수 있는 기능입니다. 도구별 입력 조건과 위험 등급을 확인하세요.",
  ],
  [
    "instructions",
    "Instructions",
    "지침",
    "Shared rules applied to every Manta request.",
    "모든 Manta 요청에 적용하는 공통 규칙입니다.",
  ],
  [
    "skills",
    "Skills",
    "스킬",
    "Task procedures selected for a request. Tool permissions and approval gates still apply.",
    "현재 요청에 맞춰 선택하는 업무 절차입니다. 도구 권한과 승인 조건은 그대로 유지됩니다.",
  ],
] as const;

export function HarnessView() {
  const { t } = useLang();
  const [catalog, setCatalog] = useState<Catalog>();
  const [section, setSection] = useState<keyof Catalog>("tools");
  const [error, setError] = useState("");
  const [request, setRequest] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);

  async function load() {
    setError("");
    try { setCatalog(await apiFetch<Catalog>("/api/harness")); }
    catch { setError(t("Failed to load catalog.", "목록을 불러오지 못했습니다.")); }
  }
  useEffect(() => { void load(); }, []);

  async function check(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !request.trim()) return;
    setBusy(true);
    setError("");
    setPreview(undefined);
    try {
      setPreview(await apiFetch<Preview>("/api/harness/preview", {
        method: "POST", body: JSON.stringify({ request }),
      }));
    } catch { setError(t("Failed to load preview. Please try again.", "미리보기를 불러오지 못했습니다. 다시 시도하세요.")); }
    finally { setBusy(false); }
  }

  if (!catalog) return error
    ? <div role="alert">{error} <button className="fin-btn" onClick={load}>{t("Retry", "다시 시도")}</button></div>
    : <div role="status">{t("Loading catalog...", "목록을 불러오는 중입니다.")}</div>;

  const activeSection = sections.find(([key]) => key === section);
  return <section className="fin-harness fin-col" aria-label={t("Tools · Instructions · Skills", "도구 · 지침 · 스킬")}>
    <form className="fin-card fin-col" onSubmit={check}>
      <label className="fin-card-title" htmlFor="harness-request">{t("Skill routing preview", "스킬 선택 미리보기")}</label>
      <div className="fin-row">
        <input id="harness-request" className="fin-input" value={request} maxLength={4000}
          placeholder={t("e.g. Schedule dinner with Alex tomorrow evening", "예) 민지와 내일 저녁 약속 잡아줘")} disabled={busy}
          onChange={e => { setRequest(e.target.value); setPreview(undefined); setError(""); }} />
        <button className="fin-btn primary" disabled={busy || !request.trim()}>{t("Preview without running", "실행 없이 확인")}</button>
      </div>
      <div className="fin-muted" role="status">
        {error || (preview ? preview.skills.length ? <>
          <strong>{catalog.skills.filter(s => preview.skills.includes(s.name)).map(s => s.title).join(" · ")}</strong>
          <div>{t("Tools", "참조 도구")} · {preview.tools.join(", ")}</div>
        </> : t("No matching skills. Only shared instructions apply.", "일치하는 스킬이 없습니다. 공통 지침만 적용합니다.")
          : t("Evaluates a new request locally without saving a chat or calling any model or tool.", "새 요청을 기준으로 확인합니다. 대화를 저장하거나 모델과 도구를 호출하지 않습니다."))}
      </div>
    </form>
    <div className="fin-card fin-col">
      <div className="fin-row">
        {sections.map(([key, titleEn, titleKo]) => <button type="button" key={key} aria-pressed={section === key}
          className={`fin-btn ${section === key ? "dark" : ""}`} onClick={() => setSection(key)}>
          {t(titleEn, titleKo)} {catalog[key].length}
        </button>)}
      </div>
      <div className="fin-muted">{activeSection && t(activeSection[3], activeSection[4])}</div>
      <div key={section}>
        {section === "tools" && catalog.tools.map(tool => <details key={tool.name}>
          <summary><code>fin_{tool.name}</code> <small>{tool.risk}</small></summary>
          <p>{tool.description}</p>
          <p>{t("Required fields", "기본 필수값")} · {tool.inputSchema.required.join(", ") || t("None", "없음")}</p>
          {tool.inputSchema.allOf && <pre>{JSON.stringify(tool.inputSchema, null, 2)}</pre>}
        </details>)}
        {section === "instructions" && catalog.instructions.map(rule => <details key={rule.id}>
          <summary>{rule.title} <small>{rule.id}</small></summary>
          <p>{rule.text}</p>
        </details>)}
        {section === "skills" && catalog.skills.map(skill => <details key={skill.name}>
          <summary>{skill.title} <small>{skill.name}</small></summary>
          <p>{skill.procedure}</p>
          <p>{t("Tools", "참조 도구")} · {skill.tools.join(", ")}</p>
        </details>)}
      </div>
    </div>
  </section>;
}
