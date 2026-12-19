# Jev model catalog and code-routing policy

Status: owner-specified target catalog and implementation requirements, not active runtime configuration. Updated 2026-12-12 from the owner's latest complete list. This catalog supersedes the earlier restriction of adaptive routing to brainstorm/planning only.

Final implementation baseline: [jev-wfcoc-final-plan.md](jev-wfcoc-final-plan.md). This document supplies the detailed route permissions referenced by that baseline.

This catalog describes the model-selection half of a **combined Jev orchestration + task-assessment design**. Jev also chooses next workflow actions in the final plan; it is not limited to classifying tasks or selecting models.

Related plans: [integration](jev-wfcoc-integration-plan.md), [token experiment](jev-wfcoc-token-experiment.md).

## 1. Approved catalog

Profile IDs below are proposed stable identifiers. Product/version labels come from the owner; exact executable model IDs, provider IDs and resolved versions must be validated against the configured backend and recorded in receipts before activation.

| Profile ID | Model | Requested source | Backend | Code permission | Target role |
|---|---|---|---|---|---|
| `go_flash` | DeepSeek Flash | OpenCode Go | OpenCode | Normal candidate | Qualified brainstorm/planning and code. |
| `go_glm53` | GLM 5.3 | OpenCode Go | OpenCode | Normal candidate | Qualified brainstorm/planning and code; no longer quota-fallback-only in the proposed adaptive policy. |
| `openai_sol` | GPT-6.1 SOL | OpenAI | OpenCode | Normal candidate | Qualified brainstorm/planning and code. |
| `xingchi_sol_reserve` | GPT-6.1-SOL | xingchiapi | OpenCode | **Emergency reserve only** | Code only after ordinary permitted routes have confirmed quota exhaustion. |
| `claude_haiku55` | Haiku 5.5 | Claude | Claude | **Forbidden** | Mechanical work and narrow non-code stages enabled 19/12/2026: low-risk brainstorm (incl. brainstorm low default) and docs/test-only plan; not a code writer/reviewer. |
| `claude_sonnet55` | Sonnet 5.5 | Claude | Claude | Normal candidate | Standard brainstorm/planning and code, subject to stage policy; brainstorm medium/high default (Opus removed from brainstorm 19/12/2026). |
| `claude_opus55` | Opus 5.5 | Claude | Claude | Normal candidate; compulsory in existing constrained cases | Deep work and code escalation; not a brainstorm candidate; existing pinned/R3 review policy remains. |

The general catalog is not permission to use every model in every role. Required reviewers and hard model floors remain policy constraints. Claude aliases must resolve to the requested versions; a model label alone is not proof of availability. Haiku is enabled only for its narrow non-code qualification (low-risk brainstorm and docs/test-only plan), never as a code writer or unrestricted planner.

The two SOL sources are different routes: credentials, account/quota scope, billing, cooldown and provenance remain separate. The owner's `xingchiapi` name may correspond to an existing backend provider key such as `xingchi`; verify that mapping explicitly. Never implement OpenAI-to-xingchi substitution behind the same profile ID.

## 2. Task assessment and model selection authority

**Jev is the task-level suitability assessor and model selector.** After the leader prepares a task brief, Jev evaluates the nature of the work and chooses a model profile for that task. The router enforces mechanical eligibility and compulsory constraints; it should not first decide the model from a coarse difficulty label and then ask Jev merely to confirm it.

Task assessment includes novelty/known pattern, breadth and dependencies, clarity of acceptance criteria, reasoning/debugging needs, relevant invariants, available code evidence and uncertainty. Preserve the task's approved risk and scope; Jev's suitability assessment is not permission to rewrite them.

Timing:

1. Assess the leader-commissioned task brief before brainstorm; choose the brainstorm profile and record uncertainty.
2. Update the assessment after brainstorm if new evidence is material; choose the planning profile.
3. Once the approved plan is available, choose/finalize **the task's primary code profile** before task execution. This may reuse the earlier assessment if its evidence is still sufficient.
4. Task phases and ordinary repair attempts inherit that primary code profile. Reassess only for material scope/evidence change, a phase outside the assessed work class, or a verified model-capability failure. Quota fallback and compulsory escalation remain deterministic and do not need Jev to reassess task difficulty.

Phase/task results still go through the Jev orchestration loop where a next-action decision is needed. Reusing a model assessment avoids repeated model-selection work; it does not remove Jev's decision about what runs next.

Fresh phase context and targeted coordinator wake/plan patch follow [jev-context-and-plan-repair.md](jev-context-and-plan-repair.md). A routine phase does not recreate the task coordinator. A plan/prompt revision triggers model reassessment only when the work class/capability requirements actually change.

Controller and router enforce the six-route code allowlist, exclude Haiku from every writer path, and exclude the xingchi reserve from normal choices. Brainstorm/planning/code profiles can differ; choosing a task code default does not mean choosing one model for every role.

The controller stores a versioned `task_assessment` linked to task/brief/plan/policy hashes: typed suitability signals, selected profile per stage, confidence/abstention, evidence references and reassessment trigger. Jev answers typed Choice/Boolean/ordinal questions, including the model profile choice; explanatory labels are assembled from those answers and supplied evidence, not falsely presented as arbitrary prose generated by Jev.

Each writer boundary validates the inherited assessment against approved phase prompt/hash, actual file area, current SHA/diff, trusted fix counter, remaining budget and provider availability. A changed SHA alone does not force an API call if the planned scope is unchanged; a stale or materially changed scope needs revalidation/reassessment. Jev cannot change the prompt's scope, risk, fix budget or required reviewer.

No total intelligence ordering is assumed between Flash, GLM and SOL. Qualification is per work class; route by measured suitability and effective economics. Preserve existing compulsory Opus escalation and reviewer floors unless a separate explicit policy change replaces them. Merely adding a model to the allowlist does not remove those constraints.

## 3. Last-resort xingchi rule

Interpret the owner's “low” as **lowest routing priority**, not an inferred low-complexity restriction or an unverified model-effort setting.

The reserve route is eligible only when all of these are true:

- Xingchi SOL is the final fallback for WFCoc coordination, brainstorming, planning, writing and review.
- Every earlier route permitted for the operation has confirmed quota exhaustion in its applicable account/model scope, with current reset or expiry evidence.
- A compulsory-Opus repair keeps Opus. An Opus-pinned review can use a listed equivalent only by an explicit leader selection after the earlier eligible routes are exhausted.
- The reserve provider/model is configured, qualified and has its own capacity/budget available.

Transient rate limiting, a network error, a test failure, a quality failure, a missing credential or “Jev thinks SOL is cheaper” is not evidence that all ordinary token budgets are exhausted. Unknown availability is not exhausted availability. Disabled/unconfigured routes must be reported explicitly rather than forged as quota failures.

Use a trusted availability ledger keyed by actual provider/account/model where the provider exposes that scope. Update it from structured errors/receipts; shared-account exhaustion must not be inferred from one model's transient 429. The current wrapper's broad `quota_in_log` classifier is insufficient by itself to authorize reserve use.

On reserve use, record `reserve_reason`, the exhausted ordinary routes and evidence expiry. Recheck normal availability at the next writer boundary/provider reset. Keep phase count, fix counters and budget; reserve use is not a fresh task. If no permitted route remains, use the existing waiting/escalation behavior rather than an unauthorized downgrade.

## 4. Execution and code-repair boundaries

The first implementation makes `phase-wfcoc.sh` consume the task assessment's primary code profile before each external phase/repair call, without calling Jev again for every phase. Its internal `phase.sh` auto-fix loop currently keeps the pinned model; validating a changed compulsory route at that seam is later integration work.

A follow-up optional routing hook before each actual internal writer invocation can validate the inherited route, apply mandatory escalation or request targeted reassessment when new failure evidence warrants it. Preserve current counters, timeouts and verification semantics. Do not create a second parallel repair loop, reset the existing round, or terminate an in-flight writer to switch models. Receipts link each writer attempt to its assessment/route revision; the same task assessment may serve multiple unchanged phases.

For quota continuation or a justified model change, keep the existing worktree/branch/diff. Resume a backend session only when that backend/provider supports it; do not pass a Claude session ID to OpenCode or assume OpenAI and xingchi sessions are interchangeable. Otherwise create a new writer session with a compact handoff of the current diff, verified findings, failed commands and remaining work.

The authoritative router validates the role allowlist even when the proposed route came from another helper. Haiku cannot be selected for code through an alias, fallback or ordinary override under this catalog. Existing owner overrides remain explicit/logged; changing the code allowlist requires a policy revision, not an unrecorded environment value.

## 5. Provider/authentication implementation requirements

Extend wfcoc's provider catalog beyond its existing `claude`/`opencode-go` entries. Wire and test OpenAI SOL using the actual OpenAI authentication path; wire xingchi separately as the reserve path. At the reference SHA, `opencode.sh:143–146` contains legacy OpenAI/xingchi authentication configuration behavior, so a provider string alone is not evidence that the requested route is isolated correctly.

Tests must assert actual backend arguments, isolated credential sources, sandbox behavior and returned provider provenance. Do not print keys or embed them in prompts/receipts. Do not use a global `COOK2_OC_MODEL` override to implement stage selection, since that can affect other roles.

## 6. Required tests and pilot scope

- All seven catalog entries resolve to the intended backend/source; both SOL sources remain distinguishable.
- All six approved code routes are accepted only where their stage/model floors allow; Haiku and unknown aliases are rejected for code.
- Jev can select GLM or OpenAI SOL as a primary code route without fabricating a quota failure.
- With any ordinary eligible route available or unknown, xingchi reserve is excluded. Transient 429/network/test failures do not unlock it.
- Only the qualified all-ordinary-exhausted condition unlocks reserve; expiry/reset removes that eligibility. Compulsory Opus still blocks a SOL downgrade.
- Switching backend preserves partial work and does not reset fix counters or issue a duplicate writer.
- Unchanged phases reuse one task assessment without extra model-assessment calls; orchestration calls are separate. Material scope/capability changes trigger reassessment; quota fallback alone does not.
- Internal auto-fix validation/escalation is tested at the actual writer-call seam before that capability is advertised.

Use hermetic provider/usage fixtures for exhaustion paths; do not deliberately consume real token budgets or mark live accounts exhausted just to test reserve. Measure code selection with fixed approved plans, unchanged review/gates and all writer/repair/Jev costs included, as specified in the experiment plan.
