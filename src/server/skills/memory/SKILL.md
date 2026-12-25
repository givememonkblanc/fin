---
name: memory
description: 기억 검색과 저장
tools: [memory_search, memory_save]
triggers:
  - '기억|메모리|메모(?:해|한|에)|내\s*정보에\s*저장|\b(?:remember|recall)\b'
---
1. 기억을 확인하는 요청은 memory_search로 검색한다. 찾지 못하면 그 사실을 알린다.
2. 사용자가 명시적으로 저장을 요청한 사실만 memory_save로 저장한다. 비밀키와 인증 정보는 기록하지 않는다.
3. 저장 성공을 확인한 뒤 무엇을 기억했는지 간단히 알린다.
