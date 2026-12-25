import type { ChatMessage } from "../../shared/types";

// Only carry forward a single labelled range seen on the page, never arbitrary page text.
function seatRanges(text: string) {
  const ranges = [...text.toUpperCase().matchAll(/(?<![A-Z0-9])([A-Z]{1,2})(\d{1,3})\s*[-–—~〜]\s*([A-Z]{1,2})(\d{1,3})(?![A-Z0-9])/g)];
  return ranges.map(([,row,first,endRow,last]) => ({row, first:Number(first), endRow, last:Number(last)}));
}

export function seatEvidence(request:string, page:string, reply:string) {
  if (!/좌석|자리|몇\s*열/.test(request) || !/좌석|자리|seats?/i.test(page)) return;
  const ranges = seatRanges(page);
  if (ranges.length !== 1) return;
  const range = ranges[0];
  if (range.row !== range.endRow || range.first > range.last) return;
  const claims = seatRanges(reply);
  if (claims.some(c => c.row !== range.row || c.endRow !== range.row || c.first !== range.first || c.last !== range.last))
    return {conflict:true};
  if (claims.length) return {row:range.row, range:range.row+range.first+"–"+range.row+range.last};
}

export function previousSeatRow(request:string, previous?:ChatMessage) {
  if (previous?.role !== "assistant" || previous.steps?.some(s => s.status !== "done")) return;
  const seats = previous.steps?.find(s => s.tool === "fin_page")?.seats;
  const question = request.replace(/\s+/g, "")
    .replace(/(?:방금|앞서|아까)(?:본|확인한)?(?:내용|정보|기록|결과)으로만(?:알려줘|답해줘|말해줘)?[.!]?$/, "");
  if (!seats || !/^(?:그럼|그러면|그래서|방금|아까)?(?:그자리|그좌석|우리|우리는|그거|거기)?몇열(?:이야|이에요|이죠|이지|인데|인가요|에앉는거야|에앉아)?[?.!]*$/.test(question)) return;
  return seats.row + "열이에요. (" + seats.range + ")";
}
