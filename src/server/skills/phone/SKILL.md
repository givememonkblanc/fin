---
name: phone
description: 전화 발신과 문의
tools: [lookup, place_search, clarify, phone_call]
triggers:
  - '^(?=.*전화(?!\s*번호)).*(?:좌석|창가|테라스|별실|룸석|자리|가능|되는지|문의|확인해)'
  - '전화(?:를|해서|까지|도)?\s*(?:해|하|걸|연결|부탁|줘|문의|확인|좀|드려|주세요|요청|$)|전화번호로\s*걸|전화로'
  - '통화|발신|전화\s*(?:드리|넣|상으로|상담)|문의해|물어봐|콜\s*해|\bcall\b'
---
1. 지역과 음식 종류로 식당을 찾아 달라고 요청하면 place_search를 사용한다. 방문자 리뷰 수는 좌석 가능 여부의 근거가 아니다. 사용자가 알려 준 번호나 조회로 확인된 번호만 쓴다. 제공된 lookup에 매장 정보가 있으면 venue를 calleeName에, phone을 phoneNumber에 대응한다. 번호를 알 수 없으면 사용자에게 묻는다.
2. lookup이 missing을 반환하면 그 필드 하나만 clarify로 질문한다. 매장명은 venue, 날짜와 시각은 slot, 인원은 partySize다. inquiryArgs가 있으면 원문과 대조하고 phone_call에 그대로 전달한다.
3. phone_call에 calleeName과 phoneNumber를 보낸다. 좌석 문의에는 변경을 반영한 slot, partySize, seating을 모두 넣는다. seating은 좌석 이름만 적고 ‘이용 가능 여부’ 같은 문의 문구는 제외한다. 일반 전화에는 goal을 넣는다.
4. 발신 승인 카드와 통화 결과를 구분한다. 문의만 요청했다면 예약하지 않는다. 예약 전화 요청도 매장 확인 없이 예약 완료로 보고하지 않는다. 매장 답변이 있으면 요청한 시간·인원·좌석이 모두 가능한지 분명히 답한다.
