# Jev orchestration + model selection in wfcoc

Version: **v1.2, combined orchestration/model selection with settled context and plan-repair contracts**.

Date: 2026-12-12. Checkout and local `origin/dev`: `3006c985909f98189d3464620c742f6ea4064727`. Workflow sources are unchanged from the reviewed wfcoc reference `ae5eff71999258b3282a1bfab08e26b8afa40eb2`.

Status: **implementation in progress, default off**; the full autonomous design is not yet implemented. This document governs scope, lifecycle, responsibilities and delivery order. Supporting details: [model catalog](jev-model-catalog.md), [source analysis/implementation backlog](jev-wfcoc-integration-plan.md), [controlled experiments](jev-wfcoc-token-experiment.md), [phase context/task wake/plan repair](jev-context-and-plan-repair.md). Earlier reports are research history, not competing implementation baselines.

Implementation started on `feat/wfcoc-jev`; the current uncommitted runtime work is on `feat/jev-controller-runtime` at `708b4435` plus its working-tree diff. Receipts/state/context, the Choice adapter and cached task-model selection are joined by scoped runner/lane callbacks, commissioned planning jobs, retained native resume/park/disposal and atomic content-checked plan repair. Runtime instructions: [implemented capabilities](../../../scripts/wfcoc/jev/README.md). Native OpenAI resume/memory/disposal and two typed case episodes passed bounded live canaries; callback/gate/plan-repair regressions use explicit external fixtures. The full design is not release-qualified: general publication/merge authorization, optional writer SOL/reserve qualification and a complete measured E0/E1 mini-sprint with post-merge gates remain pending. No existing target is enabled by these source changes; see [fresh evidence](../../../reports/Jev%20runtime%20E2E%20attempt.md).

A bounded isolated live pilot has now passed Jev API/cache, real Flash brainstorm/planning/code, eight acceptance tests and an independent Sonnet review: [measured report](../../../reports/Jev%20live%20pilot.md). Only temporary pilot state was active; no product sprint/lane was converted. This is not the full E0/E1 autonomous-workflow canary.

## 1. Final decisions

**Jev has both responsibilities: decide what work runs next and assess which model should do it.** Model selection is part of its orchestration role, not a replacement for that role. A permitted Jev decision is executed automatically; it does not need a leader/task LLM to approve every ordinary transition.

1. Keep **wfcoc** as the execution foundation.
2. Always start the sprint leader first. It commissions task-specific brainstorm/planning agents before task sessions start.
3. **Jev assesses the task and chooses suitable models**, rather than merely approving a model already chosen by a static difficulty table.
4. Store separate brainstorm, planning and primary code profiles in a reusable task assessment.
5. Phases and ordinary repairs inherit the task's primary code model. They do not cause a fresh Jev assessment on every invocation.
6. Intercept planning-agent → leader, task → leader and phase/review/gate → task returns. Jev chooses the next task/job/phase, verified repair, wait or escalation within the permitted actions; ordinary decisions do not wake the upper-level LLM.
7. The controller is the state keeper/executor and the router validates model permissions, compulsory floors and provider availability. They enforce hard conditions but do not replace Jev's workflow/model judgment with an LLM turn or a preselected difficulty-table result.
8. Preserve required review, verified findings, exact-SHA gates, retry budgets, worktree ownership, three active task lanes and PREP/OPEN behavior.
9. Treat xingchi SOL as a separate **code-only last-resort route**, never an ordinary cheap profile or a hidden replacement for OpenAI SOL.
10. Establish fresh wfcoc measurements. Count Jev, cache, retry, escalation and rework before claiming savings.
11. Keep the same logical task coordinator and compatible retained native session across normal phases in Jev mode. Update durable task context without a model call; create fresh phase-worker contexts from approved contracts. Wake/reseed the coordinator only on demand, not after every successful phase.

## 2. Final lifecycle

```text
START SPRINT
    v
LEADER: receives work, commissions task briefs and initial job queue
    v
JEV DECISION LOOP <------------------------------------------+
    |                                                      |
    | 1. Read task/job/phase state and new result            |
    | 2. Decide next permitted work / wait / escalation     |
    | 3. Assess/select model if needed; otherwise reuse     |
    v                                                      |
CONTROLLER / ROUTER: validate + reserve + execute            |
    |                                                      |
    +--> brainstorm/planning agent                         |
    +--> existing task session                             |
    +--> phase writer / verified repair                    |
    +--> independent review / verification / gate job       |
    +--> aggregate plan-ready / genuine leader exception   |
    +--> genuine task-level exception                      |
    |                                                      |
    +---- typed result/event -> persisted state ------------+
```

The loop respects these lifecycle boundaries:

1. The leader starts first and prepares the task briefs/job contracts.
2. Jev selects which commissioned brainstorm/planning job runs next and its task-stage model; agents produce the actual content.
3. Once the commissioned planning batch is ready, Jev routes one aggregate to the leader for execution authorization. No task session starts early.
4. Jev finalizes each approved task's primary code model, selects an eligible task to start and directs subsequent task/phase transitions. Phases inherit the task model.
5. Results return to Jev before a task/leader model turn is started. Jev may continue the prepared workflow, request a verified repair, wait with a trigger or escalate.

Keep the initial leader turn and plan-ready authorization in every cost comparison. Do not move initial task planning into task sessions. Do not silently mark an unresolved task as planned to release the planning barrier. A changed task plan after execution begins is explicit rework, with its own evidence and usage.

Use event-driven decisions rather than paid polling. One legal action requires no semantic choice; execute it directly and attribute the benefit to rules. Where multiple permitted next actions need judgment, Jev selects the action; where a valid task model assessment already exists, reuse it rather than calling Jev again just to choose a model.

## 3. Approved model/source catalog

| Stable route | Requested model | Source / backend | Code |
|---|---|---|---|
| `go_flash` | DeepSeek Flash | OpenCode Go / OpenCode | Yes, ordinary candidate |
| `go_glm53` | GLM 5.3 | OpenCode Go / OpenCode | Yes, ordinary candidate, not fallback-only |
| `openai_sol` | GPT-6.1 SOL | OpenAI / OpenCode | Yes, ordinary candidate |
| `xingchi_sol_reserve` | GPT-6.1-SOL | xingchiapi / OpenCode | Last-resort code only |
| `claude_haiku55` | Haiku 5.5 | Claude | **No** |
| `claude_sonnet55` | Sonnet 5.5 | Claude | Yes |
| `claude_opus55` | Opus 5.5 | Claude | Yes; existing compulsory cases remain |

This is the requested catalog, not proof that every executable alias is already available. Verify actual model IDs/versions and provider authentication before activation. Haiku is eligible only for qualified narrow non-code work permitted by stage policy. Preserve pinned/R3 reviewer requirements and existing compulsory Opus code escalation. The new catalog does not automatically erase those rules.

Use separate credentials/quota/billing/provenance for both SOL sources. Resolve the actual backend provider ID for the owner's xingchiapi source explicitly; never silently change an OpenAI route to xingchi.

## 4. Task assessment contract

Input: leader's task brief, acceptance criteria, code/reference evidence, approved risk/scope, novelty, dependencies, reasoning/debugging needs, uncertainty, relevant previous failures, stage-specific candidate profiles and effective budgets. Add brainstorm/approved-plan evidence as it becomes available.

Output: controller-owned, versioned `task_assessment` containing:

- Task ID, assessment ID/revision and trusted policy/model-registry version.
- Brief, brainstorm and plan references/hashes, with semantic scope identity.
- Typed suitability signals: known pattern vs novel design, breadth, dependency/concurrency complexity, specification clarity and unresolved information.
- Selected `brainstorm_profile`, `planning_profile` and `code_primary_profile`, including explicit provisional/not-ready status where necessary.
- Jev probabilities/confidence or abstention, evidence labels and reassessment triggers.

Jev returns typed decisions; controller code composes stored metadata and explanations from supplied evidence/labels. Do not assume Jev generates arbitrary rationale prose, task IDs or shell commands. Confidence is not proof that a model will produce correct code.

Assess as evidence becomes available at the three stage boundaries, batching/reusing still-valid answers where possible. There is no mandatory fixed count of three requests per task. If only one route is legal, record that compulsory choice without a pointless API call.

Writer calls validate the inherited profile but do not re-assess automatically. Reassess on material scope change, an out-of-class phase or verified capability failure. An ordinary new commit/SHA is revalidated, not automatically treated as a new semantic task. Quota fallback and compulsory fix escalation use trusted code/state, not Jev guessing availability.

**Model reuse does not remove Jev orchestration.** A phase result may still trigger a Jev next-action decision while reusing the same task model assessment. Count orchestration requests and model-assessment requests separately; “no reassessment for every phase” must not be implemented as “no Jev workflow decision after a phase”.

## 5. Return handling and controller responsibilities

| Return | Jev orchestration decision | Escalation |
|---|---|---|
| Brainstorm/planning agent → leader | Select the next commissioned brainstorm/planning job, request a prepared continuation or route aggregate plan readiness | Missing instruction, unresolved business question, contradictory plan or required semantic check |
| Phase/review/gate → task | Select the next permitted verify/review/phase/gate job, return verified repair findings or defer | Scope/plan change, unverified findings, unsupported check or exhausted repair budget |
| Task → leader | Select the next eligible task, continue an existing task/fix relation or defer with a durable trigger | New task specification, ambiguous ownership or sprint-level decision |

Hard validation builds the legal action set from real dependencies, footprints, locks and evidence. Jev selects a typed action/target ID from that set; the controller binds it to a registered helper. A new valid model choice, when needed, is linked to the selected task and assessment revision. Do not preselect all discretionary next actions in the controller and reduce Jev to a model chooser or a wake/no-wake filter.

API calls happen in controller code, outside the sleeping LLM's tool loop. A caller that has already consumed a tool result has already incurred a model turn; no saving is claimed for adding Jev after that point.

Use versioned events, immutable run receipts, per-event acknowledgement and idempotent/reconciled effects. A mixed SLOT/FIX batch cannot lose FIX because SLOT was handled. Reject stale run/revision/SHA events. Persist a side-effect intent, then reconcile spawn/PR/merge state after a crash before repeating it.

Add controller-owned jobs and a distinct waiting state. Do not use lane `stopped` as sleep, and do not keep a job in a process group that session rotation terminates. Stop/resume, cleanup, lane reap and resource counts must recognize controller jobs. Existing gate-waiting slot exemptions remain; an active phase does not become a free slot merely because its LLM coordinator is asleep.

Required semantic checks remain executable jobs or explicit coordinator fallbacks. An implementer exit 0 alone does not authorize merge/phase completion. Keep independent review and actual gate evidence on the reviewed SHA.

### Phase context and semantic exceptions — settled contract

Use [jev-context-and-plan-repair.md](jev-context-and-plan-repair.md) as the implementation contract:

- An approved phase prompt and structured contract supply objective, real files/steps, test expectations, dependencies, input/output bindings, required skills and acceptance checks.
- Controller code renders the next phase's immutable context from that content plus verified current facts; it does not invent new instructions. Keep the phase-specific payload ≤9 KB and include only the prior-phase outputs that phase consumes.
- Routine factual updates, recoverable artifacts, dependency/quota waits and justified in-scope repairs do not wake the coordinator.
- Missing or contradictory semantic instructions, relevant interface drift, unknown failure ownership, disputed findings or a newly required phase create one targeted task-decision case. Cross-task/new-business decisions go to the leader/owner level under current rules.
- Resume the explicit retained task session with a compact case/delta packet. It diagnoses or commissions a bounded plan/prompt patch; it does not redo the entire brainstorm/planning or write product code by default.
- Validate candidate patches against scope, policy, tests and current revision, then atomically update graph/prompts/context hashes. Completed phase history and repair budgets cannot be rewritten/reset. Park the coordinator and return the next-action decision to Jev.

Native resume is implementation work: installed OpenCode 1.19.6 advertises `--session`, but current `oc_start` always starts fresh and `oc_sweep` deletes finished sessions. Add scoped retention/resume and cumulative call accounting. A new CLI process on a rare wake may continue the same native session; an always-running process is unnecessary. If a native session is lost/incompatible/over budget, restore from durable state on demand. Ordinary wfcoc keeps its current per-phase rotation policy.

## 6. Availability, fallback and reserve

Normal primary code choices are Flash, GLM, OpenAI SOL, Sonnet and Opus within the permitted task class. No assumed universal ranking of Flash/GLM/SOL is built into semantic selection.

Xingchi reserve becomes eligible only for code when **all configured ordinary routes permitted for this operation have confirmed quota exhaustion**, with unexpired evidence, and the compulsory model floor permits SOL. Unknown capacity, transient 429, network/test errors, missing credentials or preference for a cheap model do not establish exhaustion.

The availability ledger uses the real provider/account/model scope. Do not infer exhaustion of every Claude model from one model's transient error. Record reserve reason, evidence and expiry; return to normal eligibility after reset. Do not bypass a compulsory Opus repair or reviewer floor with reserve SOL.

Jev timeout/invalid output/abstention uses a deterministic permitted fallback or the existing coordinator. Preserve worktree, branch, diff, fix counters and remaining budget on backend changes. Resume only compatible provider/backend sessions; otherwise create a new writer session with a compact evidence handoff. Do not create an extra repair loop.

## 7. Implementation order and completion gates

Existing detailed JEV IDs remain implementation work packages; the milestones below determine delivery order. Split changes to meet current PR-size limits. Pure routing/state logic and bugs require an observed failing test before code, followed by green verification.

| Milestone | Work packages and files | Completion gate |
|---|---|---|
| **P0 — measurement and contracts** | JEV-01A/01B/02/02B: receipts, OpenCode accounting, task/phase contracts, context renderer, store and mode config | Baseline accounts for all usage; normal phase context renders without a task call; invalid/missing semantic inputs block launch; replay/concurrency covered. |
| **P1 — Jev decision engine + task assessment** | JEV-03/04/05: API adapter/four decision contracts; registry/policy; `router.py`/`dispatch.sh`; typed task assessment | Both next-action and model decisions validate; all seven routes map correctly; router enforces roles/floors; off mode retains wfcoc behavior. |
| **P2 — writer inheritance/providers** | JEV-05B/05C: `phase-wfcoc.sh`, provider/auth separation, quota ledger/reserve gate; optional later internal writer validation seam | All six code routes covered; Haiku blocked; unchanged phases reuse assessment; no hidden OpenAI→xingchi switch; partial work/counters preserved. |
| **P3 — Jev orchestration + coordinator lifecycle** | JEV-06/07A/07C/07D: next jobs/tasks, supervised jobs, planning barrier, selective ack, scoped native retention/resume, runner/lane integration | Jev-selected target runs; leader first; no premature/duplicate/lost effects; normal phase changes do not recreate the task session; budgets and job ownership survive wake/restart. |
| **P4 — Jev task/phase orchestration + plan repair** | JEV-07B/08/08B/09: prepared review/verify/phase/repair/wait actions; semantic-case wake and atomic plan patch | Normal paths avoid task wakes; semantic gaps resume one task episode; accepted graph/context revisions drive continuation; no omitted gate or reset repair budget. |
| **P5 — canary and release** | JEV-10 plus EXP-01..06/03B: status/reporting, staged activation, mini-sprint, rollback | Measured task quality/token/cost report, per-scope decision, no stranded jobs on fallback/rollback. |

Every integration milestone ships default-off feature checks and compatible state handling; do not wait until P5 to introduce them. P1/P2 model tests can run before autonomous callbacks, keeping original leader returns. P3/P4 need independent job ownership before avoiding wake-ups. Internal auto-fix continues its current pinned behavior until its actual invocation seam is tested; external phase/repair inheritance is the first supported writer scope.

Required seam tests proving both responsibilities:

- With two eligible tasks, a fake Jev response selecting the non-first task must cause the real controller to dispatch that task, not the first sorted candidate or a leader wake.
- With two independently ready required review jobs, Jev's selected review job must run while the other remains queued; neither task wake nor omitted review is allowed.
- A phase return requiring a workflow choice must use the Jev-selected next action while reusing the existing code assessment: one orchestration request, zero new model-assessment requests when no reassessment is needed.
- Normal A → B must update task state, render fresh B context and preserve the retained coordinator without any task wake/phase-boundary restart. Missing semantic instructions instead create one case and resume the exact task session; an accepted patch changes only permitted pending work before Jev resumes.

## 8. Controlled token/cost experiment

Keep leader-first order, required turns and acceptance criteria identical across compared arms.

| Experiment | Frozen variables | Arms / sample |
|---|---|---|
| Brainstorm/planning | Same task brief/base and original callback behavior | M0 baseline wfcoc; M1 rules on expanded pool; M2 Jev on same pool. Six fixtures, up to 36 initial stage calls and 12 Jev decisions. |
| Task assessment/code | Same approved plan/prompt, tests/review and callbacks | C0 baseline writer policy; C1 expanded-pool rules; C2 Jev task assessment. Three single-phase code fixtures, up to nine initial writer calls and three initial Jev assessments. |
| Callback optimization | Same selected model policy | O0 original returns; O1 controller/rules; O2 same controller + Jev. At least 24 reviewed event fixtures, then an initial target of 30 relevant shadow episodes across scopes. |
| End-to-end combined | Same initial sprint/task briefs, base SHA and acceptance conditions | E0 ordinary wfcoc vs E1 Jev orchestration + task model selection. Each prepares its plans and executes a mini-sprint with two tasks, one having two phases; begin with one lane. |

The first two samples exclude repairs/quality assessment, which are additional logged attempts inside an explicit total experiment budget. Reuse compulsory identical model controls rather than paying for three unnecessary duplicate deep runs. Freeze calibration/held-out cases before looking at outcomes; annotate execution order and cold/warm cache. Never exhaust live accounts to test reserve. Callback-only comparisons hold models/plans fixed; the final E0/E1 comparison includes initial planning and every subsequent decision so the combination is measured, not just its isolated parts.

Metrics: actual route/backend/model, typed assessment/decision ID, stage, leader/task/worker/reviewer calls, input/cache/output/reasoning per native schema, Jev requests, fallback reason, reassessment, first-pass acceptance, verified findings, rework, duration and effective cost. Add context payload bytes, native coordinator creations/resumes/reseeds, normal-boundary restarts, wake reason/case count and accepted/rejected plan patches.

Compute cost from **unique model-attempt receipts plus unique Jev requests**. Retry/rework are labels on disjoint attempts, not extra charges added to an already all-attempt subtotal. Report token usage per backend/model and subscription headroom separately from cash expense; different tokenizers are not a precise common quota unit.

Success conditions:

- Required quality/invariants/review/gates pass; no tested policy, duplicate-action, lost-event or stale-state violation.
- Task assessments are reused across unchanged phases without extra model-assessment requests; required Jev orchestration requests remain independently measured.
- Supported normal phases have zero coordinator wakes/restarts after task bootstrap; a genuine semantic gap has one claimed wake episode per case/revision, with all real model/tool calls counted. Fresh phase-worker contexts remain separate.
- Positive net benefit after Jev and rework; publish both isolated baseline/rule-only comparisons and the combined E0/E1 mini-sprint result. Attribute gains to task-to-model matching, Jev next-action decisions and deterministic execution separately.
- Pilot goals, **not promises**: 20% less coordinator usage in supported callback classes or 20% less Opus/Sonnet brainstorm/planning usage in eligible tasks; 10% lower total measured cost is the working target.
- Cheaper-looking failures/stopped tasks do not count as accepted-task savings. Small samples do not prove rare-error rates. If gains are marginal/negative, report that result before expanding the affected scope.

Historical full-Claude S15 figures are context only, not forecasts against current wfcoc.

## 9. Activation and rollback

Proposed, not yet existing runtime configuration:

- `WFC_JEV_MODE=off|shadow|active`, default `off`.
- Independent scopes: `model`, `code_model`, `planning_return`, `leader`, `phase`.
- Settings/decisions under `.cook2/<target>/jev/`, inherited explicitly by lanes. The Jev key stays outside model-visible state/prompts.

Activate after the corresponding milestone/experiment: model assessment first, writer inheritance/providers next, then planning/task returns, then phase clean path/repairs. Shadow does not execute Jev suggestions. Roll back by disabling new adaptive decisions and draining/adopting jobs into ordinary wfcoc. Do not switch the whole target to full Claude as a supposed Jev off switch.

## 10. Preconditions, evidence and next action

Implementation preconditions: exact provider/model/version mappings, credential availability, effective price/subscription metadata where money is reported, Jev API configuration, and explicit finite pilot budget before paid runs. These are execution setup items, not unresolved questions about the agreed architecture.

Verification on `3006c985` during consolidation:

- `git rev-parse HEAD origin/dev`: matching SHAs.
- `git diff --name-status ae5eff71999258b3282a1bfab08e26b8afa40eb2..HEAD -- scripts/wfcoc scripts/workflow-stable scripts/cook2-runner.sh scripts/cook2-lanes.sh Makefile .claude/skills/wfcoc docs/plan/workflow/wfcoc.md`: no workflow-source changes.
- `TMPDIR=/tmp/opencode make wfcoc-test`: **20 router tests + 11 dispatch checks + 9 wrapper checks passed**, exit 0.
- Context investigation: `opencode --version` returned `1.19.6`; `opencode run --help` exposes explicit `--session`. Source inspection confirmed current fresh-start/sweep behavior; native workflow resume and context-builder/plan-repair tests have not yet been implemented or run.

At design consolidation no live calls had run. The subsequent isolated API/dispatcher/model pilot is reported above; complete model qualification, callback/native-resume and E0/E1 experiments remain pending. P0/task-assessment integration has started; production workflow activation is not implied by these documents.
