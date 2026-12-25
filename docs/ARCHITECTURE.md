# Fin — Unified Manta Ecosystem Architecture

Fin is the **open-source consumer personal action app** built directly on top of **Manta Core (Rust)** — zero duplicated LLM providers or MCP clients.

```text
                ┌──────────────────────────────────────────────┐
                │            Manta Core (Rust Engine)          │
                │  • manta --acp (agy / codex / Anthropic /    │
                │    Gemini / OpenAI / Ollama + MCP + Tools)   │
                │  • manta-hub + manta-node (PC / Android)     │
                └──────────────┬───────────────┬───────────────┘
                               │               │
               ┌───────────────▼──┐        ┌───▼──────────────────────────┐
               │    Manta IDE     │        │             Fin              │
               │ (Developer App)  │        │  (Personal Action Consumer)  │
               └──────────────────┘        │  • Mobile/Web PWA + Mascot   │
                                           │  • Telegram Bot Gateway      │
                                           │  • Sentinel Taint & Redact   │
                                           │  • Transparent .md Memory    │
                                           │  • Native Chromium CDP       │
                                           │  • Watchers & Daily Briefing │
                                           │  • AI Phone Calls & A2A      │
                                           └──────────────────────────────┘
```

## How ACP Permission Bridging Works

When `manta --acp` requests permission (`session/request_permission`) for any sensitive action, `MantaEngineBridge` holds the JSON-RPC response open and creates an Out-of-Band **Fin Approval Card** (displayed in the mobile PWA and Telegram Inline Keyboard). The action executes only when you tap **허용 (Allow)**.
