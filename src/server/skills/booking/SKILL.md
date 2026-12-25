---
name: booking
description: 감시 후 약속과 예약
tools: [lookup, clarify, watcher_add, a2a_schedule, booking_call]
triggers:
  - '(?:예약|예매)(?:을|까지|도|만)?\s*(?:해|하|진행|걸|잡|넣|부탁|요청|이어|확정|완료|전화|신청|시도|$)'
  - '(?:식당|자리)\s*잡아|\b(?:book|reserve)\b'
---
1. lookup으로 친구와 가능 시간을 확인한다. 매장과 연락처는 요청이나 조회 결과에 명시된 값만 쓴다. 빠진 필드가 있으면 감시 등록 전 clarify로 해당 항목만 묻는다. 인원은 partySize, 날짜와 시간은 slot, 동명이인의 소속은 peerId다. 확인되지 않은 필드는 추측하지 않는다.
2. lookup 결과의 missing이 있으면 해당 항목만 묻는다. watchArgs가 있으면 문구·방향·주기를 원문과 대조하고 그대로 사용한다. 조건부 감시 요청이 있을 때만 watcher_add를 한 번 호출하고 forBooking을 true로 설정한다. 조건이 아직 충족되지 않았다면 감시 상태를 알리고 멈춘다.

## 감지 후
3. 감지 후 a2a_schedule에 lookup의 scheduleArgs와 같은 감시의 watcherId, venue, partySize, phoneNumber를 전달한다. scheduleArgs가 없을 때만 확인한 peerId와 slot(YYYY-MM-DD HH:mm KST)을 직접 쓴다.
4. 양측 약속 승인을 확인한 뒤 booking_call에 같은 sessionId를 전달해 발신 승인 카드를 확인한다. 이미 승인된 약속을 이어갈 때는 앞 단계를 반복하지 않는다.
5. 일반 전화로 대체하지 않는다. 발신은 별도 승인이 필요하다. 매장의 유효한 확인번호가 있어야 예약 확정을 보고한다.
