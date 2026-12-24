# Jev integration: scoped runtime and retained coordinator

Working-tree implementation of [the final plan](../../../docs/plan/workflow/jev-wfcoc-final-plan.md).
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
- Modes `off`, `shadow`, `active` for `model`, `code_model`, `planning_return`,
  `leader` and `phase`. Phase shadow never claims or starts jobs. Model shadow
  records choices but executes the old policy; API failure retains the old route.
- Wired profiles: `go_flash`, `go_glm53`, `claude_haiku55`, `claude_sonnet55`, `claude_opus55`.
  Since 19/12/2026 `claude_haiku55` is enabled only for low-risk non-code brainstorm/plan; brainstorm never offers Opus
  (low defaults to Haiku, medium/high to Sonnet), while required reviewer/R3 and code-fix-round-2 Opus policy remain.
  Haiku is not a writer. Profiles carry `cost_tier`; an upgrade above the baseline tier needs
  `jev_upgrade_min_confidence` (0.65) plus a `novel_design`/`safety_critical` brief or open design questions.
  `task-brief.json` schema v2 adds `task_kind`, `work_nature`, `open_design_questions`, `settled_decisions`,
  `expected_files`, `pattern_refs`, `verification`, `risk_controls`, `acceptance`, `evidence` (v1 briefs still load).

OpenAI SOL and xingchi reserve remain disabled as ordinary writer-assessment
profiles pending provider/qualification work. The separate **native coordinator**
can explicitly use `COORDINATOR=openai_sol` (or `go_flash`/`go_glm53`); the OpenAI
native resume/memory/disposal path passed a bounded live canary on OpenCode 1.19.6.
This does not enable OpenAI code routing or reserve. No global route was changed.

## Setup in the target control worktree

```sh
make wfcoc-jev-test
make wfcoc-jev-config T=S9-01 MODE=off
make wfcoc-jev-status T=S9-01
```

Config is local to that worktree; existing lanes are not converted. A newly
commissioned lane inherits only from its exact authorized parent spawn run and
independently checked immutable task plan. Model assessments/briefs are copied by
identity, preserving cache reuse; `phase` must be explicitly present for takeover.
An explicit shadow pilot uses `MODE=shadow`. The adapter reads `TYPESAFE_API_KEY`
from its environment; never put it in a brief/artifact. Claude worker launches
remove it. The runner passes `TYPESAFE_API_KEY_FILE` (default
`~/.config/spamkt/jev.env`, mode 0600) to the controller command only and refuses
to start active Jev without a usable key; the same per-call file is passed by
`dispatch.sh`/`phase-wfcoc.sh` to `jev-cli.py resolve` only (never exported to
model subprocesses), so task model assessment works in the wfcoc leaders. A
repo-local `.env.jev` (git-ignored by `.env.*`; mode 0600, same `export
TYPESAFE_API_KEY="..."` line) takes precedence over the home file and is shared
by the main checkout and its worktrees. The
reason of an `unavailable` answer is kept in `jev/requests/`. Config/status
commands do not call the API.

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

## Supervised runtime and runner callbacks

Use an isolated `spamkt-cook2-<target>` git worktree. Register an approved manifest
conforming to `manifest.py`; authorization binds its exact hash, not publication rights.

```sh
python3 scripts/wfcoc/jev-cli.py register --root . --state-dir .cook2/S9-01/jev --manifest approved-manifest.json
python3 scripts/wfcoc/jev-cli.py authorize --root . --state-dir .cook2/S9-01/jev --plan-hash <manifest_hash>
make wfcoc-jev-config T=S9-01 MODE=active SCOPES=model,code_model,phase
python3 scripts/wfcoc/jev-cli.py tick --root . --state-dir .cook2/S9-01/jev --wait 30
python3 scripts/wfcoc/jev-cli.py stop --root . --state-dir .cook2/S9-01/jev
python3 scripts/wfcoc/jev-cli.py resume --root . --state-dir .cook2/S9-01/jev
```

The fixed executor runs `phase-wfcoc.sh` and pins immutable <=9 KiB context from
the actual checked-out branch. It checks helper exit/verification and changed
footprint. It invokes no commands/environment supplied by a model/manifest.
Typed results bind job/run identity. Crashed ambiguous runs need reconciliation,
not automatic resubmission. A failed native wake is also never automatically rerun.

`cook2-runner.sh` probes before legacy session creation/cleanup and after an idle
bootstrap turn. Only a registered exact target with `flow=wfcoc`, active mode and
its explicit scope can transfer ownership. A normal phase return drives Runtime
without a task wake, handoff rotation or legacy `stopped` lane cleanup. The task
runner still owns its slot/claim while the supervised job/coordinator sleeps.
Reap protects controller-wait/paused/ambiguous state. Ordinary/off/shadow wfcoc
keeps the old session rules. Rollback reconciles running effects, cancels unstarted
intents and returns to legacy only after draining; explicit stop remains paused
until `resume`. Ambiguous effects are retained for reconciliation, never relaunched.

The initial sprint leader commissions a sprint manifest first. With
`SCOPES=model,code_model,planning_return,leader,phase`, fixed brainstorm/plan/check
jobs run through dispatch, store complete immutable plans/prompts and required
independent content checks. The aggregate planning barrier returns to that existing
leader for the existing hash-bound execution authorization. Only then can Jev
choose spawn jobs; the real `cook2-lanes.sh` keeps claims, global slots, holds and
PREP rules. A completed lane reports an exact parent-spawn-bound task-gate SHA/log
hash, idempotently. Per-line leader events preserve a mixed FIX while consuming a
normal SLOT; new/uncommissioned semantics return to the existing leader session.

`case --case-id ID --directive retry|resume|defer|escalate --revision N`
accepts bounded CAS directives; defer additionally needs `--trigger-file FILE`.
An accepted post-publish finding on an authorized **trial** PR can use
`case --case-id ID --directive fix --revision N --trigger-file FILE`. The file is
`{"reviewed_sha":"<full SHA>","findings":[{"path":"<approved file>","finding":"<accepted defect>","verification":"<file:line, root cause and expected regression>"}]}`.
The coordinator must inspect the actual code before accepting a finding. Unknown
scope or business decisions must escalate. Native directives carry the same object
in `trigger`, with `candidate: null`. Review prose never directly launches a writer.
Acceptance requires the current registered owner-private trial grant, its settled
publication intent, one exact open PR, an unchanged trial base and a clean local
checkout matching the remote PR SHA. The decision and prior jobs/receipts are
archived atomically. At most two fixes per task are permitted; existing per-job
attempt counters carry over. All phase jobs and the task gate are invalidated.
The writer receives only verified accepted findings alongside the approved prompt,
with the normal context byte limit and existing model routing. Authority and exact
head are checked again before writer launch and after checkout. Publication requires
new code descending from the previous PR head, commits only approved paths and
pushes normally to that same branch/PR, with no PR creation or forced update.
An append-only publication intent and prepared exact commit precede the push.
A lost response is adopted only at that exact prepared/pushed head; an unresolved
intent is never repeated. Spec, review, risk, security, finish and the trial task
gate must run again on their respective new exact heads. Plain `retry` still cannot
rerun a findings review on unchanged code. Ambiguous authorization/ancestry/effects
require reconciliation or escalation.
`patch --candidate FILE --revision N` runs an independent semantic content check
and atomically publishes a content-addressed revision; it no longer accepts a
graph-only `--manifest`. Candidate keys: `schema_version`, `target`,
`base_plan_revision`, `base_head_sha`, `reason`, `manifest`, `contents`. Contents
contain the full `plan.md` and complete replacement `prompt-<phase>.md` text;
changed manifest prompt paths name those content keys with exact SHA-256 hashes.
The whole candidate is <=64 KiB; operative prompts reserve room for runtime facts.
One atomic `state.json` replace selects graph, prompt refs, human-readable plan and
context revision together. Consumers follow `active_plan.plan` rather than a stale
legacy projection. Interrupted staging remains unreachable and is safely reusable.
Completed/merged phases stay immutable. A current unmerged phase may be repaired
with its prior attempts/receipts archived; old review/spec proof is invalidated.
Risk/attempt floors follow overlapping footprints even across phase renames, and
the two-revision task repair budget is not reset. Other cases remain pending.
These commands use the same `--root`/`--state-dir` arguments.

`wake --root . --state-dir .cook2/S9-01/jev --wait 30` explicitly wakes a delivered
task case with read-only native tools, a <=9 KiB packet and cumulative retained
session accounting. It uses `oc_start` with only an explicit `--session SID`;
registered IDs in the actual worktree are protected from sweep. Runner-owned mode
applies only exact case/revision-bound typed directives. `patch` additionally needs
the independent candidate/head-bound content check; no free-form model output
becomes shell commands. Resolved episodes park from Controller, including direct
API callers and crash reconciliation. Bootstrap SIDs are adopted where compatible;
missing/incompatible/over-budget sessions reseed only on a genuine wake. Unique
native steps accumulate across turns, including partial failed output. Completion
records a durable scoped native-delete intent; a failed deletion stays pending.

Native canaries (explicit paid runs, synthetic cases, no writer or publication):

```sh
python3 scripts/wfcoc/jev-native-canary.py --root "$PWD" --live
python3 scripts/wfcoc/jev-native-canary.py --root "$PWD" --live --case-proof-in <native-canary-worktree>
```

The first proves explicit SID resume, native memory with an omitted nonce and
disposal. The second uses production `wake`/typed application/park for two injected
failure cases on the same SID; worker outcomes are synthetic and never run code.

Live canary (not part of CI; finite 300-second job budget, retains its evidence):

```sh
python3 scripts/wfcoc/jev-demo.py --live --root "$PWD"
python3 scripts/wfcoc/jev-demo.py --live --root "$PWD" --wake-case <canary-worktree> --native-canary
```

The second command labels its semantic gaps **synthetic**, while native turns are
real. Successful CLI process creation is not proof of inference or accepted work.
See `reports/Jev runtime E2E attempt.md` for failed attempts and the later successful
writer/one-PR/closed-unmerged smoke test (#1857).

Explicit publication smoke harness (requires separate owner permission for one PR
then close, and an existing isolated demo stopped at ship):

```sh
TYPESAFE_API_KEY_FILE="$HOME/.config/spamkt/jev.env" python3 scripts/wfcoc/jev-demo-publish.py \
  --root "$PWD" --demo-root <existing-demo-worktree> --one-demo-pr-close
```

This is a bounded documentation-only harness, not `ship.sh` or a merge-gate bypass.
It passes an external private grant through trusted Runtime/worker arguments, binds
manifest/branch/base/content hashes, stages only one approved tiny demo note, consumes
the grant before side effects, creates at most one PR and closes it in `finally`.
Ambiguous publication needs reconciliation, never automatic create retry. It does not
publish tooling overlays. Spec/review use exact-head typed model results via dispatcher;
an extra pinned Opus security review runs even for this R0 smoke test. A rejected spec
can be retried read-only on the same closed/unmerged PR using `--review-closed-pr`.

## Sprint task amendment and the RED checkpoint (issue #1931)

Two capabilities for a task that must change *before* it spawns. Both are opt-in and byte-identical off: a sprint without
an amendment and a phase without `red` keep exactly the previous graph, receipts and budgets (off/shadow unchanged).

**Pre-spawn amendment** (`jev-commission.py amend`, `jev/amend.py`). The leader hands the complete new brief plus the
identities it replaces (`--expect-revision`, `--expect-manifest-hash`, `--expect-plan-revision`, `--expect-brief-sha`),
a reason and the owner decision. One state transaction: the brief is stored content-addressed (never overwritten), the sprint
manifest is bound to it (`plan_revision` + 1), that task's brainstorm, plan and independent plan check are reset to pending
and every other job, receipt and the partial-commission `hold-sprint-gate` stay byte-identical. The invalidated records,
previous authorization and owner decision are appended to the immutable `amendments` history (hash-chained by `previous`).
Authorization is cleared: the leader must authorize the hash of the re-checked plans. Refused when the revision/hash/brief
is stale, any job is active, the task has a spawn, or the task already used `MAX_AMENDMENTS` (2). No counter is reset:
`attempts`, `quota_attempts` and `repair_count` are kept; `attempt_base` only opens one bounded window (budget =
`attempts - attempt_base`) so a revision whose jobs were exhausted can run at all.

**RED checkpoint** (`jev/red.py`). A commissioned task may opt in (`commission --red-tasks T`, or `amend --red-checkpoint`);
its plan then declares `red: {tests: [...], expect: [...]}` on phases that add behavior. The graph becomes
`red_write -> red_check -> write -> ship ...`:

1. `red_write`: the writer is told to write ONLY the declared tests (test paths only, no Docker/make). The receipt binds
   head, tree snapshot and the test file hashes; non-test changes are refused.
2. `red_check`: executed by the controller, never by a model: the fixed command `make test-red P=<tests>
   RED_REPORT=.test-tmp/red/<run>.json` in the lane's own Compose project (never `spamkt`). Only a failing *assertion* of
   the declared tests is a RED; infra, missing report, collection/import/syntax errors, skipped tests, a green run, foreign
   files and a missing `expect` name are refused. The receipt binds job/run/phase, the test-only head+snapshot, the report
   and log hashes and the Compose project; a replayed log or report is refused.
3. `write` (implementation) opens only after a valid RED, must attest the RED tests byte-identical and cannot edit them.
4. Existing review, merge and task/sprint gates then run the same tests green. A post-publication review repair keeps the
   RED proof (`review_update.repair_jobs`).

`scripts/wfcoc/jev-red-canary.py` proves the path on real Docker in a throwaway worktree and an isolated
`spa-canary-*` Compose project (it refuses `spamkt`); it never touches a live target.

## Remaining milestones

General production ship/finish authorization beyond the bounded one-PR demo;
OpenAI writer qualification and xingchi exhaustion gating; a complete measured
E0/E1 mini-sprint with actual post-merge task/sprint gates. Source callback,
inheritance, revision and completion tests use real store/git/process/helper seams
with explicit external worker/model/gate fixtures; they are not live merge proof.
Task/sprint gate helpers have a fixed executor mapping and verify their actual
green summary plus SHA/log hash, but were not run live in this attempt.

Status distinguishes implemented capabilities, target-enabled callbacks and
`live_merge_e2e_qualified: false`. `ship` without a separate
trusted external demo grant and all `finish` jobs remain explicit blocked boundaries;
this increment cannot merge or complete a full task.
