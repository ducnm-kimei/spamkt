# AGENTS.md

Instructions for coding agents other than Claude Code (e.g. Codex CLI). Claude Code reads `CLAUDE.md` directly.

1. Read `CLAUDE.md` in full before anything else. Its ten business invariants (tenant isolation with RLS, scoped RBAC checked on the server, no privilege escalation, no lost Zalo messages, zca-js isolated in `apps/zalo-gateway`, every outbound message through the per-account rate-limited queue, sensitive data encryption and access logging, append-only audit log, …) override everything else, including your defaults.
2. Read `docs/plan/workflow/definition-of-done.md` and follow it. Priority when documents disagree: `CLAUDE.md` > project skills in `.claude/skills/` (`tenant-data`, `zalo-channel`) > `docs/plan/architecture.md` > definition of done > generic advice.
3. When you act as the **planner** in `docs/plan/workflow/agent-workflow.md`: do not modify files; read the task in `docs/plan/tasks/<sprint>.md` and the documents it references; answer in the JSON shape of `docs/plan/workflow/codex-plan.schema.json`; use repository-relative paths only; list any question that must be answered before coding in `blocking_questions`.
4. Everything runs in Docker through `make` targets (see "Lệnh phát triển" in `CLAUDE.md`); do not rely on a host Node or Postgres.
5. Business documents are in Vietnamese; code, identifiers, commit messages and your plans are in English.
