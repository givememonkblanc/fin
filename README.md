# Fin (핀)

**A local-first personal agent that asks before it acts.** Hand Fin a chore in chat — watch a page, compare restaurants, schedule with a friend, place a call — and it works in the background, then stops for your approval before anything with side effects.

[한국어](#한국어) · [Quick start](#quick-start) · [Architecture](docs/ARCHITECTURE.md) · [Contribute](CONTRIBUTING.md)

<p align="center"><img src="docs/demo.gif" alt="Fin asks for approval before placing a call" width="720"><br><sub>Hand Fin a call → it stops for your approval → the decision is logged. (Simulated call, no provider account needed. <a href="docs/demo.mp4">MP4</a>)</sub></p>

<p align="center"><img src="docs/work.png" alt="Fin desktop: hand over a task, see what Fin is handling" width="720"><br><img src="docs/work-mobile.png" alt="Fin on mobile" width="240"></p>

## What it does

- **Chat that carries out tasks.** Ask a follow-up, change a condition, or ask why it chose an option in the same conversation.
- **Tasks that run while you're away.** Schedule once, daily or weekly. Watch a web page and act when a condition appears. State lives in a local SQLite file.
- **Approval cards for side effects.** Calls, bookings and writes triggered by untrusted web content require your approval. Approvals and results go to an audit log. Secrets are redacted.
- **Browser, phone and friends.** A Chromium session you can take over, simulated or real phone calls (Twilio, KAT Cloud), and friend-to-friend scheduling where both sides approve.
- **Telegram control.** Approve or reject from chat with inline buttons.
- **Memory you can read.** `SOUL.md`, `MEMORY.md` and daily notes are plain Markdown that you can edit.
- **One binary.** The server is a Rust executable with the web UI embedded. It needs no Node.js or Bun at runtime and uses your installed [Manta Core](https://github.com/givememonkblanc/manta) as the agent engine.

Real phone calls and bookings need your own provider accounts. The simulator lets you try the full flow without placing a real call.

## Quick start

**Download** the [latest release](https://github.com/givememonkblanc/fin/releases/latest) for Linux x64 or macOS arm64. It bundles the Manta CLI, so nothing else is required.

```bash
tar xzf fin-v0.5.0-linux-x64.tar.gz && cd fin-v0.5.0-linux-x64
./run-fin.sh          # prints an 'Open: http://127.0.0.1:7900/?token=…' link; open it
```

**First run.** Open the printed link (it signs you in). Fin needs one AI model: if none is connected, the chat shows a *Getting started* card with the options and a **Check again** button. Pick one: sign in with ChatGPT (`./manta`, then `/login chatgpt`), set `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` and restart, or run a local model with Ollama. `GET /api/setup` shows the same status.

**Or build from source.** You need [Bun](https://bun.sh) and Rust stable.

```bash
bun install --frozen-lockfile
bun run build:native
FIN_PORT=7910 FIN_PAUSE_AUTOMATION=1 ./target/release/fin
curl http://127.0.0.1:7910/api/health   # "runtime":"rust"
```

Open `http://127.0.0.1:7910`. The first run creates a login token in the data directory (`~/.local/share/fin-native/token` on Linux). Put the `manta` executable on your `PATH` or set `FIN_MANTA_BIN`. Details follow below.

## 한국어

Fin(핀)은 **실행 전에 먼저 허락을 구하는 로컬 우선 개인 에이전트**입니다. 채팅으로 일을 맡기면 백그라운드에서 처리하고, 전화·예약처럼 되돌리기 어려운 행동은 승인 카드로 멈춰 묻습니다. 데이터와 기억은 내 컴퓨터의 SQLite와 Markdown에 저장됩니다. 실제 전화와 예약에는 직접 연결한 공급자 계정이 필요하며, 모의 통화로 전체 흐름을 먼저 시험할 수 있습니다. 설치와 설정은 아래 한국어 안내를 따르세요.

---

## 상세 안내

기본 서버는 Rust 바이너리 `fin`이다. 모바일과 웹은 기존 React PWA를 사용한다. 웹 번들을 컴파일할 때 바이너리에 포함하므로 실행 환경에 Bun이나 Node.js가 필요 없다. 대화에는 별도 Manta 실행 파일과 모델 설정이 필요하고, 브라우저 조작에는 Chromium이 필요하다.

## Rust 서버 시작

저장소 루트에서 Bun과 Rust stable을 사용한다. 기존 서버가 사용하는 포트와 데이터 경로는 피한다.

```bash
bun install --frozen-lockfile
bun run build:native
FIN_PORT=7910 FIN_PAUSE_AUTOMATION=1 ./target/release/fin
```

- 기본 주소는 `127.0.0.1:7900`이다. 예시의 `http://127.0.0.1:7910/api/health`에서 `runtime`이 `rust`인지 확인한다. `manta.available`은 실행 파일 발견 여부만 표시한다.
- Linux 기본 데이터 디렉터리는 `$XDG_DATA_HOME/fin-native` 또는 `~/.local/share/fin-native`다. `FIN_DATA_DIR`로 바꿀 수 있다. 최초 실행 시 이 디렉터리에 생성한 `token`을 로그인에 사용한다. `FIN_TOKEN`으로 16자 이상의 토큰을 직접 지정할 수도 있다. 토큰과 DB, 메모리 문서는 로컬 평문이다. 외부에 노출하지 않는다.
- `FIN_MANTA_BIN`에 실행 파일 경로를 설정하거나 PATH에 `manta`를 둔다. Manta 자체 백엔드는 `FIN_MANTA_BACKEND=native`로 선택한다. `FIN_CHROME_PATH`는 Chromium 실행 파일의 절대 경로다. `FIN_PAUSE_AUTOMATION=1`은 감시와 예약의 자동 실행, Telegram 폴링과 Twilio 재시작 복구를 끈다. 수동 조회와 사용자가 승인한 동작은 가능하다.
- UI 변경 후에는 `bun run build:native`로 다시 빌드한다. `bun run start`는 Cargo로 Rust 서버를 실행한다. `bun run dev`는 UI와 디버그 바이너리를 빌드해 실행한다. `cargo test --locked`는 Rust 테스트를 실행한다. 디버그 빌드 후 `bun scripts/check-native-migration.ts`로 신규 임시 데이터의 양방향 호환성을 검사한다.

## 현재 전환 범위

| 영역 | Rust 서버 |
| --- | --- |
| 대화 | Manta ACP, 최근 이력·메모리, WebSocket 업데이트, 요청별 MCP 권한, 승인·감사 로그 |
| 작업 | SQLite 예약·반복 작업, HTTP 및 Chromium 감시, 브라우저 직접 조작과 사용자 인계, 기기 조회·화면·일부 입력 |
| 전화 | 모의 통화, KAT Cloud, Twilio 발신·조회·종료, 실시간 음성·전사. 실제 회선 검증은 별도 필요 |
| 약속·예약 | 등록된 친구와 공유 키로 인증한 A2A 제안, 양쪽 승인·거절, 감시 복구, 발신 전 재고 확인, 매장 확인번호 등록 |
| 실행 추적 | Reef를 선택적으로 연결해 실행·재계획·예약 단계와 승인 이력을 전송. 전송 실패 시 로컬 SQLite 대기열에서 복구 |
| 일부 기능 | 기본 브리핑, 직접 입력한 가능 시간 기반 일정 조율, 캘린더(.ics) 동기화. 설정의 `calendarIcsUrl`(HTTP(S) 주소 또는 파일 경로)로 브리핑의 다음 일정과 약속 제안의 가능 시간을 만든다. 상대와 겹치는 시간이 없으면 한 번의 대체 시간·장소를 역제안하고, 양쪽이 최종 승인해야 확정한다 |
| 채널·검색 | Telegram 채팅·승인 버튼, 네이버 식당 검색·후보 비교·전화 문의 승인 |
| 팀 실행 | 로컬 모델의 계획·독립 검토, 조건 대조 후 Manta 실행, Reef 단계 기록 |
| 자동 점검 | `HEARTBEAT.md` 체크리스트로 주기적으로 점검해 승인 대기·감시 상태를 제안으로 만든다(`FIN_HEARTBEAT_INTERVAL_SEC`, 기본 600초). 제안만 만들고 부작용이 있는 행동은 하지 않는다. 수동 실행은 `POST /api/heartbeat/run` 또는 Telegram `/heartbeat` |

기존 Bun 서버의 API 경로는 모두 Rust 서버에 있다. 알 수 없는 경로는 501을 반환한다. 비교나 이전 확인이 필요하면 `bun run start:legacy`로 기존 TypeScript 서버를 실행할 수 있다. 기존 TypeScript 테스트와 평가 점수는 Rust 검증 수치에 합산하지 않는다.

## Rust 외부 연동

- **Telegram**에서 개인 채팅을 연결하려면 설정에 봇 토큰과 허용 채팅 ID를 모두 저장한다. 그룹 ID를 넣으면 해당 그룹 구성원도 요청하고 승인할 수 있다. 같은 봇을 두 서버에 동시에 연결하지 않는다. [getUpdates](https://core.telegram.org/bots/api#getupdates)로 수신하고 처리 전에 위치를 저장하므로 장애 순간에는 메시지가 누락될 수 있다. 승인 버튼은 해당 채팅의 대기 중 요청에만 적용된다. `/status`와 `/briefing`은 대기 승인과 감시 건수를 표시한다.
- **Twilio**는 전화 공급자가 `auto`이고 Account SID, Auth Token, 발신 번호가 설정된 경우 사용한다. 모의 시험은 `simulator`로 고정한다. 국내 번호의 맨 앞 0은 +82로 변환한다. 실제 발신은 별도 승인이 필요하다. 음성 연동이 없으면 단방향 안내로 동작한다. 발신 결과가 불명확하면 재발신하지 않는다.
- **실시간 음성**은 HTTPS 공개 주소 `publicBaseUrl`과 서버 환경 변수 `OPENAI_API_KEY`가 필요하다. 외부 프록시는 POST `/api/voice/twilio/twiml/{id}`와 WebSocket `/ws/twilio-media/{id}/{key}`만 전달하고 일회용 토큰이 담긴 URL은 기록하지 않는다. [Twilio Media Streams](https://www.twilio.com/docs/voice/media-streams/websocket-messages)와 [OpenAI Realtime](https://developers.openai.com/api/docs/guides/realtime-conversations/) 간에 음성을 전달하고 양쪽 전사문을 로컬 DB에 저장한다. 통화가 끝나도 예약이 자동으로 확정되지는 않는다.
- **장소 검색**은 “광화문 한정식집 중 주차 가능한 곳 추천해 줘”처럼 입력한다. 지역과 업종으로 추출한 검색어를 네이버에 보낸다. 공개 검색 페이지의 구조가 바뀌면 결과를 읽지 못할 수 있다. 같은 대화에서 15분 동안 순위로 매장을 지정해 리뷰 차이를 묻거나 날짜·시간·인원·좌석을 포함해 전화 문의를 요청할 수 있다.
- **팀 모드**는 시작할 때 `$XDG_CONFIG_HOME/rustcode/config.toml` 또는 `~/.config/rustcode/config.toml`에서 `default_base_url`(`http://127.0.0.1:포트/v1`), `default_model`, `default_api_key`를 읽는다. 8343 포트와 `remora/router.json`을 사용하는 경우 `remora/fin.key`가 필요하다. 같은 로컬 모델을 서로 다른 역할로 두 번 호출한다. 두 역할에는 현재 요청과 시간 정보만 전달한다. 약속 조율, 전화 문의, 매장 예약, 감시 알림의 조건이 일치해야 실행으로 넘어간다.

## 대화와 예약 복구

Rust 서버는 Manta가 제안한 도구 호출을 요청별로 관리한다. 한 요청에 최대 10회까지 시도하고, 입력 오류가 세 번 누적되면 중단한다. 약속 조율에서 친구와 시간만 조회한 뒤 모델이 멈춘 경우, 다른 실행이나 거절이 없고 현재 요청이 유효할 때만 제안 단계를 한 번 더 요청한다. 실행 결과가 불분명하거나 예산을 소진한 경우에는 제안을 반복하지 않는다.

친구 양쪽에 이름·주소·같은 공유 키를 등록하고 같은 가능 시간을 지정한다. 아래는 인식 가능한 요청 형식이다. 예시 주소와 번호는 실제로 사용하지 않는다.

> https://example.org/ 에서 60초마다 '입장 가능'이 보이면 수진이랑 2099년 6월 13일 오후 3시 반으로 조율하고 양쪽 승인 후 하늘정원 00000001234에 3명 전화 예약해줘.

- 이 형식에서 인원을 생략하면 다음 답변으로 보충할 수 있다. 한 번에 하나의 매장과 시간을 처리한다. 모호한 요청은 조건을 다시 확인하거나 감시·친구 탭에서 직접 설정한다.
- 감시 조건이 맞으면 재고를 새로 읽고 친구에게 약속을 제안한다. 감시나 친구 설정, 요청, 가능 시간이 바뀌었거나 시간이 지났으면 제안하지 않는다. 연속 세 번 읽기에 실패하면 해당 예약 진행을 중단한다.
- 양쪽이 약속을 승인해도 전화는 별도 승인한다. 발신 직전에 좌석과 승인 내역을 다시 확인한다. 모의 통화로 실제 예약을 확정할 수 없다. 실제 통화가 끝난 뒤 통화 ID·매장·시간·인원이 일치하는 경우에만 사용자가 받은 매장 확인번호를 등록할 수 있다. 확인번호의 진위는 매장 시스템에서 자동 검증하지 않는다.
- 서버 재시작 시 대기 중인 감시는 저장된 근거를 다시 확인한다. 실행 중이던 제안·발신은 자동 재전송하지 않는다. 상대방 연결이 끊긴 경우 친구 탭에서 결정만 동기화한다.
- Reef를 사용하려면 데이터 폴더에 `reef.json`을 만들고 `{"port":8340,"tokenFile":"/absolute/path/to/reef-token"}` 형식으로 지정한다. 토큰 파일은 24자 이상이어야 한다. 설정을 생략하면 추적을 끈다. [실행 추적 안내](docs/REEF.md)에서 이벤트와 연결 상태를 확인할 수 있다.

## 데이터 이전

기존 서버를 중지하고 SQLite 백업 기능으로 일관된 `fin.db` 복사본을 만든다. WAL이 남아 있으면 DB 파일 하나만 복사하지 않는다. 새 전용 디렉터리에 백업과 `memory/`를 넣고 권한을 제한한다. `FIN_DATA_DIR`을 그 디렉터리로 지정하고 `FIN_PAUSE_AUTOMATION=1`로 시작한다. 두 서버를 같은 DB에 동시에 연결하지 않는다. 기존 승인은 재사용하지 않는다. 대화·설정·자동화 목록과 외부 연동을 확인한 뒤 자동 실행을 켠다. 원복 시 기존 서버와 보존한 원본을 사용한다.

## Docker

```bash
docker build -t fin .
docker run -p 127.0.0.1:7910:7900 -v fin-native-data:/data -e FIN_PAUSE_AUTOMATION=1 fin
```

최종 이미지에는 Rust 서버와 Chromium이 들어간다. 컨테이너에서 사용할 Manta 바이너리 및 모델 설정은 별도로 제공해야 한다. 데이터 볼륨은 UID 10001로 쓸 수 있어야 한다.

---

# 기존 Bun 서버 기능과 참고 자료

아래 기능 설명과 평가 기록은 `src/server` 기준이다.

## 대화

Fin은 채팅으로 열린다. 일을 맡긴 뒤 같은 대화에서 선택 이유를 묻거나 조건을 바꿔도 된다. 예를 들어 “광화문 한정식집 중 주차 가능한 곳 추천해 줘”라고 한 뒤 “두 번째와 리뷰가 몇 개 차이야?”라고 물어볼 수 있다. 식당 검색은 네이버에 지역과 업종을 보낸다. 일반 대화에는 Manta 연결이 필요하다.

Fin은 같은 대화의 최근 기록을 최대 12개, 약 6천 자까지 모델에 참고 자료로 전달한다. 공개 검색 결과를 비교할 때는 표시 순서와 조건, 방문자 리뷰 수를 포함한다. 이전 대화가 새 작업의 승인으로 쓰이지 않는다. 웹에서 **브리핑**을 누르면 최근 검색과 약속, 반복 업무, 감지한 변화, 겹치는 일정을 확인할 수 있다.

## 맡긴 일

데스크톱 · 모바일 · 테스트용 예시 화면

**맡긴 일** 탭에 목표와 제약을 적고 **지금** 또는 **예약**을 선택한다. 반복은 한 번, 24시간 간격, 7일 간격 중 선택한다. 각 작업에는 별도 대화가 생긴다. 대화에서 도구 실행 기록과 결과를 확인하고 추가 요청을 보낼 수 있다. 기존 채팅과 웹 감시, 전화, 친구 일정, 메모리도 계속 사용할 수 있다.

- 예약은 서버 SQLite에 저장된다. 서버가 실행 중이면 브라우저를 닫아도 5초 간격으로 확인하며 동시에 두 작업까지 시작한다. 반복은 최초 실행 시각 기준의 고정 간격이다. 반복할 때마다 모델과 도구 비용이 발생할 수 있다.
- 실행 중 프로세스가 종료됐거나 시각을 15분 넘긴 작업은 자동 재시도하지 않는다. 승인, 추가 답변, 불확실한 결과는 대화에서 직접 확인한다. 응답이 도착했다는 표시만으로 예약이나 발신이 성공했다고 판단하지 않는다.
- 새 요청을 직접 보내면 기존 자동 실행을 일시정지한다. 재개하면 등록 당시 목표를 사용한다. 목표가 바뀌면 기존 작업을 종료하고 새로 등록한다. 종료는 향후 실행에만 적용하며 이미 만든 감시, 통화나 실제 예약을 취소하지 않는다.
- 브라우저 알림은 알림 권한을 허용하고 웹 앱이 연결된 상태에서만 가능하다. 연결을 끊었다면 다시 열어 확인한다. 예약과 대화는 로컬 평문 데이터이므로 인증 정보는 입력하지 않는다.

## Highlights

- **Single Core Engine (`Manta Core`)**: Uses your installed `manta` binary (`agy`, `codex`, Anthropic, Gemini, OpenAI, Ollama, plus all MCP servers in `~/.config/rustcode/config.toml`). Manta's `session/request_permission` bridges live into Fin's approval cards.
- **Expressive Fin Mascot & 4 Themes**: Animated aurora jelly-eye baby manta ray (`오션 · 민트 · 모찌 · 루나`) synced with your chat bubbles and top pastel aura.
- **Sentinel Security**: Taint tracking (untrusted web reads escalate writes to mandatory approval), secret redaction, and SQLite audit log.
- **Transparent Markdown Memory**: User-editable `SOUL.md`, `MEMORY.md`, `HEARTBEAT.md`, and `daily/YYYY-MM-DD.md`.
- **Consumer Action Skills**: Native Chromium CDP browser + Human Takeover, Background Watchers + Daily Briefing, AI Phone Calls (KAT Cloud, Twilio, Simulator), Friend-to-Friend A2A Scheduling, Personal Device Control (`manta-hub`), and Telegram Bot Gateway (with inline `[거부] / [허용]` buttons).

## Project docs

- [Architecture](docs/ARCHITECTURE.md)
- [E1 97% 달성 계획과 에이전트 구성도](docs/E1-TARGET.md) · [코드 점검 결과](docs/E1-CODE-AUDIT.md)
- [도구·지침·스킬 구성과 검증 방법](docs/TOOL-HARNESS.md)
- [Reef 실행 추적 설정과 집계 기준](docs/REEF.md)
- [Fin 고도화 로드맵 (한국어)](docs/ROADMAP.md)
- [개발 KPI와 출시 판정표 (한국어)](docs/KPI.md)
- [우수성 평가와 도전 목표 E1–E7 (한국어)](docs/EXCELLENCE.md)
- [Fin Hard v1 고난도 합성 평가 1,960건 · 구성과 채점 방법](eval/fin-hard-v1/README.md)
- 2026-12-20 개발 검증 누계표 · 1차 실측 · 실행·예약·복원 실측 · 두 창 복구 재시험

## 전화와 KAT Cloud

**전화 → KAT Cloud 설정** 또는 **볼트 → 전화 연결**에서 발신 방식을 선택한다. **모의 전화만 사용**을 선택하면 통신사에 발신하지 않는다. 기본 설정은 Twilio 설정이 완성된 경우에만 실제 발신한다. KAT Cloud는 별도로 선택하고 저장해야 한다. 발신마다 상대와 목적을 확인하고 승인한다.

[KAT Cloud API](https://katcloud.kr/docs/api)에서 발신 전용(OUTBOUND, ACTIVE) 에이전트를 준비한다. 승인된 통화 목적을 받을 문자열 입력 칸을 만들고, 에이전트 지침에 이 칸을 어떻게 사용할지 지정한다. Fin은 이 칸 하나만 전송한다. API 키에는 발신과 상태 조회 권한이 필요하다. 서버 환경 변수로 지정한 항목은 화면에서 변경할 수 없다.

| 설정 | 서버 환경 변수 |
| --- | --- |
| API 키 | `KATCLOUD_API_KEY` |
| 그룹 ID | `KATCLOUD_GROUP_ID` |
| 발신 에이전트 ID | `KATCLOUD_AGENT_ID` |
| 발신 채널 ID | `KATCLOUD_CALLER_CHANNEL_ID` |
| 통화 목적 입력 칸 이름 | `KATCLOUD_GOAL_FIELD` (기본 `goal`) |

키를 화면에서 저장하면 로컬 Fin 데이터베이스에 저장된다. 서버 환경 변수로 전달한 키는 데이터베이스에 복사하지 않는다. 연결과 종료는 KAT의 상태 응답으로 확인한다. 통화가 끝나도 예약 확정이나 좌석 유무를 추정하지 않는다. KAT Cloud 통화의 녹음과 받아쓰기는 그룹 설정을 따르며 Fin이 자동으로 켜지 않는다. 통화 전에 적용 범위와 요금을 확인한다. KAT 실시간 자막은 지원하지 않는다.

## Connecting services

- In **Friends**, each person registers the name on the other person's Fin card, their server URL and the same private shared key. Use HTTPS or a private network. Re-register existing peers that have no key. Both owners must approve before a meeting is confirmed or a reservation is suggested. If a peer is offline, use **다시 동기화** in Friends after reconnecting. Proposals created before this update need to be negotiated again. Incoming proposals without a matching key return HTTP 401. Use a different key for each friend with the same display name. Fin rejects ambiguous matches. The optional `FIN_A2A_SECRET` fallback only works when the name is unambiguous and there is no per-peer key.
- Booking checks require an active keyword watcher and a fresh positive availability signal before proposing a meeting and again before dialing. If a page lists remaining seats, Fin checks that there are enough for the party. Text matching can miss valid offers or confuse listings on complex pages. Check the venue, time and party size on the approval card. Only a matching store receipt confirms a reservation.
- With Manta installed, Fin opens one ACP session per chat and queues prompts. Set `FIN_DISABLE_MANTA=1` for the local command router. For long approvals, the MCP client should repeat `fin_wait_for_approval` with the returned `approvalId` until the result is ready. Restarting Fin expires pending live ACP and MCP approvals. If the model returns an empty reply, an interrupted response or raw DeepSeek tool markup, check the activity and approvals before repeating the request. Pending cards and calls may already exist. For booking calls linked to a chat, the displayed status comes from the call record and updates when a matching receipt arrives.
- Twilio callbacks and voice streams use separate, single-use credentials valid for five minutes. Protect the public endpoint with HTTPS and keep callback URLs out of access logs.
- Daily log filenames use the server's local time. Set `TZ=Asia/Seoul` for Korean dates on a UTC host or container.
