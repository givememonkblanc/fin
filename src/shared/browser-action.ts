const labels = new Map([
  ["open", "페이지 열기"],
  ["click", "화면 클릭"],
  ["snapshot", "화면 확인"],
  ["scroll", "화면 스크롤"],
  ["type", "내용 입력"],
]);

export function browserAction(title: string) {
  const match = /^(?:Manta 실행 승인: )?mcp__fin__fin_browser_(\w+)$/.exec(title);
  return match ? labels.get(match[1]) : undefined;
}
