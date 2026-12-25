# Contributing to Fin

Fin is an open-source, local-first personal action AI agent built on **TypeScript + Bun**.

## Adding instructions and skills

Keep application rules in `src/server/instructions/index.ts`. Give each rule a stable ID, a title and concise text. Use code for security checks and approval requirements.

For a task procedure add `src/server/skills/<name>/SKILL.md` with YAML front matter containing `name`, `description` and a nonempty list of registered `tools` (without the MCP prefix). Add a nonempty `triggers` list of single-quoted regular expressions and register the name in `skills/catalog.ts`. Only repository-controlled patterns are allowed. Fin compiles them once on startup and checks tool references. Keep cross-skill conflict resolution in the catalog. The booking procedure uses the `## 감지 후` heading to mark its continuation. See [routing evaluation](eval/skill-routing-v1/README.md). Procedures cannot register tools or change permissions. Add positive, negative and ambiguous examples in `tests/harness-layers.test.ts`. Restart Fin to reload assets. Use the preview in **볼트 → 도구 · 지침 · 스킬** before running a task.

## Writing a New Tool

Every capability in Fin is registered on `ToolRegistry` with an explicit **Sentinel risk level**:

```ts
import { objectInput, text } from "./src/server/tools/contract";

registry.register({
  name: "weather_check",
  description: "Fetch local weather forecast",
  risk: "safe", // "safe" | "taint_source" | "write" | "sensitive"
  inputSchema: objectInput({ city: text("City name") }),
  execute: async (args) => {
    return { ok: true, output: `Sunny in ${args.city}` };
  },
});
```

Replace legacy `parametersSummary` examples with an explicit `inputSchema`. The server publishes it through MCP and validates it before approval and execution. `objectInput` requires every declared field by default and rejects extra keys. Pass a second argument for a smaller set of required keys. Use `choice`, `integer`, `when` and `whenMissing` for additional constraints. Keep `checkInput` pure and return only schema-defined field names and safe guidance. Use `inputs.ts` for examples.

Exercise the real dispatcher in tests. Include a valid case, invalid fields, approval requirements and a check for unintended effects. See [the tool harness](docs/TOOL-HARNESS.md).

### Sentinel Risk Levels
- `safe`: Pure read/local lookup; auto-approved without interrupting the user.
- `taint_source`: Reads untrusted external web/email content; marks the session `tainted`.
- `write`: Mutates state or sends data; auto-approved when clean, **automatically escalated to HITL Approval** if the session is `tainted`!
- `sensitive`: Payment, booking, phone call, device control, or external send; **always requires Out-of-Band human approval**.

## MCP transport

Manta Core discovers Fin tools via the authenticated HTTP `/mcp` endpoint. Use `tools/list` for discovery and `tools/call` for execution. Fin returns equivalent JSON in the text block and `structuredContent`. Check `isError`, `status` and `next` before continuing.

## Development Commands

```bash
bun install
bun run typecheck
bun run build
bun test
```
