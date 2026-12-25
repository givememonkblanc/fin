---
name: device
description: 연결 기기 확인과 제어
tools: [device_list, device_action]
triggers:
  - '기기|디바이스|내\s*(?:PC|컴퓨터)|데스크탑|윈도우|노트북|안드로이드|폰\s*화면|연결된\s*장치|manta-hub|\bdevices?\b'
---
1. device_list로 연결된 기기를 조회한다. 한 기기를 특정할 수 없으면 먼저 확인한다.
2. 조회 요청은 조회로 끝낸다. 제어 요청은 정확한 nodeId와 단일 command를 device_action에 전달해 승인을 받는다.
3. 명령의 응답을 확인한다. 결과가 불명확하면 다시 보내지 않고 사용자가 기기에서 확인하도록 안내한다.
