# Agent Orchestrator

An Antigravity plugin that turns **Antigravity** into a **Tech Lead / Orchestrator**: decompose requirements into a step-by-step plan, dispatch tasks to external agents (**DeepSeek Harness** `dsh headless`, **WorkBuddy** `codebuddy -p`, or any custom CLI) with explicit **model** and **effort (`low` / `medium` / `high` / `max`)** selection, and enforce independent verification (`git diff`, tests, typecheck) before advancing to the next step.

## Features

- **Interactive MCP App Panel** (`ui/panel.html`): openable from Antigravity's **left sidebar** (`Agent Orchestrator`) or **side pane "+" menu** — shows all available external agents, resolved CLI paths, reverse-proxied models, one-click **快速检测 (0 Token)** & **实弹连通测试** buttons, and active background tasks.
- **Timeout-safe async task execution**: `dispatch_task` waits up to `waitSeconds` (default `45s`, max `120s`) and smoothly transitions long-running tasks to background tracking (`get_task_status` / `cancel_task`), preventing Antigravity MCP call timeouts.
- **Zero-dependency local MCP Server** (`server/mcp-server.mjs`): supports both `Content-Length` and NDJSON stdio framing.
- **Dynamic model discovery**: automatically scans `~/.dsh/profiles/headless/cordis.patch.yml` and `~/.dsh/profiles/web/cordis.patch.yml` to discover reverse-proxied providers and models.
- **Unified effort presets**: maps `low`, `medium`, `high`, and `max` to each worker's native parameters (`reasoningEffort` for `dsh`, `--max-turns` for `codebuddy`, with automatic fallback if a model doesn't support `reasoningEffort`).
- **Extensible worker registry** (`agents.json`): add new CLI agents via `type: "custom-cli"` without modifying MCP server code.
- **Verification-gated Skill** (`skills/orchestrate-workers/SKILL.md`): enforces `Plan -> Dispatch -> Verify -> Gate`.

## Prerequisites

1. **Node.js >= 20**
2. **DeepSeek Harness (`dsh`)**: installed on `PATH` (or default Windows install path), with desired reverse-proxy plugins installed in the `headless` profile (e.g. `dsh plugin --profile headless add dsh-connect-workbuddy`).
3. **WorkBuddy Code CLI (`codebuddy`)**: `npm install -g @tencent-ai/codebuddy-code` and logged in via `/login` (or `CODEBUDDY_API_KEY`).

## Installation

Clone directly into Antigravity's plugins directory:

**macOS / Linux:**
```bash
git clone https://github.com/blackrainbowlake/agent-orchestrator.git ~/.gemini/config/plugins/agent-orchestrator
```

**Windows (PowerShell):**
```powershell
git clone https://github.com/blackrainbowlake/agent-orchestrator.git "$env:USERPROFILE\.gemini\config\plugins\agent-orchestrator"
```

Then enable **Agent Orchestrator** in Antigravity (**Customizations → Installed**) and start a new session.

## MCP Tools

- `open_orchestrator_panel`: Opens the interactive Agent Orchestrator UI panel (also available in the left sidebar & side pane `+` menu).
- `list_workers`: Lists registered workers (`deepseek-harness`, `workbuddy`), CLI availability, discovered reverse-proxied models, and supported effort levels (`low`, `medium`, `high`, `max`).
- `test_worker`: Tests a worker with `mode: "quick"` (0 tokens, CLI/version/profile check) or `mode: "live"` (minimal token ping).
- `dispatch_task`: Dispatches a task with `{ worker, task, cwd?, model?, effort?, sessionId?, waitSeconds? }`. Returns final output if finished within `waitSeconds`, or `{ status: "running", taskId }` for background polling.
- `get_task_status`: Polls/waits on a background `taskId` until completion.
- `cancel_task`: Cancels a running background `taskId`.

## Adding Custom Agents

Add an entry under `workers` in `agents.json`:

```json
"my-agent": {
  "type": "custom-cli",
  "description": "My custom CLI agent",
  "command": "my-agent-cli",
  "defaultModel": "default-model",
  "defaultEffort": "medium",
  "useStdin": true,
  "effortPresets": {
    "low": { "args": ["--model", "{model}", "--effort", "low"] },
    "medium": { "args": ["--model", "{model}", "--effort", "medium"] },
    "max": { "args": ["--model", "{model}", "--effort", "max"] }
  }
}
```
