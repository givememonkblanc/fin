---
name: schedule
description: 친구와 약속 조율
tools: [lookup, clarify, a2a_schedule]
triggers:
  - '약속|조율|미팅|만나|만날|만남|일정\s*(?:잡|맞|정|제안|합의)|시간(?:을)?\s*(?:맞|정|잡)'
  - '(?:이랑|랑|하고|와|과)\s+.{0,60}(?:시간대|가능한\s*시간|시간으로|시각으로|일정|제안해)'
  - '(?:친구|서로|둘\s*다|공통|겹치|겹친).{0,30}(?:시간|일정|시각)|(?:사이|까지|중).{0,25}(?:가장|제일)\s*(?:이른|빠른|늦은|마지막)|\b(?:schedule|meeting)\b'
---
1. lookup으로 상대와 소속을 확인한다. 소속이 빠진 동명이인은 peerId, 날짜가 없으면 date, 빠른 순·늦은 순 선택을 물어보라고 했다면 preference로 clarify를 한 번 사용한다.
2. 요청 날짜와 범위, 이른 순 또는 늦은 순 조건을 적용한다. 양쪽 일정이 있으면 교집합에서 고른다. 본인 후보만 있으면 상대의 확정으로 간주하지 않는다.
3. lookup에 scheduleArgs가 있으면 a2a_schedule에 topic을 포함해 그대로 전달한다. 주제가 빠졌다면 원문에 명시한 목적만 topic으로 더한다. candidate와 peerId, peerName, slot을 섞지 않는다. 후보가 없으면 상대와 시각을 확인한 뒤 peerId와 slot(YYYY-MM-DD HH:mm KST)을 보낸다. 제안과 양측 승인 후의 확정을 구분한다.
