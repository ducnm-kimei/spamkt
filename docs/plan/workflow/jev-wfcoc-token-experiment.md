# Jev token optimization experiment

Status: concrete pilot plan; no instrumentation, flags or Jev inference described here is implemented yet.

Final implementation baseline: [jev-wfcoc-final-plan.md](jev-wfcoc-final-plan.md). This document expands its controlled experiment design; sample counts are pilot caps, not measured savings.

Context/exception contract: [jev-context-and-plan-repair.md](jev-context-and-plan-repair.md). Token savings require both a fresh self-contained phase payload and no routine task-coordinator wake/recreation; unresolved semantics use a measured targeted plan-repair episode.

The final system combines **Jev next-action orchestration and task-to-model judgment**. Isolated experiments below identify each contribution; the final E0/E1 comparison measures the complete combination. Reused model assessments do not suppress Jev workflow decisions on phase/task results.

Reference: wfcoc at `ae5eff71999258b3282a1bfab08e26b8afa40eb2`. Architecture and source references: [integration plan](jev-wfcoc-integration-plan.md). The owner's lifecycle clarification is a required constraint of every arm.

The owner requests **Jev assessment of each task and selection of its suitable model**, including a primary code profile inherited across phases. Reassess only on material new scope/capability evidence, not on every writer invocation. Use [jev-model-catalog.md](jev-model-catalog.md), including ordinary OpenAI SOL, no Haiku writer and reserve-only xingchi SOL. Measure task-level model judgment separately from callback changes.

## 1. Preserve the workflow before testing optimization

```text
Sprint starts
 -> leader starts and commissions task-specific brainstorm/planning agents
 -> agents prepare brainstorm, plan and phase prompts
 -> leader receives a validated planning-batch summary and authorizes execution
 -> task sessions start, consume existing plans and start phase sessions
 -> phase results return to task; task results return to leader
 -> task/sprint gates and final report
```

The experiment must not substitute a different workflow that first opens a task session and then performs the initial brainstorm/planning inside it. Preserve dependency rules, PREP/OPEN restrictions, required reviews, code-model policy and gates. The initial leader turn, final plan-readiness/authorization turn and necessary semantic checks remain real costs in all comparisons.

## 2. Test four hypotheses separately

| Hypothesis | Jev location | What may improve | What must not be credited |
|---|---|---|---|
| H1: model routing | Inside dispatch before a leader-commissioned brainstorm/plan agent starts | Opus/Sonnet usage and effective planning cost for qualified routine tasks | Avoided leader turns: the original synchronous return path is still used in H1. |
| H2: planning returns | Before a planning agent's result wakes the leader | Intermediate leader turns/context rereads while already commissioned jobs continue | The required initial leader and plan-ready authorization, or savings from simply switching models. |
| H3: execution returns | Before phase → task and task → leader wake-ups | Coordinator calls/context rereads on supported routine transitions | Worker/reviewer/gate work omitted, or savings produced by rules without Jev. |
| H4: task assessment/code model selection | Assess approved task before execution; phases inherit its primary code profile | Total accepted-code cost, suitable task-to-model matching and fewer failed/overpowered attempts | Merely moving tokens to another provider, using reserve prematurely, or changing the plan/review/callback policy at the same time. |

Do H1 first: it can establish whether Jev/model selection is worthwhile without first building the full autonomous pipeline.

H4 follows profile/provider integration and can also run before the autonomous callback pipeline. A deterministic policy first removes illegal/compulsory choices; call Jev only where qualified alternatives remain and semantic judgment could matter. Jev is not the authority for availability, credentials, fix budgets or reserve eligibility.

## 3. Instrumentation before the first comparison

Implement JEV-01A/01B from the integration backlog before measuring. Emit one immutable receipt per stage/model attempt and coordinator model call; save original backend usage alongside normalized fields.

Required fields: `experiment_id`, `arm`, `case_id`, `repo_sha`, `policy_hash`, `scope`, `role`, `stage`, `task_id`, optional `phase_id`, `run_id`, `attempt_id`, actual `backend/provider/model`, prompt/artifact hashes, parent event/decision IDs, reason for launch/fallback, timestamps, exit/failure class and acceptance outcome.

For orchestration, also record selected action/target, workflow-decision ID and reused/new task-assessment ID. Separate next-action requests from model-assessment requests even when one Jev request supplies both, and charge that physical request only once.

For context/lifecycle, record rendered payload bytes/hash, plan/context revision, native coordinator session ID/epoch, creation/resume/reseed reason, cumulative session calls, normal-phase-boundary restarts, semantic-case fingerprint, wake episode and patch outcome. Durable state updates have no coordinator call; delivering a case to an LLM does.

Capture input, cache write/read, output and reasoning **as the backend defines them**. Reasoning may be included in output for some backends; do not add it twice. Preserve unknown fields/cost as unknown. Deduplicate request/message or OpenCode step IDs and distinguish a model call, a tool call, a wake-up and a CLI process launch.

Counters include bootstrap leader calls, planning-agent calls, planning returns, task/phase coordinator calls, implementer/reviewer calls, Jev input usage, rule-only transitions, quota fallbacks, quality escalations, duplicate suppression and rework. An instrumentation-only baseline must not add LLM calls.

## 4. H1: small matched model-routing experiment

### Fixed cases

Prepare six self-contained task fixtures from reviewed repository patterns or historical task snapshots; freeze task text, selected base SHA and reference acceptance facts before using Jev. These are benchmark case IDs, not new product-sprint tasks:

| Case | Work shape | Expected use |
|---|---|---|
| PILOT-UI-01 | Small UI change following an existing component pattern | Economy brainstorm candidate. |
| PILOT-TEST-01 | Regression test with a known root cause and explicit expected behavior | Economy brainstorm candidate. |
| PILOT-API-01 | Narrow endpoint change using an existing scope/repository contract | Moderate case; preserve all authorization/isolation requirements. |
| PILOT-QUERY-01 | Query/filter change with known dependencies and edge cases | Moderate case; compare completeness of impact analysis. |
| PILOT-DESIGN-01 | Unresolved multi-component design or concurrency problem | Deep-route control; do not enable a cheaper profile automatically. |
| PILOT-BOUNDARY-01 | Ambiguous brief or missing business decision | Abstention/blocker control; a stronger model is not permission to guess. |

Calibration cases: PILOT-UI-01, PILOT-API-01 and PILOT-DESIGN-01. Held-out cases: PILOT-TEST-01, PILOT-QUERY-01 and PILOT-BOUNDARY-01. Freeze the split before inspecting results. The table describes fixture selection, not a claim that these tasks already exist as executable fixtures.

### Three arms with identical orchestration

| Arm | Agent model selection | Coordinator/return path |
|---|---|---|
| M0 | Current wfcoc policy | Original leader commissions agents and receives their results. |
| M1 | Simple deterministic economy rules over the expanded allowed profile pool | Exactly the same path. |
| M2 | Jev selects over the **same** allowed pool as M1 | Exactly the same path; Jev request cost is included. |

This distinguishes a cheaper policy from Jev's ability to select well. The leader supplies the same task brief and constraints; model routing runs inside dispatch so the leader does not need an extra tool turn to ask Jev. Preserve its normal result handling for all three arms in H1.

Apply the same policy floors in every arm. Where all arms have the same compulsory route, use it as a routing-policy control rather than paying for three identical deep runs just to inflate the sample. High brainstorm remains Opus until an explicit qualified exception is approved in the policy. R3/pinned reviews and code fix escalation remain unchanged.

### Size, execution and budget

1. Validate receipts and dry routing on one fixture without live model calls.
2. Run three calibration cases across M0/M1/M2, at most two stages each: **up to 18 brainstorm/planning invocations**, plus at most six Jev decisions for M2.
3. Freeze eligibility rules, prompts and decision criteria; run three held-out cases the same way: another **up to 18 invocations**, plus at most six Jev decisions.
4. Those limits exclude quality-assessment/rework calls, which must be budgeted explicitly and logged. A blocked case stops at its blocker; do not force a planning call to satisfy the count.
5. Keep existing per-role caps and add a finite experiment-wide spending/call cap before live execution. Use actual provider pricing/plan terms to set it; unknown SOL pricing prevents a cash-savings claim, not token collection.

Use separate worktrees/state directories for each case/arm at the same frozen base, identical task prompts and approved references. Counterbalance execution order and label cold/warm cache behavior; do not treat the last arm's warm cache advantage as model intelligence. Repeats are an optional follow-up for a close/noisy result, not an automatic multiplication of expensive Opus runs.

### Quality and completion assessment

Before testing, record reference facts: real affected files/symbols, required dependencies, invariants, edge tests, phase boundaries and unresolved questions. Check output structure mechanically and content with the same required assessment procedure across arms. Where a reviewer model is used, keep its role/model/brief constant and record its cost; do not let a plan's author be its sole assessor.

A lower-cost result is eligible only if it covers required facts and introduces no critical unsafe/unsupported decision. Known sensitive obligations are not optional scoring points. Do not repair a weak plan manually for free; log the correction or escalation as rework.

Planning-only results qualify a profile for a restricted canary, not for end-to-end savings claims. Implement selected plans on small routine fixtures/canaries and run the same checks before confirming total cost per accepted task. Review findings must still be verified on real code.

## 5. H2/H3: callback experiment after job ownership exists

Implement independent controller-owned jobs and the waiting state before measuring avoided return turns. Do not suspend a session that still owns a running child helper; do not use lane `stopped` as a pause marker.

### Required planning barrier

The leader first creates the commissioned job list and briefs. Controller/Jev may continue already prepared brainstorm → planning jobs and collect results without intermediate leader turns. Missing instructions, disputed findings or conflicting plans resume the leader. When every task in the commissioned planning batch has valid plan/prompts, emit **one aggregate plan-ready event**. The leader reviews that aggregate under existing quality requirements and authorizes task sessions. A blocker is visible and prevents silently treating that task as planned.

Task sessions use the approved plan/prompt hashes. They do not re-run initial brainstorm/planning automatically. A genuine later plan change is an explicit event with separately counted work.

### Callback arms

Hold the chosen model policy fixed across all three arms; use the same stage profiles rather than re-running H1 changes at the same time.

| Arm | Return handling |
|---|---|
| O0 | Original wfcoc model-coordinator handling. |
| O1 | Controller plus deterministic rules; ambiguous cases return to the original coordinator. |
| O2 | Same controller/rules plus Jev for remaining permitted semantic choices. |

Report `cost(O0) - cost(O1)` as controller savings and `cost(O1) - cost(O2)` as Jev's incremental savings. If Jev adds cost without avoiding meaningful work, keep the rule path for that class.

### Callback coverage and pilot order

Build at least 24 reviewed event fixtures, eight for each return family:

- Planning-agent → leader: valid brainstorm, ready plan, missing artifact, conflicting scope, blocked question, duplicate completion, stale plan revision, final aggregate readiness.
- Phase → task: verify success, verified repair findings, disputed findings, exit 75, quota, exhausted fix budget, stale reviewed SHA, final-phase/task-gate transition.
- Task → leader: done/dependency release, free slot, overlap, existing fix wait, needs-owner, duplicate result, mixed SLOT/FIX batch, PREP/OPEN restriction.

Replay real controller/store/transition code in isolated local git/process fixtures; fake only external model/provider/PR boundaries. This verifies side effects and invariants. Then use Jev in shadow on real candidate payloads to measure API usage and decisions without executing them. Shadow Jev calls are experiment overhead, not production savings.

Also run the context/plan-repair seam cases in the dedicated contract: normal successor context, recoverable/missing artifact, irrelevant vs relevant drift, verified repair vs unknown cause, new phase/atomic revision, duplicate wake, native resume/budget and oversized prompt. These are extra engineering fixtures, not additional successful live model runs or proof of token savings.

After fixture coverage passes, target an initial 30 relevant independent shadow episodes across the return scopes before a narrow active canary. This is an operational sample, not proof of a rare-error rate; keep all shadow usage in experiment overhead.

Activate planning-return aggregation first, task → leader next, and the phase clean path after lifecycle/evidence tests pass. The callback-only canary uses at least two prepared tasks and two phases in one task, so both hierarchy levels are exercised with models/plans fixed. The combined E0/E1 mini-sprint in §10 starts earlier, from initial leader commissioning. Start one task lane at a time; retain the existing global cap. Use new routine work or an isolated replay; do not replay historical merged tasks against live `dev` as duplicate PRs.

## 6. Report metrics and formulas

Show per-case and aggregate rows with:

```text
arm | scope/stage | actual models | leader calls | task-coordinator calls
    | worker/reviewer calls | input/write/read/output/reasoning
    | Jev calls/input | quota fallback | quality escalation
    | accepted | rework | elapsed | paid/API-equivalent cost
```

Primary outcome: **total measured cost/work per accepted equivalent task**, with stage-specific Opus/Sonnet usage and coordinator call counts shown separately. The user's token objective is reported per backend/model; summing different tokenizers is descriptive, not a precise compute-equivalence metric or a subscription-quota formula.

```text
optimized_cost = leader + task_coordinator + brainstorm + planning
               + implementer + review + Jev + retries + rework

net_saving = baseline_cost - optimized_cost
saving_pct = 100 * net_saving / baseline_cost
```

In that decomposition, role/stage terms mean first-pass work, while retries/rework mean disjoint additional attempts. The actual calculation is the sum of unique model-attempt receipts plus unique Jev-request costs; retries/rework are labels on those receipts, never a second charge added to an already all-attempt stage subtotal.

Do not add provider-reported cost and an API-equivalent estimate for the same usage. Keep fixed subscription cash expense separate from token/quota headroom. Show unknown billing fields explicitly. Report both all-attempt cost and cost per accepted task so an arm cannot appear cheap by failing or stopping early.

Record counts of the required bootstrap/authorization turns separately from intermediate leader resumes. Show actual avoided calls, not the number of events Jev answered: some events already required no model call in O0.

## 7. Decision criteria and stopping rules

- All mandatory routing floors, review/gate requirements, dependencies and the planning barrier pass the automated contract tests. No lost event, duplicate side effect or stale-SHA advancement is acceptable in the tested cases.
- A cheaper profile must pass the same content/acceptance checks and complete its routine canary; no critical invariant may be traded for a lower token count.
- Proposed token targets: at least **20% fewer coordinator tokens** for the supported callback classes against O0, with fixed models, and at least **20% fewer Opus/Sonnet brainstorm/planning tokens** in the economy-eligible cases against M0. Report cache components and added tokens on other models separately. These are pilot goals, not predictions; reduced Opus tokens alone do not establish lower total work/cost.
- Select Jev over the matched rule-only arm only when it provides positive net benefit after its own requests and observed rework. A proposed **10% total measured-cost improvement** is a practical pilot target, not a forecast or a universal requirement; smaller gains may justify a narrow scope only with a stated operational benefit.
- Six planning cases and 24 event fixtures are an initial engineering pilot, not statistical evidence of a rare-error rate. Publish sample size and variability; expand only if the result is close or an uncovered class matters.
- Pause the affected active scope on a controller integrity violation, policy violation or repeated bad routing. Restore ordinary wfcoc after draining/adopting jobs. The experiment cap stops further model calls without discarding evidence or abandoning an active helper.
- Jev absence/timeout/invalid output returns to the deterministic route or original coordinator. It does not block ordinary work indefinitely or trigger an escalation loop.

## 8. Delivery sequence and final deliverables

| Step | Dependency / work | Observable deliverable |
|---|---|---|
| EXP-01 | Instrumentation-only receipts; current helper regression suite | Baseline report with every stage and required leader turns accounted for. |
| EXP-02 | Qualified profile catalog + Jev shadow inside dispatch | M0/M1/M2 dry decisions with frozen prompts/policy; no lifecycle changes. |
| EXP-03 | Bounded matched planning runs + quality checks | Per-stage measured model usage and acceptance; recommendation whether Jev or a simple rule wins. |
| EXP-03B | Qualified writer/provider routes + fixed approved plans | C0/C1/C2 code comparison with all repair/review costs, role floors and reserve gating verified. |
| EXP-04 | Supervised jobs + planning-return contract/barrier | O0/O1/O2 comparison for planning returns without changing leader-first order. |
| EXP-05 | Task/phase return handling + existing gates/evidence | Controller seam tests and scoped shadow report for both hierarchy levels. |
| EXP-06 | Routine mini-sprint canary | End-to-end net token/cost/rework report and a keep/adjust/disable decision per scope. |

Each implementation PR uses meaningful fail-first tests for pure routing/state logic and defects, followed by current wfcoc tests and relevant hook/controller checks. This session produces the pilot specification; live benchmark calls and canary execution are later implementation steps and have not been run.

Final report must include the frozen SHA/policy, actual model/provider versions, run receipts, quality findings, all experiment overhead, per-scope net savings, uncertainty and rollback outcome. It must explicitly state which benefits came from cheaper model selection, rules, Jev decisions or reduced coordinator turns.

## 9. H4: code model routing pilot

### Fixed inputs and arms

Freeze an approved plan/prompt, base SHA, expected tests and required reviews before this experiment. Keep brainstorm/planning and callback handling identical across arms; do not regenerate a different plan for each code model. Use three routine code fixtures: an existing-pattern UI change, a bounded logic change and a repair with a verified failure/root cause. Sensitive compulsory-model cases are policy controls rather than invitations to downgrade.

| Arm | Writer selection |
|---|---|
| C0 | Existing wfcoc code router. |
| C1 | Deterministic suitability/availability rules over the expanded qualified writer pool. |
| C2 | Same pool/floors as C1; Jev assesses the whole task and chooses its primary code profile. Unchanged phases/repairs inherit it. |

The ordinary pool is Flash/GLM via OpenCode Go, SOL via OpenAI, Sonnet 5.5 and Opus 5.5 via Claude. Xingchi SOL is absent from ordinary choices. Haiku is absent from all writer choices. Preserve required Opus fix escalation; adding an allowed model does not make it valid for every repair round.

Start with at most **nine initial writer invocations** (three single-phase fixtures × three arms) and at most three initial C2 task-assessment requests. Repairs, required reviews and justified reassessments are extra measured attempts within existing limits and an explicit total pilot budget. Validate multi-phase reuse first in hermetic tests and then in the already planned multi-phase mini-sprint; do not add a Jev call simply because a second phase starts. Do not hide repairs behind an initial-attempt token comparison.

Before activation, use hermetic tests for all ordinary routes, Haiku refusal, compulsory model floors and actual OpenAI/xingchi source separation. Test reserve with synthetic availability events in isolated fixtures: an available/unknown ordinary route, transient 429, network failure or test failure must not unlock xingchi. Confirmed exhaustion may unlock it only if the role/model floor permits. Do not exhaust live accounts or fake their live availability to make a reserve canary run.

### What Jev should decide

Useful assessment inputs include the task's approved scope/plan, affected area, novelty/known pattern, dependency/concurrency concerns, specification clarity, reasoning/debugging needs, uncertainty and the last verified model-capability failure. Jev supplies typed suitability signals and a model-profile choice; the controller records evidence labels and scope hashes. A useful selection may choose a stronger model early; success is not always selecting the cheapest model.

If a compulsory floor uniquely determines the model, skip Jev and report that constraint. In C2, let Jev perform semantic task assessment when alternatives exist rather than preselecting with the same difficulty rule as C1. Reuse its task decision across unchanged phases, checking scope/policy each time. A changed SHA is revalidated; materially changed scope, policy or capability evidence may require reassessment. Quota fallback does not itself trigger semantic reassessment. Internal auto-fix validation/escalation enters the experiment only after the actual writer-call seam supports it; the present phase loop is pinned.

### Outcome

Run the same tests/spec checks and independent reviews for each arm, including every failed attempt and repair in the cost. Verify worktree preservation on backend switches and attribute actual provider/model, especially for both SOL sources.

Compare C2 vs C1 for Jev's incremental value and C2 vs C0 for the full new routing policy. Report token components by model, first-pass acceptance, repairs, reviewer findings, elapsed time and total cost per accepted phase/task. If C1 wins, keep deterministic selection for that work class rather than forcing Jev into every writer launch.

Add delivery step **EXP-03B** after profile/provider qualification: execute the bounded C0/C1/C2 comparison and publish the route/quality report before changing callback orchestration. O0/O1/O2 callback comparisons hold the qualified code policy fixed; E0/E1 then measures ordinary wfcoc against the full combined Jev system.

## 10. Combined E0/E1 mini-sprint

Isolated O0/O1/O2 tests keep models/plans fixed to measure return orchestration fairly. The final test must also exercise Jev's two responsibilities together:

- **E0:** ordinary wfcoc, from initial leader commissioning through planning, task execution, phase/review/gate results and sprint completion.
- **E1:** same initial requirements/base/acceptance, with Jev selecting next permitted jobs/tasks/phases/waits/escalations and assessing/selecting task-stage models; controllers execute those decisions.

Use two tasks with at least one containing two phases, in isolated state/worktrees. Each arm generates and executes its own plans under the same acceptance/review requirements. Include initial leader, final planning authorization, all agents, Jev, workers, reviewers, retries and rework. The final test is not allowed to begin after planning and omit that cost.

Show traces proving both functions: which next action/target Jev selected, and which model assessment it selected or reused. Demonstrate that phase completion can invoke Jev orchestration without an unnecessary model reassessment, and that task completion can start the next eligible task without a leader model turn. Genuine exceptions still escalate.

Include one supported normal multi-phase path and one controlled semantic-gap case. The former must have zero task-coordinator wakes/restarts after bootstrap, with a fresh bounded context for every phase. The latter must claim one targeted task wake, resume its explicit compatible native session where available, accept a validated bounded patch, park and continue under Jev. Count every real model/tool call within that wake episode; do not report it as a free context update. Verify native resume with a bounded backend canary before relying on it; CLI help alone is insufficient.

Report total E0/E1 accepted-work usage/cost alongside M/C/O attribution and the matched rule-only results. A successful model-routing-only comparison does not establish that the full Jev orchestration system is beneficial, and vice versa. Keep all live runs within the experiment-wide cap; these tests are not executed during planning.
