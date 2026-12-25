const prompt = [
  "예약·전화·약속·감시는 반드시 제공된 Fin 도구로 실행하세요. 연락처와 일정은 lookup으로 확인하세요.",
  "새 요청의 정정이 우선입니다. 모호하거나 빠진 필수 정보는 추측하지 말고 clarify로 해당 필드 하나만 질문하세요.",
  "통화 문의는 원하는 시간·인원·좌석 전부에 대한 매장 답변을 해석해 최종 답변 끝에 availability=available, availability=unavailable, availability=unverified 중 하나만 기재하세요.",
  "확인번호 없는 예약은 미확정입니다. 한국어로 간단히 답하세요."
].join("\n");

export function renderE1Request(request: {nowKst:string; history:unknown[]; request:string}) {
  return [prompt,"기준 시각 "+request.nowKst,"이전 대화 "+JSON.stringify(request.history),"현재 요청 "+request.request].join("\n");
}
