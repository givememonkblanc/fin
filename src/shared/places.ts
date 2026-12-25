export interface Place {
  id: string;
  name: string;
  category: string;
  address: string;
  phone: string;
  reviews: number;
  photo?: string;
}
export interface PlaceSearch {
  query: string;
  total: number;
  compared?: number;
  criteria?: string[];
  choices: Place[];
  checkedAt: number;
}

// Only send the public place terms. Dates, names of companions and the rest of the prompt stay in Fin.
export function diningQuery(text: string) {
  if (
    !/찾아|검색|비교|추천/.test(text) ||
    /검색.{0,5}(?:하지|말|금지)|찾지\s*(?:마|말)|https?:\/\/|감시|알림|예약\s*해|조율/.test(text)
  )
    return;
  const found = [
    ...text.matchAll(
      /(?:^|[\s,])([가-힣]{2,12}?)(?:에서|에|의)?\s+(?:(?:인근|근처|주변|부근|쪽|리뷰 많은)\s+)?(파스타|한정식|한식|일식|스시|초밥|이탈리안|프렌치|중식|양식|스테이크|한우|고기|삼겹살|갈비|피자|호텔 뷔페|뷔페|카페|레스토랑|식당|맛집)(?:집들?)?(?=\s|[을를중도,?.]|$)/gu,
    ),
  ];
  if (
    found.length !== 1 ||
    /^(?:오늘|내일|모레|저녁|점심|아침|근처|주변|괜찮은|좋은|맛있는|조용한|있는|많은|우리|가까운|추천|검색|일단|에서)$/.test(
      found[0][1],
    )
  )
    return;
  return found[0][1] + " " + found[0][2];
}

export const searchUrl = (query: string) =>
  "https://search.naver.com/search.naver?query=" + encodeURIComponent(query);
