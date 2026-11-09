#!/usr/bin/env python3
"""Deterministic PR risk triage (docs/plan/workflow/agent-workflow.md §6).

Reads the diff between the PR base and HEAD and assigns one level:
  R3  owner review required (hard rules: RLS/grants, tenant core, crypto, auth/RBAC,
      Zalo session storage, append-only, infra/CI, agent rules, weakened tests)
  R2  sensitive area following an existing pattern: auto-merge only if both
      independent Claude reviews agree
  R1  ordinary code
  R0  documentation only
No AI involved, so agents cannot argue the level down. Also reports PR size.

Usage: pr_risk.py <base-ref> [--json out.json]
"""
import json
import re
import subprocess
import sys

R3_PATHS = [
    (r"^apps/api/src/platform/db/", "lõi cách ly tenant (withTenant)"),
    (r"^apps/api/src/platform/crypto/", "mã hóa và khóa"),
    (r"^apps/api/src/modules/auth/", "xác thực, phiên, token"),
    (r"^apps/api/src/modules/rbac/", "phân quyền, phạm vi, chống leo thang quyền"),
    (r"^apps/zalo-gateway/src/session/", "lưu phiên/cookie Zalo"),
    (r"^deploy/", "hạ tầng triển khai"),
    (r"^\.github/", "CI và quy trình GitHub"),
    (r"^compose\.yaml$|^Makefile$", "môi trường chạy"),
    (r"^scripts/", "script tự động hóa (chạy agent không cần xác nhận)"),
    (r"(^|/)\.env", "biến môi trường"),
    (r"^CLAUDE\.md$|^AGENTS\.md$|^docs/plan/workflow/|^\.claude/skills/", "quy tắc của agent"),
    (r"^\.claude/(settings\.json$|hooks/|agents/)", "hook và agent của harness (cổng chạy tự động)"),
]
R3_PATTERNS = [
    (r"(?i)\b(create|alter|drop)\s+policy\b", "đổi policy RLS"),
    (r"(?i)\b(disable|no\s+force)\s+row\s+level\s+security\b", "tắt RLS"),
    (r"(?i)\bgrant\b|\brevoke\b", "đổi quyền DB (GRANT/REVOKE)"),
    (r"(?i)\balter\s+role\b|\bbypassrls\b|\bsuperuser\b", "đổi role DB"),
    (r"(?i)\bsecurity\s+definer\b|\brow_security\b", "vượt RLS"),
    (r"(?i)\b(drop|alter)\s+trigger\b.*(append|audit|ledger|stock)", "đổi trigger append-only"),
    (r"\b(it|test|describe)\.(skip|only|todo|skipIf|runIf|fixme)\b|\bx(it|describe)\(", "bỏ qua test"),
]
R2_PATHS = [
    (r"^apps/api/db/migrations/", "migration"),
    (r"^apps/api/src/db/", "schema và truy vấn dữ liệu"),
    (r"^apps/api/src/modules/(audit|customer|chat|channel|campaign|tenant|booking|inventory)/", "module nhạy cảm"),
    (r"^apps/api/src/platform/(queue|outbox)/", "hàng đợi và outbox"),
    (r"^apps/zalo-gateway/", "Zalo gateway"),
]
R2_PATTERNS = [
    (r"(?i)(_enc\b|cookie|skin_|allerg|contraindic|health_|phone_full|consent)", "dữ liệu nhạy cảm"),
    (r"tenant_id|tenantId", "điều kiện tenant"),
]
# Owner-only (P5, owner decision 09/11/2026): R3 PRs auto-merge into dev after the full gate
# (cook-merge-check.sh --auto R3), EXCEPT these, which always wait for the owner: the auto flow's own gates
# and rules, deployment and secrets, key handling and Zalo session storage, weakened tests.
OWNER_ONLY_PATHS = [
    (r"^scripts/", "script tự động hóa (local CI chạy chúng từ chính PR)"),
    (r"^Makefile$|^package\.json$|(^|/)vitest\.config\.[cm]?[jt]s$|^eslint\.config\.", "lệnh test/lint của local CI"),
    (r"^\.github/", "CI, pr_risk.py"),
    (r"^\.claude/(settings\.json$|hooks/|agents/|skills/|commands/)|^\.agents/|^skills-lock\.json$", "hook, agent, skill của harness"),
    (r"^CLAUDE\.md$|^AGENTS\.md$|^docs/plan/workflow/", "quy tắc của agent"),
    (r"^deploy/|^compose[^/]*\.ya?ml$", "triển khai"),
    (r"(^|/)\.env", "biến môi trường"),
    (r"^apps/api/src/platform/crypto/", "mã hóa và khóa"),
    (r"^apps/zalo-gateway/src/session/", "lưu phiên/cookie Zalo"),
]
OWNER_ONLY_REASONS = ("xóa file test", "bỏ qua test")
NPM_SCRIPT = re.compile(r'^\s*"(test|lint|typecheck|build|pretest|posttest|prettier|format)[^"]*"\s*:')
GENERATED = re.compile(r"((^|/)lib/api/schema|(^|/)generated/|^apps/api/db/migrations/meta/|^apps/api/openapi\.json$|package-lock\.json$|\.snap$)")
DOC_ONLY = re.compile(r"\.(md|png|jpg|svg)$")
# Tests do not count toward MAX_LINES: the limit must never push agents to drop tests to fit.
TEST_FILE = re.compile(r"(\.(test|spec|e2e-spec)\.[jt]sx?$|(^|/)test/|(^|/)__tests__/|(^|/)testdata/)")
TEST_CASE = re.compile(r"^\s*(it|test)\s*\(")
MAX_FILES, MAX_LINES = 8, 400


def git(*args):
    return subprocess.run(["git", *args], capture_output=True, text=True, check=True).stdout


def main():
    base = sys.argv[1]
    out = sys.argv[sys.argv.index("--json") + 1] if "--json" in sys.argv else None
    merge_base = git("merge-base", base, "HEAD").strip()
    numstat = [l.split("\t") for l in git("diff", "--no-renames", "--numstat", merge_base, "HEAD").splitlines() if l]
    status = dict((l.split("\t")[1], l.split("\t")[0]) for l in git("diff", "--no-renames", "--name-status", merge_base, "HEAD").splitlines() if "\t" in l)

    reasons3, reasons2 = set(), set()
    net_test_loss, npm_scripts = set(), set()
    hand_files = hand_lines = test_lines = 0
    files = []
    for added, deleted, path in numstat:
        files.append(path)
        gen = bool(GENERATED.search(path))
        is_test = bool(TEST_FILE.search(path))
        if not gen:
            hand_files += 1
            n = (int(added) if added.isdigit() else 0) + (int(deleted) if deleted.isdigit() else 0)
            if is_test:
                test_lines += n
            else:
                hand_lines += n
        for rx, why in R3_PATHS:
            if re.search(rx, path):
                reasons3.add(f"{why}: {path}")
        for rx, why in R2_PATHS:
            if re.search(rx, path):
                reasons2.add(f"{why}: {path}")
        if is_test and status.get(path) == "D":
            reasons3.add(f"xóa file test: {path}")
        if gen or DOC_ONLY.search(path):
            continue
        diff = git("diff", "--no-renames", "-U0", merge_base, "HEAD", "--", path)
        changed = [l[1:] for l in diff.splitlines() if l[:1] in "+-" and not l.startswith(("+++", "---"))]
        removed = [l[1:] for l in diff.splitlines() if l.startswith("-") and not l.startswith("---")]
        for line in changed:
            for rx, why in R3_PATTERNS:
                if re.search(rx, line):
                    reasons3.add(f"{why}: {path}")
            for rx, why in R2_PATTERNS:
                if re.search(rx, line):
                    reasons2.add(f"{why}: {path}")
        if is_test and any(TEST_CASE.search(l) for l in removed):
            reasons3.add(f"xóa ca test: {path}")
            added = [l[1:] for l in diff.splitlines() if l.startswith("+") and not l.startswith("+++")]
            if sum(1 for l in removed if TEST_CASE.search(l)) > sum(1 for l in added if TEST_CASE.search(l)):
                net_test_loss.add(f"giảm số ca test: {path}")
        if path.endswith("package.json") and any(NPM_SCRIPT.search(l) for l in changed):
            npm_scripts.add(f"đổi script npm: {path}")

    owner_reasons = {f"{why}: {f}" for f in files for rx, why in OWNER_ONLY_PATHS if re.search(rx, f)}
    owner_reasons |= {r for r in reasons3 if r.startswith(OWNER_ONLY_REASONS)} | net_test_loss | npm_scripts
    if reasons3:
        level = "R3"
    elif reasons2:
        level = "R2"
    elif files and all(DOC_ONLY.search(f) for f in files):
        level = "R0"
    else:
        level = "R1"
    result = {
        "level": level,
        "reasons": sorted(reasons3) if level == "R3" else sorted(reasons2),
        "hand_written_files": hand_files,
        "hand_written_lines": hand_lines,
        "test_lines": test_lines,
        "too_large": hand_files > MAX_FILES or hand_lines > MAX_LINES,
        "owner_only": bool(owner_reasons),
        "owner_reasons": sorted(owner_reasons),
        "files": files,
    }
    text = json.dumps(result, ensure_ascii=False, indent=2)
    if out:
        open(out, "w", encoding="utf-8").write(text)
    print(text)


if __name__ == "__main__":
    main()
