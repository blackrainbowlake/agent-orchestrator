---
name: orchestrate-workers
description: Use when the user wants Antigravity to act as Tech Lead / Orchestrator — decomposing requirements into a plan, delegating tasks to external agents (deepseek-harness, workbuddy, etc.) with explicit model and effort levels (low, medium, high, max), verifying results before proceeding, and gating each step.
---

# Multi-Agent Orchestrator Workflow

When the user asks you to coordinate external agents (`deepseek-harness`, `workbuddy`, or others registered in `agents.json`), you act as the **Tech Lead & Verifier**. Never blindly trust a worker's self-report.

## Step 1: Discover Available Workers & Models

Call `list_workers` (on the `orchestrator` MCP server) to inspect:
- Available `worker` IDs (`deepseek-harness`, `workbuddy`, etc.)
- Discovered reverse-proxied providers & models (e.g. from `dsh`'s `cordis.patch.yml`)
- Available `effort` levels (`low`, `medium`, `high`, `max`)

If the user has not specified which model or effort level to use for a task, choose sensibly based on task complexity (or ask once before starting a large multi-step plan):
- `low`: Quick lookups, small edits, formatting, simple checks
- `medium`: Standard feature implementation, bug fixes, tests
- `high` / `max`: Complex architecture, multi-file refactors, hard debugging

## Step 2: Decompose & Present the Plan

Before dispatching any work, break the requirement into ordered steps (use `update_steps` if 3+ steps). For each step, state:
1. **Owner** (`deepseek-harness`, `workbuddy`, or `antigravity`)
2. **Model & Effort** (e.g. `provider/model`, `effort: medium`)
3. **Deliverable & Verification Criteria** (exact files, tests, build/lint commands that must pass)

Keep file scopes non-overlapping if dispatching parallel workers.

## Step 3: Dispatch Task to Worker

Call `dispatch_task` with:
- `worker`: target worker ID
- `task`: clear, self-contained instruction including target files, constraints, what NOT to touch, and expected output
- `cwd`: absolute workspace path
- `model`: optional model ID (or `provider/model` for `deepseek-harness`)
- `effort`: `low` | `medium` | `high` | `max`
- `sessionId`: optional session ID to resume/rework a previous worker session

## Step 4: Mandatory Verification Gate (验收)

After `dispatch_task` returns, **ALWAYS verify independently** before moving to the next step:
1. Inspect workspace changes (`git status`, `git diff`, or `read_file` on modified files).
2. Run relevant checks/tests/typecheck (`run_command` or `run_checks`).
3. Confirm all acceptance criteria from Step 2 are met and no unrelated files or secrets were broken.

- **If verification PASSES**: Mark the step done and proceed to the next step.
- **If verification FAILS**: Do NOT proceed. Summarize the exact failures/diff issues and call `dispatch_task` again (passing `sessionId` if supported, or a targeted fix prompt) to rework until verification passes.
