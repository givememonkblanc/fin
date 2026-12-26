<p align="center">
  <img src="docs/brand/social.png" alt="Fin — Local-first personal assistant" width="100%">
</p>

<p align="center">
  <a href="https://github.com/givememonkblanc/fin/actions/workflows/ci.yml"><img src="https://github.com/givememonkblanc/fin/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/givememonkblanc/fin/releases"><img src="https://img.shields.io/github/v/release/givememonkblanc/fin?include_prereleases&label=release" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/Rust-SQLite-orange.svg" alt="Rust · SQLite">
  <a href="https://github.com/givememonkblanc/fin/stargazers"><img src="https://img.shields.io/github/stars/givememonkblanc/fin?style=social" alt="GitHub stars"></a>
</p>

<h3 align="center">A personal assistant that asks before it acts.</h3>

<p align="center">
  Ask Fin to watch a page, coordinate schedules or place a call. Review an <strong>approval card</strong> before a call or booking goes ahead. Decisions and outcomes stay in a local <strong>SQLite</strong> audit log.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#safety-model">Safety model</a> ·
  <a href="#limitations">Limitations</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="CONTRIBUTING.md">Contribute</a> ·
  <a href="README.ko.md">한국어</a>
</p>

---

<p align="center">
  <img src="docs/demo.gif" alt="Fin requests approval before placing a simulated call" width="100%">
  <br>
  <sub>Follow a simulated call from the request to the approval card and the audit log. No provider account required. <a href="docs/demo.mp4">MP4</a></sub>
</p>

---

## What it does

- **Chat that carries out tasks.** Ask a follow-up, change a condition, or ask why it chose an option in the same conversation.
- **Tasks that run while you're away.** Schedule once, daily or weekly. Watch a web page and act when a condition appears. State lives in a local SQLite file.
- **Approval cards for side effects.** Calls, bookings and writes triggered by untrusted web content require your approval. Approvals and results go to an audit log. Secrets are redacted.
- **Browser, phone and friends.** A Chromium session you can take over, simulated or real phone calls (Twilio, KAT Cloud), and friend-to-friend scheduling where both sides approve.
- **Telegram control.** Approve or reject from chat with inline buttons.
- **Memory you can read.** `SOUL.md`, `MEMORY.md` and daily notes are plain Markdown that you can edit.
- **One binary.** The server is a Rust executable with the web UI embedded. It needs no Node.js or Bun at runtime and uses your installed [Manta Core](https://github.com/givememonkblanc/manta) as the agent engine.

Real phone calls and bookings need your own provider accounts. The simulator lets you try the full flow without placing a real call.

<p align="center">
  <img src="docs/work.png" alt="Fin task list on desktop" width="72%">
  <img src="docs/work-mobile.png" alt="Fin task list on mobile" width="22%">
</p>

## Quick start

**Download** the [latest release](https://github.com/givememonkblanc/fin/releases/latest) for Linux x64 or macOS arm64. It bundles the Manta CLI, so nothing else is required.

```bash
tar xzf fin-v0.5.1-linux-x64.tar.gz && cd fin-v0.5.1-linux-x64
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

Open `http://127.0.0.1:7910`. The first run creates a login token in the data directory (`~/.local/share/fin-native/token` on Linux). Put the `manta` executable on your `PATH` or set `FIN_MANTA_BIN`.

## Configuration

| Variable | Purpose |
| --- | --- |
| `FIN_PORT` / `FIN_HOST` | Listen port (default `7900`) and bind address (default `127.0.0.1`) |
| `FIN_DATA_DIR` | Data directory (default `~/.local/share/fin-native`). Holds the token, SQLite DB and Markdown memory, all in plain text |
| `FIN_TOKEN` | Your own login token (16+ characters) instead of the generated one |
| `FIN_ALLOWED_HOSTS` | Extra `Host` names allowed when you serve Fin behind a proxy |
| `FIN_MANTA_BIN` | Path to the `manta` CLI (otherwise found on `PATH`) |
| `FIN_AGENT_SANDBOX` | `auto` (default), `off`, `bwrap` or `strict` for the agent's shell and file tools |
| `FIN_CHROME_PATH` | Chromium/Chrome executable for browser tasks |
| `FIN_PAUSE_AUTOMATION=1` | Do not run watchers, schedules, Telegram polling or call recovery automatically |
| `FIN_HEARTBEAT_INTERVAL_SEC` | Periodic `HEARTBEAT.md` check (default 600, minimum 30) |

Telegram, Twilio, KAT Cloud, Reef and calendar (`.ics`) sync are configured in the app settings. Korean-language setup notes for each are in [README.ko.md](README.ko.md). Docker: `docker build -t fin .` then `docker run -p 127.0.0.1:7910:7900 -v fin-native-data:/data -e FIN_PAUSE_AUTOMATION=1 fin`; you must supply a `manta` binary and model config inside the container.

## Safety model

- **Approval before side effects.** Calls, bookings, browser writes and agent tool calls with side effects show an approval card. Approvals are single-use, bound to the requesting sender, and expire after 15 minutes. A late answer is recorded as *expired*, not as a decision, and nothing runs.
- **Audit log.** Approvals, expirations, device commands, calls and friend-scheduling steps are written to a local SQLite audit log. Secrets are redacted; typed text is logged by length only.
- **Untrusted agent.** The agent runs as a sandboxed subprocess in an empty temp directory with Fin's secrets removed from its environment. See [SECURITY.md](SECURITY.md) for the threat model and what is not covered.
- **Network.** Loopback by default, bearer-token auth, Host/Origin checks against DNS rebinding.
- **No taint tracking in the Rust server.** The legacy TypeScript server escalated writes after untrusted web reads; the Rust server instead requires approval for every side effect.

Do not expose Fin to the internet without a reverse proxy you trust. Tokens, the database and memory files are local plain text.

## Limitations

Fin is early software (v0.5). Be aware of:

- **English UI with Korean toggle (`EN / KO`).** The web UI defaults to English and includes an `EN / KO` switcher in the header. Phone-call and booking intent detection on the server still primarily recognizes Korean requests (for example 전화/예약); the agent chat itself works in any language your model supports.
- **Phone calls and bookings** need your own Twilio or KAT Cloud account (Korean-oriented flows, Naver place search). The simulator needs no account. Call outcomes are never assumed: a booking counts as confirmed only when you register the venue's confirmation.
- **Platforms.** Prebuilt binaries: Linux x64 and macOS arm64. Browser tasks look for Chromium at `/usr/bin/chromium`, `/usr/bin/google-chrome` or `/usr/bin/chromium-browser`; on macOS set `FIN_CHROME_PATH`. Windows is not supported.
- **Calendar sync** reads `.ics` files only (no recurrence rules, exceptions or time-zone IDs).
- **Watchers** read HTML pages by text match; complex pages and non-UTF-8 pages can be misread.
- **Single user, single machine.** The data store is one SQLite file; there is no schema versioning or retention policy yet.
- **Legacy TypeScript server** (`src/server`, `bun run start:legacy`) is kept for comparison; most of the test suite targets it and runs advisory-only in CI.

## License

MIT. Fin bundles the Manta CLI in release archives; see [NOTICE](NOTICE) and the included third-party license files.

---

<p align="center">
  <strong>Manta Ecosystem</strong>
  <br>
  <a href="https://github.com/givememonkblanc/manta">Manta CLI</a> ·
  <a href="https://github.com/givememonkblanc/manta-ide">Manta IDE</a> ·
  <a href="https://github.com/givememonkblanc/remora">Remora</a> ·
  <strong>Fin</strong> ·
  <a href="https://github.com/givememonkblanc/manta-lab">Manta Lab</a> ·
  Manta Train (private)
</p>
