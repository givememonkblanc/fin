import { searchUrl, type PlaceSearch } from "../../shared/places";
import { Globe } from "../components/Icons";
export function PlaceAnswer({ places }: { places: PlaceSearch }) {
  const first = places.choices[0];
  return (
    <article className="chat-place">
      <header>
        <Globe size={16} />
        <a href={searchUrl(places.query)} rel="noreferrer" target="_blank">
          네이버 검색 ↗
        </a>
        <span>
          {places.compared ?? places.total}곳 비교 · {places.total}곳 일치
        </span>
      </header>
      <h2>{first.name}</h2>
      <p>
        {places.criteria?.length ? places.criteria.join(" · ") + " 조건에 맞아요. " : ""}
        {first.reviews ? "방문자 리뷰가 가장 많아요." : "비교할 방문자 리뷰 수는 확인되지 않아요."}
      </p>
      {places.choices.map((item, i) => (
        <a
          key={item.id}
          className="chat-choice"
          target="_blank"
          rel="noreferrer"
          href={"https://m.place.naver.com/restaurant/" + item.id + "/home"}
        >
          {item.photo ? (
            <img
              src={item.photo}
              alt=""
              referrerPolicy="no-referrer"
              onError={(e) => (e.currentTarget.hidden = true)}
            />
          ) : (
            <b>{i + 1}</b>
          )}
          <div>
            <strong>{item.name} ↗</strong>
            <small>
              {item.address.split(" ").slice(0, 3).join(" ")} · 리뷰 {item.reviews.toLocaleString("ko-KR")}건
            </small>
            <i style={{ width: (100 * item.reviews) / Math.max(1, first.reviews) + "%" }} />
          </div>
        </a>
      ))}
      {places.choices.length > 1 && <p className="place-question">고를 때 더 중요하게 볼 게 있나요?</p>}
    </article>
  );
}
