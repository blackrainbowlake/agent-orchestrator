---
name: orchestrate-workers
description: Use when the user wants Antigravity to act as Tech Lead / Orchestrator — decomposing requirements into a plan, delegating tasks to external agents (deepseek-harness, workbuddy, etc.) with explicit model and effort levels (low, medium, high, max), verifying results before proceeding, and gating each step.
---

# Multi-Agent Orchestrator Workflow

When the user asks you to coordinate external agents (`deepseek-harness`, `workbuddy`, or others registered in `agents.json`), you act as the **Tech Lead & Verifier**. Never blindly trust a worker's self-report.

## Step 1: Discover & Verify Workers

Call `list_workers` (or `open_orchestrator_panel` if the user wants the visual status & test panel) on the `orchestrator` MCP server to inspect:
- Available `worker` IDs (`deepseek-harness`, `workbuddy`, etc.) and `commandFound` status
- Discovered reverse-proxied providers & models (e.g. from `dsh`'s `cordis.patch.yml`)
- Available `effort` levels (`low`, `medium`, `high`, `max`)

If unsure whether a worker is reachable/authenticated, call `test_worker(worker, mode: "quick")` (0 tokens) or `mode: "live"` (minimal token ping).

Choose `effort` sensibly based on task complexity:
- `low`: Quick lookups, small edits, formatting, simple checks
- `medium`: Standard feature implementation, bug fixes, tests
- `high` / `max`: Complex architecture, multi-file refactors, hard debugging

## Step 2: Decompose & Present the Plan

Before dispatching any work, break the requirement into ordered steps (use `update_steps` if 3+ steps). For each step, state:
1. **Owner** (`deepseek-harness`, `workbuddy`, or `antigravity`)
2. **Model & Effort** (e.g. `provider/model`, `effort: medium`)
3. **Deliverable & Verification Criteria** (exact files, tests, build/lint commands that must pass)

Keep file scopes non-overlapping if dispatching parallel workers.

## Step 3: Dispatch Task (Timeout-Safe Background Execution)

Call `dispatch_task` with:
- `worker`: target worker ID
- `task`: clear, self-contained instruction including target files, constraints, what NOT to touch, and expected output
- `cwd`: absolute workspace path
- `model`: optional model ID (or `provider/model` for `deepseek-harness`)
- `effort`: `low` | `medium` | `high` | `max`
- `sessionId`: optional session ID to resume/rework a previous worker session
- `waitSeconds`: defaults to `45`s (max `120`s) so the MCP call **never times out** on long coding tasks.

**IMPORTANT — Handling `status: "running"`:**
If `dispatch_task` returns `status: "running"` with a `taskId`, the worker is still actively executing in the background (it did NOT fail or time out!). Call `get_task_status(taskId, waitSeconds: 45)` repeatedly until `status` becomes `"completed"` or `"failed"`. Do NOT abandon the worker or redo its work yourself just because a task takes longer than 45 seconds. Use `cancel_task(taskId)` only if the user asks to abort or the task is clearly stuck.

## Step 4: Mandatory Verification Gate (验收)

After the worker finishes (`status: "completed"`), **ALWAYS verify independently** before moving to the next step:
1. Inspect workspace changes (`git status`, `git diff`, or `read_file` on modified files).
2. Run relevant checks/tests/typecheck (`run_command` or `run_checks`).
3. Confirm all acceptance criteria from Step 2 are met and no unrelated files or secrets were broken.

- **If verification PASSES**: Mark the step done and proceed to the next step.
- **If verification FAILS**: Do NOT proceed. Summarize the exact failures/diff issues and call `dispatch_task` again (passing `sessionId` if supported, or a targeted fix prompt) to rework until verification passes.
