# Jev integration: implemented foundation

First increment of [the final plan](../../../docs/plan/workflow/jev-wfcoc-final-plan.md).
Everything is **off by default**. No runner/lane is automatically converted to
autonomous Jev orchestration.

## Available now

- Opt-in immutable dispatcher receipts; Claude usage and deduplicated OpenCode
  native step usage through the real wrapper. With receipts enabled, the wrapper
  writes a private, controller-created sidecar containing only hashed step IDs,
  numeric usage and cost, excluding prose and other event payloads. The worker
  does not receive the sidecar path. Mixed/legacy steps without IDs retain
  total-only reporting; missing
  components remain `null`, not zero. Ordinary wrapper output remains unchanged.
- Atomic process-locked events/decisions, revision checks and per-event ack.
- Standalone phase context rendering: approved prompt/input hashes, path checks,
  a 9 KiB payload limit and no invented missing instructions.
- Bounded TypeSafe Choice adapter, abstention, response validation, no paid POST retry.
- Task model assessment inside dispatch/phase wrapper; scope/policy/suitability
  changes invalidate a choice; unchanged phases reuse it without another API call.
- Modes `off`, `shadow`, `active` for **model/code_model only**. Shadow records
  choices but executes the old policy; API failure retains the old route.
- Wired profiles: `go_flash`, `go_glm53`, `claude_sonnet55`, `claude_opus55`.
  Required high-brainstorm/repair Opus and reviewer policy remain. Haiku is not a writer.

OpenAI SOL, xingchi reserve and narrow Haiku are registered but disabled pending
provider/qualification work. Config cannot enable them yet.

## Setup in the target control worktree

```sh
make wfcoc-jev-test
make wfcoc-jev-config T=S9-01 MODE=off
make wfcoc-jev-status T=S9-01
```

Config is local to that worktree, not automatically copied into existing lanes.
An explicit shadow pilot uses `MODE=shadow`. The adapter reads `TYPESAFE_API_KEY`
from its environment; never put it in a brief/artifact. Claude worker launches
remove it. Config/status commands do not call the API.

Prepare `.cook2/S9-01/jev/task-brief.json` with bounded actual task facts:

```json
{
  "task_id": "S9-01",
  "scope_revision": 1,
  "goal": "Implement the approved filter using an existing pattern",
  "acceptance": ["Same scope checks", "Empty and duplicate input cases"],
  "evidence": ["path/to/actual/module.ts:existingFilter"]
}
```

Replace the illustrative source path with real evidence. Keep volatile phase
SHAs/logs out of this semantic brief; they belong to execution state.

Brainstorm/planning dispatch can opt in inside the existing tool call:

```sh
scripts/wfcoc/dispatch.sh plan --task S9-01 --complexity medium \
  --task-brief .cook2/S9-01/jev/task-brief.json \
  --jev-state .cook2/S9-01/jev --prompt-file .cook2/S9-01/planner-input.md \
  --receipts .cook2/S9-01/jev/model-runs
```

Phase wrapper reads `<task-state>/jev/config.json` and `task-brief.json`;
`WFC_JEV_STATE_DIR` / `WFC_JEV_TASK_BRIEF` can explicitly select locations.
An existing assessment uses `WFC_JEV_ASSESSMENT` plus matching
`WFC_JEV_SCOPE_HASH`. `--plan`/`--dry-run` never spend API tokens creating one.
Assessments/usage are under `assessments/` and `requests/`. Receipts contain no
prompt/prose; a telemetry-write failure does not turn worker success into retry.

## Standalone context validation

```sh
python3 scripts/wfcoc/jev-cli.py context --root . \
  --contract .cook2/S9-01/phase-contract.json \
  --facts .cook2/S9-01/runtime-facts.json --out-dir .cook2/S9-01/jev/contexts
```

Contract fields: `schema_version: 1`, task/phase IDs, approved `plan_revision`,
`semantic_approval` reference, `prompt: {path, sha256}`, optional named inputs with
the same path/hash fields. Facts supply matching revision, branch and actual head
SHA. Changed/missing inputs reject rendering. This command launches no session;
semantic approval is supplied by planning, not certified by the renderer.

## Remaining milestones

Automatic coordinator/full native OpenCode accounting; OpenAI auth and xingchi
exhaustion gating; controller jobs/action execution/lane inheritance; native
coordinator retention/resume; planning aggregation, phase/review/gate automation
and bounded plan repair; live model qualification and E0/E1 canary.

CLI rejects unimplemented callback scopes. Status explicitly reports
`autonomous_callbacks: false`, `native_task_resume: false`. Existing task handoff
behavior remains until those milestones are implemented.
