# Jev integration with wfcoc

Status: implementation proposal, not an enabled workflow or a change to current model policy.

**Final baseline:** [jev-wfcoc-final-plan.md](jev-wfcoc-final-plan.md), consolidated against checkout `3006c985`. Use its lifecycle, scope and milestone order for implementation; this document remains the supporting source analysis and detailed JEV backlog.

The final design combines **Jev workflow orchestration and Jev task-model assessment**. Jev selects the next permitted task/job/phase/repair/wait/escalation and, when needed, its task-stage model. The controller maintains state and executes validated decisions; Jev is not merely a model picker or a callback filter.

Context/lifecycle completion: [jev-context-and-plan-repair.md](jev-context-and-plan-repair.md). In Jev controller-owned mode, routine phases update durable state and use fresh compiled worker contexts without rotating the task coordinator. Semantic gaps cause a targeted retained-session wake and validated bounded plan patch.

Research date: 2026-12-12. Reference commit: `ae5eff71999258b3282a1bfab08e26b8afa40eb2` (`origin/dev` after `git fetch origin dev`). This plan supersedes the workflow-stable-specific design in `reports/Jev two-tier orchestration.md`. Vietnamese executive report: [Jev wfcoc implementation report](../../../reports/Jev%20wfcoc%20implementation%20report.md).

Lifecycle correction from the owner: **start the sprint leader first; it commissions task brainstorm/planning agents; only after the planning batch is complete does it launch task sessions, which then launch phases**. This document follows that order. Concrete optimization experiments are specified in [jev-wfcoc-token-experiment.md](jev-wfcoc-token-experiment.md).

Latest clarification: Jev **assesses each task and selects its appropriate model profiles**, including a primary code model inherited by its phases/ordinary repairs. Reassess when material scope or capability evidence changes, not automatically on every writer call. Use the owner-approved seven-model catalog and six-route writer allowlist in [jev-model-catalog.md](jev-model-catalog.md). OpenAI SOL is an ordinary candidate; xingchi SOL is code-only emergency reserve; Haiku is never a writer.

## 1. Goals and decision

Integrate Jev in three places:

1. **Task → leader:** consume task-result events before starting a leader model turn.
2. **Phase → task:** consume implementer/review/gate results before starting a task-orchestrator turn.
3. **Task assessment and planning assistance:** Jev assesses each leader-commissioned task, chooses brainstorm/planning and primary code profiles as evidence becomes available, and optionally handles planning-agent returns before resuming the leader. Phases inherit the task code choice unless a real reassessment trigger occurs.

Use **one controller implementation, four decision contracts, and the existing wfcoc router/executors**. The contracts are model profile, planning-agent return, task return and phase return. Jev selects typed next-action/target/profile IDs; deterministic code authorizes them, manages state and executes ordinary decisions without another LLM approval. The leader starts the sprint and authorizes the first task batch after validated plans are ready. The DeepSeek coordinator handles generative work and genuine exceptions. Jev does not author plans, review code, declare tests green, bypass gates or directly execute commands.

The baseline is **current wfcoc**, not historical full-Claude orchestration. Preserve the application's invariants in CLAUDE.md and the current review, gate, model escalation, worktree and resource policies.

## 2. Verified current implementation

All source references below are relative to the reference commit.

| Concern | Existing evidence | Consequence for this plan |
|---|---|---|
| Cheap coordinator | `scripts/cook2-runner.sh:181–197,327–337`; `scripts/workflow-stable/oc-backend.sh:53–87` | Leader/task coordination already runs on OpenCode/DeepSeek Flash. Avoided coordinator tokens are not avoided Sonnet tokens. |
| Split brainstorm/planning | `scripts/wfcoc/policy.json:18–27`; `scripts/wfcoc/orchestrator-addendum.md:9–16` | Roles already differ: high brainstorm uses Opus; planning uses Sonnet even for high complexity. Do not rebuild the old combined plan role. |
| Model authority | `scripts/wfcoc/router.py:108–190`; `scripts/wfcoc/dispatch.sh:52–54` | Extend this router; do not create a second competing model resolver. Resolve one adaptive decision once for both primary and fallback order. |
| Code policy | `scripts/wfcoc/policy.json:7–8,28–33`; `scripts/wfcoc/router.py:147–159` | Baseline is deterministic. Extend eligible code profiles per the new catalog, retaining R3 semantics and compulsory fix-round escalation. |
| Reviewer policy | `scripts/wfcoc/policy.json:34–44`; `scripts/wfcoc/dispatch.sh:172–181` | R3/pinned reviews remain Opus, isolated in fresh contexts/worktrees, with no automatic downgrade. |
| Quota fallback | `scripts/wfcoc/dispatch.sh:184–218`; `scripts/wfcoc/phase-wfcoc.sh:121–148` | Provider quota fallback is separate from Jev decisions and quality escalation. Do not turn every error into another model call. |
| Leader event boundary | `scripts/cook2-runner.sh:967–982`; `scripts/workflow-stable/leader-tick.sh:8–27` | Insert event handling after existing mechanical recovery and before `wake_leader`. |
| Batch acknowledgement | `scripts/workflow-stable/leader-tick.sh:37–40,161–169` | Existing `--ack` acknowledges a whole digest. Partial controller handling needs per-event acknowledgements and an explicit bridge to the old leader. |
| Long-running helpers | `scripts/wfcoc/orchestrator-addendum.md:38–43`; `scripts/workflow-stable/opencode-orchestrator.md:8–15` | Current sessions must wait for helpers before handoff. A new controller-owned job lifecycle is necessary; simply adding a Jev call after a tool result saves no preceding model turn. |
| Termination behavior | `scripts/cook2-runner.sh:1022–1028,1064–1086`; `scripts/workflow-stable/oc-backend.sh:150–153` | A handoff rotates the session; `stopped` closes a lane; closing OpenCode terminates its process group. Introduce a distinct waiting state and job ownership. |
| Helper cleanup | `scripts/cook2-runner.sh:694–715`; `scripts/cook2-lanes.sh:210–255` | Adopted controller jobs must survive model-turn closure without becoming orphan processes or being reaped as dead lanes. |
| Lane inheritance/slots | `scripts/cook2-lanes.sh:37–49,137–175` | Preserve three active lanes, gate-waiting exemptions, atomic claims and wfcoc inheritance. Explicitly propagate Jev settings as well. |
| Phase execution | `scripts/wfcoc/phase-wfcoc.sh:35–40,62–87,105–145` | Keep origin-based branch normalization, current fix counters, exit 75 and continuation on the current tree. |
| Internal auto-fix | `scripts/workflow-stable/phase.sh:217–237`; `docs/plan/workflow/wfcoc.md:80–82` | Internal auto-fix uses the pinned model. Opus escalation happens on a subsequent wrapper invocation with the existing fix counter. Do not count internal retries as new routed invocations. |
| Artifact transport | `scripts/wfcoc/dispatch.sh:137–165` | OpenCode cannot write `.cook2` directly; deliverables travel through `.wfcoc/out-*`. Do not allow model-generated control files to overwrite controller state. |
| Receipt/usage gap | `scripts/wfcoc/dispatch.sh:109–134,184–201`; `scripts/workflow-stable/opencode.sh:218–244` | Dispatch logs are overwritten per invocation and OpenCode prints aggregated tokens. Add immutable per-attempt receipts and preserve usage components before claiming savings. |
| Actual coordinator routing | `scripts/workflow-stable/oc-backend.sh:56–65`; `docs/plan/workflow/wfcoc.md:82` | The coordinator does not use `router.py`'s `orchestrate` fallback. Its real model/provider must be recorded, not inferred from the policy table. |

The policy currently recognizes providers `claude` and `opencode-go` only (`policy.json:3–6`). Registering OpenAI SOL and the distinct xingchi reserve is implementation work, not a claim of current wfcoc support. Verify authentication/provenance as well as model names.

## 3. Target architecture

```text
Owner request / existing sprint task table
                |
       START SPRINT LEADER (required initial model turn)
                |
       leader commissions per-task briefs and planning jobs
                |
       Jev MODEL_PROFILE -> router validates -> dispatch.sh brainstorm
                |
       PLANNING_RETURN -> validate artifact -> next prepared planning job
                |
       Jev MODEL_PROFILE -> router validates -> dispatch.sh plan
                |
       all scoped task plans/prompts validated; planning batch complete
                |
       LEADER receives aggregate, authorizes first task-session batch
                |
       Jev TASK ASSESSMENT -> choose/finalize task primary code profile
                |
       task sessions consume existing plans and inherit code profile
                |
       router validates inherited profile -> phase writer / repair job
                |
       typed phase / review / gate completion
                |
       Jev PHASE_ACTION -> authorized pipeline step
                |                     |
                |                 WAKE_TASK -> DeepSeek coordinator turn
                |
       verified task completion / task exception
                |
       Jev TASK_ACTION -> authorized queue action
                                      |
                                  WAKE_LEADER -> DeepSeek coordinator turn
```

The planning phase is not moved inside task sessions. The bootstrap leader turn is part of the baseline and the optimized workflow; it is not a claimed saving. Keep a planning barrier: task sessions cannot start before the commissioned planning batch is validated and the leader has authorized execution. This is an explicit controller contract to implement/test, not a claim that the current runner already enforces an all-task barrier in code. Unresolved business questions retain their existing blocker semantics.

Model-routing experiments can run before any callback controller exists: the leader invokes the same dispatch helper, which internally selects a permitted profile. The leader still receives its normal tool result in that experiment, so no avoided coordinator turn is claimed. Avoiding planning-agent callback turns is a later, separately measured change requiring independently owned jobs.

One target runner owns its state and lock. Child helpers are supervised jobs, not a new independent leader. Model sessions may finish while the controller remains alive. Use local durable files under `.cook2`, with a common-repo event/claim index where necessary; no application DB, migrations, Redis service or UI is required for the pilot.

Deterministic facts run first: dependency completion, PREP/OPEN restrictions, slot limits, prompt existence, live locks, gate results, reviewed SHA and retry counters. Only call Jev when more than one permitted action needs semantic selection. Single-choice transitions should be executed directly and counted as rule-only savings.

### Four decisions within the three capability groups

| Scope | Input | Permitted outcomes in the initial policy | Escalation |
|---|---|---|---|
| Task → leader | Task event; verified result; queue; claims; footprints; waits; open questions | `ADVANCE_QUEUE`, `DEFER`, `REOPEN_EXISTING_TASK`, `JOIN_EXISTING_FIX`, `WAKE_LEADER` | New task specifications, ambiguous ownership or unresolved sprint-level decisions go to the coordinator. |
| Phase → task | Run receipt; actual worktree/SHA; manifest; review/verify/gate artifacts; remaining budget | `CONTINUE_PIPELINE`, `RETURN_VERIFIED_FINDINGS`, `DEFER`, `START_NEXT_PHASE`, `RUN_TASK_GATE`, `WAKE_TASK` | Plan changes, unverifiable findings, missing semantic evidence or exhausted budgets go to the task coordinator. |
| Task assessment/model profile | Task brief and approved plan; novelty/known patterns; scope/dependencies; clarity and reasoning needs; approved risk; verified failure evidence; eligible profile IDs | Typed assessment signals and a supplied model profile ID or `ABSTAIN` | Missing facts use discovery or the deterministic fallback. Router validates constraints but does not pre-empt Jev's semantic model judgment. Phases inherit the chosen task writer profile. |
| Planning agent → leader | Commissioned job; validated brainstorm/plan artifact; pending planning queue; batch status | `CONTINUE_PREPARED_PLANNING`, `DEFER`, `REPORT_PLANS_READY`, `WAKE_LEADER` | Missing briefs, conflicting plans or unresolved design require the leader. `REPORT_PLANS_READY` produces one aggregate for the leader; it does not bypass the execution authorization barrier. |

These are controller action names, not arbitrary strings interpreted as shell commands. `ADVANCE_QUEUE` does not itself prove a task is done, and `CONTINUE_PIPELINE` does not itself prove a review is clean.

## 4. Adaptive model selection inside the deterministic router

### Responsibilities

1. Policy/config defines eligible profiles, their backend/provider/model, roles, exclusions and fallback chains.
2. The controller builds the candidate set from hard eligibility/compulsory constraints and a trusted policy revision, providing task evidence without deciding semantic suitability in advance.
3. Jev assesses the task and chooses a supplied profile ID. It cannot emit model names, credentials, risk overrides or a new fallback chain. Store its typed assessment and selected task defaults for reuse across phases.
4. `router.py` validates role eligibility, inputs, hashes and compulsory policy constraints. Jev supplies the semantic task-to-model choice; the router does not replace it with a precomputed difficulty-table decision.
5. `dispatch.sh` or `phase-wfcoc.sh` executes the resolved descriptor and handles quota fallback exactly once for each attempt. The xingchi reserve has a stricter confirmed-exhaustion gate than ordinary provider fallback.

Do **not** implement adaptive routing by exporting `WFC_PROVIDER`/`WFC_MODEL`: those are owner overrides and erase fallback order. Existing override behavior remains owner-only; when explicitly pinned, bypass adaptive routing and log the reason.

The existing dispatch calls `resolve` and `order` separately. The adaptive implementation must use a single recorded resolution or the same validated decision ID for both; neither command should make a fresh Jev request.

### Candidate catalog and qualification

The authoritative target list is [jev-model-catalog.md](jev-model-catalog.md): Flash/GLM via OpenCode Go; SOL via OpenAI; reserve SOL via xingchiapi; Haiku/Sonnet/Opus 5.5 via Claude. Version/source mappings must be recorded, not guessed from aliases. Code permits all of those routes except Haiku; xingchi has the additional last-resort condition.

| Proposed profile family | Role/use | Initial state |
|---|---|---|
| `baseline` | Current wfcoc route and fallback for each role | Always available; default when Jev is off or unavailable. |
| `brainstorm_economy_flash` | Routine narrow brainstorm through OpenCode Go/DeepSeek Flash | Shadow/benchmark before activation. |
| `brainstorm_economy_sol` | Routine narrow brainstorm through OpenAI SOL | Disabled until provider/model availability, billing and artifacts are verified; never the xingchi reserve. |
| `plan_economy_flash` / `plan_economy_sol` | Translate a settled approach into a small, explicit phase plan | Evaluate separately from brainstorm; a good brainstorm score does not qualify planning. |
| `brainstorm_standard` | Existing Sonnet route, GLM quota fallback | Available within current policy. |
| `brainstorm_deep` | Existing high-complexity Opus route, current GLM quota fallback | Preserve as the default for high brainstorm until an explicit adaptive exception is qualified. |
| `plan_standard` | Existing Sonnet planning, GLM quota fallback at every complexity | Initial planning default. Do not introduce automatic Opus planning just because the old workflow did so. |
| `brainstorm/plan_qualified_haiku` | Mechanical/narrow non-code work under an explicit qualified policy | Not an unrestricted planning or code route. |
| `code_{flash,glm,openai_sol,sonnet,opus}` | Primary writer candidates for qualified phase/repair classes | Enable per class after writer benchmarks; code floors remain binding. |
| `code_xingchi_sol_reserve` | Last-resort code source | Excluded unless the dedicated reserve gate is satisfied. |

GLM is a provider/quota fallback in the baseline but is now approved as an adaptive primary candidate, including code. Qualification still determines which work classes it may handle. SOL cannot be classified as cheaper without the actual provider/subscription cost and completed-task measurements.

High-complexity tasks may be expensive because of breadth rather than novel design. A future explicit exception may permit an economy brainstorm for a known-pattern, well-specified task, but must retain the original complexity/risk and independently satisfy the eligibility rules. Never relabel a task to evade the existing policy. Novel tenant isolation, identity merging, crypto/locking or message durability design initially stays on its existing deep route.

Extend ordinary code routes under the new approved allowlist, but preserve compulsory Opus-after-fix-round behavior, R3/pinned reviewers and `never_downgrade` unless an explicit policy revision changes them. The xingchi reserve is not a bypass. Failure to acquire an eligible compulsory model retains the existing owner-needed behavior. The permitted GLM fallback for high brainstorm is distinct from the forbidden fallback for R3/pinned review.

### Stage timing and quality escalation

The leader commissions brainstorm before task sessions exist; the internal dispatch/router boundary selects its model. Re-evaluate planning after the brainstorm artifact is available. Current dispatch runs fresh nonpersistent processes even when the model matches; reuse artifacts and compact evidence rather than promising session reuse that wfcoc does not implement. A task session consumes these prepared artifacts instead of automatically commissioning the same brainstorm/planning again.

Finalize the task's primary code profile from Jev's assessment of the approved plan, independently from the brainstorm model. Phases/ordinary repairs inherit it. Check eligibility each time, but call Jev again only when work materially differs or verified capability failures require a new assessment. Internal auto-fix loops remain pinned until a tested writer-validation seam is added. Code switching preserves the worktree/counters and uses only backend-compatible session continuation; see the catalog.

Separate three kinds of escalation:

- **Quota:** dispatcher follows the configured provider fallback chain; no new Jev deliberation per retry.
- **Insufficient model capability:** run the narrowly identified unresolved part on a permitted stronger profile, with explicit budget and receipt.
- **Missing specification/owner decision:** mark the blocker; a stronger model does not answer an open business question.

Measure total work, not just the number of Opus calls. Do not add an unconditional Sonnet verification turn after every SOL result unless the existing semantic check requires it; retain required content checks, and account for their cost.

## 5. Durable event, job and decision contracts

### Event envelope

Use a versioned schema containing `schema_version`, `repo_id`, `target`, `task_id`, optional `phase_id`, `stage`, `event_id`, `run_id`, `attempt_id`, `generation`, `state_revision`, `head_sha`, `manifest_hash`, `policy_hash`, `artifact_refs`, `exit_code`, `failure_class`, and `usage_ref`. Controller code assigns identity/provenance; model prose is not authoritative metadata.

Typed failure classes distinguish success, verification failure, quota, transient infrastructure failure, exhausted fix budget, missing artifact, policy refusal and exit-75-already-running. Preserve current CLI exit codes while disambiguating their meaning in the receipt: for example, phase exit 3 can mean exhausted fix rounds (`phase.sh:75–83`), whereas dispatch exit 3 means compulsory-model quota. Do not interpret every 3 as provider quota.

### Control manifest

Generate a controller-owned manifest alongside validated planning artifacts. Include ordered phases/dependencies, branch/base, prompt hashes, expected outputs, mandatory review/spec/risk roles, acceptance checks, affected-file footprint, gate level and policy references. Model-produced Markdown is input to validation, not a file allowed to overwrite this manifest or `state.json`.

Unknown footprints/open questions cause coordinator escalation, not optimistic parallel dispatch. PREP lanes may plan without satisfied coding dependencies, but may not run code or merge before OPEN.

### Persistence and execution semantics

- Persist events atomically before processing; use one lock/owner per target and repo-scoped action reservations.
- Persist a validated decision and planned side effect before executing it; acknowledge only after observing the resulting state.
- Use at-least-once events with idempotent/reconciled effects, not an unsupported exactly-once claim.
- A replayed/stale run, SHA, revision or policy cannot advance the current task.
- After a crash following spawn/PR/merge, query existing claims/git/PR state before repeating the operation.
- An event-level acknowledgement must not acknowledge an unrelated `FIX`, `LOCK` or owner-needed event in the same old batch.
- A `DEFER` result must contain a durable re-evaluation trigger: dependency/lock/provider state change or bounded retry time.
- Cache equivalent Jev decisions by stable semantic inputs, scope and policy/model version. Revalidate availability and hard conditions before applying a cached result.
- Unknown or invalid Jev results use the existing coordinator/deterministic route. Avoid escalation loops; only one escalation for the same unresolved event revision.

### Job ownership and waiting state

Add a dedicated controller-wait state, separate from `COOK_RESULT: stopped`, `needs_owner`, gate waiting and budget handoff. The controller owns process/job handles independently of the model session's process group. Closing or rotating a model turn must not kill an active controller job or trigger cleanup of its one-off containers.

Integrate with `helper_running`, idle detection, `cleanup_leftovers`, `oc_close`, lane reap, stop/resume and gate-waiting slot exemptions. Parent/child propagation must explicitly carry mode, scopes, policy revision and model-route decisions, without credentials. Never migrate a busy legacy model-owned helper into the new ownership model midway through execution.

Retain/resume only the task's explicit compatible native session ID, protect it from `oc_sweep`, and track its cumulative calls across process turns. `oc_start` now accepts an explicit SID (`--session`) and the task coordinator registry is wired into the real seam; the sprint leader has its own retained SID registry. Do not advertise native reuse of a task coordinator until backend seam tests and a bounded live capability canary pass. Legacy non-Jev per-phase handoff remains unchanged.

## 6. Pipeline execution and evidence

The clean path can proceed without a coordinator model turn only when every required operation has an executor and validated output:

```text
implementer receipt -> actual diff/log/spec checks -> light verify
 -> ship/PR -> independent review + required risk/pinned reviews
 -> exact-SHA merge gate -> confirmed merge
 -> next prepared phase, or task gate after the last phase
 -> verified task completion -> task-level event
```

Reuse `phase-wfcoc.sh`, `verify.sh`, `ship.sh`, `finish.sh`, task gate and sprint gate. The actual order may retain the existing helper's internal light verify; do not add duplicate checks just to match a diagram. Scope must distinguish an implementer exit from a complete reviewed/merged phase.

Current coordinators perform semantic diff/spec/risk checks and validate review findings. A controller may not silently omit those checks. Initially, unsupported checks escalate to the existing task coordinator. Autonomous review/merge requires explicit fresh-context checking jobs with real code/SHA evidence and the existing model floors; budget these calls separately. Structured “clean” is not sufficient if the required checks were not actually run.

Repair automation is later than the clean path. Only verified findings, with source locations and a valid remaining fix budget, go to a prepared repair template. Unverified/disputed findings, changes in scope/spec or exhausted rounds wake the task coordinator or owner as existing policy requires. Jev cannot extend fix limits or re-open a blocked task as an unrelated fresh run.

## 7. Implementation backlog

Task IDs below are proposal identifiers, not entries already scheduled in a product sprint. Split each item into small PRs under existing file/line limits; policy/hook/gate edits use a separate workflow change PR outside a running cook session. Keep new code under `scripts/wfcoc/jev/` unless an existing integration point must change.

Every integration PR ships its own default-off mode/scope checks and compatible state handling; JEV-10 consolidates rollout/rollback validation rather than introducing the first safety switch after active behavior exists. Runtime policy is pinned to the trusted workflow revision, not accepted from a model-written artifact on the task branch.

| ID / dependency | Deliverable and intended files | Acceptance evidence |
|---|---|---|
| **JEV-01A — baseline receipts** | New receipt normalizer + tests; optional receipts from `scripts/wfcoc/dispatch.sh`. Capture actual role/provider/model, invocation/attempt, artifacts, duration, quota fallback and Claude usage. | Fail-first tests for two successive invocations, mixed log/JSON, partial failures and unique receipts; default CLI output and all existing 40 wfcoc checks still pass. |
| **JEV-01B — OpenCode accounting**, after 01A | Optional structured summary from `scripts/workflow-stable/opencode.sh` and coordinator event accounting in `oc-backend.sh`; integrate wrapper receipts. | Real recorded-format fixtures for OpenCode versions; distinguish input/output/reasoning/cache where supplied, deduplicate step IDs, never invent missing fields/cost as zero; retain text protocol and provider fallback totals. |
| **JEV-02 — contracts/store/manifest**, after 01A | New schema/validation/state-store modules and tests under `scripts/wfcoc/jev/`; manifest creation from existing artifacts and task facts. | Fail-first tests for stale SHA/revision, duplicate delivery, partial batch acknowledgement, symlink/invalid artifacts, mixed PREP/OPEN, crash/restart and concurrent store access using real temp files/processes. |
| **JEV-02B — phase context**, after 02 | Named predecessor input/output contracts, immutable ≤9 KB phase-payload renderer, preflight and trusted phase-helper prompt artifact input. | Real artifact/tree fixtures: no fabricated semantic inputs, bounded payload preserving instructions, explicit failure/wake case when unrecoverable; no task-model call to render a valid successor phase. |
| **JEV-03 — Jev adapter**, after 02 | API client, four request builders, response validator, decision cache, test HTTP boundary; no CLI/model executor in the client. | Table tests for valid Choice IDs, abstain, malformed payload, timeout, 429, missing configuration and bounded retries. Key never appears in logs/argv; missing API leaves baseline wfcoc usable. |
| **JEV-04 — constrained profiles**, after 02–03 | `policy.json`, `router.py`, `dispatch.sh`, new routing tests. Add optional recorded-decision input and profile eligibility. | Existing deterministic routes unchanged when disabled; single consistent resolve/order; forbidden-role/unknown/stale decisions rejected; owner pins preserved; all `never_downgrade` and code-R3 behavior retained. |
| **JEV-05 — model qualification/shadow**, after 01B,04 | Register optional SOL/provider route, stage-specific benchmark fixtures, shadow report tool and opt-in model scope. | Confirm actual provider/model supports sandbox/artifacts and record billing separately. Compare baseline, rule-only and Jev-selected Flash/SOL/Sonnet on matched narrow tasks. High/sensitive cases stay on baseline without qualified exceptions. |
| **JEV-05B — task assessment/writer routing**, after 04–05 | Typed task assessment and primary code profile; inheritance in `phase-wfcoc.sh`; primary GLM/OpenAI SOL, reassessment triggers and compatible continuation; later optional internal writer-validation hook in `phase.sh`. | Fail-first tests for all six writer routes, Haiku rejection, compulsory floors, one assessment reused across unchanged phases, material-change reassessment and preserved work/counters. Internal-loop claims require seam tests. |
| **JEV-05C — provider reserve and provenance**, after 05B | Separate OpenAI/xingchi authentication paths, trusted availability ledger, reserve eligibility and per-source receipts. | Primary OpenAI never silently bills xingchi; reserve blocked for healthy/unknown/transient-error routes and non-code roles; unlock only on confirmed eligible exhaustion; no forced real quota drain in tests. |
| **JEV-06 — leader event interception**, after 02–03 | Hook before `wake_leader` in `cook2-runner.sh`, structured events/selective ack in `leader-tick.sh`, mode propagation in `cook2-lanes.sh`. | Fake-Jev → real controller → actual temp claim/event handling: no duplicate spawn, no lost FIX in mixed SLOT/FIX batch, no extra live lane/owner session, existing RED/RERUN/PREP behavior intact. Test lock races with real subprocesses. |
| **JEV-07A — supervised jobs**, after 02 | Controller job start/adopt/reconcile and waiting-state protocol; runner, `oc-backend.sh`, cleanup/reap integration. | Closing/rotating a fake model process does not terminate the separately owned helper; stop terminates only this target; crash recovery adopts/reconciles once; no stuck slot or premature worktree removal. |
| **JEV-07B — phase callback interception**, after 03,07A | Instrument `dispatch.sh`/`phase-wfcoc.sh` receipts into durable phase/review/gate events; task event loop and waiting-state resume. | No coordinator process starts on a supported callback; exit 75 waits; fix-budget vs quota errors stay distinct; stale results do not advance; failures still produce a durable owner/task report. |
| **JEV-07C — planning return and barrier**, after 03,07A | Leader-commissioned planning-job queue, planning-agent return contract, aggregate report and explicit plan-ready/execution-authorized markers. | Leader always starts first; no task session before plan validation and leader authorization; successful prepared planning steps need no intermediate leader turn; a missing/contradictory artifact resumes the leader once. Task sessions reuse the approved plans. |
| **JEV-07D — retained task coordinator**, after 07A | Explicit native session retention/resume, cumulative budget accounting, waiting/cleanup integration and on-demand durable-state recovery. | Exact task SID used; no global last-session resume; no per-phase restart; sweep protects only registered coordinators; lost/over-budget native state recovers on demand without killing jobs. |
| **JEV-08 — clean pipeline**, after 04,06,07B | Prepared prompt/PR/review jobs, manifest-driven transitions and calls to existing finish/task gates. Update addendum/skills for controller-owned jobs. | Fake external CLIs with real local git/worktrees: cannot advance from implementer success without required evidence; correct reviewed SHA and policy; next phase only after confirmed merge; task gate only after final phase; PREP cannot code/merge. Keep uncertain semantic checks on coordinator fallback. |
| **JEV-08B — semantic gap/plan repair**, after 02B,07D,08 | Deduplicated task-decision packet/directive, bounded planner output, restricted candidate artifact transport, validated CAS plan/graph/prompt revision and Jev continuation. | Unknown cause/new phase wakes one case; partial/in-scope verified repair does not; stale proposals rejected, completed history immutable, no skipped coverage/owner question or reset budget, resumed task parks after patch. |
| **JEV-09 — bounded repairs**, after 08 | Findings-validation receipts, repair templates and semantic retry decisions connected to existing counters. | Unverified findings do not trigger edits, exhausted rounds do not reset, repeated failure escalates once, provider fallback preserves tree and branch. Verify actual producer-to-consumer paths, not isolated mock functions only. |
| **JEV-10 — canary/rollback/docs**, after enabled scopes | Per-target feature configuration, status/evaluation output, `commands.md`, wfcoc skill/addendum and optional check targets. | Mode inheritance across spawn/restart, off-mode compatibility, shadow causes no side effects, active canary outcomes match acceptance, rollback drains/adopts jobs without rerunning completed effects. |

Dependencies allow client work and job-lifecycle work after the shared contracts, but do not parallelize conflicting runner/policy PRs. The first active release can include only qualified model routing and leader interception; planning-return autonomy and phase autonomy follow lifecycle/evidence coverage. All three capability groups, four contract types and five feature scopes remain part of the final design.

## 8. Verification and release gates

For pure logic and bugs: write and observe a meaningful failing test before implementation; preserve red/green output in the PR. External Jev/Claude/OpenCode HTTP/CLI boundaries may be faked. Local event stores, filesystem, process ownership and git/worktree transitions must be exercised with their real implementations in isolated fixtures. No tests call Zalo or product services.

Existing command: `make wfcoc-test` (20 Python tests + 11 dispatch + 9 wrapper checks). Existing broader gate: `make hooks-test`. Add a dedicated proposed `make wfcoc-jev-test` for new client/store/route/controller seam tests, and include it in the relevant hook suite. These script test targets follow the repository's documented host-helper exception; application checks continue through Docker/Make targets. Include `bash -n`/Python syntax checks where the target does not already execute the changed file.

Promotion gates are distinct:

1. **Contract gate:** no policy-floor, stale-event, duplicate-action, lost-event or process-ownership violation in the automated suite.
2. **Offline replay:** include routine and adversarial cases; compare permitted effects and actual acceptance, not only agreement with a possibly mistaken historical leader.
3. **Shadow:** target at least 30 independent relevant decision episodes across scopes before a narrow active canary; this is an initial operational sample, not proof of a rare-error rate. Coverage matters more than a confidence percentage.
4. **Model qualification:** compare complete-task quality, rework and measured economics. Do not activate a profile merely because Jev assigns high probability to it.
5. **Real canary:** a new small non-sensitive task with explicit scope and isolated worktree/Compose project. Real model calls and any PR/merge effects are an implementation-stage run, not part of this research session.

## 9. Configuration, rollout and rollback

Proposed knobs, **not currently implemented commands/options**:

- `WFC_JEV_MODE=off|shadow|active`, default `off`.
- `WFC_JEV_SCOPES=model,code_model,planning_return,leader,phase` with independent activation; `model` covers brainstorm/planning, `code_model` covers writers, and `planning_return` shares the leader-level controller with a distinct contract/metrics.
- Per-target validated settings persisted under `.cook2/<target>/jev/`, inherited explicitly by lanes; API key remains outside state/artifacts and is available only to the API adapter, never model prompts.
- Feature/model-policy revisions and qualification state pinned at the start of a job. Revalidation is mandatory after a policy/SHA change.

Start with all scopes shadow. Test brainstorm/planning and code model routing separately with original callback behavior first; then qualify independent-job planning returns and safe task-to-leader events, the clean phase path, and finally verified repairs. A single eligible profile or one legal action skips the Jev call. See the experiment plan for matched comparisons that isolate model selection from callback reduction.

Rollback disables new adaptive decisions first, drains or adopts in-flight controller jobs, and returns the next action to ordinary wfcoc with a compact state handoff. Persisted decisions/events remain for reconciliation. Switching `WFC_FLOW=0` or using `make wf` is **not** a Jev rollback: that changes the underlying workflow to full Claude and changes costs/behavior. Old `stopped`/handoff semantics resume only after no unadopted controller job remains.

## 10. Economics and measurement

Keep four measurements separate: coordinator calls/tokens avoided; brainstorm/planning model usage; code/review/gate cost; Jev and fallback/rework overhead. Aggregate cache reads/writes and reasoning according to each backend's actual usage schema. Normalize money with the actual provider/plan; fixed subscription headroom is not a cash refund. Missing billing data is unknown, not zero.

Compare:

- A: unmodified wfcoc on the reference policy;
- B: deterministic controller/rule-only routing;
- C: the same controller with Jev semantic decisions/adaptive profiles.

Report unique events, Jev requests/input usage, cache hits, actual backend/model, fallbacks by reason, escalation, acceptance/rework, wall time and total cost per accepted task. Show B-vs-A controller savings separately from C-vs-B Jev value.

Historical S15 numbers (6.23M dispatch tokens and 200.86M task-orchestrator tokens) explain the old workflow's opportunity; they are **not** measured savings against wfcoc. Current wfcoc has already replaced Sonnet coordination with Flash and high planning with Sonnet. Do not reuse the old percentages or claim an Opus reduction from reviewer usage. Establish a fresh role/stage-specific baseline before forecasting percentages.

## 11. Current verification and open implementation prerequisites

At the reference commit, this research ran `git fetch origin dev`; `git rev-list --left-right --count HEAD...origin/dev` returned `0 0`. `TMPDIR=/tmp/opencode make wfcoc-test` passed 20 router tests, 11 dispatch checks and 9 wrapper checks. No Jev implementation or live model pipeline was run.

There are no blocking questions for this architecture/backlog. Before activating optional profiles, obtain actual SOL provider/model availability and effective pricing, a configured Jev API key, and qualification results. Before phase autonomy, complete process ownership, semantic evidence and per-event acknowledgement work. Unknown business requirements remain blockers under the existing project rules.
