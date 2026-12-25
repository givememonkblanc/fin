# Security and private data

Use the local interfaces on loopback. Some components assume a single trusted local operator. Keep remote control, model endpoints, browser sessions and agent tools behind authentication. Test with synthetic requests before connecting accounts or authorizing side effects.

- Keep credentials in local environment variables or user-private configuration files. Never add provider keys, tokens, SSH keys, device identifiers, or tunnel details to an issue or commit.
- Reef stores received spans in its local SQLite database. It also reads configured Fin evaluation files. These sources can have different retention periods. A running dashboard alone does not establish that new spans are arriving.
- Coral full exports can contain answers and grading rules. Input-only exports may still include sensitive text. Inspect prompts and context before sharing them with a model provider.
- Exclude raw Fin Hard evaluator inputs, private acceptance material, recordings, training checkpoints, run logs, office files and live database snapshots from contributions.
- For a suspected security issue, use private reporting if enabled or contact the maintainer privately. Share only a minimal, sanitized reproduction. Revoke exposed credentials with the provider immediately.

## Threat model: the agent process

Fin starts Manta as a subprocess (`manta --acp`) to run the model's tool calls. The model is treated as untrusted: a web page, a message or a calendar entry can try to steer it.

- **Working directory.** The agent starts in an empty, per-instance directory under the system temp dir (mode 0700), never in the Fin data directory. The token, the vault and the SQLite database are not in its working directory.
- **Sandbox.** Fin passes `--sandbox auto` to Manta, so shell and file tools run inside bubblewrap where it is available. Set `FIN_AGENT_SANDBOX` to `off`, `bwrap` or `strict` to change this. `off` is not recommended.
- **Secrets.** `FIN_TOKEN`, `OPENAI_API_KEY` and `KATCLOUD_API_KEY` are removed from the agent's environment. Fin tools reach the server through `/mcp` with a per-turn key that expires with the turn.
- **Not covered.** Without a working sandbox the agent can still read files the Fin user can read. Run Fin as a dedicated user or in a container if that matters to you.

## Network exposure

The server binds to `127.0.0.1` by default. API requests need the bearer token in the `Authorization` header (the query-string token is accepted only for the WebSocket handshake). The `Host` header must name this server, and a WebSocket `Origin` must match it, which blocks DNS rebinding and cross-site WebSocket hijacking. When you serve Fin under another name, set `publicBaseUrl` in the vault or list the hostname in `FIN_ALLOWED_HOSTS` (comma separated). The unauthenticated routes are `/api/health`, `GET /api/a2a/card` (name, endpoint, protocol only), the secret-checked peer routes `POST /api/a2a/negotiate` and `/api/a2a/decision`, and the one-time-ticket Twilio and `/mcp` routes.
