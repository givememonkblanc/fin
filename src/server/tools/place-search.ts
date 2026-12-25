import { searchUrl, type Place, type PlaceSearch } from "../../shared/places";

const clean = (value: unknown, limit: number) =>
  typeof value === "string"
    ? value
        .replace(/<\/?mark>/gi, "")
        .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ")
        .trim()
        .slice(0, limit)
    : "";

// Read only public, non-ad place records. Never evaluate script or accept a destination URL from a result.
type SearchOptions = { requirePhone: boolean; criteria: string[] };
export function readPlaces(
  html: string,
  query: string,
  options: SearchOptions = { requirePhone: true, criteria: [] },
): PlaceSearch {
  const compared = new Set<string>();
  const results = new Map<string, Place>();
  for (const m of html.matchAll(/__APOLLO_STATE__\s*=\s*(\{[^\n]*?\});\s*(?:\n|<\/script>)/g)) {
    let data: Record<string, Record<string, unknown>>;
    try {
      data = JSON.parse(m[1]);
    } catch {
      continue;
    }
    for (const [key, item] of Object.entries(data)) {
      if (
        !key.startsWith("PlaceListBusinessesItem:") ||
        item?.__typename !== "PlaceListBusinessesItem" ||
        item.businessCategory !== "restaurant" ||
        item.isAd ||
        item.adId
      )
        continue;
      const id = String(item.id),
        name = clean(item.name, 60);
      const address = clean(item.commonAddress, 45) + " " + clean(item.roadAddress, 65);
      if (
        !/^\d{1,16}$/.test(id) ||
        !(key === "PlaceListBusinessesItem:" + id || key === "PlaceListBusinessesItem:" + id + ":" + id) ||
        !name ||
        /[<>]/.test(name) ||
        !address.trim()
      )
        continue;
      // Use direct Korean business lines. 050 virtual numbers cannot be dialled through KAT.
      const phone = [item.phone, item.virtualPhone].find(
        (p) => typeof p === "string" && /^(?:02|0[3-6]\d|070)-?\d{3,4}-?\d{4}$/.test(p),
      );
      if (options.requirePhone && typeof phone !== "string") continue;
      compared.add(id);
      const amenities = clean(item.options, 600)
        .split(",")
        .map((s) => s.trim());
      if (!options.criteria.every((c) => amenities.includes(c))) continue;
      const reviews = Number(String(item.visitorReviewCount ?? 0).replaceAll(",", ""));
      const photo =
        typeof item.imageUrl === "string" &&
        /^https:\/\/(?:ldb|naverbooking)-phinf\.pstatic\.net\/[A-Za-z0-9_%./-]{1,600}$/.test(item.imageUrl)
          ? item.imageUrl
          : undefined;
      results.set(id, {
        id,
        name,
        address: address.trim(),
        category: clean(item.category, 25),
        phone: typeof phone === "string" ? phone : "",
        reviews: Number.isSafeInteger(reviews) && reviews > 0 ? reviews : 0,
        photo,
      });
    }
  }
  const sorted = [...results.values()].sort((a, b) => b.reviews - a.reviews);
  return {
    query,
    compared: compared.size,
    criteria: options.criteria,
    total: sorted.length,
    choices: sorted.slice(0, 3),
    checkedAt: Date.now(),
  };
}

export async function searchPlaces(query: string, options: SearchOptions) {
  const response = await fetch(searchUrl(query), {
    signal: AbortSignal.timeout(8000),
    redirect: "error",
    headers: { "Accept-Language": "ko-KR" },
  });
  if (!response.ok || !response.body) throw Error("search unavailable");
  const decoder = new TextDecoder();
  let html = "",
    bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 8_000_000) throw Error("search response too large");
    html += decoder.decode(chunk, { stream: true });
  }
  return readPlaces(html + decoder.decode(), query, options);
}
