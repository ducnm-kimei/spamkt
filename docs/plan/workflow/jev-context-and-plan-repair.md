# Jev phase context, task wake-up and plan repair

Status: settled implementation contract; scoped runtime/lifecycle/content-repair code now exists in the uncommitted `feat/jev-controller-runtime` working tree, default off. Reference for the historical findings below: `3006c985909f98189d3464620c742f6ea4064727`, 2026-12-12. This completes the context/lifecycle boundary in [final plan v1.2](jev-wfcoc-final-plan.md); use it with the [model catalog](jev-model-catalog.md) and [experiments](jev-wfcoc-token-experiment.md). Current commands/capability boundaries: [runtime README](../../../scripts/wfcoc/jev/README.md). Bounded native OpenAI canaries passed actual SID resume/memory/disposal and two typed-case/park episodes; full live merge/task/sprint qualification remains unrun. The final paragraph records research-time status, not current implementation status.

## 1. Decision

**A normal new phase does not restart or wake its task coordinator.** The controller updates durable task state, validates the approved phase contract, renders a fresh bounded execution context, and executes Jev's permitted next-action choice. Each phase writer still has its own context. The task coordinator is a retained, on-demand decision session for genuine semantic gaps or plan repair.

Updating task files is not an LLM turn and does not make a sleeping model read them. A coordinator receives a compact delta/case packet only when woken. Jev remains both the workflow decision maker and task-model assessor; prompt rendering is deterministic execution of approved content, not Jev writing prose.

## 2. Findings in the current repository

| Evidence | Finding | Required implementation consequence |
|---|---|---|
| `.claude/skills/workflow-stable/ref/6.1-6.2-plan.md:22–28` | Planner already produces small phases and self-contained `prompt-<phase>.md`, capped at 9 KB, with actual files/symbols, tests, dependents and acceptance criteria. | Reuse approved phase instructions; do not ask the task model to compose every new phase prompt. Add structured contracts around these artifacts. |
| `scripts/workflow-stable/phase.sh:43–48,87–108,125–127` | The helper reads one phase prompt and adds an implementer prelude; follow-ups refer to that prompt and the current tree. Claude writers are fresh nonpersistent processes. | Support a pinned rendered context artifact per run without overwriting approved prompts or changing a prompt under a live writer. |
| `scripts/workflow-stable/phase.sh:217–237`; `.claude/skills/workflow-stable/ref/6.3-execute.md:37–38` | Checks and bounded fixes already exist, but a semantic repair brief needs real failure evidence/root-cause work. | A red check is not automatically a new plan. Reuse bounded in-scope repair where justified; do not send speculative “fix the red test” instructions. |
| `.claude/skills/workflow-stable/SKILL.md:84–93` | Task coordinators currently rotate after each phase to avoid context growth. Existing plans/prompts are reused after rotation. | Explicitly replace the per-phase coordinator-rotation rule only in Jev controller-owned mode; retain it in ordinary wfcoc. |
| `scripts/workflow-stable/handoff.sh:12–15`; `scripts/cook2-runner.sh:1022–1028,1067–1072` | Handoff rotates the coordinator, and a stopped lane is closed. | Neither marker represents a sleeping retained task coordinator. Add a distinct controller-wait state and ownership protocol. |
| `scripts/workflow-stable/oc-backend.sh:10–25,53–87,161–170` | Each current coordinator turn is a fresh `opencode run`; completed native sessions are normally deleted. | Native session retention/resume requires explicit implementation, not just suppressing `handoff.sh`. Protect retained coordinator IDs from sweep. |
| Local `opencode --version` and `opencode run --help` | Installed OpenCode is **1.19.6**, and supports `--session <id>`; `--continue` selects the last session. | Resume the explicitly stored task session ID; never use global `--continue`/`--last`. Help proves the interface exists, not that the new workflow resume path is already tested. |
| `scripts/workflow-stable/sprint-report.py:7–13,23–38,151–195` | There is already a cheap, source-backed summary of state/next steps. | Reuse its reporting ideas, but keep machine execution based on validated state, not reparsed free-form summary text. |
| `.claude/skills/workflow-stable/ref/6.5-6.6-review-merge.md:11–18,31–36` | Spec conformance, verified findings, task-gate ownership and stacked-PR rules matter beyond an exit code. | Missing semantic checks require an explicit checking job or a task wake. Keep merge and gate contracts intact. |

Read-only historical example: local `.cook2/lanes/S15-06-state/plan.md:53–65` defines phases a–e; `progress.log:21–24` records a red task gate and an additional phase f; `prompt-S15-06f.md:1–25` is a newly authored repair specification. Legacy `state.json` has f in `phase_done` but not in the original `phases` list. This is evidence for atomic phase-graph/prompt revisions, not a proposed bug fix to archived state. Historical repair prose is not accepted as verified diagnosis without current evidence.

## 3. Three separate context layers

1. **Durable task state:** approved brief/plan revision, phase graph, accepted decisions, model assessment, artifact references, execution/review/gate receipts, unresolved issues and event sequence. This is authoritative across native-session loss.
2. **Fresh phase context:** approved phase instructions plus validated runtime bindings and only the prior-phase facts that phase consumes. A worker does not inherit the task coordinator's conversation or another task's context.
3. **On-demand coordinator context:** retained native session plus a bounded delta/case packet when actual judgment is needed. Keeping the native ID is an optimization; correctness never depends on hidden conversation memory.

A successful phase adds facts to layer 1. It does not append a model-visible chat message or cause a task-model call. The controller builds layer 2 for the next phase; only a semantic exception needs layer 3.

## 4. Phase contract and deterministic context builder

### Approved phase contract

The initial planning batch must provide a validated manifest alongside the existing Markdown prompts:

- `task_id`, `phase_id`, `plan_revision`, `prompt_ref/hash`, approved objective and acceptance IDs.
- Real source/test paths, allowed changes, known code patterns/anchors and required project skills.
- Dependencies and the required predecessor state: merged into the selected base, or an explicitly permitted stacked parent at an identified SHA/depth under current policy.
- Required outputs and named inputs from earlier phases, their schemas/expected conditions and allowed artifact paths.
- Branch/base rule, review/spec/risk roles, verification/gate commands at the existing three levels.
- Runtime binding fields and their permitted producers; unresolved semantic questions cannot be disguised as placeholders.
- Task model-assessment reference and remaining repair/time budgets.

The semantic completeness of instructions is approved by the existing planning/content checks. A JSON schema alone does not prove the plan is correct.

### What the controller may assemble

Render a versioned `phase_context` from:

1. The approved phase prompt, preserving its operative requirements.
2. Task/phase identity and approved plan/context revision.
3. Current branch/base/SHA and dependency/PR/gate receipts.
4. Named actual outputs of predecessors that this phase needs.
5. Verified unresolved in-scope findings or repair evidence, when a prepared repair contract applies.
6. Required reading references and the selected/inherited model profile.

Allowed refreshes are **factual bindings**: current IDs/SHAs, confirmed merge state, existing output paths, successful check references, or an explicitly approved allocator's result. The controller does not invent implementation steps, select a new API signature, rewrite business rules, guess test expectations or generate an unknown migration body.

Treat tool/model reports as evidence claims. Confirm files/symbols/artifacts against the actual tree and structured receipts before using them. Missing narrative summaries alone do not require an LLM: produce a factual summary from typed fields. Unavailable semantic evidence is not manufactured from an exit code.

### Size and snapshot rules

- Keep the rendered phase-specific payload **≤ 9 KB**, including its dynamic delta; account for the helper's mandatory prelude and worker file/skill reads separately in usage. This is not a claim that the complete model context is 9 KB.
- Do not include full `plan.md`, `brainstorm.md`, conversation history or all previous logs. Use selected facts and real references; repair excerpts follow the current ≤40-line evidence convention.
- Omit redundant diagnostic/log content before reducing operative instructions. If the required instructions still do not fit, request a prompt/phase split; do not silently truncate acceptance criteria, invariants or mandatory skills.
- Pin the rendered artifact/hash for the attempt. An optional trusted prompt-file input in the phase helper can consume it; its current hard-coded prompt path is an integration point, not an already implemented option.
- Revalidate actual head/base/read-set facts immediately before launch. Unrelated commits or line-number movement do not automatically require replanning if approved anchors/contracts still validate. Unresolved relevant drift excludes the start action.

## 5. When a task wake is unnecessary or required

| Situation | Controller/Jev behavior | Task coordinator |
|---|---|---|
| Prior phase satisfies required review/gate/merge state; next prompt and named inputs are valid | Jev selects next permitted phase; controller renders context and starts a fresh writer | Remains asleep |
| SHA/PR number or artifact location changed under an approved binding rule | Rebind/revalidate facts; retain semantic instructions | Remains asleep |
| Approved artifact exists in a validated archive but local copy is missing | Rehydrate by identity/hash, then revalidate | Remains asleep |
| Missing dependency, active lock, quota reset, transient infrastructure problem or exit 75 | Wait/retry under existing policy and durable trigger; do not claim semantic progress | Remains asleep unless existing terminal escalation applies |
| Verified bug/finding is in the current phase's approved scope, with adequate cause/evidence and a prepared repair contract | Jev selects bounded repair; current writer may diagnose within scope; preserve counters | Remains asleep if no new plan judgment is needed |
| Required prompt/input cannot be recovered, an API/behavior differs from the approved plan, or instructions contradict current code/spec | Exclude phase launch; create a targeted task-decision case | Wake |
| Worker cannot establish the cause or ownership; findings are unverified/disputed; scope/test meaning must be interpreted | Request task diagnosis/decision, not a guessed repair | Wake |
| New phase, new implementation direction, phase split or additional necessary files outside the approved contract | Request a bounded plan/prompt patch | Wake |
| Root cause belongs to another task, a cross-task dependency must change or a new repair task is required | Link an existing validated fix or route to leader under current rules | Task need not wake merely to forward the event |
| New business requirement/open question or an architectural decision outside task authority | Route to leader/owner as required; preserve blocker | Do not guess locally |

These are legal-action constraints and evidence classes. Where judgment remains, Jev chooses a typed action such as `START_PREPARED_PHASE`, `RUN_VERIFIED_REPAIR`, `RESTORE_ARTIFACT`, `DEFER`, `WAKE_TASK_FOR_PLAN_PATCH` or `ESCALATE_LEADER`. Code rejects a start if readiness is false even when Jev assigns high confidence.

Changing risk classification through the trusted classifier may add the reviews/model floor already required by policy; that alone does not invent a new business decision. Conversely a “tests-only fix” is not automatically safe: interpreting obsolete expectations can require a task decision.

## 6. Readiness and plan-repair protocol

### Before a phase starts

`phase_ready` requires authorized task execution, valid current plan/contract, satisfied dependency/base/stack rules, validated prompt and required inputs, no unresolved semantic gap, permitted model/budget and an available writer claim. Machine-checkable facts plus recorded semantic approvals make up this predicate; do not reduce it to “prompt file exists”.

### Targeted wake-up

1. Persist a `task_decision_request` with `case_id`, reason/failure fingerprint, state/plan revision, actual SHA, affected phases, exact missing/contradictory facts, source evidence and questions to resolve.
2. Stop scheduling affected phases. Do not kill a live writer to switch plans; apply at a safe boundary and keep unrelated tasks free to proceed.
3. Coalesce duplicate events for that case/revision; claim one coordinator wake. Record `waiting_task_decision`, not lane `stopped`.
4. Build a compact packet: approved goal/invariants, relevant current plan sections, completed/active phase facts, latest delta since the coordinator's last consumed event, real error evidence and the requested decision. Do not reload the entire sprint history.
5. Resume the explicitly retained task coordinator where compatible. The coordinator performs diagnosis or commissions a bounded planner using the task's permitted planning route; it does not write product code or rerun the entire brainstorm by default.

One wake-up **episode** may require multiple real model/tool calls; meter them all. There is no promise that solving a semantic exception costs one API call.

### Response and application

Return a typed `task_directive` with one of `RESUME_UNCHANGED`, `PROPOSE_PLAN_PATCH`, `REQUEST_BOUNDED_DIAGNOSIS`, `DEFER`, `ESCALATE_LEADER` or `BLOCK_OPEN_QUESTION`. A proposed patch includes:

- Base plan/state revision and head evidence, reason and impacted acceptance IDs.
- Exact affected pending/current phase IDs, dependencies/footprints and complete replacement prompts for changed instructions.
- Replacement text for affected human-readable plan sections, bound to the same accepted graph revision.
- Proposed new phases only when justified within the task's scope; completed/merged history stays immutable.
- Unchanged business requirements/invariants, required test/verification mapping and model-reassessment implications.

Stage these as candidate artifacts, not controller files. Extend dispatch's current `brainstorm.md`/`plan.md`/`prompt-*.md` artifact allowlist only with explicitly validated patch outputs; never let a model overwrite `state.json`, control markers or trusted policy. Required semantic plan/content checks still apply.

The controller validates scope, phase size/order, test coverage, migration/review policy, source evidence, no new unapproved question, and lack of active conflicting writer. Compare-and-swap the expected revision; stage a complete immutable revision directory and publish its active pointer atomically under the task lock. Graph, prompts, human-readable plan projection and context invalidations refer to that one revision; consumers do not combine files from different revisions. A note or new prompt file alone is not an accepted new phase. Invalidate semantic acceptance/spec proofs for changed contracts; old review evidence never certifies changed code/SHA or newly changed requirements automatically.

If state/head changed during analysis, revalidate factual changes. A materially stale proposal cannot be applied; ask for a targeted refresh rather than blindly retrying old instructions. Case/repair budgets survive replanning and phase renaming; a new phase ID cannot reset an exhausted fix loop.

After acceptance, park the coordinator, update its last-consumed event marker and let **Jev choose the next permitted workflow action** from the revised state. The task's proposed next step is advice, not a bypass of Jev orchestration. Reassess the code model only if work-class/capability evidence changed; a prompt hash update alone does not force a new semantic assessment.

## 7. Retained session lifecycle and recovery

In Jev controller-owned mode:

- Keep one logical task coordinator and one explicitly recorded compatible native session ID. Normal phase transitions do not trigger coordinator handoff/recreation.
- OpenCode may start a new CLI process for a later model turn while using `--session <that-id>` to retain the same native conversation. A persistent OS process is not required and is not the token-saving objective.
- Exempt only registered waiting coordinator IDs from `oc_sweep`; do not globally keep every finished worker/reviewer session. Dispose according to task completion/retention policy after no wake is needed.
- Retain an account/provider/data-dir identity with the native ID. If the session is missing, incompatible, over context/call budget or its instructions require reseeding, restore a compact coordinator from durable state **on demand**, not after every successful phase.
- Budget rotation/compaction remains possible when justified by the actual cumulative session budget. Resume must not reset a per-session call limit by counting only the newest CLI output file. Count unique calls across the retained session's turns.
- Keep current configured budget thresholds (defaults: handoff near 80 calls, hard limit 100) as limits on the retained session rather than restarting the counter per CLI turn. Checkpoint while the coordinator is already awake; flag compaction/reseed for its next required wake. Do not wake it solely because another phase ended or merely to compact an otherwise sleeping session.
- Scope session reuse to the same task. A new unrelated task gets separate state and context. Never use global `--continue`/`--last` to find a session.
- Closing a model turn must not close a live controller job, release its working lane or invoke the legacy stopped-lane cleanup. Existing gate-wait slot exemptions remain.

Ordinary wfcoc retains its current per-phase session rule. The Jev-mode lifecycle exception must be documented consistently in the workflow skill/addendum, runner and cleanup implementation; suppressing a marker alone is insufficient.

## 8. Implementation work and proof

| Work package | Scope | Required evidence |
|---|---|---|
| **JEV-02B — phase contracts and rendering** | Structured manifest fields, approved runtime bindings, immutable context builder, prompt preflight and compatibility adapter | No task-model call for two normal phases; correct previous output/base; no fabricated inputs; ≤9 KB payload or explicit prompt-repair request. |
| **JEV-07D — retained task coordinator** | Scoped native retention/resume, waiting state, session accounting, cleanup and safe fallback | Fake CLI receives exact `--session`; another task ID is never reused; sweep preserves only registered coordinator; cumulative call budget maintained; missing native ID reconstructs only on demand. |
| **JEV-08B — targeted plan repair** | Wake packet/directive schema, candidate artifacts, content-check integration, CAS/graph updates and resume | One case/wake per revision, atomic graph/prompt change, stale proposals rejected, completed phases immutable, open questions preserved and budgets not reset. |

Meaningful fail-first seam cases, using real temp files/git/process state and only external CLI/API fakes:

1. A → B with valid contracts: store A's outcome, render B from its approved prompt and named inputs, execute Jev's next action, zero coordinator wakes/restarts and no model reassessment.
2. Missing local artifact with an approved archived copy: restore; absent everywhere: one task-decision case, no writer launch.
3. Unrelated SHA/line movement with valid anchors: refresh context; actual interface drift: block start and wake once.
4. Confirmed in-scope repair vs unknown cause/disputed finding: only the former uses prepared repair; no loosening test assertions.
5. A new required phase f: a candidate prompt alone cannot run; accepted patch updates graph/dependencies/prompts atomically and retains a–e history.
6. While plan revision changes, an old result/patch cannot launch B or overwrite the accepted graph; unaffected work is not restarted.
7. A retained task wake solves a case, returns a validated patch and parks; Jev starts the chosen pending phase with fresh worker context.
8. Duplicate events or repeated patch failures do not spawn another coordinator or reset fix limits.
9. Payload exceeds the phase limit: preserve mandatory instructions/skills/tests; request a split instead of truncating requirements.
10. Parent PR changes/disappears or stack depth exceeds policy: no child launch/merge on stale base; valid permitted stacking remains possible.
11. OpenCode resume/retention scope and cumulative limit work through actual backend seams; no native session is treated as proof of task completion.

After hermetic coverage, a bounded live native-session canary must confirm real resume/context availability on the configured backend. `opencode run --help` alone is not that canary. End-to-end tests include a normal two-phase task and a controlled semantic-gap case; measure context-builder bytes, coordinator wakes, native creations/resumes, patch episodes, Jev calls, preserved model assessments and total accepted-task cost.

## 9. Settled behavior and verification status

Normal continuation: **record facts → Jev orchestration → deterministic context → fresh phase worker**, with the task coordinator asleep. Semantic gap: **one targeted task-decision episode → validated bounded plan/prompt patch → park → Jev resumes orchestration**. Cross-task/new-business decisions escalate at the appropriate level.

Research commands on this reference: `git rev-parse HEAD origin/dev` returned the same SHA; `opencode --version` returned `1.19.6`; `opencode run --help` listed explicit `--session`. Source and archived artifacts were read, not executed or modified. No Jev, model resume, plan-repair pipeline or live canary was run in this research step.
